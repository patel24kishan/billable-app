// Phase 7 step 2: the sync-ready store wrapper (change capture, outbox,
// tombstones, applyRemote, bootstrap) on fake-indexeddb.
import { describe, it, expect, beforeEach } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { createStore, getSyncControl } from '../../src/lib/store/index.js';
import { recordInvoice } from '../../src/services/invoices.js';
import { SCHEMA_VERSION, SYNC_COLLECTIONS } from '../../src/lib/schema.js';
import { compareHlc, encodeHlc, parseHlc } from '../../src/sync/hlc.js';

const ISO = '2026-11-19T12:00:00.000Z';
const W0 = 1763550000000;
let ms;
let hexN;
// Deterministic ids: device "d000000000000001"..., ops "op...".
function opts(extra = {}) {
  return {
    now: () => ISO,
    nowMs: () => ms,
    randomHex: (n) => (hexN++).toString(16).padStart(n * 2, '0'),
    ...extra
  };
}
const docData = async (ref) => { const s = await ref.get(); return s.exists ? s.data() : undefined; };
const rawCollection = async (store, c) => (await store.collection(c).get()).docs.map((d) => ({ id: d.id, ...d.data() }));

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  ms = W0;
  hexN = 1;
});

async function enabledStore(o) {
  const store = await createStore(opts(o));
  const sync = getSyncControl(store);
  await sync.enableSync();
  return { store, sync };
}

function remotePut(collection, id, hlc, data, deviceId = 'remote00000000ab') {
  return { v: 1, opId: 'r-' + hlc, deviceId, hlc, collection, id, kind: 'put', data: { ...data, _hlc: hlc, schemaVersion: SCHEMA_VERSION } };
}
function remoteDel(collection, id, hlc, deviceId = 'remote00000000ab') {
  return { v: 1, opId: 'rd-' + hlc, deviceId, hlc, collection, id, kind: 'delete' };
}

describe('sync disabled (default)', () => {
  it('stores exactly what the plain store stores: no _hlc, no schemaVersion, no outbox, no device', async () => {
    const store = await createStore(opts());
    const sync = getSyncControl(store);
    expect(sync.isSyncEnabled()).toBe(false);
    expect(Object.keys(store).sort()).toEqual(['collection', 'doc']);
    const ref = await store.collection('clients').add({ name: 'A' });
    await store.collection('clients').doc(ref.id).update({ name: 'B' });
    await store.doc('settings/main').set({ rate: 5 });
    const e = await store.collection('entries').add({ seconds: 1 });
    await store.collection('entries').doc(e.id).remove();
    expect(await docData(store.collection('clients').doc(ref.id))).toEqual({ name: 'B', createdAt: ISO, updatedAt: ISO });
    expect(await docData(store.doc('settings/main'))).toEqual({ rate: 5, updatedAt: ISO });
    expect(sync.outboxSize()).toBe(0);
    expect(sync.drainOutbox()).toEqual([]);
    expect(sync.listTombstones()).toEqual([]);
    expect(await rawCollection(store, 'local')).toEqual([]);
    expect(await rawCollection(store, SYNC_COLLECTIONS.outbox)).toEqual([]);
  });

  it('getSyncControl returns null for anything that is not a wrapped store', () => {
    expect(getSyncControl({})).toBe(null);
    expect(getSyncControl(null)).toBe(null);
  });
});

describe('device identity and the sync flag', () => {
  it('enableSync creates a persistent device and flag; a reopen keeps both', async () => {
    const { store, sync } = await enabledStore({ deviceName: 'Laptop' });
    const dev = await sync.getDevice();
    expect(dev).toEqual({ deviceId: '0000000000000001', name: 'Laptop', createdAt: ISO });
    expect(await docData(store.doc('local/device'))).toEqual(dev);

    const s2 = await createStore(opts());
    const sync2 = getSyncControl(s2);
    expect(sync2.isSyncEnabled()).toBe(true);
    expect((await sync2.getDevice()).deviceId).toBe('0000000000000001');
    await sync2.setDeviceName('  Desk ');
    expect((await sync2.getDevice()).name).toBe('Desk');
    await sync2.disableSync();
    const s3 = await createStore(opts());
    expect(getSyncControl(s3).isSyncEnabled()).toBe(false);
  });
});

