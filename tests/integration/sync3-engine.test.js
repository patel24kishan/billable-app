// Phase 7 feature 3: the sync engine against the fake Drive, scenario by
// scenario (push/pull rules, connect merge vs replace, compaction and cleanup,
// tombstone pruning, errors/backoff/status with injected timers, forcePull).
import { describe, it, expect } from 'vitest';
import { createSim, addDevice, reopenDevice, syncedState, expectedState, quiesce, T0 } from '../helpers/syncSim.js';
import { createSyncEngine, findDuplicateInvoiceNumbers, ENGINE_STATE_PATH } from '../../src/sync/engine.js';
import { encodeHlc } from '../../src/sync/hlc.js';
import { SCHEMA_VERSION } from '../../src/lib/schema.js';

const DAY = 24 * 60 * 60 * 1000;
const docOf = async (store, path) => { const s = await store.doc(path).get(); return s.exists ? s.data() : undefined; };
const names = (sim, prefix = '') => sim.drive.list(prefix).map((f) => f.name).sort();

function manualTimers() {
  const timers = new Map();
  let id = 0;
  return {
    timers,
    setTimer(fn, ms) { id += 1; timers.set(id, { fn, ms }); return id; },
    clearTimer(h) { timers.delete(h); },
    /** The single pending timer delays, sorted. */
    delays() { return Array.from(timers.values()).map((t) => t.ms).sort((a, b) => a - b); },
    /** Fires every pending timer (once). */
    fireAll() { const list = Array.from(timers.entries()); list.forEach(([k]) => timers.delete(k)); list.forEach(([, t]) => t.fn()); }
  };
}

async function timedEngine(sim, dev, extra = {}) {
  const tm = manualTimers();
  dev.engine = createSyncEngine({
    store: dev.store, transport: dev.transport, now: () => sim.ms, random: () => 1,
    setTimer: tm.setTimer, clearTimer: tm.clearTimer, intervals: sim.intervals, ...extra
  });
  return tm;
}

async function twoDevices(seed = 11, intervals = {}) {
  const sim = createSim(seed, { intervals });
  const a = await addDevice(sim, 'A');
  const b = await addDevice(sim, 'B');
  return { sim, a, b };
}

describe('syncStore additions (feature 3)', () => {
  it('wipeSyncedData removes synced docs, tombstones and outbox only; logs nothing', async () => {
    const { a } = await twoDevices();
    await a.sync.enableSync();
    await a.store.collection('clients').doc('c1').set({ name: 'x' });
    await a.store.collection('entries').doc('e1').set({ s: 1 });
    await a.store.collection('entries').doc('e1').remove();
    await a.store.doc('settings/main').set({ rate: 3 });
    await a.store.doc('state/timer').set({ status: 'running' });
    expect(a.sync.outboxSize()).toBe(4);
    expect(await a.sync.wipeSyncedData()).toBe(2);
    const s = await syncedState(a);
    expect(s).toEqual({ clients: {}, entries: {}, expenses: {}, invoices: {}, settings: null });
    expect(a.sync.outboxSize()).toBe(0);
    expect(a.sync.listTombstones()).toEqual([]);
    expect(await docOf(a.store, 'state/timer')).toMatchObject({ status: 'running' });
    expect(await docOf(a.store, 'local/device')).toBeDefined();
    expect(a.sync.isSyncEnabled()).toBe(true);
    expect(await a.sync.wipeSyncedData()).toBe(0);
  });

  it('removeTombstones removes only exact (collection, id, hlc) matches', async () => {
    const { a } = await twoDevices();
    await a.sync.enableSync();
    for (const id of ['x', 'y', 'z']) {
      await a.store.collection('clients').doc(id).set({ n: 1 });
      await a.store.collection('clients').doc(id).remove();
    }
    const t = a.sync.listTombstones();
    expect(t.length).toBe(3);
    const n = await a.sync.removeTombstones([t[0], { ...t[1], hlc: encodeHlc(1, 0, 'zz') }, { collection: 'clients', id: 'nope', hlc: t[2].hlc }, null, t[0]]);
    expect(n).toBe(1);
    expect(a.sync.listTombstones().map((x) => x.id).sort()).toEqual(['y', 'z']);
    expect(await a.sync.removeTombstones([])).toBe(0);
  });
});

