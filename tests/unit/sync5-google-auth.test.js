// @vitest-environment node
// Phase 7 feature 5: desktop Google sign-in (electron/googleAuth.js): PKCE and
// state, consent URL, the one-shot loopback listener, token exchange / refresh /
// revoke with a mocked fetch, the safeStorage token file (never plaintext) and
// the auth controller.
import { describe, it, expect, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  AUTH_ENDPOINT, TOKEN_ENDPOINT, REVOKE_ENDPOINT, USERINFO_ENDPOINT, SCOPES, CALLBACK_PATH,
  base64url, createPkce, pkceChallenge, verifyPkce, createState, buildAuthUrl, checkCallback,
  startLoopbackServer, exchangeCode, refreshAccessToken, revokeToken, emailFromIdToken, fetchEmail,
  createTokenStore, createGoogleAuth, createSmokeAuth
} from '../../electron/googleAuth.js';

const { randomBytes, createHash } = crypto;
const CONFIG = { clientId: '123-abc.apps.googleusercontent.com', clientSecret: 'GOCSPX-desktop-secret' };

function jsonRes(status, body) {
  const text = body === undefined ? '' : JSON.stringify(body);
  return { status, ok: status >= 200 && status < 300, text: async () => text };
}

/** A fake fetch for Google's endpoints; records every call. */
function fakeGoogle({ refreshToken = 'rt-1', email = 'me@example.test', accessTokens = ['at-1', 'at-2', 'at-3', 'at-4'] } = {}) {
  const g = { calls: [], refreshStatus: 200, refreshError: null, offline: false, issuedRefresh: refreshToken, revoked: [] };
  let n = 0;
  g.fetch = async (url, init = {}) => {
    const form = init.body ? Object.fromEntries(new URLSearchParams(init.body)) : {};
    g.calls.push({ url, method: init.method || 'GET', headers: init.headers || {}, form });
    if (g.offline) throw new TypeError('fetch failed');
    if (url === TOKEN_ENDPOINT && form.grant_type === 'authorization_code') {
      const out = { access_token: accessTokens[n++], expires_in: 3599, token_type: 'Bearer', scope: SCOPES };
      if (g.issuedRefresh) out.refresh_token = g.issuedRefresh;
      return jsonRes(200, out);
    }
    if (url === TOKEN_ENDPOINT && form.grant_type === 'refresh_token') {
      if (g.refreshError) return jsonRes(400, { error: g.refreshError, error_description: 'Token has been expired or revoked.' });
      return jsonRes(g.refreshStatus, { access_token: accessTokens[n++], expires_in: 3599 });
    }
    if (url === REVOKE_ENDPOINT) { g.revoked.push(form.token); return jsonRes(200, {}); }
    if (url === USERINFO_ENDPOINT) return jsonRes(200, { email, sub: '1' });
    return jsonRes(404, {});
  };
  return g;
}

/** In-memory safeStorage stand-in: "encrypts" by XOR + prefix so plaintext never appears. */
function fakeSafeStorage(available = true) {
  const key = 0x5a;
  return {
    calls: [],
    isEncryptionAvailable: () => available,
    encryptString(s) {
      this.calls.push('encrypt');
      return Buffer.concat([Buffer.from('ENC1'), Buffer.from(Buffer.from(s, 'utf8').map((b) => b ^ key))]);
    },
    decryptString(buf) {
      if (buf.subarray(0, 4).toString() !== 'ENC1') throw new Error('bad ciphertext');
      return Buffer.from(buf.subarray(4).map((b) => b ^ key)).toString('utf8');
    }
  };
}

const tmpDirs = [];
function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billable-auth-test-'));
  tmpDirs.push(dir);
  return path.join(dir, 'sync-auth.bin');
}
afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

/** A plain GET without connection pooling (each request on its own socket, like a fresh browser tab). */
function get(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text, headers: { get: (h) => res.headers[h.toLowerCase()] } }));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

