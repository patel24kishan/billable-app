// Receipts as Drive blobs (Phase 7, feature 6). Pure helpers plus the
// device-local blob cache. No network here; the engine (engine.js) moves the
// files through the DriveTransport.
//
// Where the bytes live:
//   - On the device that attached a receipt, the expense record keeps its
//     inline `receiptData` (a data URL) exactly as before; the UI and the PDF
//     read it through src/lib/receipts.js.
//   - On Drive, an expense op NEVER carries the bytes. The engine rewrites each
//     outgoing op with toWireOp() at PUSH time (and when it writes a snapshot):
//     `receiptData` is dropped and `receiptRef: <sha256 hex of the data URL
//     string>` is set (receiptType/W/H stay). A cleared receipt (receiptData
//     null) goes out as `receiptRef: null`. Invoice records get the same
//     treatment: each `receipts[]` entry { title, dataUrl, type, width,
//     height } goes out as { title, ref: sha256(dataUrl), type, width, height }.
//     The outbox keeps the plain local record, so capture (syncStore.js) is
//     unchanged, and a locally generated invoice keeps its inline dataUrls.
//   - The bytes are uploaded once per hash as blob-<sha256>.json
//     ({ v:1, sha256, type, dataUrl }, plain JSON so it passes the desktop
//     proxy allowlist) before the batch that references them.
//   - A device that applies a remote op gets a record with `receiptRef` and no
//     `receiptData`. The bytes are downloaded lazily into a LOCAL-ONLY cache
//     (collection `local_blobs`, doc id = sha256; never synced, never
//     wiped by Replace), from which receipts.js resolves them.

import { BLOB_PREFIX, blobName, parseBlobName } from './layout.js';

export { BLOB_PREFIX, blobName, parseBlobName };

/** Local-only collection of downloaded receipt blobs: local_blobs/<sha256> = { sha256, type, dataUrl }. */
export const BLOB_CACHE_COLLECTION = 'local_blobs';

const SHA_RE = /^[0-9a-f]{64}$/;

/** True for a 64-char lowercase hex string. */
export function isSha256(s) {
  return typeof s === 'string' && SHA_RE.test(s);
}

function utf8Bytes(str) {
  // Built here (not with TextEncoder) so the bytes are this realm's Uint8Array
  // in every environment (jsdom's TextEncoder returns a foreign one).
  const s = unescape(encodeURIComponent(String(str)));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Hex SHA-256 of a string's UTF-8 bytes (Web Crypto). */
export async function sha256Hex(str) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) throw new Error('Web Crypto (crypto.subtle) is not available');
  const buf = await subtle.digest('SHA-256', utf8Bytes(str));
  const bytes = new Uint8Array(buf);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
  return hex;
}

/** The content of blob-<sha256>.json. */
export function makeBlobFile(sha256, type, dataUrl) {
  return { v: 1, sha256, type: typeof type === 'string' ? type : null, dataUrl };
}

/** Shape check of a blob file (does not verify the hash). */
export function isBlobFile(b) {
  return !!b && typeof b === 'object' && b.v === 1 && isSha256(b.sha256) && typeof b.dataUrl === 'string' && b.dataUrl.indexOf('data:') === 0;
}

/** True when `b` is a blob file whose dataUrl really hashes to `sha256`. */
export async function verifyBlobFile(b, sha256, hash = sha256Hex) {
  return isBlobFile(b) && b.sha256 === sha256 && (await hash(b.dataUrl)) === sha256;
}

/** The valid receiptRef of a doc (expense data), or null. */
export function receiptRefOf(data) {
  return data && isSha256(data.receiptRef) ? data.receiptRef : null;
}

/**
 * The wire form of one op. Only expense puts that have a `receiptData` key are
 * rewritten (a copy; `op` is never mutated): a non-empty receiptData becomes
 * receiptRef = sha256(receiptData) and the blob to upload is returned; a
 * null/empty one (receipt removed) becomes receiptRef: null. Everything else
 * is returned as is. Resolves { op, blob } (blob null when nothing to upload).
 */
export async function toWireOp(op, hash = sha256Hex) {
  if (op && op.kind === 'put' && op.collection === 'invoices' && op.data && Array.isArray(op.data.receipts)) return invoiceToWire(op, hash);
  if (!op || op.kind !== 'put' || op.collection !== 'expenses' || !op.data || typeof op.data !== 'object') return { op, blob: null, blobs: [] };
  if (!Object.prototype.hasOwnProperty.call(op.data, 'receiptData')) return { op, blob: null, blobs: [] };
  const data = Object.assign({}, op.data);
  const bytes = data.receiptData;
  delete data.receiptData;
  let blob = null;
  if (typeof bytes === 'string' && bytes) {
    const sha = await hash(bytes);
    data.receiptRef = sha;
    blob = makeBlobFile(sha, data.receiptType, bytes);
  } else {
    data.receiptRef = null;
  }
  return { op: Object.assign({}, op, { data }), blob, blobs: blob ? [blob] : [] };
}

