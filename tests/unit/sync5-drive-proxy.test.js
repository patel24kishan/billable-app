// @vitest-environment node
// Phase 7 feature 5: the main-process Drive proxy (electron/driveProxy.js):
// strict descriptor validation, the fixed upstream (smoke-only override), the
// bearer token added in main, refresh-once on 401, offline as status 0, and a
// real round trip against the local fake Drive HTTP server.
import { describe, it, expect } from 'vitest';
import {
  DRIVE_BASE_URL, MAX_BODY_BYTES, validateDriveRequest, resolveDriveBaseUrl, createDriveProxy
} from '../../electron/driveProxy.js';
import { startFakeDriveServer } from '../../scripts/fakeDriveServer.mjs';
import { buildMultipart } from '../../src/sync/driveRest.js';

const S = { spaces: 'appDataFolder' };
const mp = buildMultipart({ name: 'ops-a-1.json', parents: ['appDataFolder'] }, { v: 1 });

const ALLOWED = [
  ['list files', { method: 'GET', path: '/drive/v3/files', query: { ...S, q: "trashed = false and name contains 'ops-'", pageSize: '1000', fields: 'nextPageToken,files(id,name)', pageToken: 'lp2' } }],
  ['numeric pageSize', { method: 'GET', path: '/drive/v3/files', query: { ...S, pageSize: 1000 } }],
  ['read media', { method: 'GET', path: '/drive/v3/files/1AbC_d-9', query: { alt: 'media' } }],
  ['delete', { method: 'DELETE', path: '/drive/v3/files/f12', query: {}, headers: {} }],
  ['multipart create', { method: 'POST', path: '/upload/drive/v3/files', query: { uploadType: 'multipart', fields: 'id,name' }, headers: { 'Content-Type': mp.contentType }, body: mp.body }],
  ['media update', { method: 'PATCH', path: '/upload/drive/v3/files/f3', query: { uploadType: 'media', fields: 'id' }, headers: { 'content-type': 'application/json; charset=UTF-8' }, body: '{"a":1}' }],
  ['changes', { method: 'GET', path: '/drive/v3/changes', query: { ...S, pageToken: '17', pageSize: '1000', fields: 'nextPageToken,newStartPageToken,changes(fileId,removed)' } }],
  ['start token', { method: 'GET', path: '/drive/v3/changes/startPageToken', query: S }]
];