describe('feature 5: PKCE and state', () => {
  it('creates an S256 verifier/challenge pair per RFC 7636', () => {
    const p = createPkce({ randomBytes, createHash });
    expect(p.method).toBe('S256');
    expect(p.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(p.challenge).toBe(base64url(createHash('sha256').update(p.verifier).digest()));
    expect(p.challenge).not.toMatch(/[+/=]/);
    expect(verifyPkce(p.verifier, p.challenge, createHash)).toBe(true);
    expect(verifyPkce(p.verifier + 'x', p.challenge, createHash)).toBe(false);
    expect(verifyPkce('short', pkceChallenge('short', createHash), createHash)).toBe(false);
  });

  it('matches the RFC 7636 appendix B test vector', () => {
    expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk', createHash)).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  it('every pair and state is fresh and unguessable', () => {
    const a = createPkce({ randomBytes, createHash });
    const b = createPkce({ randomBytes, createHash });
    expect(a.verifier).not.toBe(b.verifier);
    const s1 = createState(randomBytes);
    const s2 = createState(randomBytes);
    expect(s1).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s1).not.toBe(s2);
  });
});

describe('feature 5: consent URL', () => {
  const base = { clientId: CONFIG.clientId, redirectUri: 'http://127.0.0.1:5555/callback', state: 'st4te', codeChallenge: 'ch4llenge' };

  it('asks for drive.appdata + openid email with PKCE, loopback redirect and offline consent on first sign-in', () => {
    const u = new URL(buildAuthUrl(base));
    expect(u.origin + u.pathname).toBe(AUTH_ENDPOINT);
    const q = Object.fromEntries(u.searchParams);
    expect(q).toEqual({
      client_id: CONFIG.clientId,
      redirect_uri: 'http://127.0.0.1:5555/callback',
      response_type: 'code',
      scope: 'https://www.googleapis.com/auth/drive.appdata openid email',
      state: 'st4te',
      code_challenge: 'ch4llenge',
      code_challenge_method: 'S256',
      access_type: 'offline',
      prompt: 'consent'
    });
    expect(u.toString()).not.toContain(CONFIG.clientSecret);
  });

  it('omits access_type/prompt when a refresh token is already stored', () => {
    const q = new URL(buildAuthUrl({ ...base, hasRefreshToken: true })).searchParams;
    expect(q.has('access_type')).toBe(false);
    expect(q.has('prompt')).toBe(false);
    expect(q.get('code_challenge_method')).toBe('S256');
  });
});

