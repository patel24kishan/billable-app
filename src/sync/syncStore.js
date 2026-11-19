// Sync-ready store wrapper (Phase 7, step 2). No network, no Drive, no UI.
//
// createSyncStore(localStore) returns an object with the exact Firestore-shaped
// API of the local store (collection/doc and everything below them), so
// screens do not change. Change capture is installed into the local store's
// write path through its internal seam (STORE_INTERNALS), so a doc write and
// its bookkeeping (outbox op, tombstone) are one IndexedDB transaction and the
// outbox order is exactly the order of the writes.
//
// The sync controls are not on the Firestore-shaped API; get them with
// getSyncControl(store).
//
// ---------------------------------------------------------------------------
// Op format (protocol v1). JSON, one per local write to a synced doc:
//
/**
 * @typedef {Object} SyncOp
 * @property {1}        v           Protocol version.
 * @property {string}   opId        16 random hex chars; unique per op.
 * @property {string}   deviceId    The device that published the op (16 hex chars).
 * @property {string}   hlc         HLC string of the write (see hlc.js); the
 *                                  doc's `_hlc` after the write. For ops from
 *                                  bootstrapOutbox() it is the doc's existing `_hlc`.
 * @property {string}   collection  'clients' | 'entries' | 'expenses' | 'invoices' | 'settings'
 * @property {string}   id          Doc id ('main' for settings).
 * @property {'put'|'delete'} kind  put = the doc is now `data`; delete = the doc is gone.
 * @property {Object}  [data]       put only: the full resulting doc (including
 *                                  createdAt, updatedAt, `_hlc` === hlc and
 *                                  `schemaVersion`). Omitted for delete.
 */
//
// Merge rule (last writer wins, per doc), used by applyRemote and by every port:
//   current = max(doc._hlc, tombstone.hlc)   (a missing value sorts lowest;
//             a local doc that has no _hlc yet loses to any remote op)
//   op wins  iff  op.hlc > current           (full string compare: wall, then
//             counter, then deviceId; equal strings = same op = no change)
//   put wins:    the doc becomes op.data with _hlc = op.hlc; its tombstone is removed
//                (so a put NEWER than a delete re-creates the doc)
//   delete wins: the doc is removed and the tombstone {collection,id,hlc} is
//                recorded (so a put OLDER than the delete can never resurrect it)
//   op loses:    nothing changes
//
// Local writes with sync ENABLED (protocol-v1.md 6.1, the local-write clock
// rule): a local write MUST get an hlc strictly greater than the doc's current
// clock, so a local write always beats what it overwrote:
//   h = receive(current) if the doc has a current clock, else tick()
//   if current and h <= current:  h = successorHlc(current, me)
//        (same wall, counter + 1, this deviceId; counter 999999 rolls the wall)
// h <= current only happens when current is more than 24 h ahead of this
// device's wall clock (receive() then clips to tick()). The successor is used
// for THIS write only: the device clock keeps the value receive()/tick() gave
// (it is never moved to the far-future wall), so the skew protection stays.
// Persisted, the successor exists only as that doc's _hlc / tombstone hlc and
// in its outbox op; ensureClock() ignores own clocks more than 24 h ahead
// when it rebuilds the clock after a restart (see there), so a restart does
// not adopt the far-future wall either.
// The doc gets `_hlc` and `schemaVersion`; a put clears the doc's tombstone, a
// delete records one; the op is appended to the outbox.
//
// Local writes with sync DISABLED (the default): the stored doc is exactly what
// the plain local store writes. Never-synced data has no `_hlc`, so nothing
// changes at all. For a doc that was synced before (has `_hlc`), the `_hlc` is
// dropped (so a later bootstrapOutbox() gives the offline edit a fresh clock)
// and a delete still records a tombstone (so the delete is re-published by
// bootstrapOutbox()), with its hlc from the same local-write clock rule.
// No outbox entries are ever written while disabled.
// ---------------------------------------------------------------------------

import { STORE_INTERNALS } from '../lib/store/localStore.js';
import { SCHEMA_VERSION, DOCS, SYNC_COLLECTIONS, isSyncedPath, syncedCollections } from '../lib/schema.js';
import { createHlc, compareHlc, maxHlc, isHlc, parseHlc, successorHlc, MAX_FUTURE_MS } from './hlc.js';
import { randomHex as defaultRandomHex, newDeviceId, normalizeDeviceName } from './device.js';

