// Drive HTTP proxy for the renderer (main process only; no Electron imports,
// unit-tested in node).
//
// The renderer never holds a Google token. It sends a request DESCRIPTOR
//   { method, path, query, headers, body }
// over IPC (billable:sync:driveRequest). This module validates it strictly
// against the few Drive v3 calls src/sync/driveRest.js makes, adds the bearer
// token itself, sends it to https://www.googleapis.com and returns only
// { status, body } (the response text) - never a token or a response header.
//
// Auth / 401 contract (see src/sync/desktopBridge.js):
//  - no usable token (not signed in, refresh token revoked) -> { status: 401 }
//  - upstream 401 -> the proxy refreshes the access token ONCE and retries;
//    it returns 401 only when the refresh fails or the retry is also 401.
//    The renderer transport then maps 401 to 'auth' without another refresh.
//  - network failure / Google unreachable -> { status: 0, body: '' } ('offline').
//
// The upstream base URL is fixed to googleapis.com. Only in a smoke run
// (BILLABLE_SMOKE=1 with the temp-userData guard passed) may
// BILLABLE_SMOKE_DRIVE_URL point it at a local fake Drive on 127.0.0.1.

export const DRIVE_BASE_URL = 'https://www.googleapis.com';
export const MAX_BODY_BYTES = 10 * 1024 * 1024; // 10 MB request body
export const MAX_RESPONSE_BYTES = 50 * 1024 * 1024; // 50 MB response text
export const UPSTREAM_TIMEOUT_MS = 60 * 1000;
export const ALLOWED_METHODS = Object.freeze(['GET', 'POST', 'PATCH', 'DELETE']);
// Drive file ids are URL-safe base64-ish; the fake Drive uses f1, f2, ...
export const FILE_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
const MAX_QUERY_VALUE = 4096;
const SPACE = 'appDataFolder';

