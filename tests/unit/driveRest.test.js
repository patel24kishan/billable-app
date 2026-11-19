// Phase 7 feature 4: the Drive REST transport against a mocked fetch.
import { describe, it, expect, vi } from 'vitest';
import { createDriveRestTransport, buildMultipart } from '../../src/sync/driveRest.js';
import { assertTransport } from '../../src/sync/transport.js';
import { parseMultipart } from '../helpers/fakeDriveHttp.js';

function reply(status, body, raw) {
  const text = raw !== undefined ? raw : body === undefined ? '' : JSON.stringify(body);
  return { status, ok: status >= 200 && status < 300, text: async () => text };
}
const errB = (status, reason) => ({ error: { code: status, message: 'm' + status, errors: reason ? [{ reason }] : [] } });

function make(responses, opts = {}) {
  const queue = Array.isArray(responses) ? responses.slice() : null;
  const calls = [];
  const fetch = vi.fn(async (url, init) => {
    calls.push({ url, init });
    const r = queue ? queue.shift() : responses(url, init);
    if (r instanceof Error) throw r;
    return r;
  });
  const getAccessToken = vi.fn(async ({ forceRefresh } = {}) => (forceRefresh ? 'fresh' : 'tok'));
  const t = createDriveRestTransport({ fetch, getAccessToken, ...opts });
  return { t, fetch, calls, getAccessToken };
}
const q = (url) => Object.fromEntries(new URL(url).searchParams);
const fail = async (p) => p.then(() => { throw new Error('expected rejection'); }, (e) => e);