describe('push', () => {
  it('writes the outbox as ONE batch file per push, then acks; seqs increase and persist', async () => {
    const { sim, a } = await twoDevices();
    await a.engine.connect({ mode: 'merge' });
    const me = (await a.sync.getDevice()).deviceId;
    await a.store.collection('clients').doc('c1').set({ n: 1 });
    await a.store.collection('clients').doc('c2').set({ n: 2 });
    await a.store.collection('clients').doc('c1').remove();
    await a.engine.syncNow();
    const batches = names(sim, 'ops-');
    expect(batches).toEqual(['ops-' + me + '-1.json']);
    const body = sim.drive.content(sim.drive.list('ops-')[0].id);
    expect(body).toMatchObject({ v: 1, deviceId: me, seq: 1 });
    expect(body.ops.map((o) => o.kind)).toEqual(['put', 'put', 'delete']);
    expect(a.sync.outboxSize()).toBe(0);
    await a.store.collection('clients').doc('c3').set({ n: 3 });
    await a.engine.syncNow();
    expect(names(sim, 'ops-')).toEqual(['ops-' + me + '-1.json', 'ops-' + me + '-2.json']);
    expect((await a.engine.debugState()).nextSeq).toBe(3);
    expect((await docOf(a.store, ENGINE_STATE_PATH)).nextSeq).toBe(3);
  });

  it('never loses outbox ops on failure, and a crash between createFile and ack re-pushes in a NEW seq', async () => {
    const { sim, a, b } = await twoDevices();
    await a.engine.connect({ mode: 'merge' });
    await b.engine.connect({ mode: 'merge' });
    const me = (await a.sync.getDevice()).deviceId;
    await a.store.collection('clients').doc('c1').set({ n: 1 });
    a.transport.failNext({ status: 503 });
    let st = await a.engine.syncNow();
    expect(st.state).toBe('backoff');
    expect(a.sync.outboxSize()).toBe(1);

    a.transport.crashAfterCreate = true;
    st = await a.engine.syncNow();
    expect(st.state).toBe('backoff');
    expect(a.sync.outboxSize()).toBe(1); // not acked
    await reopenDevice(sim, a); // the process dies and restarts
    await a.engine.syncNow();
    expect(a.sync.outboxSize()).toBe(0);
    const seqs = sim.drive.list('ops-' + me).map((f) => sim.drive.content(f.id).seq).sort();
    expect(new Set(seqs).size).toBe(seqs.length); // never reused
    const ids = sim.drive.list('ops-' + me).map((f) => sim.drive.content(f.id).ops.map((o) => o.opId).join()).filter((x) => x.length);
    expect(ids.length).toBe(2); // the same op published twice (at-least-once)
    expect(ids[0]).toBe(ids[1]);
    await b.engine.syncNow();
    expect((await syncedState(b)).clients.c1).toMatchObject({ n: 1 });
    expect(b.sync.outboxSize()).toBe(0);
  });

  it('local writes are pushed after a debounce through the outbox listener', async () => {
    const { sim, a } = await twoDevices(12, { pushDebounceMs: 1500, pushMaxWaitMs: 5000 });
    await a.engine.connect({ mode: 'merge' });
    const tm = await timedEngine(sim, a);
    a.engine.start();
    await a.engine.whenIdle();
    tm.timers.clear();
    await a.store.collection('clients').doc('c1').set({ n: 1 });
    expect(tm.delays()).toEqual([1500]);
    await a.store.collection('clients').doc('c2').set({ n: 2 });
    expect(tm.delays()).toEqual([1500]); // reset, still one timer
    expect(names(sim, 'ops-').length).toBe(0);
    tm.fireAll();
    await a.engine.whenIdle();
    expect(names(sim, 'ops-').length).toBe(1);
    expect(a.sync.outboxSize()).toBe(0);
    a.engine.stop();
    expect(tm.timers.size).toBe(0);
  });
});

