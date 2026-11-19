// Phase 7 feature 4: GIS browser token provider with a fake google.accounts.oauth2.
import { describe, it, expect, vi } from 'vitest';
import { createGoogleWebAuth, GOOGLE_GSI_URL, GOOGLE_SYNC_SCOPES, USERINFO_URL, loadScriptTag } from '../../src/sync/googleWebAuth.js';
import { getWebSyncConfig } from '../../src/sync/config.js';

function setup({ clientId = 'cid.apps.googleusercontent.com', behaviour } = {}) {
  const state = { ms: 1000000, inits: [], requests: [], revoked: [], loads: [], n: 0 };
  const g = {
    accounts: {
      oauth2: {
        initTokenClient(cfg) {
          state.inits.push(cfg);
          return {
            requestAccessToken(opts) {
              state.requests.push(opts);
              state.n += 1;
              const b = behaviour ? behaviour(state.n, opts) : { access_token: 'at' + state.n, expires_in: 3600 };
              Promise.resolve().then(() => {
                if (b.cancel) cfg.error_callback({ type: 'popup_closed' });
                else cfg.callback(b);
              });
            }
          };
        },
        revoke(tok, cb) { state.revoked.push(tok); cb({ successful: true }); }
      }
    }
  };
  const loadScript = vi.fn(async (src) => { state.loads.push(src); globalThis.__g = g; });
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ email: 'me@example.com' }) }));
  const auth = createGoogleWebAuth({ clientId, loadScript, now: () => state.ms, fetch, getGoogle: () => globalThis.__g });
  return { auth, state, loadScript, fetch, g };
}
const fail = (p) => p.then(() => { throw new Error('expected rejection'); }, (e) => e);

