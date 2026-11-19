// The DriveTransport interface (sync protocol v1) and its error contract.
// The engine (engine.js) talks to Google Drive ONLY through this interface.
// Feature 4 implements it with the Drive REST API (appDataFolder space);
// tests use the in-memory fake in tests/helpers/fakeDrive.js.
//
// Every method returns a Promise. All files live in appDataFolder; names are
// NOT unique on Drive (two devices may create the same name), so the engine
// always works with file ids and tolerates duplicate names.
//
/**
 * @typedef {Object} DriveFile
 * @property {string} id             Drive file id.
 * @property {string} name           File name, e.g. "ops-9f2c4a1b7e0d3c55-12.json".
 * @property {string} modifiedTime   RFC 3339 / ISO time of the last modification (server clock).
 * @property {number} [size]         Bytes (optional).
 */
/**
 * @typedef {Object} DriveChange
 * @property {string}  fileId
 * @property {boolean} removed       true when the file was deleted (or trashed); `file` may be absent.
 * @property {DriveFile} [file]      The file's current metadata when not removed.
 */
/**
 * @typedef {Object} DriveChangePage
 * @property {DriveChange[]} changes  May contain the same file twice and arrive in any order.
 * @property {string} [nextPageToken]     More pages follow: call listChanges(nextPageToken).
 * @property {string} [newStartPageToken] Last page: save this token for the next pull.
 */
/**
 * @typedef {Object} DriveTransport
 * @property {(opts?: { namePrefix?: string }) => Promise<DriveFile[]>} listFiles
 *           Every (non-trashed) file in appDataFolder, all pages concatenated;
 *           with namePrefix only files whose name starts with it.
 * @property {(fileId: string) => Promise<any>} readFile
 *           The file content parsed as JSON. Missing file -> DriveError code 'not_found'.
 *           (Receipt blobs, feature 6, are JSON files too: blob-<sha256>.json
 *           { v:1, sha256, type, dataUrl }, so no byte methods are needed.)
 * @property {(name: string, json: any) => Promise<{ id: string, name: string }>} createFile
 *           Creates a NEW file (never overwrites; a duplicate name gives a second file).
 * @property {(fileId: string, json: any) => Promise<{ id: string }>} updateFile
 *           Replaces the content of an existing file. Missing -> 'not_found'.
 * @property {(fileId: string) => Promise<void>} deleteFile
 *           Permanently deletes. Missing -> 'not_found' (the engine treats that as done).
 * @property {() => Promise<string>} getStartPageToken
 * @property {(pageToken: string) => Promise<DriveChangePage>} listChanges
 *           Changes in appDataFolder since the token. A token the server rejects
 *           (expired, malformed) -> DriveError code 'invalid_token'.
 */

/**
 * Error codes a transport must use (on `err.code`, plus the HTTP status on
 * `err.status` when there was a response):
 *   'auth'          401, or no / revoked credentials        -> engine status 'error' (code 'auth'), no auto-retry
 *   'offline'       no network (fetch TypeError, status 0)   -> status 'offline', retried with backoff
 *   'rate_limit'    429, or 403 with reason (user)RateLimitExceeded -> backoff
 *   'server'        5xx                                      -> backoff
 *   'forbidden'     other 403                                -> backoff
 *   'not_found'     404 on a file                            -> handled by the engine (file was compacted away)
 *   'invalid_token' changes.list rejected the page token (400/404/410) -> full listing
 *   anything else                                            -> backoff
 */
export const DRIVE_ERROR_CODES = Object.freeze(['auth', 'offline', 'rate_limit', 'server', 'forbidden', 'not_found', 'invalid_token']);

/** A transport error: an Error with `code` and optional HTTP `status`. */
export function createDriveError(code, message, status) {
  const err = new Error(message || code);
  err.name = 'DriveError';
  err.code = code;
  if (status !== undefined) err.status = status;
  return err;
}

/**
 * The engine's view of an error: 'auth' | 'offline' | 'not_found' |
 * 'invalid_token' | 'retry' (everything else: backoff and try again).
 * Accepts transport DriveErrors and raw HTTP-ish errors ({ status }).
 */
export function classifyError(err) {
  const code = err && err.code;
  const status = err && err.status;
  if (code === 'auth' || status === 401) return 'auth';
  if (code === 'not_found') return 'not_found';
  if (code === 'invalid_token') return 'invalid_token';
  if (code === 'offline' || status === 0) return 'offline';
  if (!code && status === 404) return 'not_found';
  return 'retry';
}

/** Throws unless `t` has every DriveTransport method. */
export function assertTransport(t) {
  const need = ['listFiles', 'readFile', 'createFile', 'updateFile', 'deleteFile', 'getStartPageToken', 'listChanges'];
  const missing = need.filter((m) => !t || typeof t[m] !== 'function');
  if (missing.length) throw new Error('DriveTransport is missing: ' + missing.join(', '));
  return t;
}