describe('pull', () => {
  it('applies other devices batches, skips own, survives duplicate + shuffled delivery', async () => {
    const sim = createSim(21);
    const a = await addDevice(sim, 'A', { transport: { duplicateChanges: 0.6, shuffleChanges: true, pageSize: 2 } });
    const b = await addDevice(sim, 'B', { transport: { duplicateChanges: 0.6, shuffleChanges: true, pageSize: 2 } });
    await a.engine.connect({ mode: 'merge' });
    await b.engine.connect({ mode: 'merge' });
    for (let i = 0; i < 6; i++) {
      await a.store.collection('entries').doc('e' + i).set({ i });
      await a.engine.syncNow();
    }
    const readsBefore = b.transport.calls.filter((c) => c === 'readFile').length;
    await b.engine.syncNow();
    const reads = b.transport.calls.filter((c) => c === 'readFile').length - readsBefore;
    expect(Object.keys((await syncedState(b)).entries).length).toBe(6);
    expect(reads).toBe(6); // each batch exactly once despite duplicates
  });

  it('a page token the server rejects falls back to a full listing', async () => {
    const { sim, a, b } = await twoDevices();
    await a.engine.connect({ mode: 'merge' });
    await b.engine.connect({ mode: 'merge' });
    await a.store.collection('clients').doc('c1').set({ n: 1 });
    await a.engine.syncNow();
    sim.drive.invalidateTokens();
    b.transport.calls.length = 0;
    const st = await b.engine.syncNow();
    expect(st.state).toBe('idle');
    expect(b.transport.calls).toContain('listFiles');
    expect((await syncedState(b)).clients.c1).toMatchObject({ n: 1 });
    // and the next pull is incremental again
    b.transport.calls.length = 0;
    await b.engine.syncNow();
    expect(b.transport.calls).toContain('listChanges');
    expect(b.transport.calls.filter((c) => c === 'getStartPageToken').length).toBe(0);
  });

  it('LWW and tombstones across devices: newer edit wins, a stale edit cannot resurrect a delete', async () => {
    const { sim, a, b } = await twoDevices();
    await a.engine.connect({ mode: 'merge' });
    await b.engine.connect({ mode: 'merge' });
    await a.store.collection('clients').doc('x').set({ v: 'a1' });
    await a.store.collection('clients').doc('y').set({ v: 'a1' });
    await a.engine.syncNow();
    await b.engine.syncNow();
    // b edits x offline (older); a deletes x later; a edits y; b edits y later
    b.transport.offline = true;
    sim.ms += 1000;
    await b.store.collection('clients').doc('x').update({ v: 'b-stale' });
    sim.ms += 1000;
    await a.store.collection('clients').doc('x').remove();
    await a.store.collection('clients').doc('y').update({ v: 'a2' });
    sim.ms += 1000;
    await b.store.collection('clients').doc('y').update({ v: 'b-newest' });
    await a.engine.syncNow();
    await b.engine.syncNow();
    expect(b.engine.status().state).toBe('offline');
    await quiesce(sim);
    for (const d of [a, b]) {
      const s = await syncedState(d);
      expect(s.clients.x).toBeUndefined();
      expect(s.clients.y.v).toBe('b-newest');
    }
    // a put NEWER than the delete re-creates the doc everywhere
    sim.ms += 1000;
    await b.store.collection('clients').doc('x').set({ v: 'reborn' });
    await quiesce(sim);
    expect((await syncedState(a)).clients.x.v).toBe('reborn');
    expect(await syncedState(a)).toEqual(expectedState(sim.pushed));
  });

  it('never applies local-only paths even if a batch carries them', async () => {
    const { sim, a } = await twoDevices();
    await a.engine.connect({ mode: 'merge' });
    await a.store.doc('state/timer').set({ status: 'mine' });
    const h = encodeHlc(T0 + 99999, 0, 'evil000000000000');
    const t = sim.drive.client();
    await t.createFile('ops-evil000000000000-1.json', { v: 1, deviceId: 'evil000000000000', seq: 1, ops: [
      { v: 1, opId: 'o1', deviceId: 'evil000000000000', hlc: h, collection: 'state', id: 'timer', kind: 'put', data: { status: 'hacked' } },
      { v: 1, opId: 'o2', deviceId: 'evil000000000000', hlc: h, collection: 'local', id: 'device', kind: 'put', data: { deviceId: 'x' } },
      { v: 1, opId: 'o3', deviceId: 'evil000000000000', hlc: h, collection: 'clients', id: 'ok', kind: 'put', data: { fine: true, schemaVersion: SCHEMA_VERSION } }
    ] });
    await t.createFile('ops-evil000000000000-2.json', { not: 'a batch' });
    await a.engine.syncNow();
    expect(await docOf(a.store, 'state/timer')).toMatchObject({ status: 'mine' });
    expect((await docOf(a.store, 'local/device')).deviceId).not.toBe('x');
    expect((await syncedState(a)).clients.ok).toMatchObject({ fine: true });
    expect(a.engine.status().state).toBe('idle');
  });
});

