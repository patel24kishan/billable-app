// Multi-device simulation helpers for the sync engine tests: each device has
// its own fake-indexeddb IDBFactory, store, engine and fake-Drive client, and
// a deterministic clock and id source.
import { IDBFactory } from 'fake-indexeddb';
import { createStore, getSyncControl } from '../../src/lib/store/index.js';
import { createSyncEngine } from '../../src/sync/engine.js';
import { createFakeDrive, seededRandom } from './fakeDrive.js';
import { compareHlc } from '../../src/sync/hlc.js';

export const SYNCED = ['clients', 'entries', 'expenses', 'invoices'];
export const T0 = 1763550000000;

export function createSim(seed, { intervals = {}, collapse = true } = {}) {
  const sim = {
    seed,
    rand: seededRandom(seed),
    ms: T0,
    devices: [],
    pushed: [], // every op ever written to a batch
    intervals
  };
  sim.drive = createFakeDrive({ now: () => sim.ms, collapse });
  sim.drive.onCreate = (name, json) => {
    if (name.startsWith('ops-') && json && Array.isArray(json.ops)) json.ops.forEach((op) => sim.pushed.push(op));
  };
  sim.hex = (n) => {
    let s = '';
    for (let i = 0; i < n; i++) s += Math.floor(sim.rand() * 256).toString(16).padStart(2, '0');
    return s;
  };
  sim.int = (n) => Math.floor(sim.rand() * n);
  sim.pick = (arr) => arr[sim.int(arr.length)];
  return sim;
}

export async function openDevice(sim, dev) {
  globalThis.indexedDB = dev.factory;
  dev.store = await createStore({
    now: () => new Date(sim.ms).toISOString(),
    nowMs: () => sim.ms + dev.skew,
    randomHex: sim.hex,
    deviceName: dev.name
  });
  dev.sync = getSyncControl(dev.store);
  dev.engine = createSyncEngine({
    store: dev.store,
    transport: dev.transport,
    now: () => sim.ms + dev.skew,
    random: sim.rand,
    setTimer: () => 0,
    clearTimer: () => {},
    intervals: sim.intervals,
    platform: 'test'
  });
  return dev;
}

export async function addDevice(sim, name, { skew = 0, transport = {} } = {}) {
  const dev = { name, skew, factory: new IDBFactory() };
  dev.transport = sim.drive.client(Object.assign({ rand: sim.rand }, transport));
  await openDevice(sim, dev);
  sim.devices.push(dev);
  return dev;
}

/** Simulates a process crash: a brand-new store + engine over the same IndexedDB. */
export async function reopenDevice(sim, dev) {
  dev.engine.stop();
  return openDevice(sim, dev);
}

/** { clients: {id: doc}, ..., settings: doc|null } */
export async function syncedState(dev) {
  const out = {};
  for (const c of SYNCED) {
    const snap = await dev.store.collection(c).get();
    out[c] = {};
    snap.docs.forEach((d) => { out[c][d.id] = d.data(); });
  }
  const s = await dev.store.doc('settings/main').get();
  out.settings = s.exists ? s.data() : null;
  return out;
}

/** Expected synced state: last writer wins over every op ever pushed. */
export function expectedState(ops) {
  const best = new Map();
  ops.forEach((op) => {
    const key = op.collection + '|' + op.id;
    const cur = best.get(key);
    if (!cur || compareHlc(op.hlc, cur.hlc) > 0) best.set(key, op);
  });
  const out = { settings: null };
  SYNCED.forEach((c) => { out[c] = {}; });
  best.forEach((op) => {
    if (op.kind !== 'put') return;
    const doc = Object.assign({}, op.data, { _hlc: op.hlc });
    if (op.collection === 'settings') out.settings = doc;
    else out[op.collection][op.id] = doc;
  });
  return out;
}

/** Everyone online, no faults; sync rounds until nothing is pending anywhere. */
export async function quiesce(sim, devices = sim.devices) {
  devices.forEach((d) => {
    d.transport.offline = false;
    d.transport.crashAfterCreate = false;
    d.transport.clearFailures();
  });
  for (let round = 0; round < 12; round++) {
    for (const d of devices) await d.engine.syncNow();
    const busy = devices.some((d) => d.sync.outboxSize() > 0 || d.engine.status().state !== 'idle');
    if (!busy && round >= 2) {
      // two more full rounds so every device has pulled everyone's last push
      for (let k = 0; k < 2; k++) for (const d of devices) await d.engine.syncNow();
      return;
    }
  }
}
