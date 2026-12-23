// Sync engine (Phase 7, feature 3). Pure JavaScript: no DOM, no Electron, no
// network of its own. It moves ops between this device's store (syncStore.js)
// and Google Drive's appDataFolder through a DriveTransport (transport.js).
// File names and formats: layout.js.
//
// ---------------------------------------------------------------------------
// Engine bookkeeping (local-only doc `local/syncEngine`, never synced):
//   nextSeq        next seq for this device's batches. Persisted BEFORE the
//                  batch is created, so a seq is never reused, even after a
//                  crash between createFile and ackOutbox.
//   pageToken      the saved changes.list token (null = do a full listing).
//   initialized    false until the first full pull of this connection finished.
//   read           { <fileId>: <batch file name> } batch files known to be
//                  applied (or own), pruned when the file is deleted.
//   maxRead        { <deviceId>: highest seq applied } (own = last seq written);
//                  raised to snapshot.covers when a snapshot is applied.
//   snapshotN / snapshotId / snapshotCovers   the newest snapshot this device knows.
//   others / gone  ids of snapshot/device files seen, and recently removed ids
//                  (to recognise removals of files that were never seen).
//   replacePending a "Replace" connect that has not finished (retried by the loop).
//   pruneCandidate tombstone pruning in progress (see below).
//
// PUSH (at-least-once): ops = drainOutbox(maxOpsPerBatch); if none, done.
//   seq = nextSeq; nextSeq = seq + 1 and persist; createFile("ops-<me>-<seq>.json",
//   { v:1, deviceId, seq, createdAt, ops }); record it as read; ackOutbox(opIds).
//   A crash or error after the reservation leaves a gap in seq (allowed). A crash
//   after createFile but before ack re-sends the same ops in the NEXT seq: every
//   reader applies them twice, which is harmless because applyRemote is
//   idempotent (same hlc = no change) and LWW is order-independent. Outbox ops
//   are only removed after their batch was created, so a failure never loses them.
//   Local writes are pushed after a debounce (pushDebounceMs, at most
//   pushMaxWaitMs after the first one) seen through a listener on the outbox.
//
// PULL:
//   - full (first run of a connection, no/rejected token, or a batch vanished):
//     token = getStartPageToken() (taken BEFORE listing, so nothing is missed),
//     listFiles(); if the newest snapshot is newer than the one known, read it
//     and apply it when this is the first run, when forced (a batch vanished),
//     or when its covers exceed maxRead for any device; then read and apply
//     every listed batch not yet read and not covered by the applied snapshot
//     (own batches too: after a Replace or a lost local state they are needed);
//     forget read ids that are no longer listed; save the token. A file that
//     disappears while reading (compaction elsewhere) restarts the full pull
//     with the snapshot forced (3 attempts).
//   - incremental: listChanges(token) through all pages; collect new batch
//     files of OTHER devices that are not read yet (duplicates and any order
//     are fine: they are keyed by file id and applied by LWW); removed files
//     drop out of `read`. Read and apply them, then save newStartPageToken.
//     A rejected token (code 'invalid_token') -> full pull. A batch that is
//     missing when read, or removed before it was read, or the removal of a
//     file this device never saw -> full pull with the snapshot forced (its
//     ops are in the newest snapshot, because only covered batches are deleted).
//     The token is only advanced after every batch was applied; an error in
//     between leaves the old token, so the next pull re-reads the same changes.
//   Every op goes through control.applyRemote, which ignores local-only paths.
//
// COMPACTION (any device, at most every compactCheckMs):
//   uncovered = batch files not covered by the newest snapshot's covers.
//   - If uncovered > compactThreshold: list, read+apply every listed batch not
//     read yet, then write snapshot-<newest n + 1> from local state (every
//     synced doc with its _hlc as a put op, every tombstone as a delete op;
//     covers = maxRead), read it back to confirm it is readable.
//   - Cleanup (also run when covered batches exist): the newest snapshot(s)
//     (same n, possibly duplicates from two devices) must be readable, else
//     nothing is deleted. Then older snapshots are deleted, and a batch is
//     deleted only if seq <= covers[device] in EVERY newest snapshot AND its
//     modifiedTime is older than batchGraceMs (7 days), so slow devices can
//     still read it incrementally; a device that is later than that loads the
//     snapshot instead.
//
// DEVICE FILE: device-<me>.json { v:1, deviceId, name, platform, lastSeenHlc,
//   lastAppliedSeq: maxRead, pendingOps, updated } written after a successful
//   sync at most every deviceFileMs (5 min).
//
// TOMBSTONE PRUNING (local only; synced docs are unaffected):
//   1. When this device's outbox is empty, it captures a candidate: the
//      tombstones whose hlc wall time is older than tombstoneGraceMs (30 days)
//      and V = its maxRead vector at that moment (which covers every batch
//      that delivered those tombstones, and its own pushed deletes).
//   2. The candidate is pruned (removeTombstones, exact hlc match) once EVERY
//      known device D (a device-*.json updated within deviceExpiryMs, 90 days;
//      older device files are treated as gone) reports pendingOps === 0 and
//      lastAppliedSeq >= V componentwise, AND this device has itself applied
//      D's batches up to D's own reported seq.
//   Why it is safe: every device has applied those deletes, had no unpushed op
//   older than them (so it can never later push a put that is older than the
//   delete), and every op pushed before that moment has already been applied
//   here while the tombstone still existed. Limit: a device silent for more
//   than deviceExpiryMs that comes back with old unpushed ops could revive a
//   doc whose tombstone was pruned.
//
// RECEIPT BLOBS (feature 6, see blobs.js for the formats):
//   - Ref substitution happens HERE, at push time (and in buildSnapshot): the
//     outbox ops keep the plain local record; toWireOps() turns every expense
//     put that has `receiptData` into one with `receiptRef: sha256(dataUrl)`
//     (or receiptRef null when the receipt was removed) before the batch is
//     written. Batches and snapshots therefore never carry receipt bytes.
//   - Upload: before a batch/snapshot that references blobs is created, the
//     blob files are listed ONCE per cycle (namePrefix 'blob-', names cached in
//     memory for the rest of the cycle) and every missing one is created as
//     blob-<sha>.json { v:1, sha256, type, dataUrl }. A ref whose bytes are
//     only in this device's cache is re-uploaded the same way when missing.
//     Creating the same hash twice is harmless (same content; reads take any).
//     Listing is skipped entirely when the ops reference no receipt.
//   - Download is lazy: after every successful pull, expenses with a
//     receiptRef, no inline receiptData and no cached copy are fetched in the
//     background (prefetchReceipts, at most blobFetchConcurrency at a time)
//     into the local-only cache local_blobs/<sha>. fetchReceipt(sha) does the
//     same on demand (receiptSource() is what src/lib/receipts.js uses). A
//     downloaded blob is verified (its dataUrl must hash to its name) before
//     it is cached. A blob that is not on Drive is not retried for
//     blobRetryMs; an offline or other error stops the background run (it is
//     retried after the next successful pull).
//   - Deleting or replacing a receipt never deletes a blob (another device may
//     still reference it). Compaction cleanup garbage-collects a blob file
//     only when no expense or invoice in the newest snapshot(s) references
//     it, no local expense or invoice references it (ref or inline bytes),
//     and its modifiedTime is older than batchGraceMs (7 days), the same
//     grace as batch files.
//   - Invoices: each `receipts[]` entry's dataUrl is replaced on the wire by
//     `ref` the same way (and uploaded by the same rules); an invoice applied
//     from Drive keeps refs only. Invoice receipt blobs are not prefetched:
//     they are downloaded when the invoice PDF is rebuilt (receipts.js
//     ensureInvoiceReceipts).
//
// BATCH SIZE: every batch file stays at or below maxBatchBytes (8 MB, under
//   the desktop proxy's 10 MB body cap), measured as UTF-8 JSON. A push splits
//   the drained ops into as many batches as needed, in outbox order (each
//   batch gets its own seq and is acked only after it was created). An op
//   that cannot fit even alone (or that references a blob larger than the
//   limit) can never be written, so it is NOT left to block the queue: it is
//   removed from the outbox (the local doc keeps the change; other devices do
//   not get it), recorded in rejectedOps (engine state, last 100), and the
//   cycle ends in status 'error' with lastError { code: 'op_too_large',
//   message, ops }. Every other op is still pushed, and polling continues
//   (only 'auth' errors stop the loop). A snapshot larger than the limit is
//   not written (compaction is skipped and logged; batches stay readable).
//
// ONE ENGINE PER STORE (protocol-v1.md 17.2 -> normative 9.5): a client MUST
//   serialise sync cycles per local store. Every cycle (pull, push with its
//   seq reservation, maintenance/compaction) and compactNow() runs inside
//   lock(SYNC_LOCK_NAME, fn), an injectable exclusive lock: default = run fn
//   directly (desktop: one renderer; tests); the web runtime passes a
//   cross-tab lock (tabLock.js: Web Locks API, else a localStorage lease).
//   Inside the lock, before anything else, the cycle re-reads the persisted
//   bookkeeping (local/syncEngine) from IndexedDB. Every save stamps it with
//   writer = { owner: <random id of this engine instance>, n: <save count> }.
//   If the persisted writer is not the one this instance's in-memory copy
//   holds, another engine (another tab) ran since: the whole store is
//   reloaded from IndexedDB (control.reloadFromDisk(): docs, tombstones,
//   outbox, clock) and the bookkeeping is taken from disk, so nextSeq, the
//   page token and the read cursors are never stale AND always describe data
//   that is in this tab's copy (a snapshot's covers can only claim batches
//   whose ops it contains).
//
// PREVIEW (Phase 8, previewRemote): what a Replace would put on this device,
//   without doing it. The same download as a full pull with fresh cursors
//   (fetchFullRetrying: newest snapshot + every batch it does not cover), then
//   the applyRemote merge rule over the ops in memory, plus the device files.
//   Strictly read-only: only list/read calls to Drive, no local write (the
//   device identity is read as persisted, never created), no status change,
//   and the cached bookkeeping is neither loaded nor changed. It works with
//   sync off and the engine not started, and runs on the queue inside the lock
//   like compactNow(), so it never overlaps a cycle.
//
// ERRORS: 'auth' -> status 'error' (lastError.code 'auth'), no automatic retry
//   until syncNow/connect succeeds; 'offline' -> status 'offline'; everything
//   else (429, 403, 5xx, unknown) -> status 'backoff'. Offline and backoff
//   retry after backoffDelay (5 s doubling to 5 min, with jitter).
// ---------------------------------------------------------------------------