describe('feature 5: loopback callback validation', () => {
  const st = 'expected-state';
  it('accepts only GET /callback with the exact state and one code', () => {
    expect(checkCallback({ method: 'GET', url: '/callback?state=' + st + '&code=4/abc' }, { expectedState: st })).toEqual({ ok: true, code: '4/abc' });
    expect(checkCallback({ method: 'POST', url: '/callback?state=' + st + '&code=x' }, { expectedState: st }).reason).toBe('bad_method');
    expect(checkCallback({ method: 'GET', url: '/other?state=' + st + '&code=x' }, { expectedState: st }).reason).toBe('bad_path');
    expect(checkCallback({ method: 'GET', url: '/callback/?state=' + st + '&code=x' }, { expectedState: st }).reason).toBe('bad_path');
    expect(checkCallback({ method: 'GET', url: '/callback?state=wrong&code=x' }, { expectedState: st }).reason).toBe('bad_state');
    expect(checkCallback({ method: 'GET', url: '/callback?code=x' }, { expectedState: st }).reason).toBe('bad_state');
    expect(checkCallback({ method: 'GET', url: '/callback?state=' + st + '&state=' + st + '&code=x' }, { expectedState: st }).reason).toBe('bad_state');
    expect(checkCallback({ method: 'GET', url: '/callback?state=' + st }, { expectedState: st }).reason).toBe('no_code');
    expect(checkCallback({ method: 'GET', url: '/callback?state=' + st + '&code=a&code=b' }, { expectedState: st }).reason).toBe('no_code');
    expect(checkCallback({ method: 'GET', url: '/callback?state=' + st + '&error=access_denied' }, { expectedState: st })).toEqual({ ok: false, reason: 'denied', error: 'access_denied' });
    // an error redirect with the wrong state is just ignored
    expect(checkCallback({ method: 'GET', url: '/callback?state=x&error=access_denied' }, { expectedState: st }).reason).toBe('bad_state');
  });

  it('binds 127.0.0.1 on a random port, rejects wrong path/state, accepts exactly one request, then closes', async () => {
    const loop = await startLoopbackServer({ createServer: http.createServer, expectedState: st, timeoutMs: 10_000 });
    expect(loop.redirectUri).toBe('http://127.0.0.1:' + loop.port + CALLBACK_PATH);
    expect(loop.port).toBeGreaterThan(0);
    const origin = 'http://127.0.0.1:' + loop.port;
    expect((await get(origin + '/favicon.ico')).status).toBe(404);
    expect((await get(origin + '/callback?state=nope&code=x')).status).toBe(400);
    const ok = await get(origin + '/callback?state=' + st + '&code=the-code');
    expect(ok.status).toBe(200);
    expect(ok.text).toMatch(/close this tab/i);
    expect(ok.text).not.toMatch(/<script|<link|<img|src=|https?:/i);
    expect(ok.headers.get('content-security-policy')).toContain("default-src 'none'");
    await expect(loop.result).resolves.toEqual({ code: 'the-code' });
    // the second (even valid) request finds the server closed
    await new Promise((r) => setTimeout(r, 50));
    await expect(get(origin + '/callback?state=' + st + '&code=second')).rejects.toThrow();
  });

  it('is not reachable on other interfaces (bound to 127.0.0.1 only)', async () => {
    let address;
    const createServer = (handler) => {
      const s = http.createServer(handler);
      const listen = s.listen.bind(s);
      s.listen = (port, host, cb) => { address = host; return listen(port, host, cb); };
      return s;
    };
    const loop = await startLoopbackServer({ createServer, expectedState: st, timeoutMs: 10_000 });
    expect(address).toBe('127.0.0.1');
    loop.close();
    await expect(loop.result).rejects.toMatchObject({ code: 'canceled' });
  });

  it('times out (code timeout) and closes the listener', async () => {
    const loop = await startLoopbackServer({ createServer: http.createServer, expectedState: st, timeoutMs: 80 });
    await expect(loop.result).rejects.toMatchObject({ code: 'timeout' });
    await new Promise((r) => setTimeout(r, 30));
    await expect(get('http://127.0.0.1:' + loop.port + '/callback?state=' + st + '&code=late')).rejects.toThrow();
  });

  it('a denied consent (error=access_denied with the right state) rejects with access_denied', async () => {
    const loop = await startLoopbackServer({ createServer: http.createServer, expectedState: st, timeoutMs: 10_000 });
    const r = await get('http://127.0.0.1:' + loop.port + '/callback?state=' + st + '&error=access_denied');
    expect(r.status).toBe(200);
    await expect(loop.result).rejects.toMatchObject({ code: 'access_denied' });
  });
});