const OUTBOX = SYNC_COLLECTIONS.outbox;
const TOMBS = SYNC_COLLECTIONS.tombstones;
const [DEVICE_C, DEVICE_ID] = DOCS.device.split('/');
const [SYNC_C, SYNC_ID] = DOCS.sync.split('/');
const SEQ_WIDTH = 12;

const controls = new WeakMap();

/** The sync controls of a store returned by createStore()/createSyncStore(), or null. */
export function getSyncControl(store) {
  return (store && controls.get(store)) || null;
}

/** Tombstone doc id for a synced doc: "<collection>|<id>". */
export function tombstoneKey(collection, id) {
  return collection + '|' + id;
}

function jsonCopy(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** True when `op` is a well-formed v1 op (shape only; paths are checked separately). */
export function isValidOp(op) {
  if (!isPlainObject(op) || op.v !== 1) return false;
  if (typeof op.opId !== 'string' || !op.opId) return false;
  if (typeof op.deviceId !== 'string' || !op.deviceId) return false;
  if (!isHlc(op.hlc)) return false;
  if (typeof op.collection !== 'string' || typeof op.id !== 'string') return false;
  if (op.kind === 'put') return isPlainObject(op.data);
  return op.kind === 'delete';
}

/**
 * Wraps a store from createLocalStore. options:
 *   nowMs:      () => wall-clock ms for the HLC (default Date.now)
 *   now:        () => ISO string for local/device createdAt (default real time)
 *   randomHex:  (bytes) => hex string (default crypto.getRandomValues)
 *   deviceName: name for a newly created device identity
 */
export function createSyncStore(inner, options = {}) {
  const ix = inner && inner[STORE_INTERNALS];
  if (!ix) throw new Error('createSyncStore: expected a store from createLocalStore');
  const nowMs = options.nowMs || (() => Date.now());
  const nowIso = options.now || (() => new Date().toISOString());
  const rand = options.randomHex || defaultRandomHex;

  let enabled = !!(ix.peek(SYNC_C, SYNC_ID) || {}).enabled;
  let clock = null;
  const maxOutboxSeq = () => ix.list(OUTBOX).reduce((m, r) => Math.max(m, Number(r.id) || 0), 0);
  let seq = maxOutboxSeq();

  function device() {
    return ix.peek(DEVICE_C, DEVICE_ID);
  }

  function ensureDevice() {
    if (device()) return Promise.resolve(device());
    const rec = { deviceId: newDeviceId(rand), name: normalizeDeviceName(options.deviceName), createdAt: nowIso() };
    return ix.commit([{ collection: DEVICE_C, id: DEVICE_ID, data: rec }]).then(() => device());
  }

  // Every clock value stored on this device: the clock restarts at or above
  // its own last value, then receives the highest one (with the future clip).
  // Own values more than MAX_FUTURE_MS ahead of the wall clock are NOT used as
  // the restart value: they can only be successors issued by the local-write
  // rule for a far-future doc (a value this clock issued itself is at most
  // 24 h ahead of the wall clock it saw), so the restarted clock does not jump
  // to the far-future wall. (Only if the wall clock went back by more than
  // 24 h could a genuine own value be skipped; local writes still beat their
  // doc's clock by the successor rule in that case.)
  function knownClocks() {
    const out = [];
    syncedCollections().forEach((c) => ix.list(c).forEach((r) => { if (r.data && r.data._hlc) out.push(r.data._hlc); }));
    const s = ix.peek('settings', 'main');
    if (s && s._hlc) out.push(s._hlc);
    ix.list(TOMBS).forEach((r) => out.push(r.data.hlc));
    ix.list(OUTBOX).forEach((r) => out.push(r.data.op.hlc));
    return out.filter(isHlc);
  }

  // carried: the previous clock's value when the clock is rebuilt after
  // reloadFromDisk() (same device), so it never goes back within a session.
  function ensureClock(carried) {
    if (clock) return clock;
    const d = device();
    if (!d) return null;
    const all = knownClocks();
    const pt = Math.floor(Number(nowMs()));
    const limit = (Number.isFinite(pt) && pt > 0 ? pt : 0) + MAX_FUTURE_MS;
    let own = all.filter((h) => { const p = parseHlc(h); return p.deviceId === d.deviceId && p.wall <= limit; }).reduce((m, h) => maxHlc(m, h), '');
    if (carried && parseHlc(carried) && parseHlc(carried).deviceId === d.deviceId) own = maxHlc(own, carried);
    clock = createHlc({ deviceId: d.deviceId, now: nowMs, last: own || undefined });
    const top = all.reduce((m, h) => maxHlc(m, h), '');
    if (top && compareHlc(top, own) > 0) clock.receive(top);
    return clock;
  }

  // The local-write clock rule (header; protocol-v1.md 6.1): strictly above
  // `current` (the doc's max(_hlc, tombstone.hlc), '' when none).
  function localWriteHlc(current) {
    const h = current ? clock.receive(current) : clock.tick();
    return current && compareHlc(h, current) <= 0 ? successorHlc(current, clock.deviceId) : h;
  }

  function nextOutboxId() {
    seq += 1;
    return String(seq).padStart(SEQ_WIDTH, '0');
  }

  function outboxWrite(op) {
    return { collection: OUTBOX, id: nextOutboxId(), data: { seq, op } };
  }

  function makeOp(hlc, collection, id, data) {
    const op = { v: 1, opId: rand(8), deviceId: clock.deviceId, hlc, collection, id, kind: data === null ? 'delete' : 'put' };
    if (data !== null) op.data = jsonCopy(data);
    return op;
  }

  ix.setWriteHook(({ collection, id, data, prev }) => {
    if (!isSyncedPath(collection, id)) return { data, extra: [] };
    const key = tombstoneKey(collection, id);
    const tomb = ix.peek(TOMBS, key);

    if (!enabled || !ensureClock()) {
      // Never-synced data has no _hlc: returned untouched (plain behavior).
      if (data !== null) {
        if (data._hlc === undefined) return { data, extra: [] };
        const copy = Object.assign({}, data);
        delete copy._hlc;
        return { data: copy, extra: [] };
      }
      if (prev && prev._hlc && ensureClock()) {
        const hlc = localWriteHlc(maxHlc(prev._hlc, tomb && tomb.hlc));
        return { data: null, extra: [{ collection: TOMBS, id: key, data: { collection, id, hlc } }] };
      }
      return { data, extra: [] };
    }

    const current = maxHlc(prev && prev._hlc, tomb && tomb.hlc);
    const hlc = localWriteHlc(current);
    const extra = [];
    let out = null;
    if (data !== null) {
      out = Object.assign({}, data, { _hlc: hlc, schemaVersion: SCHEMA_VERSION });
      if (tomb) extra.push({ collection: TOMBS, id: key, data: null });
    } else {
      extra.push({ collection: TOMBS, id: key, data: { collection, id, hlc } });
    }
    extra.push(outboxWrite(makeOp(hlc, collection, id, out)));
    return { data: out, extra };
  });

  function sortedOutbox() {
    return ix.list(OUTBOX).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  const control = {
    isSyncEnabled() {
      return enabled;
    },

    /** Turns change capture on (persisted). Creates the device identity if needed. Does not bootstrap. */
    enableSync() {
      return ensureDevice().then(() => {
        ensureClock();
        if (enabled) return;
        enabled = true;
        return ix.commit([{ collection: SYNC_C, id: SYNC_ID, data: { enabled: true } }]);
      });
    },

    /** Turns change capture off (persisted). Outbox and tombstones are kept. */
    disableSync() {
      enabled = false;
      return ix.commit([{ collection: SYNC_C, id: SYNC_ID, data: { enabled: false } }]);
    },

    /** { deviceId, name, createdAt } (a copy), creating the identity on first use. */
    getDevice() {
      return ensureDevice().then((d) => Object.assign({}, d));
    },

    setDeviceName(name) {
      return ensureDevice().then((d) => ix.commit([{ collection: DEVICE_C, id: DEVICE_ID, data: Object.assign({}, d, { name: normalizeDeviceName(name) }) }]));
    },

    /**
     * Applies one remote op by the merge rule above. Never writes the outbox;
     * listeners are notified. Ops for local-only paths and malformed ops are
     * ignored. Resolves true when the doc or its tombstone changed.
     */
    applyRemote(op) {
      if (!isValidOp(op) || !isSyncedPath(op.collection, op.id)) return Promise.resolve(false);
      return ensureDevice().then(() => {
        ensureClock().receive(op.hlc);
        const { collection, id } = op;
        const key = tombstoneKey(collection, id);
        const prev = ix.peek(collection, id);
        const tomb = ix.peek(TOMBS, key);
        const current = maxHlc(prev && prev._hlc, tomb && tomb.hlc);
        if (compareHlc(op.hlc, current) <= 0) return false;
        const writes = [];
        if (op.kind === 'put') {
          writes.push({ collection, id, data: Object.assign(jsonCopy(op.data), { _hlc: op.hlc }) });
          if (tomb) writes.push({ collection: TOMBS, id: key, data: null });
        } else {
          if (prev) writes.push({ collection, id, data: null });
          writes.push({ collection: TOMBS, id: key, data: { collection, id, hlc: op.hlc } });
        }
        return ix.commit(writes).then(() => true);
      });
    },

    /**
     * For a device that already has data when sync is first enabled: a put op
     * for every synced doc (a doc without `_hlc` gets one from tick(), plus
     * `schemaVersion`; a doc that has one keeps it and the op carries it) and a
     * delete op for every tombstone. One transaction. Resolves the op count.
     */
    bootstrapOutbox() {
      if (!enabled) return Promise.reject(new Error('bootstrapOutbox: sync is not enabled'));
      ensureClock();
      const writes = [];
      const ops = [];
      function put(collection, id, data) {
        let doc = data;
        let hlc = data._hlc;
        if (!isHlc(hlc)) {
          hlc = clock.tick();
          doc = Object.assign({}, data, { _hlc: hlc, schemaVersion: SCHEMA_VERSION });
          writes.push({ collection, id, data: doc });
        }
        ops.push(makeOp(hlc, collection, id, doc));
      }
      syncedCollections().forEach((c) => {
        ix.list(c).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).forEach((r) => put(c, r.id, r.data));
      });
      const settings = ix.peek('settings', 'main');
      if (settings) put('settings', 'main', settings);
      ix.list(TOMBS).forEach((r) => {
        const t = r.data;
        if (isSyncedPath(t.collection, t.id) && isHlc(t.hlc)) ops.push(makeOp(t.hlc, t.collection, t.id, null));
      });
      ops.forEach((op) => writes.push(outboxWrite(op)));
      if (!writes.length) return Promise.resolve(0);
      return ix.commit(writes).then(() => ops.length);
    },

    /** The oldest `n` outbox ops (all when n is omitted), in write order. Copies; nothing is removed. */
    drainOutbox(n) {
      const ops = sortedOutbox().map((r) => jsonCopy(r.data.op));
      return n === undefined || n === null ? ops : ops.slice(0, Math.max(0, n));
    },

    /** Removes the outbox ops with these opIds (after a successful push). Resolves the count removed. */
    ackOutbox(opIds) {
      const ids = new Set(opIds || []);
      const writes = sortedOutbox().filter((r) => ids.has(r.data.op.opId)).map((r) => ({ collection: OUTBOX, id: r.id, data: null }));
      if (!writes.length) return Promise.resolve(0);
      return ix.commit(writes).then(() => writes.length);
    },

    outboxSize() {
      return ix.list(OUTBOX).length;
    },

    /** [{ collection, id, hlc }] sorted by hlc. */
    listTombstones() {
      return ix.list(TOMBS).map((r) => Object.assign({}, r.data)).sort((a, b) => compareHlc(a.hlc, b.hlc));
    },

    /** Removes tombstones with hlc < olderThanHlc. Resolves the count removed. */
    pruneTombstones(olderThanHlc) {
      const writes = ix.list(TOMBS).filter((r) => compareHlc(r.data.hlc, olderThanHlc) < 0).map((r) => ({ collection: TOMBS, id: r.id, data: null }));
      if (!writes.length) return Promise.resolve(0);
      return ix.commit(writes).then(() => writes.length);
    },

    /**
     * Removes exactly these tombstones ([{ collection, id, hlc }]): a
     * tombstone is removed only while its stored hlc still equals the given
     * one (a newer delete recorded since is kept). Used by the engine's
     * tombstone pruning (see engine.js). Resolves the count removed.
     * (Additive, sync feature 3.)
     */
    removeTombstones(list) {
      const writes = [];
      (list || []).forEach((t) => {
        if (!t || typeof t.collection !== 'string' || typeof t.id !== 'string') return;
        const key = tombstoneKey(t.collection, t.id);
        const cur = ix.peek(TOMBS, key);
        if (cur && cur.hlc === t.hlc && !writes.some((w) => w.id === key)) writes.push({ collection: TOMBS, id: key, data: null });
      });
      if (!writes.length) return Promise.resolve(0);
      return ix.commit(writes).then(() => writes.length);
    },

    /**
     * "Replace this device's data with the Drive copy": removes every synced
     * doc (clients, entries, expenses, invoices, settings/main), every
     * tombstone and every outbox op, in one transaction, without logging
     * anything (no ops, no tombstones). Keeps state/timer, local/* and the
     * sync flag. Listeners are notified. Resolves the number of synced docs removed.
     * (Additive, sync feature 3.)
     */
    wipeSyncedData() {
      const writes = [];
      syncedCollections().forEach((c) => ix.list(c).forEach((r) => writes.push({ collection: c, id: r.id, data: null })));
      if (ix.peek('settings', 'main')) writes.push({ collection: 'settings', id: 'main', data: null });
      const docs = writes.length;
      ix.list(TOMBS).forEach((r) => writes.push({ collection: TOMBS, id: r.id, data: null }));
      ix.list(OUTBOX).forEach((r) => writes.push({ collection: OUTBOX, id: r.id, data: null }));
      if (!writes.length) return Promise.resolve(0);
      return ix.commit(writes).then(() => docs);
    },

    /** This device's current clock value without advancing it ('' before an identity exists). */
    currentHlc() {
      return ensureClock() ? clock.peek() : '';
    },

    /**
     * A local doc ('local/syncEngine', ...) exactly as persisted in IndexedDB
     * now, which another tab may have written since this store loaded.
     * Resolves the data or null. (Additive, sync feature 8 fix.)
     */
    readPersisted(path) {
      const i = path.lastIndexOf('/');
      return ix.readPersisted(path.slice(0, i), path.slice(i + 1)).then((d) => (d === undefined ? null : d));
    },

    /**
     * Reloads this store's in-memory copy of everything from IndexedDB (the
     * docs, tombstones, outbox, device identity and sync flag another tab may
     * have written), notifying listeners of changed collections. The clock is
     * rebuilt from the reloaded clocks (4.4) and never goes below its value
     * before the reload. Used by the engine at the start of a sync cycle when
     * another engine instance (another tab) ran since.
     *
     * Outbox ops of this instance that are no longer in IndexedDB (another
     * tab acked them after pushing them, or wrote its own op under the same
     * outbox id) are kept, re-written under a new id, when the doc (or its
     * tombstone) in IndexedDB still carries the op's hlc, i.e. the write is
     * still the current version of that doc: pushing an op twice is harmless
     * (at-least-once), losing it is not. An op whose doc changed since (a
     * later write has its own op) or was wiped (Replace) is dropped.
     * Resolves the changed collections. (Additive, sync feature 8 fix.)
     */
    reloadFromDisk() {
      const before = ix.list(OUTBOX).map((r) => r.data.op);
      return ix.reloadAll().then(() => {
        enabled = !!(ix.peek(SYNC_C, SYNC_ID) || {}).enabled;
        seq = Math.max(seq, maxOutboxSeq());
        const carried = clock ? clock.peek() : '';
        clock = null;
        ensureClock(carried);
        const onDisk = new Set(ix.list(OUTBOX).map((r) => r.data.op.opId));
        const keep = before.filter((op) => {
          if (onDisk.has(op.opId)) return false;
          if (op.kind === 'delete') {
            const t = ix.peek(TOMBS, tombstoneKey(op.collection, op.id));
            return !!t && t.hlc === op.hlc && !ix.peek(op.collection, op.id);
          }
          const d = ix.peek(op.collection, op.id);
          return !!d && d._hlc === op.hlc;
        });
        if (!keep.length) return;
        return ix.commit(keep.map((op) => outboxWrite(op)));
      });
    }
  };

  const store = { collection: inner.collection, doc: inner.doc };
  controls.set(store, control);
  return store;
}