import { getSyncControl, isValidOp } from './syncStore.js';
import { DOCS, isSyncedPath, syncedCollections } from '../lib/schema.js';
import { isHlc, parseHlc, compareHlc } from './hlc.js';
import {
  PROTOCOL_VERSION, batchName, snapshotName, deviceFileName, parseFileName, classifyFiles,
  isBatch, isSnapshot, minCovers, vectorCovers, backoffDelay, fileTime
} from './layout.js';
import { classifyError, assertTransport, createDriveError } from './transport.js';
import { findDuplicateInvoiceNumbers } from './duplicates.js';
import { randomHex } from './device.js';
import {
  BLOB_PREFIX, blobName, parseBlobName, toWireOps, opReceiptRefs, opRefs, receiptRefOf, invoiceReceiptRefs,
  verifyBlobFile, getBlobCache, sha256Hex, utf8Length
} from './blobs.js';

export { findDuplicateInvoiceNumbers };

export const ENGINE_STATE_PATH = 'local/syncEngine';
/** Name of the exclusive lock every sync cycle holds (one engine per store). */
export const SYNC_LOCK_NAME = 'billable-sync';

/** The default lock: no cross-instance exclusion (one engine per store by construction). */
export function runUnlocked(name, fn) {
  return Promise.resolve().then(fn);
}

const DAY = 24 * 60 * 60 * 1000;
export const DEFAULT_INTERVALS = Object.freeze({
  pollVisibleMs: 5000,
  pollHiddenMs: 60000,
  pushDebounceMs: 1500,
  pushMaxWaitMs: 5000,
  backoffBaseMs: 5000,
  backoffMaxMs: 300000,
  deviceFileMs: 5 * 60 * 1000,
  compactThreshold: 200,
  compactCheckMs: 10 * 60 * 1000,
  batchGraceMs: 7 * DAY,
  tombstoneGraceMs: 30 * DAY,
  deviceExpiryMs: 90 * DAY,
  maxOpsPerBatch: 5000,
  maxBatchBytes: 8 * 1024 * 1024,
  blobFetchConcurrency: 2,
  blobRetryMs: 10 * 60 * 1000
});

const PREVIEW_READERS = 4; // parallel reads of previewRemote()
const GONE_LIMIT = 1000;
const REJECTED_LIMIT = 100;

function freshCursors() {
  return {
    pageToken: null,
    initialized: false,
    read: {},
    maxRead: {},
    snapshotN: 0,
    snapshotId: null,
    snapshotCovers: {},
    others: {},
    gone: []
  };
}

function freshState() {
  return Object.assign({ v: 1, nextSeq: 1, deviceFileId: null, lastDeviceFileAt: 0, lastCompactCheckAt: 0, pruneCandidate: null, replacePending: false, rejectedOps: [], writer: null }, freshCursors());
}

function sameWriter(a, b) {
  return (a ? a.owner + '#' + a.n : '') === (b ? b.owner + '#' + b.n : '');
}

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

