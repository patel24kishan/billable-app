// Phase 7 feature 8 fix (protocol-v1.md 9.5, former open issue 17.2): one
// engine per local store. Two browser tabs = two store instances + two
// engines over the SAME IndexedDB (same deviceId, same local/syncEngine).
// Without a lock their cycles interleave and reserve the same batch seq, so
// two different batches get the same (deviceId, seq) and a snapshot's covers
// can claim a batch it does not contain. With a shared exclusive lock (what
// the web runtime gets from tabLock.js) and the in-lock re-read of the
// persisted state, that never happens and everything converges.
import { describe, it, expect, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { createStore, getSyncControl } from '../../src/lib/store/index.js';
import { createSyncEngine, SYNC_LOCK_NAME, ENGINE_STATE_PATH } from '../../src/sync/engine.js';
import { STORE_INTERNALS } from '../../src/lib/store/localStore.js';
import { createLeaseLock, createTabLock, LEASE_PREFIX } from '../../src/sync/tabLock.js';
import { createFakeDrive, seededRandom } from '../helpers/fakeDrive.js';
import { expectedState, SYNCED, T0 } from '../helpers/syncSim.js';
import { parseFileName } from '../../src/sync/layout.js';
import { compareHlc } from '../../src/sync/hlc.js';

const DAY = 24 * 60 * 60 * 1000;
const INTERVALS = { deviceFileMs: 0, compactThreshold: 3, compactCheckMs: 0, batchGraceMs: 0, tombstoneGraceMs: DAY, deviceExpiryMs: 365 * DAY };

/** A shared in-process exclusive lock: what navigator.locks gives every tab of one origin. */
function createMutex() {
  const tails = new Map();
  const fn = (name, body) => {
    fn.calls.push(name);
    const prev = tails.get(name) || Promise.resolve();
    const run = prev.then(() => body());
    tails.set(name, run.catch(() => {}));
    return run;
  };
  fn.calls = [];
  return fn;
}

function createWorld(seed) {
  const w = { rand: seededRandom(seed), ms: T0, batches: [], snapshots: [], pushed: [], tabs: [] };
  w.int = (n) => Math.floor(w.rand() * n);
  w.drive = createFakeDrive({ now: () => w.ms });
  w.drive.onCreate = (name, json) => {
    const p = parseFileName(name);
    if (p && p.type === 'batch') { w.batches.push({ name, deviceId: p.deviceId, seq: p.seq, ops: json.ops }); json.ops.forEach((op) => w.pushed.push(op)); }
    if (p && p.type === 'snapshot') w.snapshots.push(json);
  };
  // random yields inside every Drive call: macrotask or a few microtasks
  w.sleep = async () => {
    if (w.rand() < 0.4) await new Promise((r) => setTimeout(r, 0));
    else for (let i = w.int(4); i > 0; i--) await Promise.resolve();
  };
  return w;
}

async function openTab(w, factory, name, lock) {
  globalThis.indexedDB = factory;
  let hex = 0;
  const tag = Array.from(name, (ch) => ch.charCodeAt(0).toString(16)).join('') + 'f'; // unique per tab: opIds never collide
  const tab = { name };
  tab.store = await createStore({
    now: () => new Date(w.ms).toISOString(),
    nowMs: () => w.ms,
    randomHex: (n) => (tag + (++hex).toString(16)).padStart(n * 2, '0').slice(-n * 2),
    deviceName: name
  });
  tab.sync = getSyncControl(tab.store);
  tab.transport = w.drive.client({ rand: w.rand, sleep: w.sleep });
  tab.engine = createSyncEngine({
    store: tab.store, transport: tab.transport, now: () => w.ms, random: w.rand,
    setTimer: () => 0, clearTimer: () => {}, platform: 'test', intervals: INTERVALS, lock
  });
  w.tabs.push(tab);
  return tab;
}

async function write(w, tab) {
  w.ms += 1 + w.int(50); // every write gets its own millisecond: no equal clocks between the two tabs
  const coll = SYNCED[w.int(SYNCED.length)];
  const r = w.rand();
  const existing = (await tab.store.collection(coll).get()).docs.map((d) => d.id).sort();
  if (!existing.length || r < 0.45) await tab.store.collection(coll).doc(coll[0] + w.int(12)).set({ label: tab.name + '-' + w.int(1000) });
  else if (r < 0.85) await tab.store.collection(coll).doc(existing[w.int(existing.length)]).update({ label: tab.name + '-u' + w.int(1000) });
  else await tab.store.collection(coll).doc(existing[w.int(existing.length)]).remove();
}

async function state(tab) {
  const out = { settings: null };
  for (const c of SYNCED) {
    out[c] = {};
    (await tab.store.collection(c).get()).docs.forEach((d) => { out[c][d.id] = d.data(); });
  }
  return out;
}

function duplicateSeqs(w) {
  const seen = new Map();
  const dups = [];
  w.batches.forEach((b) => {
    const k = b.deviceId + '#' + b.seq;
    if (seen.has(k)) dups.push(k);
    seen.set(k, true);
  });
  return dups;
}

/** Every snapshot contains (a version at least as new as) every op of every batch its covers claims. */
function checkCovers(w) {
  const bad = [];
  w.snapshots.forEach((snap) => {
    const best = new Map();
    snap.ops.forEach((op) => { const k = op.collection + '|' + op.id; if (compareHlc(op.hlc, best.get(k)) > 0) best.set(k, op.hlc); });
    w.batches.forEach((b) => {
      if (b.seq > (snap.covers[b.deviceId] || 0)) return;
      b.ops.forEach((op) => {
        const have = best.get(op.collection + '|' + op.id);
        if (!have || compareHlc(have, op.hlc) < 0) bad.push('snapshot-' + snap.n + ' claims ' + b.name + ' but lacks ' + op.collection + '/' + op.id);
      });
    });
  });
  return bad;
}

/**
 * Two tabs (A1, A2: one IndexedDB) and another device B. Rounds of local
 * writes, then the two tabs' cycles run CONCURRENTLY (as two tabs' timers do).
 */
async function runTabs(seed, { lock, rounds = 12 }) {
  const w = createWorld(seed);
  const shared = new IDBFactory();
  const a1 = await openTab(w, shared, 'A1', lock);
  await a1.store.collection('clients').doc('c0').set({ label: 'before sync' });
  await a1.engine.connect({ mode: 'merge' });
  const a2 = await openTab(w, shared, 'A2', lock); // the second tab opens later: same device identity
  const b = await openTab(w, new IDBFactory(), 'B'); // another device, no shared lock needed
  await b.engine.connect({ mode: 'merge' });
  expect((await a2.sync.getDevice()).deviceId).toBe((await a1.sync.getDevice()).deviceId);

  for (let round = 0; round < rounds; round++) {
    for (let i = w.int(3) + 1; i > 0; i--) await write(w, a1);
    for (let i = w.int(3) + 1; i > 0; i--) await write(w, a2);
    if (w.rand() < 0.5) await write(w, b);
    w.ms += 1000;
    const jobs = [a1.engine.syncNow(), a2.engine.syncNow(), b.engine.syncNow()];
    if (w.rand() < 0.3) jobs.push(a1.engine.compactNow(), a2.engine.compactNow());
    await Promise.all(jobs);
  }
  return { w, a1, a2, b };
}

async function settle(w, devs) {
  for (let i = 0; i < 6; i++) {
    w.ms += 1000;
    for (const d of devs) await d.engine.syncNow();
  }
}

describe('two tabs over one store: the batch seq race', () => {
  it('WITHOUT a lock (the default) two tabs reserve the same seq: the old race is reproducible', async () => {
    let dups = [];
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const { w } = await runTabs(seed, { lock: undefined });
      dups = dups.concat(duplicateSeqs(w));
      if (dups.length) break;
    }
    expect(dups.length).toBeGreaterThan(0);
  }, 60000);

  for (const seed of [1, 2, 3, 4, 5, 6, 77, 1234]) {
    it('seed ' + seed + ': WITH a shared lock no two batches share (deviceId, seq), covers are true, and everything converges', async () => {
      const lock = createMutex();
      const { w, a1, a2, b } = await runTabs(seed, { lock });
      expect(lock.calls.length).toBeGreaterThan(0);
      expect(lock.calls.every((n) => n === SYNC_LOCK_NAME)).toBe(true);
      await settle(w, [a1, a2, b, a1, a2]);
      expect(duplicateSeqs(w)).toEqual([]);
      expect(checkCovers(w)).toEqual([]);
      expect(w.snapshots.length).toBeGreaterThan(0);
      // nothing left to push, and every tab and device holds LWW over every pushed op
      for (const t of [a1, a2, b]) expect(t.sync.outboxSize(), t.name + ' outbox').toBe(0);
      const want = expectedState(w.pushed);
      want.settings = null;
      expect(await state(b)).toEqual(want);
      expect(await state(a1)).toEqual(want);
      expect(await state(a2)).toEqual(want);
      // every local write of both tabs reached Drive (the pushed ops include each tab's last version)
      const persisted = await a1.sync.readPersisted(ENGINE_STATE_PATH);
      expect(persisted.writer).toBeTruthy();
    }, 60000);
  }
});