describe('change capture (sync enabled)', () => {
  it('add/set/update/remove each stamp _hlc + schemaVersion and append ops in hlc order', async () => {
    const { store, sync } = await enabledStore();
    const ref = await store.collection('clients').add({ name: 'A' });
    await store.collection('clients').doc(ref.id).update({ email: 'a@x' });
    await store.doc('settings/main').set({ rate: 70 });
    await store.collection('clients').doc(ref.id).remove();

    const ops = sync.drainOutbox();
    expect(ops.map((o) => [o.collection, o.id, o.kind])).toEqual([
      ['clients', ref.id, 'put'], ['clients', ref.id, 'put'], ['settings', 'main', 'put'], ['clients', ref.id, 'delete']
    ]);
    for (let i = 1; i < ops.length; i++) expect(compareHlc(ops[i].hlc, ops[i - 1].hlc)).toBe(1);
    ops.forEach((o) => {
      expect(o.v).toBe(1);
      expect(o.deviceId).toBe('0000000000000001');
      expect(parseHlc(o.hlc).deviceId).toBe('0000000000000001');
      expect(o.opId).toMatch(/^[0-9a-f]{16}$/);
    });
    expect(new Set(ops.map((o) => o.opId)).size).toBe(4);
    expect(ops[0].data).toEqual({ name: 'A', createdAt: ISO, updatedAt: ISO, _hlc: ops[0].hlc, schemaVersion: SCHEMA_VERSION });
    expect(ops[1].data).toEqual({ name: 'A', email: 'a@x', createdAt: ISO, updatedAt: ISO, _hlc: ops[1].hlc, schemaVersion: SCHEMA_VERSION });
    expect(ops[2].data).toEqual({ rate: 70, updatedAt: ISO, _hlc: ops[2].hlc, schemaVersion: SCHEMA_VERSION });
    expect('data' in ops[3]).toBe(false);
    expect(await docData(store.doc('settings/main'))).toEqual(ops[2].data);
    expect((await store.collection('clients').doc(ref.id).get()).exists).toBe(false);
    expect(sync.listTombstones()).toEqual([{ collection: 'clients', id: ref.id, hlc: ops[3].hlc }]);
  });

  it('recordInvoice produces one op per write, all for synced docs', async () => {
    const { store, sync } = await enabledStore();
    await store.doc('settings/main').set({ nextInvoiceNumber: 3 });
    const e1 = await store.collection('entries').add({ seconds: 60, invoiced: false });
    await sync.ackOutbox(sync.drainOutbox().map((o) => o.opId));
    await recordInvoice(store, { invoiceDoc: { number: 3 }, entryIds: [e1.id], expenseIds: [], clientId: 'c', clientName: 'C' });
    const ops = sync.drainOutbox();
    expect(ops.map((o) => o.collection)).toEqual(['invoices', 'entries', 'settings']);
    expect(ops[2].data.nextInvoiceNumber).toBe(4);
  });

  it('the timer and local docs are never captured', async () => {
    const { store, sync } = await enabledStore();
    await store.doc('state/timer').set({ status: 'running' });
    await store.doc('local/whatever').set({ x: 1 });
    expect(sync.outboxSize()).toBe(0);
    expect(await docData(store.doc('state/timer'))).toEqual({ status: 'running', updatedAt: ISO });
  });

  it('a local write always beats the clock it overwrote, even from a device ahead in time', async () => {
    const { store, sync } = await enabledStore();
    const ahead = encodeHlc(W0 + 3600000, 5, 'remote00000000ab');
    await sync.applyRemote(remotePut('clients', 'c1', ahead, { name: 'Remote' }));
    await store.collection('clients').doc('c1').update({ name: 'Local' });
    const [op] = sync.drainOutbox();
    expect(compareHlc(op.hlc, ahead)).toBe(1);
    expect((await docData(store.collection('clients').doc('c1')))._hlc).toBe(op.hlc);
  });

  it('a local put on a tombstoned id clears the tombstone', async () => {
    const { store, sync } = await enabledStore();
    await store.collection('clients').doc('c1').set({ name: 'A' });
    await store.collection('clients').doc('c1').remove();
    expect(sync.listTombstones()).toHaveLength(1);
    await store.collection('clients').doc('c1').set({ name: 'B' });
    expect(sync.listTombstones()).toEqual([]);
  });
});