/** Runs fn(item, index) over list, at most `limit` at a time; the results keep the order. Rejects with the first error. */
async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < list.length) {
      const i = next++;
      try { out[i] = await fn(list[i], i); } catch (e) { failed = true; throw e; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
  return out;
}

/**
 * createSyncEngine({ store, transport, now, setTimer, clearTimer, log, intervals, platform, random })
 *   store      a store from createStore() (sync controls via getSyncControl)
 *   transport  a DriveTransport (transport.js)
 *   now        () => wall ms (default Date.now)
 *   setTimer / clearTimer   (fn, ms) => handle / (handle) => void (default setTimeout/clearTimeout)
 *   log        (level, message, detail) => void (default: silent)
 *   intervals  overrides of DEFAULT_INTERVALS
 *   platform   'web' | 'desktop' | 'android' | 'ios' (device file only)
 *   random     () => [0,1) for backoff jitter
 *   blobCache  the local receipt blob cache (default getBlobCache(store))
 *   hash       (string) => Promise<hex sha256> (default Web Crypto sha256Hex)
 *   lock       (name, fn) => Promise of fn's result: an exclusive lock held for
 *              every sync cycle (see ONE ENGINE PER STORE). Default runUnlocked.
 *   instanceId this engine instance's id in `writer` (default 8 random hex chars)
 */
export function createSyncEngine(opts = {}) {
  const store = opts.store;
  const control = getSyncControl(store);
  if (!control) throw new Error('createSyncEngine: store has no sync controls');
  const transport = assertTransport(opts.transport);
  const now = opts.now || (() => Date.now());
  const setTimer = opts.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer || ((h) => clearTimeout(h));
  const log = opts.log || (() => {});
  const random = opts.random || Math.random;
  const platform = opts.platform || 'web';
  const iv = Object.assign({}, DEFAULT_INTERVALS, opts.intervals || {});
  const blobCache = opts.blobCache || getBlobCache(store);
  const hash = opts.hash || sha256Hex;
  const lock = opts.lock || runUnlocked;
  const owner = opts.instanceId || randomHex(8);
  let saves = 0;

  let st = null; // engine bookkeeping, loaded lazily
  let started = false;
  let visible = true;
  let loopTimer = null;
  let pushTimer = null;
  let pushFirstAt = 0;
  let attempt = 0;
  let unsubOutbox = null;
  const listeners = new Set();
  const status = { state: 'idle', enabled: control.isSyncEnabled(), lastSyncedAt: null, lastError: null, pendingOps: control.outboxSize(), nextRetryAt: null };

  let chain = Promise.resolve();
  let queued = null;

  const iso = (ms) => new Date(ms).toISOString();

  // ---- state persistence ---------------------------------------------------
  async function loadState() {
    if (st) return st;
    const snap = await store.doc(ENGINE_STATE_PATH).get();
    const saved = snap.exists ? snap.data() : null;
    st = freshState();
    if (saved && saved.v === 1) {
      Object.keys(st).forEach((k) => { if (saved[k] !== undefined) st[k] = clone(saved[k]); });
    }
    return st;
  }

  function saveState() {
    if (!st) return Promise.resolve();
    saves += 1;
    st.writer = { owner, n: saves };
    return store.doc(ENGINE_STATE_PATH).set(clone(st));
  }

  // Inside the lock, first thing of every cycle (see ONE ENGINE PER STORE).
  async function refreshState() {
    if (typeof control.readPersisted !== 'function') return loadState();
    const disk = await control.readPersisted(ENGINE_STATE_PATH);
    const mem = await store.doc(ENGINE_STATE_PATH).get();
    const memWriter = mem.exists ? (mem.data() || {}).writer : null;
    const diskWriter = disk ? disk.writer : null;
    if (!sameWriter(diskWriter, memWriter)) {
      log('info', 'another sync engine ran on this store; reloading local data');
      await control.reloadFromDisk();
      st = null;
    }
    return loadState();
  }

  async function selfId() {
    return (await control.getDevice()).deviceId;
  }

  // ---- status ---------------------------------------------------------------
  function snapshotStatus() {
    status.enabled = control.isSyncEnabled();
    status.pendingOps = control.outboxSize();
    return Object.assign({}, status, { lastError: status.lastError ? Object.assign({}, status.lastError) : null });
  }

  function emit() {
    const s = snapshotStatus();
    listeners.forEach((cb) => {
      try { cb(s); } catch (e) { log('warn', 'status listener failed', e); }
    });
  }

  function setState(state, extra) {
    status.state = state;
    if (extra) Object.assign(status, extra);
    emit();
  }

  // ---- read bookkeeping -----------------------------------------------------
  function markRead(fileId, name, deviceId, seq) {
    st.read[fileId] = name;
    st.maxRead[deviceId] = Math.max(st.maxRead[deviceId] || 0, seq);
  }

  function forgetFile(fileId) {
    let known = false;
    if (st.read[fileId] !== undefined) { delete st.read[fileId]; known = true; }
    if (st.others[fileId] !== undefined) { delete st.others[fileId]; known = true; }
    if (st.snapshotId === fileId) known = true;
    if (st.gone.indexOf(fileId) !== -1) known = true;
    else {
      st.gone.push(fileId);
      if (st.gone.length > GONE_LIMIT) st.gone.splice(0, st.gone.length - GONE_LIMIT);
    }
    return known;
  }

  function uncoveredCount() {
    let n = 0;
    Object.keys(st.read).forEach((id) => {
      const p = parseFileName(st.read[id]);
      if (p && p.type === 'batch' && p.seq > (st.snapshotCovers[p.deviceId] || 0)) n += 1;
    });
    return n;
  }

  async function applyOps(ops) {
    let changed = 0;
    for (const op of ops || []) {
      if (await control.applyRemote(op)) changed += 1;
    }
    return changed;
  }

  // ---- full pull ------------------------------------------------------------
  // Downloads everything needed (nothing is applied), so Replace can wipe only
  // after a successful download. readers: batches read at the same time.
  async function fetchFull(cur, me, force, readers = 1) {
    const token = await transport.getStartPageToken();
    const files = await transport.listFiles();
    const { batches, snapshots, devices } = classifyFiles(files);
    const plan = { token, files, batches: [], skipped: [], snapshot: null, snapshotMeta: null, missing: false, ownMax: 0 };
    batches.forEach((b) => { if (b.deviceId === me) plan.ownMax = Math.max(plan.ownMax, b.seq); });
    plan.others = {};
    snapshots.forEach((s) => { plan.others[s.file.id] = s.file.name; });
    devices.forEach((d) => { plan.others[d.file.id] = d.file.name; });
    // Receipt blobs are remembered too, so their later GC removal is a known file (no forced full pull).
    files.forEach((f) => { if (f && parseBlobName(f.name)) plan.others[f.id] = f.name; });
    const newest = snapshots[0];
    let covers = null;
    if (newest && (force || !cur.initialized || newest.n > cur.snapshotN)) {
      const snap = await transport.readFile(newest.file.id);
      if (!isSnapshot(snap)) throw createDriveError('corrupt', 'Snapshot ' + newest.file.name + ' is not readable');
      plan.snapshotMeta = { n: newest.n, id: newest.file.id, covers: Object.assign({}, snap.covers) };
      const needed = force || !cur.initialized || Object.keys(snap.covers).some((d) => snap.covers[d] > (cur.maxRead[d] || 0));
      if (needed) { plan.snapshot = snap; covers = snap.covers; }
    }
    const wanted = [];
    for (const b of batches) {
      if (cur.read[b.file.id] !== undefined) continue;
      if (covers && b.seq <= (covers[b.deviceId] || 0)) plan.skipped.push(b);
      else wanted.push(b);
    }
    const loaded = await mapLimit(wanted, readers, async (b) => {
      try {
        return { b, data: await transport.readFile(b.file.id) };
      } catch (e) {
        if (classifyError(e) !== 'not_found') throw e;
        plan.missing = true;
        return null;
      }
    });
    plan.batches = loaded.filter(Boolean);
    return plan;
  }

  async function fetchFullRetrying(cur, me, force, readers) {
    let forced = !!force;
    for (let i = 1; ; i++) {
      let plan;
      try {
        plan = await fetchFull(cur, me, forced, readers);
      } catch (e) {
        if (classifyError(e) === 'not_found' && i < 3) { forced = true; continue; }
        throw e;
      }
      if (!plan.missing || i >= 3) {
        if (plan.missing) log('warn', 'full pull: some batches vanished during the listing; continuing');
        return plan;
      }
      forced = true;
    }
  }

  async function applyPlan(plan) {
    if (plan.snapshot) {
      await applyOps(plan.snapshot.ops);
      Object.keys(plan.snapshot.covers).forEach((d) => {
        st.maxRead[d] = Math.max(st.maxRead[d] || 0, plan.snapshot.covers[d]);
      });
    }
    if (plan.snapshotMeta && plan.snapshotMeta.n >= st.snapshotN) {
      st.snapshotN = plan.snapshotMeta.n;
      st.snapshotId = plan.snapshotMeta.id;
      st.snapshotCovers = plan.snapshotMeta.covers;
    }
    for (const { b, data } of plan.batches) {
      if (isBatch(data)) await applyOps(data.ops);
      else log('warn', 'skipping malformed batch ' + b.file.name);
      markRead(b.file.id, b.file.name, b.deviceId, b.seq);
    }
    plan.skipped.forEach((b) => markRead(b.file.id, b.file.name, b.deviceId, b.seq));
    const listed = new Set(plan.files.map((f) => f.id));
    Object.keys(st.read).forEach((id) => { if (!listed.has(id)) delete st.read[id]; });
    st.others = plan.others;
    st.nextSeq = Math.max(st.nextSeq, plan.ownMax + 1);
    st.pageToken = plan.token;
    st.initialized = true;
  }

  async function pullFull(force) {
    const me = await selfId();
    const plan = await fetchFullRetrying(st, me, force);
    await applyPlan(plan);
  }

  // ---- incremental pull -----------------------------------------------------
  async function pullIncremental() {
    const me = await selfId();
    let token = st.pageToken;
    const found = new Map();
    const removed = new Set();
    let finalToken = null;
    let needFull = false;
    for (let pages = 0; ; pages++) {
      if (pages > 10000) throw createDriveError('server', 'changes.list did not end');
      let page;
      try {
        page = await transport.listChanges(token);
      } catch (e) {
        if (classifyError(e) === 'invalid_token') {
          log('info', 'page token rejected; full listing');
          st.pageToken = null;
          return pullFull(false);
        }
        throw e;
      }
      (page && page.changes || []).forEach((ch) => {
        if (!ch || !ch.fileId) return;
        if (ch.removed || !ch.file) { removed.add(ch.fileId); return; }
        const p = parseFileName(ch.file.name);
        if (!p) return;
        if (p.type === 'batch') {
          if (st.read[ch.fileId] !== undefined) return;
          if (p.deviceId === me) { markRead(ch.fileId, ch.file.name, me, p.seq); return; }
          found.set(ch.fileId, { file: Object.assign({ id: ch.fileId }, ch.file), deviceId: p.deviceId, seq: p.seq });
        } else if (p.type === 'snapshot' || p.type === 'device' || parseBlobName(ch.file.name)) {
          st.others[ch.fileId] = ch.file.name;
        }
      });
      if (page && page.newStartPageToken) { finalToken = page.newStartPageToken; break; }
      if (!page || !page.nextPageToken) { finalToken = token; break; }
      token = page.nextPageToken;
    }
    removed.forEach((id) => {
      if (found.has(id)) { found.delete(id); needFull = true; return; } // removed before we read it
      if (!forgetFile(id)) needFull = true; // a file we never saw: it may have been a batch
    });
    const list = Array.from(found.values()).sort((a, b) => (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : a.seq - b.seq));
    for (const f of list) {
      if (st.read[f.file.id] !== undefined) continue;
      let data;
      try {
        data = await transport.readFile(f.file.id);
      } catch (e) {
        if (classifyError(e) === 'not_found') { needFull = true; continue; }
        throw e;
      }
      if (isBatch(data)) await applyOps(data.ops);
      else log('warn', 'skipping malformed batch ' + f.file.name);
      markRead(f.file.id, f.file.name, f.deviceId, f.seq);
    }
    if (needFull) {
      log('info', 'a batch vanished before it was read; full pull with snapshot');
      return pullFull(true);
    }
    st.pageToken = finalToken;
  }

  async function pull() {
    if (st.replacePending) return replaceFromDrive();
    if (!st.initialized || !st.pageToken) return pullFull(false);
    return pullIncremental();
  }

  // ---- push -----------------------------------------------------------------
  async function push() {
    const me = await selfId();
    for (let round = 0; round < 1000; round++) {
      const raw = control.drainOutbox(iv.maxOpsPerBatch);
      if (!raw.length) return;
      const { ops, blobs } = await toWireOps(raw, hash); // receipt bytes -> refs
      const plan = planBatches(me, raw, ops, blobs);
      if (plan.rejected.length) {
        // Can never be written (see BATCH SIZE): dropped from the outbox,
        // remembered, reported as 'op_too_large' when the cycle ends.
        const infos = plan.rejected.map((r) => r.info);
        st.rejectedOps = (st.rejectedOps || []).concat(infos).slice(-REJECTED_LIMIT);
        cycleRejected.push(...infos);
        await saveState();
        await control.ackOutbox(infos.map((r) => r.opId));
      }
      const kept = plan.chunks.flatMap((c) => c.ops);
      const keptBlobs = new Map();
      const keptRefs = opReceiptRefs(kept);
      keptRefs.forEach((r) => { if (blobs.has(r)) keptBlobs.set(r, blobs.get(r)); });
      await ensureBlobs(keptBlobs, keptRefs); // blobs exist before any batch points at them
      for (const chunk of plan.chunks) {
        const seq = st.nextSeq;
        st.nextSeq = seq + 1;
        await saveState(); // reserve the seq before the file exists
        const name = batchName(me, seq);
        const res = await transport.createFile(name, { v: PROTOCOL_VERSION, deviceId: me, seq, createdAt: iso(now()), ops: chunk.ops });
        markRead(res.id, name, me, seq);
        await saveState();
        await control.ackOutbox(chunk.opIds);
      }
    }
  }

  // Size-aware batching (see BATCH SIZE above). Keeps outbox order. Returns
  // { chunks: [{ ops, opIds, bytes }], rejected: [{ info }] }.
  function planBatches(me, raw, ops, blobs) {
    const limit = iv.maxBatchBytes;
    const envelope = utf8Length(JSON.stringify({ v: PROTOCOL_VERSION, deviceId: me, seq: Number.MAX_SAFE_INTEGER, createdAt: iso(now()), ops: [] }));
    const tooBigBlobs = new Set();
    blobs.forEach((b, sha) => { if (utf8Length(JSON.stringify(b)) > limit) tooBigBlobs.add(sha); });
    const chunks = [];
    const rejected = [];
    let cur = null;
    ops.forEach((op, i) => {
      const bytes = utf8Length(JSON.stringify(op)) + 1; // + the separating comma
      const badBlob = opRefs(op).some((r) => tooBigBlobs.has(r));
      if (envelope + bytes > limit || badBlob) {
        rejected.push({ info: { opId: raw[i].opId, collection: op.collection, id: op.id, hlc: op.hlc, bytes, reason: badBlob ? 'blob_too_large' : 'op_too_large', at: iso(now()) } });
        return;
      }
      if (!cur || cur.bytes + bytes > limit) {
        cur = { ops: [], opIds: [], bytes: envelope };
        chunks.push(cur);
      }
      cur.ops.push(op);
      cur.opIds.push(raw[i].opId);
      cur.bytes += bytes;
    });
    return { chunks, rejected };
  }

  // ---- connect: Replace -----------------------------------------------------
  async function replaceFromDrive() {
    st.replacePending = true;
    await saveState();
    await control.enableSync();
    const me = await selfId();
    const cur = freshCursors();
    const plan = await fetchFullRetrying(cur, me, true); // throws before anything is wiped
    await control.wipeSyncedData();
    Object.assign(st, freshCursors());
    await applyPlan(plan);
    st.replacePending = false;
    await saveState();
  }

  // ---- preview (see PREVIEW above) ------------------------------------------
  // The live docs after a Replace with this plan: ops in applyPlan()'s order, by
  // applyRemote's rule (a strictly higher hlc wins, so the first of a tie stays).
  function countPlan(plan) {
    const best = new Map(); // "<collection>/<id>" -> { collection, kind, hlc }
    const apply = (ops) => ops.forEach((op) => {
      if (!isValidOp(op) || !isSyncedPath(op.collection, op.id)) return;
      const key = op.collection + '/' + op.id;
      const cur = best.get(key);
      if (!cur || compareHlc(op.hlc, cur.hlc) > 0) best.set(key, { collection: op.collection, kind: op.kind, hlc: op.hlc });
    });
    if (plan.snapshot) apply(plan.snapshot.ops);
    plan.batches.forEach(({ data }) => { if (isBatch(data)) apply(data.ops); });
    const counts = { clients: 0, entries: 0, invoices: 0 };
    let empty = true;
    best.forEach((op) => {
      if (op.kind !== 'put') return;
      empty = false;
      if (counts[op.collection] !== undefined) counts[op.collection] += 1;
    });
    return { counts, empty };
  }

  async function previewDevices(files) {
    const own = await control.readPersisted(DOCS.device); // null on a device without an identity; not created here
    const others = classifyFiles(files).devices.filter((d) => !own || d.deviceId !== own.deviceId);
    const read = await mapLimit(others, PREVIEW_READERS, async (d) => {
      try {
        const info = await transport.readFile(d.file.id);
        return info && typeof info === 'object' && !Array.isArray(info) ? { d, info } : null;
      } catch (e) {
        if (classifyError(e) === 'not_found' || (e && e.code === 'bad_content')) return null;
        throw e;
      }
    });
    const text = (v) => (typeof v === 'string' ? v : '');
    const seen = new Set(); // Drive may hold two files of one device: the newest counts
    return read.filter(Boolean).map(({ d, info }) => {
      const updated = Date.parse(info.updated);
      return { id: d.deviceId, name: text(info.name), platform: text(info.platform), lastSeen: Number.isFinite(updated) ? updated : null };
    }).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0))
      .filter((x) => !seen.has(x.id) && seen.add(x.id))
      .map(({ name, platform: on, lastSeen }) => ({ name, platform: on, lastSeen }));
  }

  async function preview() {
    const plan = await fetchFullRetrying(freshCursors(), null, true, PREVIEW_READERS);
    return Object.assign(countPlan(plan), { devices: await previewDevices(plan.files) });
  }

  // ---- device file ----------------------------------------------------------
  async function writeDeviceFile(me) {
    const d = await control.getDevice();
    const body = {
      v: PROTOCOL_VERSION, deviceId: me, name: d.name, platform, lastSeenHlc: control.currentHlc(),
      lastAppliedSeq: Object.assign({}, st.maxRead), pendingOps: control.outboxSize(), updated: iso(now())
    };
    if (st.deviceFileId) {
      try {
        await transport.updateFile(st.deviceFileId, body);
      } catch (e) {
        if (classifyError(e) !== 'not_found') throw e;
        st.deviceFileId = null;
      }
    }
    if (!st.deviceFileId) {
      const existing = (await transport.listFiles({ namePrefix: deviceFileName(me) })).filter((f) => f.name === deviceFileName(me));
      if (existing.length) {
        st.deviceFileId = existing[0].id;
        await transport.updateFile(st.deviceFileId, body);
      } else {
        st.deviceFileId = (await transport.createFile(deviceFileName(me), body)).id;
      }
      st.others[st.deviceFileId] = deviceFileName(me);
    }
    st.lastDeviceFileAt = now();
  }

  // ---- tombstone pruning ----------------------------------------------------
  async function maybePruneTombstones(me) {
    const c = st.pruneCandidate;
    if (!c) {
      if (control.outboxSize() > 0) return;
      const cutoff = now() - iv.tombstoneGraceMs;
      const tombs = control.listTombstones().filter((t) => { const p = parseHlc(t.hlc); return p && p.wall < cutoff; });
      if (!tombs.length) return;
      st.pruneCandidate = { vector: Object.assign({}, st.maxRead), tombs, capturedAt: now() };
      return;
    }
    const files = await transport.listFiles({ namePrefix: 'device-' });
    const devices = classifyFiles(files).devices.filter((d) => d.deviceId !== me);
    for (const d of devices) {
      let info;
      try {
        info = await transport.readFile(d.file.id);
      } catch (e) {
        if (classifyError(e) === 'not_found') continue;
        throw e;
      }
      if (!info || typeof info !== 'object') continue;
      const updated = Date.parse(info.updated);
      if (!Number.isFinite(updated) || now() - updated > iv.deviceExpiryMs) continue; // forgotten device
      if (info.pendingOps !== 0 || !vectorCovers(info.lastAppliedSeq, c.vector)) return;
      const ownSeq = (info.lastAppliedSeq && info.lastAppliedSeq[d.deviceId]) || 0;
      if ((st.maxRead[d.deviceId] || 0) < ownSeq) return;
    }
    const n = await control.removeTombstones(c.tombs);
    log('info', 'pruned ' + n + ' tombstones');
    st.pruneCandidate = null;
  }

  // ---- compaction -----------------------------------------------------------
  async function buildSnapshot(me, n) {
    const ops = [];
    let i = 0;
    function put(collection, id, data) {
      if (!data || !isHlc(data._hlc)) return;
      ops.push({ v: PROTOCOL_VERSION, opId: 's' + n + '-' + me + '-' + (i++), deviceId: me, hlc: data._hlc, collection, id, kind: 'put', data: clone(data) });
    }
    for (const c of syncedCollections()) {
      const snap = await store.collection(c).get();
      snap.docs.map((d) => ({ id: d.id, data: d.data() })).sort((a, b) => (a.id < b.id ? -1 : 1)).forEach((d) => put(c, d.id, d.data));
    }
    const s = await store.doc('settings/main').get();
    if (s.exists) put('settings', 'main', s.data());
    control.listTombstones().forEach((t) => {
      ops.push({ v: PROTOCOL_VERSION, opId: 's' + n + '-' + me + '-' + (i++), deviceId: me, hlc: t.hlc, collection: t.collection, id: t.id, kind: 'delete' });
    });
    const wire = await toWireOps(ops, hash); // no receipt bytes in snapshots either
    await ensureBlobs(wire.blobs, wire.refs);
    return { v: PROTOCOL_VERSION, n, createdBy: me, createdAt: iso(now()), covers: Object.assign({}, st.maxRead), ops: wire.ops };
  }

  async function learnNewestSnapshot(snapshots) {
    const newest = snapshots[0];
    if (!newest || newest.file.id === st.snapshotId) return true;
    try {
      const s = await transport.readFile(newest.file.id);
      if (!isSnapshot(s)) return false;
      if (newest.n >= st.snapshotN) {
        st.snapshotN = newest.n;
        st.snapshotId = newest.file.id;
        st.snapshotCovers = Object.assign({}, s.covers);
      }
      return true;
    } catch (e) {
      if (classifyError(e) === 'not_found') return false;
      throw e;
    }
  }

  async function writeSnapshot(me, batches, snapshots) {
    for (const b of batches) {
      if (st.read[b.file.id] !== undefined) continue;
      let data;
      try {
        data = await transport.readFile(b.file.id);
      } catch (e) {
        if (classifyError(e) === 'not_found') return false; // the listing changed under us; try next time
        throw e;
      }
      if (isBatch(data)) await applyOps(data.ops);
      markRead(b.file.id, b.file.name, b.deviceId, b.seq);
    }
    const n = (snapshots[0] ? snapshots[0].n : 0) + 1;
    const snap = await buildSnapshot(me, n);
    const size = utf8Length(JSON.stringify(snap));
    if (size > iv.maxBatchBytes) {
      log('warn', 'snapshot would be ' + size + ' bytes (limit ' + iv.maxBatchBytes + '); compaction skipped');
      return false;
    }
    const created = await transport.createFile(snapshotName(n), snap);
    let back = null;
    try {
      back = await transport.readFile(created.id);
    } catch (e) {
      if (classifyError(e) !== 'not_found') throw e;
    }
    if (!isSnapshot(back) || back.n !== n || back.ops.length !== snap.ops.length) {
      log('warn', 'new snapshot did not read back; removing it');
      try { await transport.deleteFile(created.id); } catch (e) { /* best effort */ }
      return false;
    }
    st.snapshotN = n;
    st.snapshotId = created.id;
    st.snapshotCovers = Object.assign({}, snap.covers);
    st.others[created.id] = snapshotName(n);
    log('info', 'wrote ' + snapshotName(n) + ' with ' + snap.ops.length + ' ops');
    return true;
  }

  async function cleanup(files) {
    const { batches, snapshots } = classifyFiles(files);
    if (!snapshots.length) return;
    const newestN = snapshots[0].n;
    const coversList = [];
    const referenced = new Set();
    for (const s of snapshots.filter((x) => x.n === newestN)) {
      let data;
      try {
        data = await transport.readFile(s.file.id);
      } catch (e) {
        if (classifyError(e) === 'not_found') continue;
        throw e;
      }
      if (!isSnapshot(data)) return; // an unreadable newest snapshot: delete nothing
      coversList.push(data.covers);
      opReceiptRefs(data.ops).forEach((r) => referenced.add(r));
    }
    if (!coversList.length) return;
    async function del(id) {
      try { await transport.deleteFile(id); } catch (e) { if (classifyError(e) !== 'not_found') throw e; }
      forgetFile(id);
    }
    for (const s of snapshots.filter((x) => x.n < newestN)) await del(s.file.id);
    const covered = minCovers(coversList);
    const cutoff = now() - iv.batchGraceMs;
    for (const b of batches) {
      if (b.seq <= (covered[b.deviceId] || 0) && fileTime(b.file) < cutoff) await del(b.file.id);
    }
    await collectBlobGarbage(files, referenced, cutoff, del);
  }

  // Blob GC (see RECEIPT BLOBS above). `referenced` = refs of the newest snapshot(s).
  async function collectBlobGarbage(files, referenced, cutoff, del) {
    const candidates = (files || []).filter((f) => {
      const sha = parseBlobName(f && f.name);
      return sha && !referenced.has(sha) && fileTime(f) < cutoff;
    });
    if (!candidates.length) return;
    const local = await localReceiptRefs();
    for (const f of candidates) {
      const sha = parseBlobName(f.name);
      if (local.has(sha)) continue;
      await del(f.id);
      if (blobKnown) blobKnown.delete(sha);
      log('info', 'removed unreferenced receipt blob ' + f.name);
    }
  }

  // Every receipt this device's synced expenses point at: refs, and the hash
  // of inline bytes (an inline receipt not pushed yet must never lose its blob).
  async function localReceiptRefs() {
    const refs = new Set();
    const snap = await store.collection('expenses').get();
    for (const d of snap.docs) {
      const data = d.data() || {};
      const r = receiptRefOf(data);
      if (r) refs.add(r);
      if (typeof data.receiptData === 'string' && data.receiptData) refs.add(await hash(data.receiptData));
    }
    const invs = await store.collection('invoices').get();
    for (const d of invs.docs) {
      const data = d.data() || {};
      invoiceReceiptRefs(data).forEach((r) => refs.add(r));
      for (const r of Array.isArray(data.receipts) ? data.receipts : []) {
        if (r && typeof r.dataUrl === 'string' && r.dataUrl) refs.add(await hash(r.dataUrl));
      }
    }
    return refs;
  }

  // ---- receipt blobs: upload ------------------------------------------------
  let blobKnown = null; // Set of sha256 present on Drive; listed at most once per cycle

  async function knownBlobs() {
    if (!blobKnown) {
      const files = await transport.listFiles({ namePrefix: BLOB_PREFIX });
      blobKnown = new Set(files.map((f) => parseBlobName(f && f.name)).filter(Boolean));
    }
    return blobKnown;
  }

  async function ensureBlobs(blobs, refs) {
    const toCheck = new Set([...(blobs ? blobs.keys() : []), ...(refs || [])]);
    if (!toCheck.size) return;
    const known = await knownBlobs();
    for (const sha of toCheck) {
      if (known.has(sha)) continue;
      const body = (blobs && blobs.get(sha)) || blobCache.get(sha);
      if (!body) continue; // a ref this device has no bytes for: its author uploaded it
      await transport.createFile(blobName(sha), { v: 1, sha256: sha, type: body.type || null, dataUrl: body.dataUrl });
      known.add(sha);
    }
  }

  // ---- receipt blobs: download ----------------------------------------------
  const fetching = new Map(); // sha -> Promise (one download per hash at a time)
  const blobMissingAt = new Map(); // sha -> ms when Drive had no valid copy
  let prefetchTask = null;
  let prefetchAgain = false;

  function fetchReceipt(sha) {
    const hit = blobCache.get(sha);
    if (hit) return Promise.resolve(hit);
    if (fetching.has(sha)) return fetching.get(sha);
    const p = (async () => {
      const name = blobName(sha);
      const files = (await transport.listFiles({ namePrefix: name })).filter((f) => f.name === name);
      for (const f of files) {
        let b;
        try {
          b = await transport.readFile(f.id);
        } catch (e) {
          if (classifyError(e) === 'not_found') continue;
          throw e;
        }
        if (await verifyBlobFile(b, sha, hash)) {
          await blobCache.put(b);
          blobMissingAt.delete(sha);
          return blobCache.get(sha);
        }
        log('warn', 'receipt blob ' + name + ' is not valid; ignored');
      }
      blobMissingAt.set(sha, now());
      return null;
    })();
    fetching.set(sha, p);
    const done = () => { fetching.delete(sha); };
    p.then(done, done);
    return p;
  }

  async function missingReceiptRefs() {
    const out = [];
    const snap = await store.collection('expenses').get();
    snap.docs.forEach((d) => {
      const data = d.data() || {};
      const r = receiptRefOf(data);
      if (!r || data.receiptData || blobCache.has(r) || out.indexOf(r) !== -1) return;
      const missingAt = blobMissingAt.get(r);
      if (missingAt !== undefined && now() - missingAt < iv.blobRetryMs) return;
      out.push(r);
    });
    return out;
  }

  async function runPrefetch() {
    let fetched = 0;
    do {
      prefetchAgain = false;
      if (!control.isSyncEnabled()) return fetched;
      const queue = await missingReceiptRefs();
      if (!queue.length) continue;
      let stop = false;
      const worker = async () => {
        while (!stop && queue.length) {
          const sha = queue.shift();
          try {
            if (await fetchReceipt(sha)) fetched += 1;
          } catch (e) {
            stop = true; // offline / rate limit: the next successful pull tries again
            log('info', 'receipt download paused (' + classifyError(e) + ')', e);
          }
        }
      };
      const n = Math.max(1, Math.min(iv.blobFetchConcurrency, queue.length));
      await Promise.all(Array.from({ length: n }, worker));
    } while (prefetchAgain);
    return fetched;
  }

  // Starts the background download of missing receipts (or re-arms a running one).
  function prefetchReceipts() {
    if (prefetchTask) { prefetchAgain = true; return prefetchTask; }
    const task = runPrefetch().catch((e) => { log('warn', 'receipt prefetch failed', e); return 0; });
    prefetchTask = task;
    task.then(() => { if (prefetchTask === task) prefetchTask = null; });
    return task;
  }

  async function compact(me, force) {
    st.lastCompactCheckAt = now();
    let files = await transport.listFiles();
    let { batches, snapshots } = classifyFiles(files);
    if (!(await learnNewestSnapshot(snapshots))) return;
    const uncovered = batches.filter((b) => b.seq > (st.snapshotCovers[b.deviceId] || 0)).length;
    if (force || uncovered > iv.compactThreshold) {
      if (!(await writeSnapshot(me, batches, snapshots))) return;
      files = await transport.listFiles();
    }
    await cleanup(files);
  }

  async function maintenance(me) {
    if (now() - st.lastDeviceFileAt >= iv.deviceFileMs) {
      await writeDeviceFile(me);
      await maybePruneTombstones(me);
    }
    if (now() - st.lastCompactCheckAt >= iv.compactCheckMs) {
      const total = Object.keys(st.read).length;
      const unc = uncoveredCount();
      if (unc > iv.compactThreshold || total > unc) await compact(me, false);
    }
  }

  // ---- the queue ------------------------------------------------------------
  function onError(e) {
    const kind = classifyError(e);
    const lastError = { code: kind === 'retry' ? (e && e.code) || 'unknown' : kind, message: (e && e.message) || String(e), status: e && e.status };
    if (kind === 'auth') {
      attempt = 0;
      setState('error', { lastError, nextRetryAt: null });
      return null;
    }
    attempt += 1;
    const delay = backoffDelay(attempt, { baseMs: iv.backoffBaseMs, maxMs: iv.backoffMaxMs, random });
    setState(kind === 'offline' ? 'offline' : 'backoff', { lastError, nextRetryAt: now() + delay });
    log('warn', 'sync failed (' + lastError.code + '); retry in ' + delay + ' ms', e);
    return delay;
  }

  let retryDelay = null;
  const cycleRejected = []; // ops rejected as too large in the running cycle

  // Only an auth error stops the loop; 'op_too_large' is reported but sync goes on.
  function stoppedByError() {
    return status.state === 'error' && !(status.lastError && status.lastError.code === 'op_too_large');
  }

  async function execute(kinds) {
    await refreshState();
    if (kinds.has('disconnect')) return doDisconnect();
    if (kinds.has('device')) { st.lastDeviceFileAt = 0; kinds.add('sync'); } // announceDevice (feature 7)
    if (kinds.has('merge')) await prepareMerge();
    if (kinds.has('replace')) { st.replacePending = true; await saveState(); }
    if (!control.isSyncEnabled() && !st.replacePending) {
      setState('idle', { nextRetryAt: null });
      return snapshotStatus();
    }
    setState('syncing');
    blobKnown = null; // blob files are listed at most once per cycle
    const full = kinds.has('sync') || kinds.has('merge') || kinds.has('replace');
    try {
      if (full || kinds.has('pull')) await pull();
      if (full || kinds.has('push')) await push();
      if (full) {
        const me = await selfId();
        if (kinds.has('merge') || kinds.has('replace')) st.lastDeviceFileAt = 0;
        await maintenance(me);
      }
      attempt = 0;
      retryDelay = null;
      if (full || kinds.has('pull')) prefetchReceipts(); // background: never part of this cycle's result
      status.lastSyncedAt = now();
      if (cycleRejected.length) {
        const list = cycleRejected.splice(0);
        const message = list.length + ' change' + (list.length === 1 ? ' is' : 's are') + ' too large to sync (limit ' + iv.maxBatchBytes +
          ' bytes) and stay on this device only: ' + list.map((r) => r.collection + '/' + r.id).join(', ');
        setState('error', { lastError: { code: 'op_too_large', message, ops: list.map((r) => Object.assign({}, r)) }, nextRetryAt: null });
      } else {
        setState('idle', { lastError: null, nextRetryAt: null });
      }
    } catch (e) {
      cycleRejected.length = 0;
      retryDelay = onError(e);
    }
    try { await saveState(); } catch (e) { log('warn', 'could not save sync state', e); }
    schedule();
    return snapshotStatus();
  }

  async function prepareMerge() {
    await control.enableSync();
    await control.bootstrapOutbox();
    Object.assign(st, freshCursors(), { replacePending: false, pruneCandidate: null });
    await saveState();
  }

  async function doDisconnect() {
    await control.disableSync();
    Object.assign(st, freshCursors(), { replacePending: false, pruneCandidate: null, lastDeviceFileAt: 0, lastCompactCheckAt: 0 });
    await saveState();
    attempt = 0;
    retryDelay = null;
    clearLoop();
    clearPush();
    setState('idle', { lastError: null, nextRetryAt: null });
    return snapshotStatus();
  }

  function enqueue(kind) {
    if (queued) {
      queued.kinds.add(kind);
      return queued.promise;
    }
    const q = { kinds: new Set([kind]) };
    q.promise = chain.then(() => {
      queued = null;
      return lock(SYNC_LOCK_NAME, () => execute(q.kinds));
    }).catch((e) => {
      // execute handles sync errors itself; this is a local storage failure.
      log('error', 'sync cycle failed', e);
      onError(e);
      return snapshotStatus();
    });
    chain = q.promise;
    queued = q;
    return q.promise;
  }

  // ---- timers ---------------------------------------------------------------
  function clearLoop() {
    if (loopTimer !== null) { clearTimer(loopTimer); loopTimer = null; }
  }
  function clearPush() {
    if (pushTimer !== null) { clearTimer(pushTimer); pushTimer = null; }
    pushFirstAt = 0;
  }

  function schedule() {
    clearLoop();
    if (!started || !control.isSyncEnabled()) return;
    if (stoppedByError()) return; // auth: wait for syncNow / re-sign-in
    const delay = (status.state === 'backoff' || status.state === 'offline') && retryDelay !== null
      ? retryDelay
      : (visible ? iv.pollVisibleMs : iv.pollHiddenMs);
    loopTimer = setTimer(() => { loopTimer = null; enqueue('sync'); }, delay);
  }

  function onOutboxChange() {
    emit();
    if (!started || !control.isSyncEnabled() || control.outboxSize() === 0) return;
    if (status.state === 'backoff' || status.state === 'offline' || stoppedByError()) return;
    const t = now();
    if (!pushFirstAt) pushFirstAt = t;
    const wait = Math.max(0, Math.min(iv.pushDebounceMs, pushFirstAt + iv.pushMaxWaitMs - t));
    if (pushTimer !== null) clearTimer(pushTimer);
    pushTimer = setTimer(() => { pushTimer = null; pushFirstAt = 0; enqueue('push'); }, wait);
  }

  // ---- public API -----------------------------------------------------------
  const engine = {
    /** Starts polling (and the outbox debounce). Does nothing visible while sync is disabled. */
    start() {
      if (started) return;
      started = true;
      unsubOutbox = store.collection('sync_outbox').onSnapshot(() => onOutboxChange());
      if (control.isSyncEnabled()) enqueue('sync');
    },
    /** Stops timers and the outbox listener. A cycle already running finishes. */
    stop() {
      started = false;
      clearLoop();
      clearPush();
      if (unsubOutbox) { unsubOutbox(); unsubOutbox = null; }
    },
    /** Pull then push (plus device file / compaction / pruning when due). Resolves the status; never rejects. */
    syncNow() {
      return enqueue('sync');
    },
    /** Pull only (before invoice Generate). Resolves the status; check status.state === 'idle'. */
    forcePull() {
      return enqueue('pull');
    },
    /**
     * First sign-in on this device. mode 'merge': enableSync + bootstrapOutbox
     * + full pull + push. mode 'replace': download the Drive copy, then wipe
     * this device's synced data (never state/timer or local/*), apply the
     * download; nothing is wiped if the download fails (retried by the loop).
     * Resolves the status.
     */
    connect({ mode } = {}) {
      if (mode !== 'merge' && mode !== 'replace') return Promise.reject(new Error("connect: mode must be 'merge' or 'replace'"));
      return enqueue(mode);
    },
    /**
     * A full sync that also rewrites this device's file on Drive now (e.g. after
     * the device was renamed), instead of waiting for deviceFileMs. Resolves the
     * status. (Additive, sync feature 7.)
     */
    announceDevice() {
      return enqueue('device');
    },
    /** Disables sync, keeps all data, clears the saved token and read cursors. */
    disconnect() {
      return enqueue('disconnect');
    },
    /** visible: poll every pollVisibleMs and sync now; hidden: poll every pollHiddenMs. */
    setVisibility(v) {
      const was = visible;
      visible = !!v;
      if (!started) return;
      if (visible && !was && (status.state === 'idle' || status.state === 'offline')) enqueue('sync');
      else if (status.state !== 'syncing') schedule();
    },
    status() {
      return snapshotStatus();
    },
    /** cb(status) on every change. Returns an unsubscribe function. */
    onStatus(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    /** Writes a snapshot now (when connected) and cleans up; for tests and tools. */
    compactNow() {
      const p = chain.then(() => lock(SYNC_LOCK_NAME, async () => {
        await refreshState();
        if (!control.isSyncEnabled()) return false;
        blobKnown = null;
        await compact(await selfId(), true);
        await saveState();
        return true;
      }));
      chain = p.catch(() => {});
      return p;
    },
    /**
     * What is on Drive, without changing anything here or there (see PREVIEW).
     * Resolves { counts: { clients, entries, invoices }, empty, devices: [{ name,
     * platform, lastSeen }] }: the records this device would hold after
     * connect({ mode: 'replace' }), and the other devices, newest first
     * (lastSeen: ms or null). empty = "no Billable data": Drive holds no live
     * synced record at all. Expenses and settings count as data too: someone
     * who only filled in their business details has something to restore, while
     * files that hold nothing but deletes (or only device files) do not.
     * Rejects with the transport error (code 'offline', 'auth', ...).
     */
    previewRemote() {
      const p = chain.then(() => lock(SYNC_LOCK_NAME, preview));
      chain = p.catch(() => {});
      return p;
    },
    /**
     * True once this connection's first full download was applied. After
     * connect({ mode: 'replace' }) false means that nothing was replaced yet
     * (replacePending: the loop tries again until disconnect()).
     */
    hasDownloaded() {
      return !!(st && st.initialized && !st.replacePending);
    },
    /** Resolves when every queued cycle (and the background receipt download it started) has finished. */
    whenIdle() {
      return chain.then(() => prefetchTask).then(() => snapshotStatus());
    },
    /**
     * Downloads receipt blob <sha256> into the local cache (no-op when cached).
     * Resolves { sha256, type, dataUrl }, or null when Drive has no valid copy;
     * rejects on transport errors (offline, auth, ...).
     */
    fetchReceipt(sha) {
      return fetchReceipt(sha);
    },
    /** Starts the background download of every missing receipt; resolves the number fetched. */
    prefetchReceipts() {
      return prefetchReceipts();
    },
    /** What src/lib/receipts.js resolves receiptRefs with: setReceiptSource(engine.receiptSource()). */
    receiptSource() {
      return { get: (sha) => blobCache.get(sha), fetch: (sha) => fetchReceipt(sha) };
    },
    /** Ops dropped as too large to sync ([{ opId, collection, id, hlc, bytes, reason, at }], last 100). */
    async rejectedOps() {
      await loadState();
      return clone(st.rejectedOps || []);
    },
    /** A copy of the engine bookkeeping (diagnostics and tests). */
    async debugState() {
      await loadState();
      return clone(st);
    }
  };
  return engine;
}