// One entry per Drive endpoint the transport uses: allowed methods and query keys,
// plus fixed values for keys that must not vary.
const ROUTES = [
  { name: 'files.list', pattern: /^\/drive\/v3\/files$/, methods: ['GET'], query: ['spaces', 'q', 'pageSize', 'fields', 'pageToken', 'orderBy'] },
  { name: 'files.item', pattern: /^\/drive\/v3\/files\/([^/]+)$/, methods: ['GET', 'DELETE'], query: ['alt', 'fields'] },
  { name: 'upload.create', pattern: /^\/upload\/drive\/v3\/files$/, methods: ['POST'], query: ['uploadType', 'fields'] },
  { name: 'upload.update', pattern: /^\/upload\/drive\/v3\/files\/([^/]+)$/, methods: ['PATCH'], query: ['uploadType', 'fields'] },
  { name: 'changes.list', pattern: /^\/drive\/v3\/changes$/, methods: ['GET'], query: ['pageToken', 'spaces', 'pageSize', 'fields', 'includeRemoved'] },
  { name: 'changes.startPageToken', pattern: /^\/drive\/v3\/changes\/startPageToken$/, methods: ['GET'], query: ['spaces'] }
];
const FIXED_QUERY = {
  spaces: (v) => v === SPACE,
  alt: (v) => v === 'media',
  uploadType: (v) => v === 'multipart' || v === 'media',
  pageSize: (v) => /^[1-9][0-9]{0,3}$/.test(v),
  includeRemoved: (v) => v === 'true' || v === 'false'
};
const CONTENT_TYPES = [
  /^application\/json(; ?charset=utf-8)?$/i,
  /^multipart\/related; ?boundary=[A-Za-z0-9'()+_,\-./:=?]{1,70}$/
];
const DESCRIPTOR_KEYS = ['method', 'path', 'query', 'headers', 'body'];

export function invalidRequest(reason) {
  return Object.assign(new Error('Invalid Drive request: ' + reason), { code: 'invalid_request' });
}

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

function utf8Length(s) {
  return typeof Buffer !== 'undefined' ? Buffer.byteLength(s, 'utf8') : new TextEncoder().encode(s).length;
}

/**
 * Validates a renderer descriptor. Returns a normalised
 * { method, path, route, query: [[k, v]...], contentType, body } or throws code 'invalid_request'.
 */
export function validateDriveRequest(desc) {
  if (!isPlainObject(desc)) throw invalidRequest('expected { method, path, query, headers, body }');
  for (const k of Object.keys(desc)) if (!DESCRIPTOR_KEYS.includes(k)) throw invalidRequest('unknown field ' + JSON.stringify(k));

  const method = desc.method;
  if (typeof method !== 'string' || !ALLOWED_METHODS.includes(method)) throw invalidRequest('method not allowed');

  const path = desc.path;
  if (typeof path !== 'string' || path.length > 512) throw invalidRequest('path must be a string');
  let route = null;
  let id = null;
  for (const r of ROUTES) {
    const m = r.pattern.exec(path);
    if (m) { route = r; id = m[1] || null; break; }
  }
  if (!route) throw invalidRequest('path not allowed');
  if (id !== null && !FILE_ID_PATTERN.test(id)) throw invalidRequest('bad file id');
  if (!route.methods.includes(method)) throw invalidRequest(method + ' not allowed on ' + route.name);

  const query = [];
  if (desc.query !== undefined && desc.query !== null) {
    if (!isPlainObject(desc.query)) throw invalidRequest('query must be an object');
    for (const [k, raw] of Object.entries(desc.query)) {
      if (!route.query.includes(k)) throw invalidRequest('query key ' + JSON.stringify(k) + ' not allowed on ' + route.name);
      if (typeof raw !== 'string' && !(typeof raw === 'number' && Number.isFinite(raw))) throw invalidRequest('query value for ' + k + ' must be a string');
      const v = String(raw);
      if (v.length > MAX_QUERY_VALUE) throw invalidRequest('query value for ' + k + ' is too long');
      if (FIXED_QUERY[k] && !FIXED_QUERY[k](v)) throw invalidRequest('query value for ' + k + ' not allowed');
      query.push([k, v]);
    }
  }
  // the routes the transport uses always name the appDataFolder space / upload type
  const has = (k) => query.some(([qk]) => qk === k);
  if ((route.name === 'files.list' || route.name === 'changes.list' || route.name === 'changes.startPageToken') && !has('spaces')) {
    throw invalidRequest('spaces=appDataFolder is required');
  }
  if (route.name.startsWith('upload.') && !has('uploadType')) throw invalidRequest('uploadType is required');

  let contentType = null;
  if (desc.headers !== undefined && desc.headers !== null) {
    if (!isPlainObject(desc.headers)) throw invalidRequest('headers must be an object');
    for (const [k, v] of Object.entries(desc.headers)) {
      if (k.toLowerCase() !== 'content-type') throw invalidRequest('header ' + JSON.stringify(k) + ' not allowed');
      if (contentType !== null) throw invalidRequest('duplicate Content-Type');
      if (typeof v !== 'string' || !CONTENT_TYPES.some((re) => re.test(v))) throw invalidRequest('Content-Type not allowed');
      contentType = v;
    }
  }

  let body = null;
  if (desc.body !== undefined && desc.body !== null) {
    if (method !== 'POST' && method !== 'PATCH') throw invalidRequest('a body is only allowed on POST and PATCH');
    if (typeof desc.body !== 'string') throw invalidRequest('body must be a string');
    if (utf8Length(desc.body) > MAX_BODY_BYTES) throw invalidRequest('body is larger than ' + MAX_BODY_BYTES / (1024 * 1024) + ' MB');
    body = desc.body;
  }
  if ((method === 'POST' || method === 'PATCH') && (body === null || contentType === null)) throw invalidRequest(method + ' needs a body and a Content-Type');
  if (route.name === 'upload.create' && !/^multipart\/related/i.test(contentType)) throw invalidRequest('uploads must be multipart/related');

  return { method, path, route: route.name, query, contentType, body };
}

/**
 * Decides the upstream base URL.
 *  smoke           BILLABLE_SMOKE === '1'
 *  smokeUserDataOk the smoke temp-userData guard accepted the profile folder
 *  override        BILLABLE_SMOKE_DRIVE_URL (may be unset)
 * Returns { baseUrl, smokeOverride, rejected?, reason? }. An override is honoured
 * only in a guarded smoke run and only as http://127.0.0.1:<port> (origin only).
 */
export function resolveDriveBaseUrl({ smoke, smokeUserDataOk, override }) {
  if (override === undefined || override === null || override === '') return { baseUrl: DRIVE_BASE_URL, smokeOverride: false };
  const reject = (reason) => ({ baseUrl: DRIVE_BASE_URL, smokeOverride: false, rejected: true, reason });
  if (!smoke || !smokeUserDataOk) return reject('BILLABLE_SMOKE_DRIVE_URL is ignored outside a smoke run');
  let u;
  try {
    u = new URL(String(override));
  } catch {
    return reject('BILLABLE_SMOKE_DRIVE_URL is not a URL');
  }
  if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || !u.port || u.username || u.password || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) {
    return reject('BILLABLE_SMOKE_DRIVE_URL must be http://127.0.0.1:<port>');
  }
  return { baseUrl: u.origin, smokeOverride: true };
}