describe('outbox persistence and ack', () => {
  it('survives a store reopen, keeps order, continues the sequence', async () => {
    const { store, sync } = await enabledStore();
    const a = await store.collection('clients').add({ name: 'A' });
    const b = await store.collection('entries').add({ seconds: 1 });
    const before = sync.drainOutbox();

    const s2 = await createStore(opts());
    const sync2 = getSyncControl(s2);
    expect(sync2.drainOutbox()).toEqual(before);
    await s2.collection('expenses').add({ amount: 3 });
    const after = sync2.drainOutbox();
    expect(after.map((o) => o.id)).toEqual([a.id, b.id, after[2].id]);
    expect(after[2].collection).toBe('expenses');
    expect(compareHlc(after[2].hlc, before[1].hlc)).toBe(1);
  });

  it('drainOutbox(n) peeks; ackOutbox removes only the given ops (persisted)', async () => {
    const { store, sync } = await enabledStore();
    for (const n of ['A', 'B', 'C']) await store.collection('clients').add({ name: n });
    const first2 = sync.drainOutbox(2);
    expect(first2.map((o) => o.data.name)).toEqual(['A', 'B']);
    expect(sync.outboxSize()).toBe(3);
    expect(await sync.ackOutbox(first2.map((o) => o.opId).concat(['nope']))).toBe(2);
    expect(sync.drainOutbox().map((o) => o.data.name)).toEqual(['C']);
    expect(await sync.ackOutbox([])).toBe(0);
    const s2 = await createStore(opts());
    expect(getSyncControl(s2).drainOutbox().map((o) => o.data.name)).toEqual(['C']);
  });

  it('a drained op is a copy: mutating it changes nothing', async () => {
    const { store, sync } = await enabledStore();
    await store.collection('clients').add({ name: 'A' });
    sync.drainOutbox()[0].data.name = 'Z';
    expect(sync.drainOutbox()[0].data.name).toBe('A');
  });

  it('outbox entries live in a local-only collection and are not synced paths', async () => {
    const { store } = await enabledStore();
    await store.collection('clients').add({ name: 'A' });
    const rows = await rawCollection(store, SYNC_COLLECTIONS.outbox);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('000000000001');
  });
});

