// A tiny fake Google Drive HTTP server implemented as a `fetch` function,
// backed by tests/helpers/fakeDrive.js storage. Used to prove driveRest.js
// honours the DriveTransport contract. Every request is recorded in `calls`.
//
//   const server = createFakeDriveHttp(drive, { filesPageSize: 2, token: 'tok' });
//   server.fetch(url, init)   // inject into createDriveRestTransport
//   server.failNext({ status: 429, body }) / server.offline = true
import { createFakeDrive } from './fakeDrive.js';

function res(status, body, raw) {
  const text = raw !== undefined ? raw : body === undefined ? '' : JSON.stringify(body);
  return { status, ok: status >= 200 && status < 300, text: async () => text, json: async () => JSON.parse(text) };
}
function errBody(status, reason, message) {
  return { error: { code: status, message: message || reason || 'error', errors: reason ? [{ reason }] : [] } };
}

export function parseMultipart(contentType, body) {
  const m = /boundary=(.+)$/.exec(contentType || '');
  if (!m) throw new Error('no boundary');
  const boundary = '--' + m[1];
  const parts = body.split(boundary).slice(1).filter((p) => !p.startsWith('--'));
  return parts.map((p) => {
    const trimmed = p.replace(/^\r\n/, '').replace(/\r\n$/, '');
    const idx = trimmed.indexOf('\r\n\r\n');
    return { headers: trimmed.slice(0, idx), body: trimmed.slice(idx + 4) };
  });
}

export function createFakeDriveHttp(drive = createFakeDrive(), { filesPageSize = 1000, token = 'tok', changesPageSize } = {}) {
  const store = drive.client(changesPageSize ? { pageSize: changesPageSize } : {});
  const server = {
    drive,
    calls: [],
    offline: false,
    validToken: token,
    pending: [],
    failNext(f) { server.pending.push(f); },
    fetch: null
  };
  const listCursors = new Map();

  server.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    const headers = init.headers || {};
    server.calls.push({ url, path: u.pathname, query: Object.fromEntries(u.searchParams), method, headers, body: init.body });
    if (server.offline) throw new TypeError('Failed to fetch');
    if (server.pending.length) {
      const f = server.pending.shift();
      if (f.throw) throw f.throw;
      return res(f.status, f.body !== undefined ? f.body : errBody(f.status, f.reason));
    }
    if (headers.Authorization !== 'Bearer ' + server.validToken) return res(401, errBody(401, 'authError', 'Invalid Credentials'));
    const p = u.pathname;
    const sp = u.searchParams;
    try {
      if (method === 'GET' && p === '/drive/v3/files') {
        const prefixMatch = /name contains '((?:[^'\\]|\\.)*)'/.exec(sp.get('q') || '');
        // Drive's "contains" matches tokens, not just prefixes; emulate a superset
        const needle = prefixMatch ? prefixMatch[1].replace(/\\(.)/g, '$1') : '';
        let all = await store.listFiles({});
        if (needle) all = all.filter((f) => f.name.includes(needle));
        const start = sp.get('pageToken') ? Number(listCursors.get(sp.get('pageToken'))) : 0;
        const size = Math.min(Number(sp.get('pageSize') || 100), filesPageSize);
        const slice = all.slice(start, start + size);
        const out = { files: slice.map((f) => ({ id: f.id, name: f.name, modifiedTime: f.modifiedTime, size: String(f.size) })) };
        if (start + size < all.length) {
          const t = 'lp' + (start + size);
          listCursors.set(t, start + size);
          out.nextPageToken = t;
        }
        return res(200, out);
      }
      let m = /^\/drive\/v3\/files\/([^/]+)$/.exec(p);
      if (m && method === 'GET' && sp.get('alt') === 'media') {
        return res(200, undefined, JSON.stringify(await store.readFile(decodeURIComponent(m[1]))));
      }
      if (m && method === 'DELETE') {
        await store.deleteFile(decodeURIComponent(m[1]));
        return res(204, undefined, '');
      }
      if (p === '/upload/drive/v3/files' && method === 'POST' && sp.get('uploadType') === 'multipart') {
        const parts = parseMultipart(headers['Content-Type'], init.body);
        const meta = JSON.parse(parts[0].body);
        if (!meta.parents || meta.parents[0] !== 'appDataFolder') return res(400, errBody(400, 'badRequest'));
        const r = await store.createFile(meta.name, JSON.parse(parts[1].body));
        return res(200, { id: r.id, name: r.name });
      }
      m = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(p);
      if (m && method === 'PATCH' && sp.get('uploadType') === 'media') {
        const r = await store.updateFile(decodeURIComponent(m[1]), JSON.parse(init.body));
        return res(200, { id: r.id });
      }
      if (p === '/drive/v3/changes/startPageToken') {
        return res(200, { startPageToken: await store.getStartPageToken() });
      }
      if (p === '/drive/v3/changes' && method === 'GET') {
        const page = await store.listChanges(sp.get('pageToken'));
        const out = { changes: page.changes.map((c) => (c.removed ? { fileId: c.fileId, removed: true } : { fileId: c.fileId, removed: false, file: c.file })) };
        if (page.nextPageToken) out.nextPageToken = page.nextPageToken;
        else out.newStartPageToken = page.newStartPageToken;
        return res(200, out);
      }
      return res(404, errBody(404, 'notFound', 'no route ' + method + ' ' + p));
    } catch (e) {
      const status = e.status || (e.code === 'not_found' ? 404 : e.code === 'invalid_token' ? 400 : 500);
      return res(status, errBody(status, undefined, e.message));
    }
  };
  return server;
}