describe('in-lock re-read of the persisted state', () => {
  it('a second engine over a stale copy of the store takes nextSeq, token and cursors from disk and reloads the data', async () => {
    const w = createWorld(9);
    const shared = new IDBFactory();
    const lock = createMutex();
    const a1 = await openTab(w, shared, 'A1', lock);
    await a1.engine.connect({ mode: 'merge' });
    const a2 = await openTab(w, shared, 'A2', lock);
    const b = await openTab(w, new IDBFactory(), 'B');
    await b.engine.connect({ mode: 'merge' });
    await a2.engine.syncNow(); // a2's in-memory state is now loaded
    await b.store.collection('clients').doc('from-b').set({ label: 'B' });
    await b.engine.syncNow();
    await a1.store.collection('clients').doc('from-a1').set({ label: 'A1' });
    await a1.engine.syncNow(); // pulls from-b, pushes from-a1 (seq advances)
    const s1 = await a1.engine.debugState();
    expect((await state(a2)).clients['from-b']).toBeUndefined(); // stale copy
    const seen = [];
    a2.store.collection('clients').onSnapshot((snap) => seen.push(snap.docs.length));
    await a2.store.collection('clients').doc('from-a2').set({ label: 'A2' });
    await a2.engine.syncNow();
    const s2 = await a2.engine.debugState();
    expect(s2.nextSeq).toBe(s1.nextSeq + 1); // continued from a1's reservation
    expect(Object.keys(s2.read)).toEqual(expect.arrayContaining(Object.keys(s1.read)));
    const st2 = await state(a2);
    expect(st2.clients['from-b']).toBeDefined(); // reloaded from disk, listeners notified
    expect(st2.clients['from-a1']).toBeDefined();
    expect(seen.length).toBeGreaterThan(1);
    expect(duplicateSeqs(w)).toEqual([]);
    await b.engine.syncNow();
    expect((await state(b)).clients['from-a2']).toBeDefined();
    expect((await state(b)).clients['from-a1']).toBeDefined();
  });

  it('an outbox op another tab overwrote on disk (same outbox id) is kept and still pushed', async () => {
    const w = createWorld(11);
    const shared = new IDBFactory();
    const lock = createMutex();
    const a1 = await openTab(w, shared, 'A1', lock);
    await a1.engine.connect({ mode: 'merge' });
    const a2 = await openTab(w, shared, 'A2', lock);
    const b = await openTab(w, new IDBFactory(), 'B');
    await b.engine.connect({ mode: 'merge' });
    // both tabs write their first outbox entry under the same id: a2's overwrites a1's on disk
    w.ms += 10;
    await a1.store.collection('clients').doc('x').set({ label: 'X' });
    w.ms += 10;
    await a2.store.collection('clients').doc('y').set({ label: 'Y' });
    await a2.engine.syncNow(); // pushes y (a2's copy), acks it on disk
    await a1.engine.syncNow(); // reloads: x's op is gone from disk, but x is current -> kept and pushed
    await a2.engine.syncNow();
    await b.engine.syncNow();
    const sb = await state(b);
    expect(sb.clients.x && sb.clients.x.label).toBe('X');
    expect(sb.clients.y && sb.clients.y.label).toBe('Y');
    expect(a1.sync.outboxSize()).toBe(0);
  });

  it('reloadAll keeps writes committed while it reads IndexedDB', async () => {
    globalThis.indexedDB = new IDBFactory();
    const store = await createStore({});
    const ix = store[STORE_INTERNALS] || null;
    expect(ix).toBe(null); // the sync wrapper hides the seam; go through the control
    const control = getSyncControl(store);
    const p = control.reloadFromDisk();
    await store.collection('entries').doc('during').set({ n: 1 });
    await p;
    expect((await store.doc('entries/during').get()).exists).toBe(true);
    expect(await control.readPersisted('entries/during')).toMatchObject({ n: 1 });
    expect(await control.readPersisted('entries/none')).toBe(null);
  });

  it('the default lock runs cycles directly; a given lock wraps every cycle and compactNow', async () => {
    const w = createWorld(5);
    const calls = [];
    const lock = vi.fn((name, fn) => { calls.push(name); return Promise.resolve().then(fn); });
    const a = await openTab(w, new IDBFactory(), 'A', lock);
    await a.engine.connect({ mode: 'merge' });
    await a.engine.syncNow();
    await a.engine.forcePull();
    await a.engine.compactNow();
    expect(calls).toEqual([SYNC_LOCK_NAME, SYNC_LOCK_NAME, SYNC_LOCK_NAME, SYNC_LOCK_NAME]);
  });
});

