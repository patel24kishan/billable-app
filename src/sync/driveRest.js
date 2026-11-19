// Google Drive REST implementation of the DriveTransport interface
// (see transport.js). Works on the appDataFolder space only. `fetch` and the
// token source are injected, so the same code runs in the browser (web token
// from googleWebAuth.js) and in the desktop app (token via IPC, feature 5).
//
//   createDriveRestTransport({ fetch, getAccessToken, onAuthError?, baseUrl? })
//
// getAccessToken({ forceRefresh }) -> Promise<string>. A 401 triggers exactly
// one forceRefresh retry; a second 401 (or a failing refresh) becomes 'auth'.
import { createDriveError } from './transport.js';

const SPACE = 'appDataFolder';
const RATE_REASONS = ['userRateLimitExceeded', 'rateLimitExceeded', 'quotaExceeded', 'dailyLimitExceeded'];

function errorReason(body) {
  const e = body && body.error;
  if (!e) return '';
  if (Array.isArray(e.errors) && e.errors[0] && e.errors[0].reason) return e.errors[0].reason;
  if (Array.isArray(e.details)) {
    const d = e.details.find((x) => x && x.reason);
    if (d) return d.reason;
  }
  return typeof e.status === 'string' ? e.status : '';
}

async function readBody(res) {
  let text = '';
  try {
    text = await res.text();
  } catch (e) {
    return { text: '', json: undefined };
  }
  try {
    return { text, json: text ? JSON.parse(text) : undefined };
  } catch (e) {
    return { text, json: undefined };
  }
}