const big = 'x'.repeat(MAX_BODY_BYTES + 1);
const REJECTED = [
  ['not an object', null],
  ['array', []],
  ['unknown field', { method: 'GET', path: '/drive/v3/files', query: S, url: 'https://evil.test' }],
  ['PUT', { method: 'PUT', path: '/drive/v3/files', query: S }],
  ['lowercase method', { method: 'get', path: '/drive/v3/files', query: S }],
  ['HEAD', { method: 'HEAD', path: '/drive/v3/files', query: S }],
  ['token endpoint', { method: 'POST', path: '/oauth2/v4/token', headers: { 'Content-Type': 'application/json' }, body: '{}' }],
  ['other API', { method: 'GET', path: '/gmail/v1/users/me/messages' }],
  ['drive v2', { method: 'GET', path: '/drive/v2/files', query: S }],
  ['absolute URL as path', { method: 'GET', path: 'https://evil.test/drive/v3/files', query: S }],
  ['trailing slash', { method: 'GET', path: '/drive/v3/files/', query: S }],
  ['nested path', { method: 'GET', path: '/drive/v3/files/abc/permissions' }],
  ['traversal id', { method: 'GET', path: '/drive/v3/files/..', query: { alt: 'media' } }],
  ['encoded id', { method: 'GET', path: '/drive/v3/files/a%2Fb', query: { alt: 'media' } }],
  ['id with query chars', { method: 'GET', path: '/drive/v3/files/a?alt=media' }],
  ['POST on files list', { method: 'POST', path: '/drive/v3/files', query: S, headers: { 'Content-Type': 'application/json' }, body: '{}' }],
  ['PATCH metadata (not upload)', { method: 'PATCH', path: '/drive/v3/files/f1', headers: { 'Content-Type': 'application/json' }, body: '{}' }],
  ['GET on upload', { method: 'GET', path: '/upload/drive/v3/files', query: { uploadType: 'multipart' } }],
  ['DELETE on changes', { method: 'DELETE', path: '/drive/v3/changes', query: S }],
  ['query key not allowed', { method: 'GET', path: '/drive/v3/files', query: { ...S, corpora: 'allDrives' } }],
  ['key from another route', { method: 'GET', path: '/drive/v3/files/f1', query: { alt: 'media', uploadType: 'media' } }],
  ['spaces=drive', { method: 'GET', path: '/drive/v3/files', query: { spaces: 'drive' } }],
  ['spaces missing', { method: 'GET', path: '/drive/v3/files', query: {} }],
  ['alt=json', { method: 'GET', path: '/drive/v3/files/f1', query: { alt: 'json' } }],
  ['uploadType=resumable', { method: 'POST', path: '/upload/drive/v3/files', query: { uploadType: 'resumable' }, headers: { 'Content-Type': mp.contentType }, body: mp.body }],
  ['uploadType missing', { method: 'PATCH', path: '/upload/drive/v3/files/f1', query: {}, headers: { 'Content-Type': 'application/json' }, body: '{}' }],
  ['bad pageSize', { method: 'GET', path: '/drive/v3/files', query: { ...S, pageSize: '0' } }],
  ['object query value', { method: 'GET', path: '/drive/v3/files', query: { ...S, q: { $ne: 1 } } }],
  ['huge query value', { method: 'GET', path: '/drive/v3/files', query: { ...S, q: 'a'.repeat(5000) } }],
  ['Authorization header', { method: 'GET', path: '/drive/v3/files', query: S, headers: { Authorization: 'Bearer stolen' } }],
  ['Cookie header', { method: 'GET', path: '/drive/v3/files', query: S, headers: { Cookie: 'a=b' } }],
  ['X-HTTP-Method-Override', { method: 'GET', path: '/drive/v3/files', query: S, headers: { 'X-HTTP-Method-Override': 'DELETE' } }],
  ['two Content-Types', { method: 'PATCH', path: '/upload/drive/v3/files/f1', query: { uploadType: 'media' }, headers: { 'Content-Type': 'application/json', 'content-type': 'application/json' }, body: '{}' }],
  ['text/html Content-Type', { method: 'PATCH', path: '/upload/drive/v3/files/f1', query: { uploadType: 'media' }, headers: { 'Content-Type': 'text/html' }, body: '<b>' }],
  ['header injection', { method: 'PATCH', path: '/upload/drive/v3/files/f1', query: { uploadType: 'media' }, headers: { 'Content-Type': 'application/json\r\nAuthorization: x' }, body: '{}' }],
  ['create not multipart', { method: 'POST', path: '/upload/drive/v3/files', query: { uploadType: 'media' }, headers: { 'Content-Type': 'application/json' }, body: '{}' }],
  ['body on GET', { method: 'GET', path: '/drive/v3/files', query: S, body: 'x' }],
  ['body on DELETE', { method: 'DELETE', path: '/drive/v3/files/f1', body: 'x' }],
  ['binary body', { method: 'PATCH', path: '/upload/drive/v3/files/f1', query: { uploadType: 'media' }, headers: { 'Content-Type': 'application/json' }, body: new Uint8Array(3) }],
  ['PATCH without body', { method: 'PATCH', path: '/upload/drive/v3/files/f1', query: { uploadType: 'media' }, headers: { 'Content-Type': 'application/json' } }],
  ['PATCH without Content-Type', { method: 'PATCH', path: '/upload/drive/v3/files/f1', query: { uploadType: 'media' }, body: '{}' }],
  ['oversize body', { method: 'PATCH', path: '/upload/drive/v3/files/f1', query: { uploadType: 'media' }, headers: { 'Content-Type': 'application/json' }, body: big }]
];

describe('feature 5: driveRequest validation table', () => {
  it.each(ALLOWED)('allows %s', (_name, d) => {
    expect(() => validateDriveRequest(d)).not.toThrow();
  });

  it.each(REJECTED)('rejects %s', (_name, d) => {
    let err;
    try { validateDriveRequest(d); } catch (e) { err = e; }
    expect(err, 'expected a rejection').toBeTruthy();
    expect(err.code).toBe('invalid_request');
  });

  it('caps the body by UTF-8 bytes, not characters', () => {
    const d = (body) => ({ method: 'PATCH', path: '/upload/drive/v3/files/f1', query: { uploadType: 'media' }, headers: { 'Content-Type': 'application/json' }, body });
    expect(() => validateDriveRequest(d('x'.repeat(MAX_BODY_BYTES)))).not.toThrow();
    // 3 bytes per char: under the cap in characters, over it in bytes
    expect(() => validateDriveRequest(d('€'.repeat(Math.ceil(MAX_BODY_BYTES / 3) + 1)))).toThrow(/larger than 10 MB/);
  });
});