describe('createGoogleWebAuth', () => {
  it('does not load the GIS script until signIn is requested', async () => {
    const { auth, loadScript } = setup();
    expect(loadScript).not.toHaveBeenCalled();
    expect(auth.isSignedIn()).toBe(false);
    expect((await fail(auth.getAccessToken())).code).toBe('auth');
    expect(loadScript).not.toHaveBeenCalled();
    await auth.signOut();
    expect(loadScript).not.toHaveBeenCalled();
  });

  it('signIn loads the script once, initializes the token client with scopes, returns the email', async () => {
    const { auth, state, loadScript, fetch } = setup();
    const r = await auth.signIn();
    expect(r).toEqual({ email: 'me@example.com' });
    expect(loadScript).toHaveBeenCalledTimes(1);
    expect(state.loads).toEqual([GOOGLE_GSI_URL]);
    expect(state.inits[0].client_id).toBe('cid.apps.googleusercontent.com');
    expect(state.inits[0].scope).toBe(GOOGLE_SYNC_SCOPES);
    expect(GOOGLE_SYNC_SCOPES).toBe('https://www.googleapis.com/auth/drive.appdata openid email');
    expect(fetch).toHaveBeenCalledWith(USERINFO_URL, { headers: { Authorization: 'Bearer at1' } });
    expect(auth.isSignedIn()).toBe(true);
    expect(auth.getEmail()).toBe('me@example.com');
    await auth.signIn();
    expect(loadScript).toHaveBeenCalledTimes(1);
    expect(state.inits).toHaveLength(1);
  });

  it('a failing userinfo call does not fail sign-in', async () => {
    const { auth, fetch } = setup();
    fetch.mockRejectedValueOnce(new Error('net'));
    expect(await auth.signIn()).toEqual({});
    expect(auth.isSignedIn()).toBe(true);
  });

  it('caches the token until shortly before expiry, then silently refreshes with prompt ""', async () => {
    const { auth, state } = setup();
    await auth.signIn();
    expect(await auth.getAccessToken()).toBe('at1');
    state.ms += 3000 * 1000; // 50 min, still fresh (margin 60 s)
    expect(await auth.getAccessToken()).toBe('at1');
    expect(state.requests).toHaveLength(1);
    state.ms += 541 * 1000; // within the 60 s expiry margin
    expect(await auth.getAccessToken()).toBe('at2');
    expect(state.requests[1]).toEqual({ prompt: '' });
  });

  it('forceRefresh requests a new token; concurrent refreshes share one request', async () => {
    const { auth, state } = setup();
    await auth.signIn();
    const [a, b] = await Promise.all([auth.getAccessToken({ forceRefresh: true }), auth.getAccessToken({ forceRefresh: true })]);
    expect(a).toBe('at2');
    expect(b).toBe('at2');
    expect(state.requests).toHaveLength(2);
  });

  it('refresh failure (user gesture needed / popup closed / error response) -> auth error; stays signed in', async () => {
    const { auth, state } = setup({ behaviour: (n) => (n === 1 ? { access_token: 'a', expires_in: 10 } : n === 2 ? { error: 'interaction_required' } : { cancel: true }) });
    await auth.signIn();
    state.ms += 20000;
    const e1 = await fail(auth.getAccessToken());
    expect(e1.code).toBe('auth');
    const e2 = await fail(auth.getAccessToken({ forceRefresh: true }));
    expect(e2.code).toBe('auth');
    expect(auth.isSignedIn()).toBe(true);
  });

  it('signIn denied or cancelled -> auth error and not signed in', async () => {
    const a = setup({ behaviour: () => ({ error: 'access_denied' }) });
    expect((await fail(a.auth.signIn())).code).toBe('auth');
    expect(a.auth.isSignedIn()).toBe(false);
    const b = setup({ behaviour: () => ({ cancel: true }) });
    expect((await fail(b.auth.signIn())).code).toBe('auth');
  });

  it('script load failure -> offline error and a later signIn can retry', async () => {
    const { auth, loadScript } = setup();
    loadScript.mockRejectedValueOnce(new Error('blocked'));
    expect((await fail(auth.signIn())).code).toBe('offline');
    expect(auth.isSignedIn()).toBe(false);
    await auth.signIn();
    expect(auth.isSignedIn()).toBe(true);
    expect(loadScript).toHaveBeenCalledTimes(2);
  });

  it('missing client id -> auth error without loading anything', async () => {
    const { auth, loadScript } = setup({ clientId: '' });
    expect((await fail(auth.signIn())).code).toBe('auth');
    expect(loadScript).not.toHaveBeenCalled();
  });

  it('signOut revokes the token, forgets it and requires a new sign-in', async () => {
    const { auth, state } = setup();
    await auth.signIn();
    await auth.signOut();
    expect(state.revoked).toEqual(['at1']);
    expect(auth.isSignedIn()).toBe(false);
    expect((await fail(auth.getAccessToken())).code).toBe('auth');
    await auth.signOut();
    expect(state.revoked).toEqual(['at1']);
  });
});

describe('loadScriptTag and config', () => {
  it('appends one script tag and resolves on load', async () => {
    const p = loadScriptTag('https://example.test/x.js', document);
    const s = document.querySelector('script[src="https://example.test/x.js"]');
    expect(s).toBeTruthy();
    s.onload();
    await p;
    expect(s.dataset.loaded).toBe('1');
    await loadScriptTag('https://example.test/x.js', document);
    expect(document.querySelectorAll('script[src="https://example.test/x.js"]')).toHaveLength(1);
    s.remove();
  });

  it('rejects on script error', async () => {
    const p = loadScriptTag('https://example.test/y.js', document);
    document.querySelector('script[src="https://example.test/y.js"]').onerror();
    await expect(p).rejects.toThrow();
  });

  it('getWebSyncConfig reports not configured without the env var', () => {
    expect(getWebSyncConfig({})).toEqual({ webClientId: '', configured: false, reason: 'not_configured' });
    expect(getWebSyncConfig({ VITE_GOOGLE_WEB_CLIENT_ID: ' abc ' })).toEqual({ webClientId: 'abc', configured: true, reason: '' });
    expect(getWebSyncConfig().configured).toBeTypeOf('boolean');
  });
});