describe('connect / disconnect', () => {
  it('merge: both devices keep their data and push it (bootstrap)', async () => {
    const { sim, a, b } = await twoDevices();
    await a.store.collection('clients').doc('ca').set({ n: 'a' });
    await b.store.collection('clients').doc('cb').set({ n: 'b' });
    await b.store.doc('state/timer').set({ status: 'running' });
    await a.engine.connect({ mode: 'merge' });
    const st = await b.engine.connect({ mode: 'merge' });
    expect(st).toMatchObject({ state: 'idle', enabled: true, pendingOps: 0 });
    await a.engine.syncNow();
    for (const d of [a, b]) expect(Object.keys((await syncedState(d)).clients).sort()).toEqual(['ca', 'cb']);
    expect(names(sim, 'device-').length).toBe(2);
    expect(sim.pushed.some((op) => op.collection === 'state')).toBe(false);
  });

  it('replace: wipes only this device synced data after the Drive copy downloaded; nothing old is pushed', async () => {
    const { sim, a, b } = await twoDevices();
    await a.store.collection('clients').doc('ca').set({ n: 'a' });
    await a.engine.connect({ mode: 'merge' });
    await b.store.collection('clients').doc('cb').set({ n: 'old b data' });
    await b.store.doc('settings/main').set({ rate: 999 });
    await b.store.doc('state/timer').set({ status: 'running' });
    const pushedBefore = sim.pushed.length;
    await b.engine.connect({ mode: 'replace' });
    const s = await syncedState(b);
    expect(Object.keys(s.clients)).toEqual(['ca']);
    expect(s.settings).toBe(null);
    expect(await docOf(b.store, 'state/timer')).toMatchObject({ status: 'running' });
    expect(sim.pushed.length).toBe(pushedBefore);
    expect(await syncedState(b)).toEqual(await syncedState(a));
  });

  it('replace is safe: a failed download wipes nothing, and the loop finishes the replace later', async () => {
    const { sim, a, b } = await twoDevices();
    await a.store.collection('clients').doc('ca').set({ n: 'a' });
    await a.engine.connect({ mode: 'merge' });
    for (let i = 0; i < 3; i++) { await a.store.collection('entries').doc('e' + i).set({ i }); await a.engine.syncNow(); }
    await b.store.collection('clients').doc('cb').set({ n: 'keep until replaced' });
    b.transport.failNext({ status: 0, code: 'offline' }); // getStartPageToken
    let st = await b.engine.connect({ mode: 'replace' });
    expect(st.state).toBe('offline');
    expect((await syncedState(b)).clients.cb).toBeDefined();
    // fail in the middle of reading batches
    let reads = 0;
    const realRead = b.transport.readFile;
    b.transport.readFile = async (id) => { if (++reads === 2) throw Object.assign(new Error('503'), { status: 503 }); return realRead(id); };
    st = await b.engine.syncNow();
    expect(st.state).toBe('backoff');
    expect((await syncedState(b)).clients.cb).toBeDefined();
    b.transport.readFile = realRead;
    st = await b.engine.syncNow();
    expect(st.state).toBe('idle');
    expect((await syncedState(b)).clients.cb).toBeUndefined();
    expect(await syncedState(b)).toEqual(await syncedState(a));
    expect(sim.pushed.some((op) => op.id === 'cb')).toBe(false);
  });

  it('disconnect disables sync, keeps data, clears token and read cursors; reconnect does a full pull', async () => {
    const { sim, a, b } = await twoDevices();
    await a.store.collection('clients').doc('ca').set({ n: 'a' });
    await a.engine.connect({ mode: 'merge' });
    await b.engine.connect({ mode: 'merge' });
    await b.store.collection('clients').doc('cb').set({ n: 'b' });
    await b.engine.syncNow();
    const st = await b.engine.disconnect();
    expect(st).toMatchObject({ state: 'idle', enabled: false });
    expect((await syncedState(b)).clients.ca).toBeDefined();
    const dbg = await b.engine.debugState();
    expect(dbg.pageToken).toBe(null);
    expect(dbg.read).toEqual({});
    expect(dbg.nextSeq).toBeGreaterThan(1); // seqs are never reused
    await b.store.collection('clients').doc('offline').set({ n: 1 });
    expect(b.sync.outboxSize()).toBe(0);
    expect((await b.engine.syncNow()).state).toBe('idle');
    expect(b.transport.calls.slice(-1)[0]).not.toBe('listChanges');
    await b.engine.connect({ mode: 'merge' });
    await a.engine.syncNow();
    expect((await syncedState(a)).clients.offline).toBeDefined();
    expect(await syncedState(a)).toEqual(await syncedState(b));
    void sim;
  });

  it('connect rejects an unknown mode', async () => {
    const { a } = await twoDevices();
    await expect(a.engine.connect({ mode: 'both' })).rejects.toThrow(/merge.*replace/);
  });
});

