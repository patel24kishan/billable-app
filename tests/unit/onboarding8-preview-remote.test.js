// Phase 8 feature 4: engine.previewRemote(). The counts are compared with what a
// real "Replace" puts on another empty device; the preview itself changes nothing.
import { describe, it, expect, vi } from 'vitest';
import { createSim, addDevice, syncedState, quiesce } from '../helpers/syncSim.js';
import { encodeHlc } from '../../src/sync/hlc.js';
import { snapshotName } from '../../src/sync/layout.js';

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const READS = ['getStartPageToken', 'listFiles', 'readFile'];

/** Every record persisted in a device's IndexedDB. */
function rawDb(dev) {
  return new Promise((resolve, reject) => {
    dev.factory.databases().then(([info]) => {
      const req = dev.factory.open(info.name);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const out = {};
        const names = Array.from(db.objectStoreNames);
        const tx = db.transaction(names);
        names.forEach((n) => { const r = tx.objectStore(n).getAll(); r.onsuccess = () => { out[n] = r.result; }; });
        tx.oncomplete = () => { db.close(); resolve(out); };
      };
    });
  });
}
const driveFiles = (sim) => JSON.stringify(Array.from(sim.drive.files.values()));

/** The preview of a new empty device, checked against an actual replace on that device. */
async function previewAndReplace(sim) {
  const dev = await addDevice(sim, 'New');
  const files = driveFiles(sim);
  const db = await rawDb(dev);
  const p = await dev.engine.previewRemote();
  expect(driveFiles(sim)).toBe(files);
  expect(await rawDb(dev)).toEqual(db);
  expect(dev.transport.calls.filter((c) => !READS.includes(c))).toEqual([]);

  expect((await dev.engine.connect({ mode: 'replace' })).state).toBe('idle');
  const s = await syncedState(dev);
  const n = (c) => Object.keys(s[c]).length;
  expect(p.counts).toEqual({ clients: n('clients'), entries: n('entries'), invoices: n('invoices') });
  expect(p.empty).toBe(n('clients') + n('entries') + n('invoices') + n('expenses') === 0 && !s.settings);
  sim.devices.pop();
  return p;
}

async function twoDevices(seed, opts) {
  const sim = createSim(seed, opts);
  const a = await addDevice(sim, 'Office desktop');
  const b = await addDevice(sim, 'Chrome');
  for (const d of [a, b]) await d.engine.connect({ mode: 'merge' });
  return { sim, a, b };
}
const set = (d, path, data) => d.store.doc(path).set(data);
const del = (d, path) => d.store.doc(path).delete();
const op = (o) => Object.assign({ v: 1, opId: 'x', deviceId: 'dev', kind: 'put', data: {} }, o);
const raw = (sim, name, json) => sim.drive.client().createFile(name, json);
const batch = (sim, dev, seq, ops) => raw(sim, 'ops-' + dev + '-' + seq + '.json', { v: 1, deviceId: dev, seq, ops });