describe('applyRemote', () => {
  it('applies a newer put, notifies listeners, and writes no outbox entry', async () => {
    const { store, sync } = await enabledStore();
    const seen = [];
    store.collection('clients').onSnapshot((snap) => seen.push(snap.docs.map((d) => d.data().name)));
    const h = encodeHlc(W0 + 10, 0, 'remote00000000ab');
    expect(await sync.applyRemote(remotePut('clients', 'c1', h, { name: 'R', createdAt: ISO, updatedAt: ISO }))).toBe(true);
    expect(seen.at(-1)).toEqual(['R']);
    expect(await docData(store.collection('clients').doc('c1'))).toEqual({ name: 'R', createdAt: ISO, updatedAt: ISO, _hlc: h, schemaVersion: SCHEMA_VERSION });
    expect(sync.outboxSize()).toBe(0);
  });

  it('is idempotent: the same op twice changes nothing the second time', async () => {
    const { store, sync } = await enabledStore();
    const op = remotePut('clients', 'c1', encodeHlc(W0 + 10, 0, 'remote00000000ab'), { name: 'R' });
    const seen = [];
    store.collection('clients').onSnapshot(() => seen.push(1));
    expect(await sync.applyRemote(op)).toBe(true);
    const n = seen.length;
    const snapshot = await docData(store.collection('clients').doc('c1'));
    expect(await sync.applyRemote(op)).toBe(false);
    expect(seen.length).toBe(n);
    expect(await docData(store.collection('clients').doc('c1'))).toEqual(snapshot);
    const del = remoteDel('clients', 'c1', encodeHlc(W0 + 20, 0, 'remote00000000ab'));
    expect(await sync.applyRemote(del)).toBe(true);
    expect(await sync.applyRemote(del)).toBe(false);
    expect(sync.listTombstones()).toHaveLength(1);
  });

  it('LWW: a newer remote put beats the local doc; an older one loses', async () => {
    const { store, sync } = await enabledStore();
    ms = W0 + 1000;
    await store.collection('clients').doc('c1').set({ name: 'Local' });
    const localHlc = (await docData(store.collection('clients').doc('c1')))._hlc;
    const older = encodeHlc(W0 + 500, 0, 'remote00000000ab');
    expect(await sync.applyRemote(remotePut('clients', 'c1', older, { name: 'Old' }))).toBe(false);
    expect((await docData(store.collection('clients').doc('c1'))).name).toBe('Local');
    const newer = encodeHlc(W0 + 2000, 0, 'remote00000000ab');
    expect(compareHlc(newer, localHlc)).toBe(1);
    expect(await sync.applyRemote(remotePut('clients', 'c1', newer, { name: 'New' }))).toBe(true);
    expect((await docData(store.collection('clients').doc('c1'))).name).toBe('New');
  });

  it('LWW: a later local write beats the applied remote one (other direction)', async () => {
    const { store, sync } = await enabledStore();
    await sync.applyRemote(remotePut('clients', 'c1', encodeHlc(W0 + 50, 0, 'remote00000000ab'), { name: 'R' }));
    await store.collection('clients').doc('c1').update({ name: 'L' });
    const [op] = sync.drainOutbox();
    // A second device applying our op: it wins over the remote clock.
    globalThis.indexedDB = new IDBFactory();
    hexN = 100;
    const other = await enabledStore();
    await other.sync.applyRemote(remotePut('clients', 'c1', encodeHlc(W0 + 50, 0, 'remote00000000ab'), { name: 'R' }));
    expect(await other.sync.applyRemote(op)).toBe(true);
    expect((await docData(other.store.collection('clients').doc('c1'))).name).toBe('L');
  });

  it('ties on wall and counter are broken by deviceId (full string order)', async () => {
    const { store, sync } = await enabledStore();
    const lo = encodeHlc(W0 + 10, 3, 'aaaaaaaaaaaaaaaa');
    const hi = encodeHlc(W0 + 10, 3, 'bbbbbbbbbbbbbbbb');
    await sync.applyRemote(remotePut('clients', 'c1', hi, { name: 'B' }, 'bbbbbbbbbbbbbbbb'));
    expect(await sync.applyRemote(remotePut('clients', 'c1', lo, { name: 'A' }, 'aaaaaaaaaaaaaaaa'))).toBe(false);
    expect((await docData(store.collection('clients').doc('c1'))).name).toBe('B');

    await sync.applyRemote(remotePut('clients', 'c2', lo, { name: 'A' }, 'aaaaaaaaaaaaaaaa'));
    expect(await sync.applyRemote(remotePut('clients', 'c2', hi, { name: 'B' }, 'bbbbbbbbbbbbbbbb'))).toBe(true);
    expect((await docData(store.collection('clients').doc('c2'))).name).toBe('B');
  });

  it('a tombstone blocks a stale put; a newer put re-creates the doc and clears the tombstone', async () => {
    const { store, sync } = await enabledStore();
    await sync.applyRemote(remotePut('entries', 'e1', encodeHlc(W0 + 10, 0, 'remote00000000ab'), { seconds: 1 }));
    expect(await sync.applyRemote(remoteDel('entries', 'e1', encodeHlc(W0 + 20, 0, 'remote00000000ab')))).toBe(true);
    expect((await store.collection('entries').doc('e1').get()).exists).toBe(false);
    // stale put (older than the delete) cannot resurrect
    expect(await sync.applyRemote(remotePut('entries', 'e1', encodeHlc(W0 + 15, 0, 'cccccccccccccccc'), { seconds: 2 }))).toBe(false);
    expect((await store.collection('entries').doc('e1').get()).exists).toBe(false);
    // a put newer than the delete re-creates
    expect(await sync.applyRemote(remotePut('entries', 'e1', encodeHlc(W0 + 30, 0, 'cccccccccccccccc'), { seconds: 3 }))).toBe(true);
    expect((await docData(store.collection('entries').doc('e1'))).seconds).toBe(3);
    expect(sync.listTombstones()).toEqual([]);
  });

  it('a local delete tombstone blocks a stale remote put', async () => {
    const { store, sync } = await enabledStore();
    ms = W0 + 100;
    await store.collection('clients').doc('c1').set({ name: 'A' });
    await store.collection('clients').doc('c1').remove();
    expect(await sync.applyRemote(remotePut('clients', 'c1', encodeHlc(W0 + 50, 0, 'remote00000000ab'), { name: 'Stale' }))).toBe(false);
    expect((await store.collection('clients').doc('c1').get()).exists).toBe(false);
  });

  it('a remote delete for an unknown doc records a tombstone that blocks a later stale put', async () => {
    const { store, sync } = await enabledStore();
    expect(await sync.applyRemote(remoteDel('clients', 'cx', encodeHlc(W0 + 20, 0, 'remote00000000ab')))).toBe(true);
    expect(await sync.applyRemote(remotePut('clients', 'cx', encodeHlc(W0 + 10, 0, 'remote00000000ab'), { name: 'X' }))).toBe(false);
    expect((await store.collection('clients').doc('cx').get()).exists).toBe(false);
  });

  it('a remote op beats a local doc that has no _hlc yet (never-synced data)', async () => {
    const store = await createStore(opts());
    const sync = getSyncControl(store);
    await store.collection('clients').doc('c1').set({ name: 'Old local' });
    await sync.enableSync();
    expect(await sync.applyRemote(remotePut('clients', 'c1', encodeHlc(W0 - 99999, 0, 'remote00000000ab'), { name: 'R' }))).toBe(true);
    expect((await docData(store.collection('clients').doc('c1'))).name).toBe('R');
  });

  it('ignores local-only paths and malformed ops', async () => {
    const { store, sync } = await enabledStore();
    const h = encodeHlc(W0 + 10, 0, 'remote00000000ab');
    expect(await sync.applyRemote({ ...remotePut('state', 'timer', h, { status: 'running' }) })).toBe(false);
    expect(await sync.applyRemote({ ...remotePut('local', 'device', h, { deviceId: 'evil' }) })).toBe(false);
    expect(await sync.applyRemote({ ...remotePut(SYNC_COLLECTIONS.outbox, '000000000001', h, {}) })).toBe(false);
    expect(await sync.applyRemote({ ...remotePut('settings', 'other', h, {}) })).toBe(false);
    expect(await sync.applyRemote(null)).toBe(false);
    expect(await sync.applyRemote({ ...remotePut('clients', 'c1', h, {}), v: 2 })).toBe(false);
    expect(await sync.applyRemote({ ...remotePut('clients', 'c1', 'not-a-clock', {}) })).toBe(false);
    expect(await sync.applyRemote({ ...remotePut('clients', 'c1', h, {}), data: undefined })).toBe(false);
    expect(await sync.applyRemote({ ...remoteDel('clients', 'c1', h), kind: 'patch' })).toBe(false);
    expect((await store.doc('state/timer').get()).exists).toBe(false);
    expect((await sync.getDevice()).deviceId).toBe('0000000000000001');
    expect(sync.outboxSize()).toBe(0);
  });

  it('receive() advances this device clock past applied ops', async () => {
    const { store, sync } = await enabledStore();
    const h = encodeHlc(W0 + 5000, 9, 'remote00000000ab');
    await sync.applyRemote(remotePut('clients', 'c1', h, { name: 'R' }));
    await store.collection('entries').add({ seconds: 1 });
    expect(compareHlc(sync.drainOutbox()[0].hlc, h)).toBe(1);
    expect(compareHlc(sync.currentHlc(), h)).toBe(1);
  });

  it('a far-future remote op is applied by its clock but does not drag this clock forward', async () => {
    const { sync } = await enabledStore();
    const far = encodeHlc(W0 + 2 * 86400000, 0, 'remote00000000ab');
    expect(await sync.applyRemote(remotePut('clients', 'c1', far, { name: 'F' }))).toBe(true);
    expect(parseHlc(sync.currentHlc()).wall).toBe(W0);
  });
});