describe('compaction and cleanup', () => {
  const intervals = { compactThreshold: 4, compactCheckMs: 0, deviceFileMs: 0, batchGraceMs: 7 * DAY };

  it('writes snapshot-1 past the threshold, deletes covered batches only after the grace period', async () => {
    const { sim, a, b } = await twoDevices(31, intervals);
    await a.engine.connect({ mode: 'merge' });
    await b.engine.connect({ mode: 'merge' });
    for (let i = 0; i < 6; i++) { await a.store.collection('entries').doc('e' + i).set({ i }); await a.engine.syncNow(); }
    await b.engine.syncNow();
    expect(names(sim, 'snapshot-')).toEqual(['snapshot-1.json']);
    const snap = sim.drive.content(sim.drive.list('snapshot-')[0].id);
    expect(snap).toMatchObject({ v: 1, n: 1 });
    expect(snap.ops.filter((o) => o.collection === 'entries').length).toBeGreaterThanOrEqual(5);
    const batchCount = names(sim, 'ops-').length;
    expect(batchCount).toBeGreaterThan(4); // nothing deleted yet: within the grace period
    sim.ms += 8 * DAY;
    await b.engine.syncNow();
    const left = sim.drive.list('ops-');
    const covers = sim.drive.content(sim.drive.list('snapshot-')[0].id).covers;
    left.forEach((f) => {
      const [, dev, seq] = /^ops-(.+)-(\d+)\.json$/.exec(f.name);
      expect(Number(seq) > (covers[dev] || 0) || Date.parse(f.modifiedTime) >= sim.ms - 7 * DAY).toBe(true);
    });
    expect(left.length).toBeLessThan(batchCount);
  });

  it('keeps the previous snapshot until the new one reads back; a newcomer loads the snapshot + later batches', async () => {
    const { sim, a, b } = await twoDevices(32, intervals);
    await a.engine.connect({ mode: 'merge' });
    await b.engine.connect({ mode: 'merge' });
    for (let i = 0; i < 6; i++) { await a.store.collection('entries').doc('e' + i).set({ i }); await a.engine.syncNow(); }
    expect(names(sim, 'snapshot-')).toEqual(['snapshot-1.json']);
    // second snapshot: its read-back fails -> it is removed, snapshot-1 stays
    const real = a.transport.readFile;
    let created = null;
    const realCreate = a.transport.createFile;
    a.transport.createFile = async (name, json) => { const r = await realCreate(name, json); if (name.startsWith('snapshot-')) created = r.id; return r; };
    a.transport.readFile = async (id) => (id === created ? { garbage: true } : real(id));
    await a.engine.compactNow();
    expect(names(sim, 'snapshot-')).toEqual(['snapshot-1.json']);
    a.transport.readFile = real;
    await a.engine.compactNow();
    expect(names(sim, 'snapshot-')).toEqual(['snapshot-2.json']);
    sim.ms += 8 * DAY;
    await a.store.collection('entries').doc('late').set({ late: true });
    await a.engine.syncNow();
    await a.engine.compactNow();
    const c = await addDevice(sim, 'C');
    await c.engine.connect({ mode: 'merge' });
    await quiesce(sim);
    expect(await syncedState(c)).toEqual(await syncedState(a));
    expect(await syncedState(b)).toEqual(await syncedState(a));
    expect((await syncedState(c)).entries.late).toBeDefined();
  });

  it('a slow device whose unread batches were cleaned up recovers through the snapshot', async () => {
    const { sim, a, b } = await twoDevices(33, intervals);
    await a.engine.connect({ mode: 'merge' });
    await b.engine.connect({ mode: 'merge' });
    b.transport.offline = true;
    for (let i = 0; i < 8; i++) { await a.store.collection('entries').doc('e' + i).set({ i }); await a.engine.syncNow(); }
    await a.store.collection('entries').doc('e0').remove();
    await a.engine.syncNow();
    sim.ms += 8 * DAY;
    await a.engine.compactNow();
    await a.engine.syncNow();
    expect(sim.drive.stats.deletes).toBeGreaterThan(0);
    b.transport.offline = false;
    const st = await b.engine.syncNow();
    expect(st.state).toBe('idle');
    expect(await syncedState(b)).toEqual(await syncedState(a));
    expect((await syncedState(b)).entries.e0).toBeUndefined();
  });
});