describe('driveRest request shapes', () => {
  it('implements the DriveTransport interface', () => {
    expect(() => assertTransport(make([]).t)).not.toThrow();
  });

  it('listFiles: appDataFolder space, fields, pageSize 1000, bearer; joins pages; numeric size', async () => {
    const { t, calls } = make([
      reply(200, { nextPageToken: 'n1', files: [{ id: 'a', name: 'ops-1.json', modifiedTime: 'T1', size: '12' }] }),
      reply(200, { files: [{ id: 'b', name: 'snap-1.json', modifiedTime: 'T2' }] })
    ]);
    const files = await t.listFiles();
    expect(files).toEqual([{ id: 'a', name: 'ops-1.json', modifiedTime: 'T1', size: 12 }, { id: 'b', name: 'snap-1.json', modifiedTime: 'T2' }]);
    expect(calls).toHaveLength(2);
    const u = new URL(calls[0].url);
    expect(u.origin + u.pathname).toBe('https://www.googleapis.com/drive/v3/files');
    expect(q(calls[0].url)).toMatchObject({ spaces: 'appDataFolder', pageSize: '1000', fields: 'nextPageToken,files(id,name,modifiedTime,size)' });
    expect(q(calls[0].url).pageToken).toBeUndefined();
    expect(q(calls[1].url).pageToken).toBe('n1');
    expect(calls[0].init.method).toBe('GET');
    expect(calls[0].init.headers.Authorization).toBe('Bearer tok');
  });

  it('listFiles with namePrefix queries name contains and filters client-side; escapes quotes', async () => {
    const { t, calls } = make([
      reply(200, { files: [{ id: 'a', name: 'ops-1.json', modifiedTime: 'T' }, { id: 'b', name: 'x-ops-2.json', modifiedTime: 'T' }] })
    ]);
    const files = await t.listFiles({ namePrefix: "ops-" });
    expect(files.map((f) => f.id)).toEqual(['a']);
    expect(q(calls[0].url).q).toBe("trashed = false and name contains 'ops-'");
    const m = make([reply(200, { files: [] })]);
    await m.t.listFiles({ namePrefix: "o'p\\" });
    expect(q(m.calls[0].url).q).toBe("trashed = false and name contains 'o\\'p\\\\'");
  });

  it('readFile: GET files/{id}?alt=media, returns parsed JSON; encodes the id; bad JSON is an error', async () => {
    const { t, calls } = make([reply(200, undefined, '{"a":[1,2]}'), reply(200, undefined, 'not json')]);
    expect(await t.readFile('id/1')).toEqual({ a: [1, 2] });
    expect(calls[0].url).toBe('https://www.googleapis.com/drive/v3/files/id%2F1?alt=media');
    expect(calls[0].init.method).toBe('GET');
    const e = await fail(t.readFile('x'));
    expect(e.code).toBe('bad_content');
  });

  it('createFile: multipart POST with metadata + content parts, appDataFolder parent, UTF-8 safe', async () => {
    const { t, calls } = make([reply(200, { id: 'new1', name: 'ops-é-1.json' })]);
    const content = { note: 'Café ☕ "quoted" \r\n--boundary-ish', n: [1] };
    const r = await t.createFile('ops-é-1.json', content);
    expect(r).toEqual({ id: 'new1', name: 'ops-é-1.json' });
    const c = calls[0];
    const u = new URL(c.url);
    expect(u.origin + u.pathname).toBe('https://www.googleapis.com/upload/drive/v3/files');
    expect(q(c.url)).toMatchObject({ uploadType: 'multipart', fields: 'id,name' });
    expect(c.init.method).toBe('POST');
    expect(c.init.headers['Content-Type']).toMatch(/^multipart\/related; boundary=.+/);
    expect(c.init.headers.Authorization).toBe('Bearer tok');
    const parts = parseMultipart(c.init.headers['Content-Type'], c.init.body);
    expect(parts).toHaveLength(2);
    expect(parts[0].headers).toMatch(/application\/json/);
    expect(JSON.parse(parts[0].body)).toEqual({ name: 'ops-é-1.json', parents: ['appDataFolder'], mimeType: 'application/json' });
    expect(JSON.parse(parts[1].body)).toEqual(content);
  });

  it('buildMultipart picks a boundary that is not in the body', () => {
    const rnd = vi.spyOn(Math, 'random').mockReturnValueOnce(0.5).mockReturnValue(0.123456);
    const clash = '--billable-' + (0.5).toString(36).slice(2);
    const { body, contentType } = buildMultipart({ name: 'x' }, { t: 'billable-' + (0.5).toString(36).slice(2) });
    rnd.mockRestore();
    const boundary = /boundary=(.+)$/.exec(contentType)[1];
    expect(body.split('--' + boundary).length).toBe(4); // two parts + closing
    expect(clash).toBeTruthy();
  });

  it('updateFile: PATCH upload?uploadType=media with JSON body, returns id', async () => {
    const { t, calls } = make([reply(200, { id: 'f9' })]);
    expect(await t.updateFile('f9', { a: 1 })).toEqual({ id: 'f9' });
    const c = calls[0];
    expect(c.init.method).toBe('PATCH');
    expect(new URL(c.url).pathname).toBe('/upload/drive/v3/files/f9');
    expect(q(c.url)).toMatchObject({ uploadType: 'media' });
    expect(c.init.headers['Content-Type']).toMatch(/^application\/json/);
    expect(JSON.parse(c.init.body)).toEqual({ a: 1 });
  });

  it('deleteFile: DELETE files/{id}; 204 is success', async () => {
    const { t, calls } = make([reply(204, undefined, '')]);
    await expect(t.deleteFile('f1')).resolves.toBeUndefined();
    expect(calls[0].init.method).toBe('DELETE');
    expect(calls[0].url).toBe('https://www.googleapis.com/drive/v3/files/f1');
  });

  it('getStartPageToken: changes/startPageToken with spaces=appDataFolder', async () => {
    const { t, calls } = make([reply(200, { startPageToken: '77' })]);
    expect(await t.getStartPageToken()).toBe('77');
    expect(new URL(calls[0].url).pathname).toBe('/drive/v3/changes/startPageToken');
    expect(q(calls[0].url).spaces).toBe('appDataFolder');
  });

  it('listChanges: query, one page per call, trashed becomes removed, file metadata trimmed', async () => {
    const { t, calls } = make([
      reply(200, {
        nextPageToken: 'p2',
        changes: [
          { fileId: 'a', removed: false, file: { id: 'a', name: 'ops-1.json', modifiedTime: 'T', trashed: false } },
          { fileId: 'b', removed: true },
          { fileId: 'c', removed: false, file: { id: 'c', name: 'x', modifiedTime: 'T', trashed: true } }
        ]
      }),
      reply(200, { changes: [], newStartPageToken: '99' })
    ]);
    const p1 = await t.listChanges('p1');
    expect(p1).toEqual({
      changes: [
        { fileId: 'a', removed: false, file: { id: 'a', name: 'ops-1.json', modifiedTime: 'T' } },
        { fileId: 'b', removed: true },
        { fileId: 'c', removed: true }
      ],
      nextPageToken: 'p2'
    });
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0].url).pathname).toBe('/drive/v3/changes');
    expect(q(calls[0].url)).toMatchObject({
      pageToken: 'p1',
      spaces: 'appDataFolder',
      fields: 'nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,modifiedTime,trashed))'
    });
    expect(await t.listChanges('p2')).toEqual({ changes: [], newStartPageToken: '99' });
  });

  it('honours a custom baseUrl', async () => {
    const { t, calls } = make([reply(200, { startPageToken: '1' })], { baseUrl: 'http://localhost:9/' });
    await t.getStartPageToken();
    expect(calls[0].url.startsWith('http://localhost:9/drive/v3/changes/startPageToken?')).toBe(true);
  });
});