describe('bootstrapOutbox', () => {
  it('enqueues a put for every synced doc (stamping _hlc where missing) and a delete per tombstone', async () => {
    const store = await createStore(opts());
    const sync = getSyncControl(store);
    const c = await store.collection('clients').add({ name: 'A' });
    const e = await store.collection('entries').add({ seconds: 1 });
    const x = await store.collection('expenses').add({ amount: 2 });
    const i = await store.collection('invoices').add({ number: 1 });
    await store.doc('settings/main').set({ rate: 1 });
    await store.doc('state/timer').set({ status: 'idle' });
    expect(sync.outboxSize()).toBe(0);

    await expect(sync.bootstrapOutbox()).rejects.toThrow();
    await sync.enableSync();
    const pre = encodeHlc(W0 - 10, 0, 'remote00000000ab');
    await sync.applyRemote(remotePut('clients', 'already', pre, { name: 'Synced' }));
    await sync.applyRemote(remoteDel('entries', 'gone', encodeHlc(W0 - 5, 0, 'remote00000000ab')));

    expect(await sync.bootstrapOutbox()).toBe(7);
    const ops = sync.drainOutbox();
    const key = (o) => o.collection + '/' + o.id + ':' + o.kind;
    expect(ops.map(key).sort()).toEqual([
      'clients/' + c.id + ':put', 'clients/already:put', 'entries/' + e.id + ':put', 'entries/gone:delete',
      'expenses/' + x.id + ':put', 'invoices/' + i.id + ':put', 'settings/main:put'
    ].sort());
    for (const op of ops.filter((o) => o.kind === 'put')) {
      const d = await docData(store.collection(op.collection).doc(op.id));
      expect(d._hlc).toBe(op.hlc);
      expect(op.data).toEqual(d);
    }
    expect(ops.find((o) => o.id === 'already').hlc).toBe(pre);
    expect((await docData(store.doc('settings/main'))).schemaVersion).toBe(SCHEMA_VERSION);
    expect((await docData(store.doc('state/timer')))._hlc).toBeUndefined();
  });
});