describe('tombstone pruning', () => {
  const intervals = { deviceFileMs: 0, tombstoneGraceMs: 10 * DAY, deviceExpiryMs: 60 * DAY, compactCheckMs: 1e15 };

  it('prunes only when every known device has seen the deletes, has nothing pending, and the grace passed', async () => {
    const { sim, a, b } = await twoDevices(41, intervals);
    await a.engine.connect({ mode: 'merge' });
    await b.engine.connect({ mode: 'merge' });
    await a.store.collection('clients').doc('x').set({ n: 1 });
    await a.engine.syncNow();
    await b.engine.syncNow();
    // b goes offline and edits x (a stale edit, pending); a deletes x
    b.transport.offline = true;
    sim.ms += 1000;
    await b.store.collection('clients').doc('x').update({ n: 'stale' });
    sim.ms += 1000;
    await a.store.collection('clients').doc('x').remove();
    for (let i = 0; i < 3; i++) await a.engine.syncNow();
    expect(a.sync.listTombstones().length).toBe(1); // within the grace
    sim.ms += 11 * DAY;
    for (let i = 0; i < 3; i++) await a.engine.syncNow();
    expect(a.sync.listTombstones().length).toBe(1); // b has not seen the delete and has a pending op
    b.transport.offline = false;
    await b.engine.syncNow(); // pushes the stale edit (it loses), pulls the delete
    expect(a.sync.listTombstones().length).toBe(1);
    for (let i = 0; i < 3; i++) { await a.engine.syncNow(); await b.engine.syncNow(); }
    expect(a.sync.listTombstones().length).toBe(0);
    expect(b.sync.listTombstones().length).toBe(0);
    expect((await syncedState(a)).clients.x).toBeUndefined();
    expect(await syncedState(a)).toEqual(await syncedState(b));
    expect(await syncedState(a)).toEqual(expectedState(sim.pushed));
  });

  it('a device silent for longer than deviceExpiryMs no longer blocks pruning', async () => {
    const { sim, a, b } = await twoDevices(42, intervals);
    await a.engine.connect({ mode: 'merge' });
    await b.engine.connect({ mode: 'merge' });
    await a.store.collection('clients').doc('x').set({ n: 1 });
    await a.store.collection('clients').doc('x').remove();
    b.transport.offline = true;
    await a.engine.syncNow();
    sim.ms += 11 * DAY;
    for (let i = 0; i < 3; i++) await a.engine.syncNow();
    expect(a.sync.listTombstones().length).toBe(1); // b's file is behind
    sim.ms += 61 * DAY;
    for (let i = 0; i < 3; i++) await a.engine.syncNow();
    expect(a.sync.listTombstones().length).toBe(0);
  });
});