describe('feature 5: upstream base URL (smoke-only override)', () => {
  it('is googleapis.com by default and when the override is set outside a smoke run', () => {
    expect(resolveDriveBaseUrl({ smoke: false, smokeUserDataOk: false })).toEqual({ baseUrl: DRIVE_BASE_URL, smokeOverride: false });
    const r = resolveDriveBaseUrl({ smoke: false, smokeUserDataOk: false, override: 'http://127.0.0.1:4000' });
    expect(r).toMatchObject({ baseUrl: 'https://www.googleapis.com', smokeOverride: false, rejected: true });
    // smoke flag without the temp-userData guard is not enough either
    expect(resolveDriveBaseUrl({ smoke: true, smokeUserDataOk: false, override: 'http://127.0.0.1:4000' })).toMatchObject({ baseUrl: DRIVE_BASE_URL, rejected: true });
  });

  it('in a guarded smoke run accepts only http://127.0.0.1:<port>', () => {
    const ok = resolveDriveBaseUrl({ smoke: true, smokeUserDataOk: true, override: 'http://127.0.0.1:4000/' });
    expect(ok).toEqual({ baseUrl: 'http://127.0.0.1:4000', smokeOverride: true });
    for (const bad of ['https://127.0.0.1:4000', 'http://localhost:4000', 'http://127.0.0.1', 'http://127.0.0.1:4000/drive', 'http://127.0.0.1:4000/?x=1',
      'http://user:pw@127.0.0.1:4000', 'http://10.0.0.1:4000', 'https://evil.example', 'not a url', 'http://127.0.0.1.evil.test:4000']) {
      expect(resolveDriveBaseUrl({ smoke: true, smokeUserDataOk: true, override: bad }), bad).toMatchObject({ baseUrl: DRIVE_BASE_URL, smokeOverride: false, rejected: true });
    }
  });
});

function recorder(responses) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const r = responses.shift();
    if (r instanceof Error) throw r;
    return { status: r.status, text: async () => r.body || '' };
  };
  return { calls, fetch };
}
function fakeAuth({ tokens = ['t1', 't2'], refreshFails = null } = {}) {
  const a = { calls: [] };
  let i = 0;
  a.getAccessToken = async ({ forceRefresh } = {}) => {
    a.calls.push(!!forceRefresh);
    if (forceRefresh && refreshFails) throw Object.assign(new Error('nope'), { code: refreshFails });
    if (forceRefresh) i++;
    return tokens[i];
  };
  return a;
}
const LIST = { method: 'GET', path: '/drive/v3/files', query: { spaces: 'appDataFolder', q: "name contains 'ops-'" } };

