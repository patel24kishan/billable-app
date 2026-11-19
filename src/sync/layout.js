// Drive file layout and file formats of sync protocol v1, plus small pure
// helpers used by the engine. Pure: no DOM, no storage, no network.
//
// Files in appDataFolder:
//   ops-<deviceId>-<seq>.json   a batch: { v:1, deviceId, seq, createdAt, ops:[SyncOp...] }
//                               seq: per-device integer >= 1, strictly increasing,
//                               never reused; gaps are allowed (a seq reserved
//                               before a push that crashed or failed).
//                               Batches are immutable (created once, never updated).
//   snapshot-<n>.json           { v:1, n, createdBy, createdAt, covers:{<deviceId>:<lastSeqIncluded>},
//                                 ops:[SyncOp...] }  ops = the latest op per synced
//                               doc (put with the full doc) plus one delete op per
//                               tombstone. covers[d] = s: every batch of device d
//                               with seq <= s that existed when the snapshot was
//                               written is reflected in it.
//   device-<deviceId>.json      { v:1, deviceId, name, platform, lastSeenHlc,
//                                 lastAppliedSeq:{<deviceId>:<seq>}, pendingOps, updated }
//   blob-<sha256>.json          a receipt image (feature 6, see blobs.js):
//                               { v:1, sha256, type, dataUrl }; sha256 = hex
//                               SHA-256 of the dataUrl string (UTF-8). Stored
//                               once per content hash, immutable, garbage-
//                               collected only by compaction. Not an op file:
//                               pull ignores it (parseFileName -> { type:'blob' }).
// Any other name is ignored.

export const PROTOCOL_VERSION = 1;

const BATCH_RE = /^ops-(.+)-(\d+)\.json$/;
const SNAP_RE = /^snapshot-(\d+)\.json$/;
const DEVICE_RE = /^device-(.+)\.json$/;

export function batchName(deviceId, seq) {
  return 'ops-' + deviceId + '-' + seq + '.json';
}
export function snapshotName(n) {
  return 'snapshot-' + n + '.json';
}
export function deviceFileName(deviceId) {
  return 'device-' + deviceId + '.json';
}

export const BLOB_PREFIX = 'blob-';
const BLOB_RE = /^blob-([0-9a-f]{64})\.json$/;

/** 'blob-<sha256>.json' (sha256: 64 lowercase hex chars). */
export function blobName(sha256) {
  return BLOB_PREFIX + sha256 + '.json';
}

/** The sha256 of a 'blob-<sha256>.json' name, or null. */
export function parseBlobName(name) {
  const m = typeof name === 'string' ? BLOB_RE.exec(name) : null;
  return m ? m[1] : null;
}

/**
 * { type: 'batch', deviceId, seq } | { type: 'snapshot', n } |
 * { type: 'device', deviceId } | { type: 'blob' } | null for anything else.
 */
export function parseFileName(name) {
  if (typeof name !== 'string') return null;
  let m = BATCH_RE.exec(name);
  if (m) {
    const seq = Number(m[2]);
    return Number.isSafeInteger(seq) && seq >= 1 ? { type: 'batch', deviceId: m[1], seq } : null;
  }
  m = SNAP_RE.exec(name);
  if (m) {
    const n = Number(m[1]);
    return Number.isSafeInteger(n) && n >= 1 ? { type: 'snapshot', n } : null;
  }
  m = DEVICE_RE.exec(name);
  if (m) return { type: 'device', deviceId: m[1] };
  if (name.indexOf('blob-') === 0) return { type: 'blob' };
  return null;
}

/** A batch object (shape check of the envelope only; ops are validated by applyRemote). */
export function isBatch(b) {
  return !!b && typeof b === 'object' && b.v === PROTOCOL_VERSION && Array.isArray(b.ops);
}

/** A snapshot object (envelope + covers). */
export function isSnapshot(s) {
  if (!s || typeof s !== 'object' || s.v !== PROTOCOL_VERSION || !Array.isArray(s.ops)) return false;
  if (!s.covers || typeof s.covers !== 'object' || Array.isArray(s.covers)) return false;
  return Object.keys(s.covers).every((k) => Number.isSafeInteger(s.covers[k]) && s.covers[k] >= 0);
}

function fileTime(f) {
  const t = Date.parse(f && f.modifiedTime);
  return Number.isFinite(t) ? t : 0;
}

/**
 * Splits a file listing into { batches:[{file,deviceId,seq}], snapshots:[{file,n}],
 * devices:[{file,deviceId}] }. Batches sorted by (deviceId, seq); snapshots by
 * n descending, then modifiedTime descending, then id (the first is "the newest").
 */
export function classifyFiles(files) {
  const batches = [];
  const snapshots = [];
  const devices = [];
  (files || []).forEach((file) => {
    const p = parseFileName(file && file.name);
    if (!p) return;
    if (p.type === 'batch') batches.push({ file, deviceId: p.deviceId, seq: p.seq });
    else if (p.type === 'snapshot') snapshots.push({ file, n: p.n });
    else if (p.type === 'device') devices.push({ file, deviceId: p.deviceId });
  });
  batches.sort((a, b) => (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : a.seq - b.seq));
  snapshots.sort((a, b) => b.n - a.n || fileTime(b.file) - fileTime(a.file) || (a.file.id < b.file.id ? -1 : 1));
  return { batches, snapshots, devices };
}

/** Componentwise minimum of several covers maps (a device missing in any map counts as 0). */
export function minCovers(list) {
  if (!list.length) return {};
  const keys = new Set();
  list.forEach((c) => Object.keys(c || {}).forEach((k) => keys.add(k)));
  const out = {};
  keys.forEach((k) => {
    out[k] = list.reduce((m, c) => Math.min(m, (c && c[k]) || 0), Infinity);
  });
  return out;
}

/** True when every device in `need` has have[d] >= need[d]. */
export function vectorCovers(have, need) {
  return Object.keys(need || {}).every((d) => ((have && have[d]) || 0) >= need[d]);
}

/**
 * Exponential backoff with jitter: attempt 1 -> about baseMs, doubling, capped
 * at maxMs; the result is in [cap/2, cap] (equal jitter). random: () => [0,1).
 */
export function backoffDelay(attempt, { baseMs = 5000, maxMs = 300000, random = Math.random } = {}) {
  const k = Math.max(1, Math.floor(attempt) || 1);
  const cap = Math.min(maxMs, baseMs * Math.pow(2, Math.min(k - 1, 30)));
  return Math.round(cap / 2 + (cap / 2) * random());
}

export { fileTime };