describe('feature 5: token endpoint calls (mocked fetch)', () => {
  it('exchanges the code with verifier, client id/secret and the exact redirect uri', async () => {
    const g = fakeGoogle();
    const t = await exchangeCode({ fetch: g.fetch, ...CONFIG, code: 'c0de', verifier: 'v'.repeat(43), redirectUri: 'http://127.0.0.1:1/callback' });
    expect(t).toMatchObject({ accessToken: 'at-1', refreshToken: 'rt-1', expiresIn: 3599 });
    expect(g.calls[0].url).toBe(TOKEN_ENDPOINT);
    expect(g.calls[0].method).toBe('POST');
    expect(g.calls[0].headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(g.calls[0].form).toEqual({
      grant_type: 'authorization_code', code: 'c0de', code_verifier: 'v'.repeat(43),
      client_id: CONFIG.clientId, client_secret: CONFIG.clientSecret, redirect_uri: 'http://127.0.0.1:1/callback'
    });
  });

  it('refreshes; invalid_grant becomes code auth, network failure offline, 5xx server', async () => {
    const g = fakeGoogle();
    await expect(refreshAccessToken({ fetch: g.fetch, ...CONFIG, refreshToken: 'rt-1' })).resolves.toMatchObject({ accessToken: 'at-1' });
    expect(g.calls[0].form).toEqual({ grant_type: 'refresh_token', refresh_token: 'rt-1', client_id: CONFIG.clientId, client_secret: CONFIG.clientSecret });
    g.refreshError = 'invalid_grant';
    await expect(refreshAccessToken({ fetch: g.fetch, ...CONFIG, refreshToken: 'rt-1' })).rejects.toMatchObject({ code: 'auth', oauthError: 'invalid_grant' });
    g.refreshError = null;
    g.refreshStatus = 503;
    await expect(refreshAccessToken({ fetch: g.fetch, ...CONFIG, refreshToken: 'rt-1' })).rejects.toMatchObject({ code: 'server' });
    g.offline = true;
    await expect(refreshAccessToken({ fetch: g.fetch, ...CONFIG, refreshToken: 'rt-1' })).rejects.toMatchObject({ code: 'offline' });
  });

  it('revokes at the revoke endpoint', async () => {
    const g = fakeGoogle();
    await expect(revokeToken({ fetch: g.fetch, token: 'rt-9' })).resolves.toBe(true);
    expect(g.calls[0]).toMatchObject({ url: REVOKE_ENDPOINT, method: 'POST', form: { token: 'rt-9' } });
  });

  it('reads the email from userinfo, or from id_token claims', async () => {
    const g = fakeGoogle({ email: 'who@example.test' });
    await expect(fetchEmail({ fetch: g.fetch, accessToken: 'at' })).resolves.toBe('who@example.test');
    expect(g.calls[0].headers.Authorization).toBe('Bearer at');
    const payload = Buffer.from(JSON.stringify({ email: 'id@example.test', sub: '1' })).toString('base64url');
    expect(emailFromIdToken('h.' + payload + '.s')).toBe('id@example.test');
    expect(emailFromIdToken('garbage')).toBeNull();
    await expect(fetchEmail({ fetch: async () => { throw new Error('x'); }, accessToken: 'a' })).resolves.toBeNull();
  });
});

describe('feature 5: refresh-token storage (safeStorage)', () => {
  it('stores the refresh token encrypted: the file never contains it in plaintext', () => {
    const file = tmpFile();
    const store = createTokenStore({ safeStorage: fakeSafeStorage(true), fs, filePath: file });
    expect(store.load()).toBeNull();
    expect(store.save({ refreshToken: '1//refresh-SECRET-token', email: 'me@example.test' })).toEqual({ persisted: true });
    const raw = fs.readFileSync(file);
    expect(raw.toString('latin1')).not.toContain('refresh-SECRET-token');
    expect(raw.toString('utf8')).not.toContain('refresh-SECRET-token');
    expect(raw.toString('latin1')).not.toContain('me@example.test');
    expect(fs.existsSync(file + '.tmp')).toBe(false);
    expect(store.load()).toEqual({ refreshToken: '1//refresh-SECRET-token', email: 'me@example.test' });
    store.clear();
    expect(fs.existsSync(file)).toBe(false);
    expect(store.load()).toBeNull();
  });

  it('without encryption: nothing is written (an old file is removed) and persisted is false', () => {
    const file = tmpFile();
    createTokenStore({ safeStorage: fakeSafeStorage(true), fs, filePath: file }).save({ refreshToken: 'old', email: null });
    expect(fs.existsSync(file)).toBe(true);
    const ss = fakeSafeStorage(false);
    const store = createTokenStore({ safeStorage: ss, fs, filePath: file });
    expect(store.save({ refreshToken: 'plain-SECRET', email: 'x@example.test' })).toEqual({ persisted: false });
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readdirSync(path.dirname(file))).toEqual([]);
    expect(ss.calls).toEqual([]);
    expect(store.load()).toBeNull();
  });

  it('an unreadable or foreign file counts as signed out', () => {
    const file = tmpFile();
    fs.writeFileSync(file, 'not encrypted at all');
    expect(createTokenStore({ safeStorage: fakeSafeStorage(true), fs, filePath: file }).load()).toBeNull();
  });
});