const AUTH_BODY = JSON.stringify({ error: { code: 401, message: 'Not signed in to Google', status: 'UNAUTHENTICATED' } });

/**
 * createDriveProxy({ fetch, auth, baseUrl })
 *  fetch  WHATWG fetch (main process)
 *  auth   { getAccessToken({ forceRefresh }) } from googleAuth.js
 * Returns { request(descriptor) -> Promise<{ status, body }> }; rejects only
 * for an invalid descriptor (code 'invalid_request').
 */
export function createDriveProxy({ fetch: fetchFn, auth, baseUrl = DRIVE_BASE_URL, timeoutMs = UPSTREAM_TIMEOUT_MS }) {
  if (typeof fetchFn !== 'function') throw new Error('createDriveProxy: fetch is required');
  const base = String(baseUrl).replace(/\/+$/, '');

  /** The bearer token, or { status } when there is none (401 auth, 0 offline). */
  async function token(forceRefresh) {
    try {
      const t = await auth.getAccessToken({ forceRefresh });
      if (typeof t === 'string' && t) return { token: t };
      return { status: 401 };
    } catch (e) {
      return { status: e && e.code === 'offline' ? 0 : 401 };
    }
  }

  async function send(req, bearer) {
    const qs = req.query.map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
    const url = base + req.path + (qs ? '?' + qs : '');
    const headers = { Authorization: 'Bearer ' + bearer };
    if (req.contentType) headers['Content-Type'] = req.contentType;
    const init = { method: req.method, headers, redirect: 'manual' };
    if (req.body !== null) init.body = req.body;
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') init.signal = AbortSignal.timeout(timeoutMs);
    let res;
    try {
      res = await fetchFn(url, init);
    } catch {
      return { status: 0, body: '' };
    }
    if (!res || typeof res.status !== 'number' || !res.status) return { status: 0, body: '' };
    let text = '';
    try {
      text = await res.text();
    } catch {
      return { status: 0, body: '' };
    }
    if (typeof text !== 'string') text = '';
    if (text.length > MAX_RESPONSE_BYTES) return { status: 502, body: '' };
    return { status: res.status, body: text };
  }

  return {
    async request(descriptor) {
      const req = validateDriveRequest(descriptor);
      let t = await token(false);
      if (!t.token) return { status: t.status, body: t.status === 401 ? AUTH_BODY : '' };
      let res = await send(req, t.token);
      if (res.status === 401) {
        t = await token(true);
        if (!t.token) return { status: t.status, body: t.status === 401 ? AUTH_BODY : '' };
        res = await send(req, t.token);
      }
      return res;
    }
  };
}