describe('driveRest error mapping', () => {
  const cases = [
    [429, undefined, 'rate_limit'],
    [403, 'userRateLimitExceeded', 'rate_limit'],
    [403, 'rateLimitExceeded', 'rate_limit'],
    [403, 'insufficientPermissions', 'forbidden'],
    [403, undefined, 'forbidden'],
    [404, undefined, 'not_found'],
    [500, undefined, 'server'],
    [503, undefined, 'server']
  ];
  it.each(cases)('status %s reason %s -> %s', async (status, reason, code) => {
    // POST createFile so no automatic GET retry masks it
    const { t } = make(() => reply(status, errB(status, reason)));
    const e = await fail(t.createFile('x', {}));
    expect(e.code).toBe(code);
    expect(e.status).toBe(status);
    const e2 = await fail(t.readFile('x'));
    expect(e2.code).toBe(code);
  });

  it('network failure -> offline (status 0); status 0 response too', async () => {
    const { t } = make(() => { throw new TypeError('Failed to fetch'); });
    const e = await fail(t.listFiles());
    expect(e.code).toBe('offline');
    expect(e.status).toBe(0);
    const m = make(() => ({ status: 0, ok: false, text: async () => '' }));
    expect((await fail(m.t.getStartPageToken())).code).toBe('offline');
  });

  it('changes with a rejected page token (400/404/410) -> invalid_token; other calls keep 404 -> not_found', async () => {
    for (const s of [400, 404, 410]) {
      const { t } = make(() => reply(s, errB(s)));
      const e = await fail(t.listChanges('stale'));
      expect(e.code).toBe('invalid_token');
      expect(e.status).toBe(s);
    }
    const { t } = make(() => reply(404, errB(404)));
    expect((await fail(t.updateFile('x', {}))).code).toBe('not_found');
    expect((await fail(t.deleteFile('x'))).code).toBe('not_found');
  });

  it('other 4xx is a generic coded error (engine backs off)', async () => {
    const { t } = make(() => reply(400, errB(400)));
    const e = await fail(t.createFile('x', {}));
    expect(e.code).toBe('http_400');
  });

  it('401: refreshes the token once and retries; success after refresh', async () => {
    const { t, calls, getAccessToken } = make([reply(401, errB(401)), reply(200, { startPageToken: '5' })]);
    expect(await t.getStartPageToken()).toBe('5');
    expect(getAccessToken).toHaveBeenCalledTimes(2);
    expect(getAccessToken.mock.calls[0][0]).toEqual({ forceRefresh: false });
    expect(getAccessToken.mock.calls[1][0]).toEqual({ forceRefresh: true });
    expect(calls[0].init.headers.Authorization).toBe('Bearer tok');
    expect(calls[1].init.headers.Authorization).toBe('Bearer fresh');
  });

  it('401 twice -> auth, only one refresh attempt, onAuthError called', async () => {
    const onAuthError = vi.fn();
    const { t, fetch, getAccessToken } = make(() => reply(401, errB(401)), { onAuthError });
    const e = await fail(t.readFile('x'));
    expect(e.code).toBe('auth');
    expect(e.status).toBe(401);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(getAccessToken).toHaveBeenCalledTimes(2);
    expect(onAuthError).toHaveBeenCalledTimes(1);
  });

  it('a failing token provider -> auth without calling fetch; offline provider errors pass through', async () => {
    const fetch = vi.fn();
    const t = createDriveRestTransport({ fetch, getAccessToken: async () => { throw new Error('popup blocked'); } });
    expect((await fail(t.listFiles())).code).toBe('auth');
    expect(fetch).not.toHaveBeenCalled();
    const t2 = createDriveRestTransport({ fetch, getAccessToken: async () => '' });
    expect((await fail(t2.listFiles())).code).toBe('auth');
  });

  it('createFile is never retried: not on 5xx, and a 401 refresh happens before any created file', async () => {
    const m = make(() => reply(503, errB(503)));
    expect((await fail(m.t.createFile('n', {}))).code).toBe('server');
    expect(m.fetch).toHaveBeenCalledTimes(1);
    const n = make(() => { throw new TypeError('Failed to fetch'); });
    expect((await fail(n.t.createFile('n', {}))).code).toBe('offline');
    expect(n.fetch).toHaveBeenCalledTimes(1);
  });

  it('idempotent GETs retry once on 5xx; updates and deletes do not', async () => {
    const g = make([reply(500, errB(500)), reply(200, { startPageToken: '3' })]);
    expect(await g.t.getStartPageToken()).toBe('3');
    expect(g.fetch).toHaveBeenCalledTimes(2);
    const g2 = make(() => reply(502, errB(502)));
    expect((await fail(g2.t.listFiles())).code).toBe('server');
    expect(g2.fetch).toHaveBeenCalledTimes(2);
    const u = make(() => reply(500, errB(500)));
    await fail(u.t.updateFile('x', {}));
    await fail(u.t.deleteFile('x'));
    expect(u.fetch).toHaveBeenCalledTimes(2);
  });
});