/** Builds a multipart/related body (metadata JSON part + content JSON part). */
export function buildMultipart(metadata, content) {
  const metaStr = JSON.stringify(metadata);
  const contentStr = JSON.stringify(content === undefined ? null : content);
  let boundary;
  do {
    boundary = 'billable-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  } while (metaStr.includes(boundary) || contentStr.includes(boundary));
  const part = (s) => '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + s + '\r\n';
  const body = part(metaStr) + part(contentStr) + '--' + boundary + '--';
  return { body, contentType: 'multipart/related; boundary=' + boundary };
}

export function createDriveRestTransport({ fetch: fetchFn, getAccessToken, onAuthError, baseUrl = 'https://www.googleapis.com' } = {}) {
  const doFetch = fetchFn || (typeof fetch === 'function' ? (...a) => fetch(...a) : null);
  if (!doFetch) throw new Error('createDriveRestTransport: fetch is required');
  if (typeof getAccessToken !== 'function') throw new Error('createDriveRestTransport: getAccessToken is required');
  const base = baseUrl.replace(/\/+$/, '');

  function authFail(message, status) {
    if (typeof onAuthError === 'function') {
      try { onAuthError(); } catch (e) { /* ignore */ }
    }
    return createDriveError('auth', message || 'Not signed in to Google', status);
  }

  async function token(forceRefresh) {
    let t;
    try {
      t = await getAccessToken({ forceRefresh: !!forceRefresh });
    } catch (e) {
      if (e && e.code === 'offline') throw e;
      if (e && e.code === 'auth') throw authFail(e.message, e.status);
      throw authFail((e && e.message) || 'Could not get a Google access token');
    }
    if (!t) throw authFail('No Google access token');
    return t;
  }

  async function attempt(url, init, forceRefresh) {
    const t = await token(forceRefresh);
    const headers = Object.assign({}, init.headers, { Authorization: 'Bearer ' + t });
    let res;
    try {
      res = await doFetch(url, Object.assign({}, init, { headers }));
    } catch (e) {
      throw createDriveError('offline', (e && e.message) || 'Network unreachable', 0);
    }
    if (!res || !res.status) throw createDriveError('offline', 'Network unreachable', 0);
    return res;
  }

  /** Sends a request; returns the Response when 2xx, otherwise throws a DriveError. */
  async function send(url, init, { invalidTokenStatuses = [], retryServer = false } = {}) {
    let res = await attempt(url, init, false);
    if (res.status === 401) res = await attempt(url, init, true);
    if (res.status >= 500 && retryServer) res = await attempt(url, init, false);
    if (res.status >= 200 && res.status < 300) return res;
    const { json, text } = await readBody(res);
    const status = res.status;
    const reason = errorReason(json);
    const msg = (json && json.error && json.error.message) || text || 'HTTP ' + status;
    if (status === 401) throw authFail(msg, status);
    if (invalidTokenStatuses.includes(status)) throw createDriveError('invalid_token', msg, status);
    if (status === 429) throw createDriveError('rate_limit', msg, status);
    if (status === 403) throw createDriveError(RATE_REASONS.includes(reason) ? 'rate_limit' : 'forbidden', msg, status);
    if (status === 404) throw createDriveError('not_found', msg, status);
    if (status >= 500) throw createDriveError('server', msg, status);
    throw createDriveError('http_' + status, msg, status);
  }

  const jsonOf = (res) => readBody(res).then((r) => r.json);
  const qs = (params) =>
    Object.keys(params)
      .filter((k) => params[k] !== undefined)
      .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(params[k]))
      .join('&');
  const fileUrl = (id) => base + '/drive/v3/files/' + encodeURIComponent(id);
  const GET = { method: 'GET', headers: {} };

  return {
    async listFiles({ namePrefix } = {}) {
      const out = [];
      let pageToken;
      do {
        let query = 'trashed = false';
        if (namePrefix) query += " and name contains '" + String(namePrefix).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
        const url = base + '/drive/v3/files?' + qs({
          spaces: SPACE,
          q: query,
          pageSize: 1000,
          fields: 'nextPageToken,files(id,name,modifiedTime,size)',
          pageToken
        });
        const body = (await jsonOf(await send(url, GET, { retryServer: true }))) || {};
        (body.files || []).forEach((f) => {
          if (namePrefix && !String(f.name).startsWith(namePrefix)) return;
          const item = { id: f.id, name: f.name, modifiedTime: f.modifiedTime };
          if (f.size !== undefined) item.size = Number(f.size);
          out.push(item);
        });
        pageToken = body.nextPageToken;
      } while (pageToken);
      return out;
    },

    async readFile(id) {
      const res = await send(fileUrl(id) + '?alt=media', GET, { retryServer: true });
      const { text } = await readBody(res);
      try {
        return JSON.parse(text);
      } catch (e) {
        throw createDriveError('bad_content', 'File ' + id + ' is not valid JSON');
      }
    },

    async createFile(name, content) {
      const mp = buildMultipart({ name, parents: [SPACE], mimeType: 'application/json' }, content);
      const url = base + '/upload/drive/v3/files?' + qs({ uploadType: 'multipart', fields: 'id,name' });
      // never retried on 5xx: a retry could create a duplicate
      const body = await jsonOf(await send(url, { method: 'POST', headers: { 'Content-Type': mp.contentType }, body: mp.body }));
      return { id: body.id, name: body.name !== undefined ? body.name : name };
    },

    async updateFile(id, content) {
      const url = base + '/upload/drive/v3/files/' + encodeURIComponent(id) + '?' + qs({ uploadType: 'media', fields: 'id' });
      const body = await jsonOf(await send(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify(content === undefined ? null : content)
      }));
      return { id: (body && body.id) || id };
    },

    async deleteFile(id) {
      await send(fileUrl(id), { method: 'DELETE', headers: {} });
    },

    async getStartPageToken() {
      const url = base + '/drive/v3/changes/startPageToken?' + qs({ spaces: SPACE });
      const body = await jsonOf(await send(url, GET, { retryServer: true }));
      return body.startPageToken;
    },

    async listChanges(pageToken) {
      const url = base + '/drive/v3/changes?' + qs({
        pageToken,
        spaces: SPACE,
        pageSize: 1000,
        fields: 'nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,modifiedTime,trashed))'
      });
      const body = (await jsonOf(await send(url, GET, { invalidTokenStatuses: [400, 404, 410], retryServer: true }))) || {};
      const changes = (body.changes || []).map((c) => {
        const removed = !!c.removed || !!(c.file && c.file.trashed);
        const out = { fileId: c.fileId || (c.file && c.file.id), removed };
        if (!removed && c.file) out.file = { id: c.file.id, name: c.file.name, modifiedTime: c.file.modifiedTime };
        return out;
      });
      const page = { changes };
      if (body.nextPageToken) page.nextPageToken = body.nextPageToken;
      else page.newStartPageToken = body.newStartPageToken;
      return page;
    }
  };
}