describe('counts equal an actual Replace', () => {
  it('empty Drive, and what counts as "no Billable data"', async () => {
    const sim = createSim(1);
    expect(await previewAndReplace(sim)).toEqual({ counts: { clients: 0, entries: 0, invoices: 0 }, empty: true, devices: [] });

    const a = await addDevice(sim, 'A');
    await a.engine.connect({ mode: 'merge' }); // only a device file
    expect((await previewAndReplace(sim)).empty).toBe(true);
    await set(a, 'clients/c', { name: 'x' });
    await del(a, 'clients/c');
    await a.engine.syncNow(); // only a delete
    expect((await previewAndReplace(sim)).empty).toBe(true);
    await set(a, 'settings/main', { businessName: 'Me' });
    await a.engine.syncNow();
    expect(await previewAndReplace(sim)).toMatchObject({ empty: false, counts: { clients: 0, entries: 0, invoices: 0 } });
  });

  it('expenses alone are data', async () => {
    const { sim, a } = await twoDevices(2);
    await set(a, 'expenses/e', { amount: 1 });
    await a.engine.syncNow();
    expect(await previewAndReplace(sim)).toMatchObject({ empty: false, counts: { clients: 0 } });
  });

  it('compaction, newer batches, deletes, re-creates and concurrent edits', async () => {
    const { sim, a, b } = await twoDevices(3);
    for (let i = 0; i < 5; i++) await set(a, 'clients/c' + i, { name: 'c' + i });
    await set(a, 'entries/e1', { hours: 1 });
    await set(b, 'invoices/i1', { number: 1 });
    await quiesce(sim);
    sim.ms += 1000;
    await del(a, 'clients/c0');
    await a.engine.syncNow();
    await a.engine.compactNow();
    expect(await previewAndReplace(sim)).toMatchObject({ counts: { clients: 4, entries: 1, invoices: 1 } });

    // concurrent: a deletes c1 before b edits it; b deletes c2 after a's edit; c0 comes back
    sim.ms += 1000;
    await del(a, 'clients/c1');
    await set(a, 'clients/c2', { name: 'edited' });
    await set(a, 'clients/c0', { name: 'back' });
    sim.ms += 1000;
    await set(b, 'clients/c1', { name: 'kept' });
    await del(b, 'clients/c2');
    await a.engine.syncNow();
    await b.engine.syncNow();
    expect((await previewAndReplace(sim)).counts.clients).toBe(4);

    sim.ms += 30 * DAY; // covered batches are deleted, only the snapshot has their ops
    await a.engine.syncNow();
    await a.engine.compactNow();
    expect(sim.drive.list('ops-')).toHaveLength(0);
    expect((await previewAndReplace(sim)).counts.clients).toBe(4);
  });

  it('equal clocks: the op applied first stays', async () => {
    const sim = createSim(4);
    const hlc = encodeHlc(sim.ms, 0, 'dev');
    const put = (id) => op({ collection: 'clients', id, hlc });
    const gone = (id) => op({ collection: 'clients', id, hlc, kind: 'delete', data: undefined });
    await raw(sim, snapshotName(1), { v: 1, n: 1, covers: { dev: 1 }, ops: [put('s'), gone('t')] });
    await batch(sim, 'dev', 2, [gone('s'), put('t'), put('u'), gone('v')]);
    await batch(sim, 'dev', 3, [gone('u'), put('v')]);
    expect((await previewAndReplace(sim)).counts.clients).toBe(2); // s, u
  });

  it('ignores ops of local paths, malformed ops, malformed batches and covered batches', async () => {
    const sim = createSim(5);
    const hlc = encodeHlc(sim.ms, 0, 'dev');
    await raw(sim, snapshotName(1), { v: 1, n: 1, covers: { dev: 1 }, ops: [] });
    await batch(sim, 'dev', 1, [op({ collection: 'clients', id: 'covered', hlc })]);
    await batch(sim, 'dev', 2, [
      op({ collection: 'clients', id: 'ok', hlc }), op({ collection: 'local', id: 'device', hlc }), op({ collection: 'settings', id: 'other', hlc }),
      op({ collection: 'clients', id: 'a/b', hlc }), op({ collection: 'clients', id: 'noclock', hlc: 'x' }),
      op({ collection: 'clients', id: 'nodata', hlc, data: null }), op({ collection: 'clients', id: 'v2', hlc, v: 2 }), null, 'junk'
    ]);
    await raw(sim, 'ops-dev-3.json', { v: 1, ops: 'no' });
    await raw(sim, 'ops-dev-4.json', null);
    expect((await previewAndReplace(sim)).counts).toEqual({ clients: 1, entries: 0, invoices: 0 });
  });

  it.each([11, 12, 13])('random history, seed %i', async (seed) => {
    const { sim, a, b } = await twoDevices(seed);
    const c = await addDevice(sim, 'C', { skew: 5000 });
    await c.engine.connect({ mode: 'merge' });
    for (let step = 1; step <= 90; step++) {
      sim.ms += sim.int(3000);
      const d = sim.pick([a, b, c]);
      const path = sim.pick(['clients', 'entries', 'expenses', 'invoices']) + '/' + sim.int(8);
      if (sim.rand() < 0.4) await del(d, path); else await set(d, path, { n: step });
      if (sim.rand() < 0.3) await d.engine.syncNow();
      if (sim.rand() < 0.04) { sim.ms += 8 * DAY; await d.engine.compactNow(); }
      if (step % 30 === 0) await previewAndReplace(sim);
    }
  });
});