describe('status, errors and backoff (injected timers)', () => {
  it('polls every 5 s visible / 60 s hidden; focus syncs now', async () => {
    const { sim, a } = await twoDevices(51);
    await a.engine.connect({ mode: 'merge' });
    const tm = await timedEngine(sim, a);
    const seen = [];
    a.engine.onStatus((s) => seen.push(s.state));
    a.engine.start();
    await a.engine.whenIdle();
    expect(seen.slice(-2)).toEqual(['syncing', 'idle']);
    expect(tm.delays()).toEqual([5000]);
    a.engine.setVisibility(false);
    expect(tm.delays()).toEqual([60000]);
    a.engine.setVisibility(true);
    await a.engine.whenIdle();
    expect(tm.delays()).toEqual([5000]);
    tm.fireAll();
    await a.engine.whenIdle();
    expect(tm.delays()).toEqual([5000]);
    expect(a.engine.status()).toMatchObject({ state: 'idle', lastSyncedAt: sim.ms, lastError: null });
    a.engine.stop();
  });

  it('429 / 5xx / 403 -> backoff doubling with jitter up to 5 min; success resets; outbox kept', async () => {
    const { sim, a } = await twoDevices(52);
    await a.engine.connect({ mode: 'merge' });
    const tm = await timedEngine(sim, a);
    a.engine.start();
    await a.engine.whenIdle();
    await a.store.collection('clients').doc('c').set({ n: 1 });
    tm.timers.clear();
    const expected = [5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000];
    for (const want of expected) {
      a.transport.failNext({ status: sim.pick([429, 500, 503, 403]) });
      const st = await a.engine.syncNow();
      expect(st.state).toBe('backoff');
      expect(st.pendingOps).toBe(1);
      expect(st.nextRetryAt).toBe(sim.ms + want);
      expect(tm.delays()).toEqual([want]); // random() = 1 -> the cap
    }
    tm.fireAll();
    const st = await a.engine.whenIdle();
    expect(st).toMatchObject({ state: 'idle', pendingOps: 0, lastError: null, nextRetryAt: null });
    expect(tm.delays()).toEqual([5000]);
    a.engine.stop();
  });

  it('auth errors -> state error with code auth, no automatic retry; syncNow after re-sign-in recovers', async () => {
    const { sim, a } = await twoDevices(53);
    await a.engine.connect({ mode: 'merge' });
    const tm = await timedEngine(sim, a);
    a.engine.start();
    await a.engine.whenIdle();
    a.transport.failNext({ status: 401 });
    const st = await a.engine.syncNow();
    expect(st.state).toBe('error');
    expect(st.lastError.code).toBe('auth');
    expect(tm.timers.size).toBe(0);
    a.engine.setVisibility(false);
    a.engine.setVisibility(true);
    await a.engine.whenIdle();
    expect(a.engine.status().state).toBe('error');
    expect((await a.engine.syncNow()).state).toBe('idle');
    expect(tm.delays()).toEqual([5000]);
    a.engine.stop();
  });

  it('offline -> state offline with backoff retries', async () => {
    const { sim, a } = await twoDevices(54);
    await a.engine.connect({ mode: 'merge' });
    const tm = await timedEngine(sim, a);
    a.engine.start();
    await a.engine.whenIdle();
    a.transport.offline = true;
    const st = await a.engine.syncNow();
    expect(st).toMatchObject({ state: 'offline', lastError: { code: 'offline' } });
    expect(tm.delays()).toEqual([5000]);
    a.transport.offline = false;
    tm.fireAll();
    expect((await a.engine.whenIdle()).state).toBe('idle');
    a.engine.stop();
  });

  it('does nothing while sync is disabled', async () => {
    const { sim, a } = await twoDevices(55);
    const tm = await timedEngine(sim, a);
    a.engine.start();
    await a.store.collection('clients').doc('c').set({ n: 1 });
    expect((await a.engine.syncNow())).toMatchObject({ state: 'idle', enabled: false });
    expect(tm.timers.size).toBe(0);
    expect(a.transport.calls).toEqual([]);
    a.engine.stop();
  });
});