describe('sync disabled after being enabled', () => {
  it('captures nothing, drops _hlc on edit, records a tombstone on delete; re-enable + bootstrap republishes', async () => {
    const { store, sync } = await enabledStore();
    await store.collection('clients').doc('c1').set({ name: 'A' });
    await store.collection('clients').doc('c2').set({ name: 'B' });
    await sync.ackOutbox(sync.drainOutbox().map((o) => o.opId));
    await sync.disableSync();

    ms = W0 + 10;
    await store.collection('clients').doc('c1').update({ name: 'A2' });
    await store.collection('clients').doc('c2').remove();
    expect(sync.outboxSize()).toBe(0);
    const c1 = await docData(store.collection('clients').doc('c1'));
    expect(c1._hlc).toBeUndefined();
    expect(sync.listTombstones().map((t) => t.id)).toEqual(['c2']);

    await sync.enableSync();
    await sync.bootstrapOutbox();
    const ops = sync.drainOutbox();
    expect(ops.map((o) => o.id + ':' + o.kind).sort()).toEqual(['c1:put', 'c2:delete']);
  });
});

describe('the app path', () => {
  it('createStore returns the wrapped store with sync off; screens see plain records', async () => {
    const store = await createStore(opts());
    expect(getSyncControl(store)).not.toBe(null);
    const seen = [];
    store.collection('clients').orderBy('name').onSnapshot((s) => seen.push(s.docs.map((d) => d.data())));
    await store.collection('clients').add({ name: 'Z', archived: false });
    expect(seen.at(-1)).toEqual([{ name: 'Z', archived: false, createdAt: ISO, updatedAt: ISO }]);
  });
});