// Invoice snapshot receipts (data.receipts[] = { title, dataUrl, type, width,
// height }): on the wire each entry with a dataUrl becomes { title, ref:
// sha256(dataUrl), type, width, height }. Entries that already carry only a
// ref pass through. Untouched (same op) when no entry has a dataUrl.
async function invoiceToWire(op, hash) {
  const list = op.data.receipts;
  if (!list.some((r) => r && typeof r.dataUrl === 'string' && r.dataUrl)) return { op, blob: null, blobs: [] };
  const blobs = [];
  const receipts = [];
  for (const r of list) {
    if (!r || typeof r.dataUrl !== 'string' || !r.dataUrl) { receipts.push(r); continue; }
    const sha = await hash(r.dataUrl);
    const w = Object.assign({}, r, { ref: sha });
    delete w.dataUrl;
    receipts.push(w);
    if (!blobs.some((b) => b.sha256 === sha)) blobs.push(makeBlobFile(sha, r.type, r.dataUrl));
  }
  return { op: Object.assign({}, op, { data: Object.assign({}, op.data, { receipts }) }), blob: blobs[0] || null, blobs };
}

/** The refs of an invoice's receipts[] entries. */
export function invoiceReceiptRefs(data) {
  const out = [];
  ((data && Array.isArray(data.receipts)) ? data.receipts : []).forEach((r) => {
    if (r && isSha256(r.ref) && out.indexOf(r.ref) === -1) out.push(r.ref);
  });
  return out;
}

/** Every blob ref an op's data points at (expense receiptRef, invoice receipts[].ref). */
export function opRefs(op) {
  if (!op || op.kind !== 'put' || !op.data) return [];
  if (op.collection === 'expenses') { const r = receiptRefOf(op.data); return r ? [r] : []; }
  if (op.collection === 'invoices') return invoiceReceiptRefs(op.data);
  return [];
}

/** UTF-8 byte length of a string (no allocation). */
export function utf8Length(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i += 1; }
    else n += 3;
  }
  return n;
}

/**
 * Wire form of a list of ops. Resolves { ops, blobs: Map<sha, blobFile>,
 * refs: Set<sha> } where refs = every receiptRef the wire ops point at
 * (including refs of records that only had a ref locally).
 */
export async function toWireOps(ops, hash = sha256Hex) {
  const out = [];
  const blobs = new Map();
  const refs = new Set();
  for (const op of ops || []) {
    const w = await toWireOp(op, hash);
    out.push(w.op);
    w.blobs.forEach((b) => blobs.set(b.sha256, b));
    opRefs(w.op).forEach((r) => refs.add(r));
  }
  return { ops: out, blobs, refs };
}

/** Every blob ref referenced by put ops in `ops` (expense receipts and invoice receipts). */
export function opReceiptRefs(ops) {
  const refs = new Set();
  (ops || []).forEach((op) => opRefs(op).forEach((r) => refs.add(r)));
  return refs;
}

const caches = new WeakMap();

/**
 * The device-local blob cache of a store (one per store object): an in-memory
 * mirror of local_blobs kept current by onSnapshot, so get() is synchronous.
 *   get(sha) -> { sha256, type, dataUrl } | null
 *   has(sha) -> boolean
 *   put(blobFile) -> Promise (writes local_blobs/<sha>; never synced)
 */
export function getBlobCache(store) {
  let c = caches.get(store);
  if (c) return c;
  const map = new Map();
  const col = store.collection(BLOB_CACHE_COLLECTION);
  col.onSnapshot((snap) => {
    map.clear();
    snap.docs.forEach((d) => map.set(d.id, d.data()));
  }, () => {});
  c = {
    get(sha) {
      const b = map.get(sha);
      return b && typeof b.dataUrl === 'string' ? { sha256: sha, type: b.type || null, dataUrl: b.dataUrl } : null;
    },
    has(sha) {
      return !!(map.get(sha) && map.get(sha).dataUrl);
    },
    put(blob) {
      const rec = { sha256: blob.sha256, type: blob.type || null, dataUrl: blob.dataUrl };
      map.set(blob.sha256, rec);
      return col.doc(blob.sha256).set(rec);
    },
    size() {
      return map.size;
    }
  };
  caches.set(store, c);
  return c;
}