describe('forcePull and duplicate invoice numbers', () => {
  it('forcePull pulls the latest settings (nextInvoiceNumber) before Generate without pushing', async () => {
    const { a, b } = await twoDevices(61);
    await a.engine.connect({ mode: 'merge' });
    await b.engine.connect({ mode: 'merge' });
    await a.store.doc('settings/main').set({ nextInvoiceNumber: 8 });
    await a.engine.syncNow();
    await b.store.collection('clients').doc('local-edit').set({ n: 1 });
    const st = await b.engine.forcePull();
    expect(st.state).toBe('idle');
    expect((await docOf(b.store, 'settings/main')).nextInvoiceNumber).toBe(8);
    expect(b.sync.outboxSize()).toBe(1); // pull only
  });

  it('two devices issuing the same number offline keep both invoices; findDuplicateInvoiceNumbers reports them', async () => {
    const { sim, a, b } = await twoDevices(62);
    await a.engine.connect({ mode: 'merge' });
    await b.engine.connect({ mode: 'merge' });
    await a.store.collection('invoices').doc('ia').set({ number: 5, generatedAt: '2026-11-01' });
    await b.store.collection('invoices').doc('ib').set({ number: 5, generatedAt: '2026-11-02' });
    await b.store.collection('invoices').doc('ic').set({ number: 6 });
    await quiesce(sim);
    const groups = await findDuplicateInvoiceNumbers(a.store);
    expect(groups).toHaveLength(1);
    expect(groups[0].number).toBe(5);
    expect(groups[0].invoices.map((i) => i.id)).toEqual(['ia', 'ib']);
    expect(await findDuplicateInvoiceNumbers(b.store)).toEqual(groups);
  });
});