describe('feature 5: proxy requests', () => {
  it('sends to googleapis.com with the bearer token added in main and returns only { status, body }', async () => {
    const up = recorder([{ status: 200, body: '{"files":[]}' }]);
    const proxy = createDriveProxy({ fetch: up.fetch, auth: fakeAuth() });
    const r = await proxy.request(LIST);
    expect(r).toEqual({ status: 200, body: '{"files":[]}' });
    expect(up.calls).toHaveLength(1);
    const u = new URL(up.calls[0].url);
    expect(u.origin).toBe('https://www.googleapis.com');
    expect(u.pathname).toBe('/drive/v3/files');
    expect(u.searchParams.get('q')).toBe("name contains 'ops-'");
    expect(up.calls[0].init.headers).toEqual({ Authorization: 'Bearer t1' });
    expect(up.calls[0].init.redirect).toBe('manual');
    expect(up.calls[0].init.body).toBeUndefined();
  });

  it('keeps method, Content-Type (multipart boundary) and the string body', async () => {
    const up = recorder([{ status: 200, body: '{"id":"f1","name":"ops-a-1.json"}' }]);
    const proxy = createDriveProxy({ fetch: up.fetch, auth: fakeAuth() });
    await proxy.request(ALLOWED[4][1]);
    expect(up.calls[0].init.method).toBe('POST');
    expect(up.calls[0].init.headers).toEqual({ Authorization: 'Bearer t1', 'Content-Type': mp.contentType });
    expect(up.calls[0].init.body).toBe(mp.body);
  });

  it('on a 401 refreshes once and retries; returns 401 only when the retry fails too', async () => {
    const up = recorder([{ status: 401, body: 'expired' }, { status: 200, body: 'ok' }]);
    const auth = fakeAuth();
    const proxy = createDriveProxy({ fetch: up.fetch, auth });
    await expect(proxy.request(LIST)).resolves.toEqual({ status: 200, body: 'ok' });
    expect(auth.calls).toEqual([false, true]);
    expect(up.calls.map((c) => c.init.headers.Authorization)).toEqual(['Bearer t1', 'Bearer t2']);

    const up2 = recorder([{ status: 401 }, { status: 401, body: 'still' }]);
    const auth2 = fakeAuth();
    await expect(createDriveProxy({ fetch: up2.fetch, auth: auth2 }).request(LIST)).resolves.toMatchObject({ status: 401 });
    expect(up2.calls).toHaveLength(2); // never a third attempt
    expect(auth2.calls).toEqual([false, true]);
  });

  it('a failing refresh returns 401 (auth) without a second upstream call; offline refresh returns 0', async () => {
    const up = recorder([{ status: 401 }]);
    const r = await createDriveProxy({ fetch: up.fetch, auth: fakeAuth({ refreshFails: 'auth' }) }).request(LIST);
    expect(r.status).toBe(401);
    expect(JSON.parse(r.body).error.code).toBe(401);
    expect(up.calls).toHaveLength(1);
    const up2 = recorder([{ status: 401 }]);
    expect((await createDriveProxy({ fetch: up2.fetch, auth: fakeAuth({ refreshFails: 'offline' }) }).request(LIST)).status).toBe(0);
  });

  it('not signed in -> 401 with no upstream call at all', async () => {
    const up = recorder([]);
    const auth = { getAccessToken: async () => { throw Object.assign(new Error('Not signed in'), { code: 'auth' }); } };
    await expect(createDriveProxy({ fetch: up.fetch, auth }).request(LIST)).resolves.toMatchObject({ status: 401 });
    expect(up.calls).toHaveLength(0);
  });

  it('network failure -> { status: 0 }; other statuses pass through unchanged', async () => {
    const up = recorder([new TypeError('fetch failed'), { status: 429, body: 'slow' }, { status: 503, body: '' }, { status: 302, body: '' }]);
    const proxy = createDriveProxy({ fetch: up.fetch, auth: fakeAuth() });
    await expect(proxy.request(LIST)).resolves.toEqual({ status: 0, body: '' });
    await expect(proxy.request(LIST)).resolves.toEqual({ status: 429, body: 'slow' });
    await expect(proxy.request(LIST)).resolves.toEqual({ status: 503, body: '' });
    await expect(proxy.request(LIST)).resolves.toEqual({ status: 302, body: '' });
  });

  it('invalid descriptors reject before any token is fetched or request sent', async () => {
    const up = recorder([]);
    const auth = fakeAuth();
    await expect(createDriveProxy({ fetch: up.fetch, auth }).request({ method: 'GET', path: '/oauth2/v4/token' })).rejects.toMatchObject({ code: 'invalid_request' });
    expect(auth.calls).toEqual([]);
    expect(up.calls).toEqual([]);
  });

  it('round trip against the local fake Drive HTTP server (smoke base URL)', async () => {
    const token = 'fake-token-0123456789';
    const fake = await startFakeDriveServer({ token });
    try {
      const auth = { getAccessToken: async () => token };
      const proxy = createDriveProxy({ fetch: globalThis.fetch, auth, baseUrl: fake.url });
      const created = await proxy.request(ALLOWED[4][1]);
      expect(created.status).toBe(200);
      const id = JSON.parse(created.body).id;
      expect(fake.drive.list('ops-').map((f) => f.name)).toEqual(['ops-a-1.json']);
      const read = await proxy.request({ method: 'GET', path: '/drive/v3/files/' + id, query: { alt: 'media' } });
      expect(JSON.parse(read.body)).toEqual({ v: 1 });
      const wrong = createDriveProxy({ fetch: globalThis.fetch, auth: { getAccessToken: async () => 'wrong-token-000000' }, baseUrl: fake.url });
      expect((await wrong.request(LIST)).status).toBe(401);
    } finally {
      await fake.close();
    }
  });
});