describe('feature 5: auth controller', () => {
  /** openExternal stand-in: plays the browser + Google redirecting back to the loopback. */
  function browser({ deny = false, wrongStateFirst = false } = {}) {
    const b = { urls: [] };
    b.openExternal = async (url) => {
      b.urls.push(url);
      const u = new URL(url);
      const redirect = u.searchParams.get('redirect_uri');
      const state = u.searchParams.get('state');
      setTimeout(async () => {
        if (wrongStateFirst) await get(redirect + '?state=forged&code=evil').catch(() => {});
        // the reply may be cut short when the listener closes right after accepting: ignore that
        await get(redirect + '?state=' + encodeURIComponent(state) + (deny ? '&error=access_denied' : '&code=auth-code')).catch(() => {});
      }, 5);
    };
    return b;
  }
  function makeAuth({ g = fakeGoogle(), b = browser(), safe = fakeSafeStorage(true), file = tmpFile(), config = CONFIG, now } = {}) {
    const auth = createGoogleAuth({
      config, fetch: g.fetch, openExternal: b.openExternal, createServer: http.createServer,
      tokenStore: createTokenStore({ safeStorage: safe, fs, filePath: file }), randomBytes, createHash, timeoutMs: 5000, now
    });
    return { auth, g, b, file, safe };
  }

  it('not configured: status says so and signIn rejects with not_configured', async () => {
    const { auth } = makeAuth({ config: null });
    expect(auth.status()).toEqual({ signedIn: false, email: null, configured: false, persisted: false });
    await expect(auth.signIn()).rejects.toMatchObject({ code: 'not_configured' });
    await expect(auth.getAccessToken()).rejects.toMatchObject({ code: 'auth' });
  });

  it('signs in through the system browser + loopback, ignores a forged callback, stores the refresh token encrypted', async () => {
    const b = browser({ wrongStateFirst: true });
    const { auth, g, file } = makeAuth({ b });
    expect(auth.status()).toEqual({ signedIn: false, email: null, configured: true, persisted: false });
    await expect(auth.signIn()).resolves.toEqual({ email: 'me@example.test' });
    expect(b.urls).toHaveLength(1);
    const q = new URL(b.urls[0]).searchParams;
    expect(q.get('prompt')).toBe('consent');
    expect(q.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    const exchange = g.calls.find((c) => c.form.grant_type === 'authorization_code');
    expect(exchange.form.code).toBe('auth-code');
    expect(exchange.form.redirect_uri).toBe(q.get('redirect_uri'));
    expect(pkceChallenge(exchange.form.code_verifier, createHash)).toBe(q.get('code_challenge'));
    expect(auth.status()).toEqual({ signedIn: true, email: 'me@example.test', configured: true, persisted: true });
    expect(fs.readFileSync(file).toString('latin1')).not.toContain('rt-1');
    // access token cached in memory
    await expect(auth.getAccessToken()).resolves.toBe('at-1');
    expect(g.calls.filter((c) => c.form.grant_type === 'refresh_token')).toHaveLength(0);
  });

  it('a later session loads the stored token: signed in without a browser, refreshes on demand', async () => {
    const file = tmpFile();
    const first = makeAuth({ file });
    await first.auth.signIn();
    const g2 = fakeGoogle({ accessTokens: ['fresh-1', 'fresh-2', 'fresh-3'] });
    const b2 = browser();
    const second = makeAuth({ file, g: g2, b: b2 });
    expect(second.auth.status()).toEqual({ signedIn: true, email: 'me@example.test', configured: true, persisted: true });
    await expect(second.auth.getAccessToken()).resolves.toBe('fresh-1');
    await expect(second.auth.getAccessToken()).resolves.toBe('fresh-1'); // cached
    await expect(second.auth.getAccessToken({ forceRefresh: true })).resolves.toBe('fresh-2');
    expect(g2.calls.filter((c) => c.form.grant_type === 'refresh_token').map((c) => c.form.refresh_token)).toEqual(['rt-1', 'rt-1']);
    expect(b2.urls).toEqual([]);
    // signing in again with a stored refresh token does not force the consent prompt
    await second.auth.signIn();
    expect(new URL(b2.urls[0]).searchParams.has('prompt')).toBe(false);
  });

  it('refreshes when the cached access token is about to expire; concurrent callers share one refresh', async () => {
    let ms = 1_000_000;
    const { auth, g } = makeAuth({ now: () => ms });
    await auth.signIn();
    ms += 3599 * 1000 - 30_000; // inside the 60 s margin
    const [a, b] = await Promise.all([auth.getAccessToken(), auth.getAccessToken()]);
    expect(a).toBe('at-2');
    expect(b).toBe('at-2');
    expect(g.calls.filter((c) => c.form.grant_type === 'refresh_token')).toHaveLength(1);
  });

  it('a revoked refresh token (invalid_grant) signs out and clears the file; offline keeps the sign-in', async () => {
    const { auth, g, file } = makeAuth();
    await auth.signIn();
    g.offline = true;
    await expect(auth.getAccessToken({ forceRefresh: true })).rejects.toMatchObject({ code: 'offline' });
    expect(auth.status().signedIn).toBe(true);
    g.offline = false;
    g.refreshError = 'invalid_grant';
    await expect(auth.getAccessToken({ forceRefresh: true })).rejects.toMatchObject({ code: 'auth' });
    expect(auth.status()).toEqual({ signedIn: false, email: null, configured: true, persisted: false });
    expect(fs.existsSync(file)).toBe(false);
  });

  it('signOut revokes the refresh token at Google and clears memory and file (also when offline)', async () => {
    const { auth, g, file } = makeAuth();
    await auth.signIn();
    await expect(auth.signOut()).resolves.toEqual({ signedIn: false });
    expect(g.revoked).toEqual(['rt-1']);
    expect(fs.existsSync(file)).toBe(false);
    await expect(auth.getAccessToken()).rejects.toMatchObject({ code: 'auth' });
    const second = makeAuth();
    await second.auth.signIn();
    second.g.offline = true;
    await expect(second.auth.signOut()).resolves.toEqual({ signedIn: false });
    expect(second.auth.status().signedIn).toBe(false);
  });

  it('no encryption available: signed in for this session only, persisted false, nothing on disk', async () => {
    const file = tmpFile();
    const { auth } = makeAuth({ safe: fakeSafeStorage(false), file });
    await auth.signIn();
    expect(auth.status()).toEqual({ signedIn: true, email: 'me@example.test', configured: true, persisted: false });
    expect(fs.readdirSync(path.dirname(file))).toEqual([]);
    await expect(auth.getAccessToken()).resolves.toBe('at-1');
  });

  it('consent denied -> access_denied; browser cannot open -> browser_failed (listener closed)', async () => {
    const denied = makeAuth({ b: browser({ deny: true }) });
    await expect(denied.auth.signIn()).rejects.toMatchObject({ code: 'access_denied' });
    expect(denied.auth.status().signedIn).toBe(false);
    let port;
    const failing = makeAuth({ b: { openExternal: async (url) => { port = new URL(new URL(url).searchParams.get('redirect_uri')).port; throw new Error('no browser'); } } });
    await expect(failing.auth.signIn()).rejects.toMatchObject({ code: 'browser_failed' });
    await new Promise((r) => setTimeout(r, 30));
    await expect(get('http://127.0.0.1:' + port + '/callback')).rejects.toThrow();
  });

  it('a second signIn while one is in progress shares it (one browser tab)', async () => {
    const { auth, b } = makeAuth();
    const [r1, r2] = await Promise.all([auth.signIn(), auth.signIn()]);
    expect(r1).toEqual(r2);
    expect(b.urls).toHaveLength(1);
  });

  it('status() and signIn() results never include a token or the client secret', async () => {
    const { auth } = makeAuth();
    const r = await auth.signIn();
    const text = JSON.stringify([r, auth.status()]);
    for (const secret of ['at-1', 'rt-1', CONFIG.clientSecret]) expect(text).not.toContain(secret);
  });
});

describe('feature 5: smoke auth', () => {
  it('fake token only after signIn; no network; rejects a malformed token', async () => {
    const a = createSmokeAuth({ token: 'smoke-0123456789abcdef' });
    expect(a.status()).toEqual({ signedIn: false, email: null, configured: true, persisted: false });
    await expect(a.getAccessToken()).rejects.toMatchObject({ code: 'auth' });
    await expect(a.signIn()).resolves.toEqual({ email: 'smoke@example.test' });
    await expect(a.getAccessToken()).resolves.toBe('smoke-0123456789abcdef');
    await a.signOut();
    expect(a.status().signedIn).toBe(false);
    const bad = createSmokeAuth({ token: 'x y' });
    expect(bad.status().configured).toBe(false);
    await expect(bad.signIn()).rejects.toMatchObject({ code: 'not_configured' });
  });
});