describe('tabLock.js', () => {
  function fakeStorage() {
    const m = new Map();
    return {
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => { m.set(k, String(v)); },
      removeItem: (k) => { m.delete(k); },
      map: m
    };
  }

  it('uses navigator.locks when available (exclusive mode, the given name)', async () => {
    const request = vi.fn((name, opts, cb) => Promise.resolve().then(cb));
    const t = createTabLock({ win: { navigator: { locks: { request } } } });
    expect(t.kind).toBe('web-locks');
    expect(await t.lock('billable-sync', () => 42)).toBe(42);
    expect(request).toHaveBeenCalledWith('billable-sync', { mode: 'exclusive' }, expect.any(Function));
  });

  it('falls back to a localStorage lease, and to no lock when storage is unusable', async () => {
    const storage = fakeStorage();
    expect(createTabLock({ win: { navigator: {}, localStorage: storage } }).kind).toBe('lease');
    const log = vi.fn();
    const blocked = { navigator: {}, get localStorage() { throw new Error('denied'); } };
    const none = createTabLock({ win: blocked, log });
    expect(none.kind).toBe('none');
    expect(await none.lock('x', () => 'ran')).toBe('ran');
    expect(log).toHaveBeenCalled();
  });

  it('lease: two tabs never overlap; the lease is released after each run', async () => {
    const storage = fakeStorage();
    let clock = 1000;
    const t1 = createLeaseLock({ storage, now: () => clock, tabId: 't1', pollMs: 1 });
    const t2 = createLeaseLock({ storage, now: () => clock, tabId: 't2', pollMs: 1 });
    let inside = 0;
    let maxInside = 0;
    const body = async () => {
      inside += 1;
      maxInside = Math.max(maxInside, inside);
      await new Promise((r) => setTimeout(r, 2));
      inside -= 1;
    };
    await Promise.all([t1.lock('s', body), t2.lock('s', body), t1.lock('s', body), t2.lock('s', body)]);
    expect(maxInside).toBe(1);
    expect(storage.map.has(LEASE_PREFIX + 's')).toBe(false);
  });

  it('lease: an expired lease of a dead tab is taken over; a live one is waited for', async () => {
    const storage = fakeStorage();
    let clock = 1000;
    storage.setItem(LEASE_PREFIX + 's', JSON.stringify({ tab: 'dead', until: 5000 }));
    const t = createLeaseLock({ storage, now: () => clock, tabId: 'me', pollMs: 1, leaseMs: 30000 });
    let ran = false;
    const p = t.lock('s', () => { ran = true; });
    await new Promise((r) => setTimeout(r, 10));
    expect(ran).toBe(false); // still held by 'dead'
    clock = 5001; // expired
    await p;
    expect(ran).toBe(true);
    expect(storage.getItem(LEASE_PREFIX + 's')).toBe(null);
  });

  it('lease: a rejecting body releases the lease and does not block the next call', async () => {
    const storage = fakeStorage();
    const t = createLeaseLock({ storage, tabId: 'me', pollMs: 1 });
    await expect(t.lock('s', () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(storage.getItem(LEASE_PREFIX + 's')).toBe(null);
    expect(await t.lock('s', () => 'ok')).toBe('ok');
  });
});