describe('devices', () => {
  it('newest first, unreadable ones skipped, one row per device', async () => {
    const sim = createSim(20);
    const at = (ms) => new Date(sim.ms - ms).toISOString();
    const file = (id, body) => raw(sim, 'device-' + id + '.json', body);
    await file('old', { name: 'Old', platform: 'web', updated: at(3 * DAY) });
    await file('new', { name: 'New', platform: 'desktop', updated: at(2 * MIN) });
    await file('new', { name: 'Older copy', platform: 'desktop', updated: at(DAY) });
    await file('odd', { name: 5, updated: 'never' });
    await file('nul', null);
    const bad = await file('bad', {});
    const gone = await file('gone', {});
    const dev = await addDevice(sim, 'N');
    const read = dev.transport.readFile;
    dev.transport.readFile = async (id) => {
      if (id === bad.id) throw Object.assign(new Error('not JSON'), { code: 'bad_content' });
      if (id === gone.id) throw Object.assign(new Error('gone'), { code: 'not_found' });
      return read(id);
    };
    expect((await dev.engine.previewRemote()).devices).toEqual([
      { name: 'New', platform: 'desktop', lastSeen: sim.ms - 2 * MIN },
      { name: 'Old', platform: 'web', lastSeen: sim.ms - 3 * DAY },
      { name: '', platform: '', lastSeen: null }
    ]);
  });

  it('leaves this device out', async () => {
    const { a } = await twoDevices(21);
    expect((await a.engine.previewRemote()).devices.map((d) => d.name)).toEqual(['Chrome']);
  });
});

describe('read-only, serialised, and the engine works afterwards', () => {
  it('on a connected device: no write, no status change, no change of the bookkeeping', async () => {
    const { sim, a, b } = await twoDevices(30);
    await set(b, 'clients/c', { name: 'x' });
    await b.engine.syncNow();
    await set(a, 'clients/mine', { name: 'not pushed' });
    const before = { files: driveFiles(sim), db: await rawDb(a), st: await a.engine.debugState(), status: a.engine.status() };
    const emitted = vi.fn();
    a.engine.onStatus(emitted);
    a.transport.calls.length = 0;
    expect((await a.engine.previewRemote()).counts.clients).toBe(1);
    expect(emitted).not.toHaveBeenCalled();
    expect({ files: driveFiles(sim), db: await rawDb(a), st: await a.engine.debugState(), status: a.engine.status() }).toEqual(before);
    expect(a.transport.calls.filter((c) => !READS.includes(c))).toEqual([]);
    expect((await a.engine.syncNow()).state).toBe('idle');
    expect(Object.keys((await syncedState(a)).clients).sort()).toEqual(['c', 'mine']);
  });

  it.each(['offline', 'auth'])('%s: rejects with the code, status untouched, the next calls work', async (code) => {
    const { sim, b } = await twoDevices(31);
    await set(b, 'clients/c', { name: 'x' });
    await b.engine.syncNow();
    const dev = await addDevice(sim, 'N');
    dev.transport.failNext(Object.assign(new Error('no'), { code }));
    await expect(dev.engine.previewRemote()).rejects.toMatchObject({ code });
    expect(dev.engine.status()).toMatchObject({ state: 'idle', enabled: false, lastError: null });
    expect((await dev.engine.previewRemote()).counts.clients).toBe(1);
    expect(dev.engine.hasDownloaded()).toBe(false);
    await dev.engine.connect({ mode: 'replace' });
    expect(dev.engine.hasDownloaded()).toBe(true);
  });

  it('waits for the running cycle and holds the next one', async () => {
    const { a } = await twoDevices(32);
    const order = [];
    await Promise.all([
      a.engine.syncNow().then(() => order.push('sync')),
      a.engine.previewRemote().then(() => order.push('preview')),
      a.engine.compactNow().then(() => order.push('compact'))
    ]);
    expect(order).toEqual(['sync', 'preview', 'compact']);
  });

  it('a batch compacted away while reading: starts over with the new snapshot', async () => {
    const { sim, a } = await twoDevices(33);
    await set(a, 'clients/c1', { name: 'x' });
    await a.engine.syncNow();
    await set(a, 'clients/c2', { name: 'y' });
    await a.engine.syncNow();
    const dev = await addDevice(sim, 'N');
    const read = dev.transport.readFile;
    let compacted = false;
    dev.transport.readFile = async (id) => {
      if (!compacted) {
        compacted = true;
        sim.ms += 8 * DAY;
        await a.engine.compactNow();
        expect(sim.drive.list('ops-')).toHaveLength(0);
      }
      return read(id);
    };
    expect((await dev.engine.previewRemote()).counts.clients).toBe(2);
    expect(dev.transport.calls.filter((c) => c === 'getStartPageToken')).toHaveLength(2);
  });
});
