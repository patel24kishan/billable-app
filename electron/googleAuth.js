// Desktop Google sign-in for Drive sync (main process only; no Electron imports,
// every dependency injected so it is unit-tested in node).
//
// Installed-app OAuth per Google's native-app guidance:
//  - loopback redirect http://127.0.0.1:<random free port>/callback, bound to
//    127.0.0.1 only, accepting exactly one GET with the right path and state;
//  - PKCE (S256) and a random `state`;
//  - the consent page opens in the user's default browser (openExternal), never
//    inside an app window;
//  - tokens from https://oauth2.googleapis.com/token with the Desktop client id
//    and client secret (not confidential for desktop apps, per Google);
//  - revoke at https://oauth2.googleapis.com/revoke on sign-out.
//
// Token handling: the refresh token is encrypted with Electron safeStorage and
// written to userData/sync-auth.bin (createTokenStore). If encryption is not
// available it stays in memory for this session only (persisted:false) and is
// never written in plaintext. Access tokens live in memory here only. Nothing
// in this module is ever sent to the renderer: the IPC layer (syncIpc.js)
// returns only { email } / status booleans.

export const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
export const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
export const REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke';
export const USERINFO_ENDPOINT = 'https://openidconnect.googleapis.com/v1/userinfo';
export const SCOPES = 'https://www.googleapis.com/auth/drive.appdata openid email';
export const CALLBACK_PATH = '/callback';
export const LOOPBACK_HOST = '127.0.0.1';
export const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;
export const TOKEN_FILE_NAME = 'sync-auth.bin';
const EXPIRY_MARGIN_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 30 * 1000;

/** An Error with a stable `code` (crosses IPC as "sync:<code>: <message>"). */
export function authError(code, message, extra) {
  return Object.assign(new Error(message || code), { code }, extra || {});
}

// ---- PKCE and state -------------------------------------------------------

export function base64url(bytes) {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** S256 code challenge of a verifier. */
export function pkceChallenge(verifier, createHash) {
  return base64url(createHash('sha256').update(verifier, 'ascii').digest());
}

/** { verifier (43 chars, RFC 7636 unreserved set), challenge, method: 'S256' } */
export function createPkce({ randomBytes, createHash }) {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: pkceChallenge(verifier, createHash), method: 'S256' };
}

export function verifyPkce(verifier, challenge, createHash) {
  return typeof verifier === 'string' && /^[A-Za-z0-9\-._~]{43,128}$/.test(verifier) && pkceChallenge(verifier, createHash) === challenge;
}

/** Unguessable OAuth `state` (32 random bytes, base64url). */
export function createState(randomBytes) {
  return base64url(randomBytes(32));
}

/** Constant-time-ish string comparison for the state value. */
function sameString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---- consent URL ----------------------------------------------------------

/**
 * The Google consent page URL. `access_type=offline` + `prompt=consent` are
 * added only when no refresh token is stored (so Google issues a new one).
 */
export function buildAuthUrl({ clientId, redirectUri, state, codeChallenge, hasRefreshToken = false, loginHint }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPES,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256'
  });
  if (!hasRefreshToken) {
    params.set('access_type', 'offline');
    params.set('prompt', 'consent');
  }
  if (loginHint) params.set('login_hint', loginHint);
  return AUTH_ENDPOINT + '?' + params.toString();
}

// ---- loopback callback ----------------------------------------------------

/**
 * Classifies one request that reached the loopback server.
 *  { ok: true, code }                       the authorization code (right path + state)
 *  { ok: false, reason: 'denied', error }   Google redirected with ?error= and the right state
 *  { ok: false, reason: 'bad_method' | 'bad_path' | 'bad_state' | 'no_code' }  ignored, keep waiting
 */
export function checkCallback({ method, url }, { expectedState, path = CALLBACK_PATH }) {
  if (method !== 'GET') return { ok: false, reason: 'bad_method' };
  let u;
  try {
    u = new URL(String(url || ''), 'http://' + LOOPBACK_HOST);
  } catch {
    return { ok: false, reason: 'bad_path' };
  }
  if (u.pathname !== path) return { ok: false, reason: 'bad_path' };
  if (u.searchParams.getAll('state').length !== 1 || !sameString(u.searchParams.get('state'), expectedState)) {
    return { ok: false, reason: 'bad_state' };
  }
  const error = u.searchParams.get('error');
  if (error) return { ok: false, reason: 'denied', error };
  const code = u.searchParams.get('code');
  if (!code || u.searchParams.getAll('code').length !== 1 || code.length > 2048) return { ok: false, reason: 'no_code' };
  return { ok: true, code };
}

const DONE_PAGE = '<!doctype html><html><head><meta charset="utf-8"><title>Billable</title></head>' +
  '<body style="font-family:sans-serif;margin:3em"><h1>Signed in</h1><p>You can close this tab and return to Billable.</p></body></html>';
const DENIED_PAGE = '<!doctype html><html><head><meta charset="utf-8"><title>Billable</title></head>' +
  '<body style="font-family:sans-serif;margin:3em"><h1>Sign-in canceled</h1><p>You can close this tab and return to Billable.</p></body></html>';

function reply(res, status, html) {
  res.writeHead(status, {
    'Content-Type': html ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8',
    // the page loads nothing: no scripts, styles, images or fonts from anywhere
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    Connection: 'close'
  });
  res.end(html || (status === 404 ? 'Not found' : 'Bad request'));
}

/**
 * Starts the one-shot loopback server on 127.0.0.1 and a random free port.
 * Resolves { port, redirectUri, result, close } once listening; `result`
 * resolves { code } for the single accepted request, or rejects with code
 * 'timeout' | 'access_denied' | 'canceled'. The server closes itself after
 * the accepted request, on timeout and on close().
 */
export function startLoopbackServer({ createServer, expectedState, timeoutMs = SIGN_IN_TIMEOUT_MS, setTimer = setTimeout, clearTimer = clearTimeout }) {
  return new Promise((resolveStart, rejectStart) => {
    let settled = false;
    let listening = false;
    let timer = null;
    let resolveResult;
    let rejectResult;
    const result = new Promise((res, rej) => { resolveResult = res; rejectResult = rej; });
    result.catch(() => {}); // the caller awaits it; never an unhandled rejection here

    const server = createServer((req, res) => {
      if (settled) return reply(res, 404);
      const check = checkCallback({ method: req.method, url: req.url }, { expectedState });
      if (check.ok) {
        reply(res, 200, DONE_PAGE);
        finish(null, { code: check.code });
      } else if (check.reason === 'denied') {
        reply(res, 200, DENIED_PAGE);
        finish(authError('access_denied', 'Google sign-in was canceled (' + check.error + ')'));
      } else {
        reply(res, check.reason === 'bad_path' ? 404 : 400);
      }
    });

    function shutdown() {
      // no new connections from now on; the reply already sent "Connection: close"
      try { server.close(); } catch { /* already closed */ }
      // force-close any straggler (e.g. an idle browser pre-connect) after the page had time to flush
      const t = setTimeout(() => {
        if (typeof server.closeAllConnections === 'function') {
          try { server.closeAllConnections(); } catch { /* ignore */ }
        }
      }, 1000);
      if (t && typeof t.unref === 'function') t.unref();
    }
    function finish(err, value) {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimer(timer);
      setImmediate(shutdown);
      if (err) rejectResult(err);
      else resolveResult(value);
    }

    server.on('error', (err) => {
      if (!settled && !listening) rejectStart(authError('loopback_failed', 'Could not start the sign-in listener: ' + err.message));
    });
    server.listen(0, LOOPBACK_HOST, () => {
      listening = true;
      const { port } = server.address();
      timer = setTimer(() => finish(authError('timeout', 'Google sign-in timed out')), timeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      resolveStart({
        port,
        redirectUri: 'http://' + LOOPBACK_HOST + ':' + port + CALLBACK_PATH,
        result,
        close: () => finish(authError('canceled', 'Google sign-in was canceled'))
      });
    });
  });
}

// ---- token endpoint -------------------------------------------------------

function withTimeout(init) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return Object.assign({}, init, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  }
  return init;
}

async function postForm(fetchFn, url, params) {
  let res;
  try {
    res = await fetchFn(url, withTimeout({
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      redirect: 'error'
    }));
  } catch (e) {
    throw authError('offline', 'Could not reach Google: ' + ((e && e.message) || e));
  }
  let json = null;
  try {
    const text = await res.text();
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

function tokenFailure(status, json, fallbackCode) {
  const err = json && typeof json.error === 'string' ? json.error : '';
  const desc = json && typeof json.error_description === 'string' ? json.error_description : '';
  // invalid_grant: refresh token expired or revoked (or a bad code) -> sign in again
  const code = err === 'invalid_grant' || err === 'invalid_client' || err === 'unauthorized_client' || status === 401 ? 'auth' : status >= 500 ? 'server' : fallbackCode;
  return authError(code, 'Google token request failed: ' + (err || 'HTTP ' + status) + (desc ? ' (' + desc + ')' : ''), { status, oauthError: err });
}

function readTokens(json) {
  if (!json || typeof json.access_token !== 'string' || !json.access_token) return null;
  const out = { accessToken: json.access_token, expiresIn: Number(json.expires_in) || 3600 };
  if (typeof json.refresh_token === 'string' && json.refresh_token) out.refreshToken = json.refresh_token;
  if (typeof json.id_token === 'string') out.idToken = json.id_token;
  if (typeof json.scope === 'string') out.scope = json.scope;
  return out;
}

/** Authorization code -> { accessToken, expiresIn, refreshToken?, idToken? } */
export async function exchangeCode({ fetch: fetchFn, clientId, clientSecret, code, verifier, redirectUri }) {
  const { status, json } = await postForm(fetchFn, TOKEN_ENDPOINT, {
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri
  });
  const tokens = status >= 200 && status < 300 ? readTokens(json) : null;
  if (!tokens) throw tokenFailure(status, json, 'token_exchange_failed');
  return tokens;
}

/** Refresh token -> { accessToken, expiresIn, refreshToken? } ('auth' when revoked/expired). */
export async function refreshAccessToken({ fetch: fetchFn, clientId, clientSecret, refreshToken }) {
  const { status, json } = await postForm(fetchFn, TOKEN_ENDPOINT, {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret
  });
  const tokens = status >= 200 && status < 300 ? readTokens(json) : null;
  if (!tokens) throw tokenFailure(status, json, 'refresh_failed');
  return tokens;
}

/** Revokes a token at Google. Resolves true when Google accepted it (200), false otherwise. */
export async function revokeToken({ fetch: fetchFn, token }) {
  const { status } = await postForm(fetchFn, REVOKE_ENDPOINT, { token });
  return status === 200;
}

/** The `email` claim of an id_token (display only; it came straight from Google's token endpoint over TLS). */
export function emailFromIdToken(idToken) {
  if (typeof idToken !== 'string') return null;
  const parts = idToken.split('.');
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return typeof claims.email === 'string' ? claims.email : null;
  } catch {
    return null;
  }
}

/** The signed-in account's email from the userinfo endpoint (null when unavailable). */
export async function fetchEmail({ fetch: fetchFn, accessToken }) {
  try {
    const res = await fetchFn(USERINFO_ENDPOINT, withTimeout({ headers: { Authorization: 'Bearer ' + accessToken }, redirect: 'error' }));
    if (res.status !== 200) return null;
    const json = JSON.parse(await res.text());
    return typeof json.email === 'string' ? json.email : null;
  } catch {
    return null;
  }
}

// ---- refresh-token storage ------------------------------------------------

/**
 * Encrypted refresh-token file. Dependencies:
 *  safeStorage  Electron safeStorage (isEncryptionAvailable, encryptString, decryptString)
 *  fs           { readFileSync, writeFileSync, rmSync, renameSync } (node:fs)
 *  filePath     <userData>/sync-auth.bin
 * load() -> { refreshToken, email } | null
 * save({ refreshToken, email }) -> { persisted }   never writes plaintext: without
 *                                                  encryption nothing is written (and an old file is removed)
 * clear()
 */
export function createTokenStore({ safeStorage, fs, filePath }) {
  const available = () => {
    try { return !!(safeStorage && safeStorage.isEncryptionAvailable()); } catch { return false; }
  };
  const remove = () => {
    try { fs.rmSync(filePath, { force: true }); } catch { /* ignore */ }
  };
  return {
    encryptionAvailable: available,
    load() {
      if (!available()) return null;
      let buf;
      try {
        buf = fs.readFileSync(filePath);
      } catch {
        return null;
      }
      try {
        const data = JSON.parse(safeStorage.decryptString(buf));
        if (!data || data.v !== 1 || typeof data.refreshToken !== 'string' || !data.refreshToken) return null;
        return { refreshToken: data.refreshToken, email: typeof data.email === 'string' ? data.email : null };
      } catch {
        return null; // unreadable (other user / machine, corrupted): treated as signed out
      }
    },
    save({ refreshToken, email }) {
      if (!available()) {
        remove();
        return { persisted: false };
      }
      const enc = safeStorage.encryptString(JSON.stringify({ v: 1, refreshToken, email: email || null }));
      const tmp = filePath + '.tmp';
      fs.writeFileSync(tmp, enc, { mode: 0o600 });
      fs.renameSync(tmp, filePath);
      return { persisted: true };
    },
    clear: remove
  };
}

// ---- the auth controller --------------------------------------------------

/**
 * createGoogleAuth({ config, fetch, openExternal, createServer, tokenStore,
 *                    randomBytes, createHash, now, timeoutMs, setTimer, clearTimer })
 *  config        { clientId, clientSecret } or null (not configured)
 *  openExternal  (url) => Promise   shell.openExternal: the system browser
 *
 * Returns { status(), signIn(), signOut(), getAccessToken({ forceRefresh }) }.
 * status() -> { signedIn, email, configured, persisted } (no tokens).
 * signIn()  -> { email }   rejects with code 'not_configured' | 'timeout' |
 *                          'access_denied' | 'browser_failed' | 'offline' | 'auth' | ...
 * getAccessToken -> the bearer token (main process only); throws code 'auth'
 * when not signed in or the refresh token was revoked (the stored token is
 * then cleared), 'offline' when Google cannot be reached.
 */
export function createGoogleAuth(deps = {}) {
  const {
    config,
    fetch: fetchFn,
    openExternal,
    createServer,
    tokenStore,
    randomBytes,
    createHash,
    now = () => Date.now(),
    timeoutMs = SIGN_IN_TIMEOUT_MS,
    setTimer,
    clearTimer
  } = deps;
  const configured = !!(config && typeof config.clientId === 'string' && config.clientId && typeof config.clientSecret === 'string' && config.clientSecret);

  let refreshToken = null;
  let email = null;
  let persisted = false;
  let access = null; // { token, expiresAt }
  let refreshing = null;
  let signingIn = null;

  if (configured && tokenStore) {
    const saved = tokenStore.load();
    if (saved) {
      refreshToken = saved.refreshToken;
      email = saved.email;
      persisted = true;
    }
  }

  function status() {
    return { signedIn: configured && !!refreshToken, email: configured && refreshToken ? email : null, configured, persisted: configured && !!refreshToken && persisted };
  }

  function forget() {
    refreshToken = null;
    email = null;
    access = null;
    persisted = false;
    if (tokenStore) tokenStore.clear();
  }

  async function doSignIn() {
    const pkce = createPkce({ randomBytes, createHash });
    const state = createState(randomBytes);
    const loop = await startLoopbackServer({ createServer, expectedState: state, timeoutMs, setTimer, clearTimer });
    const url = buildAuthUrl({
      clientId: config.clientId,
      redirectUri: loop.redirectUri,
      state,
      codeChallenge: pkce.challenge,
      hasRefreshToken: !!refreshToken
    });
    try {
      await openExternal(url);
    } catch (e) {
      loop.close();
      throw authError('browser_failed', 'Could not open the browser for Google sign-in: ' + ((e && e.message) || e));
    }
    const { code } = await loop.result;
    const tokens = await exchangeCode({ fetch: fetchFn, clientId: config.clientId, clientSecret: config.clientSecret, code, verifier: pkce.verifier, redirectUri: loop.redirectUri });
    const nextRefresh = tokens.refreshToken || refreshToken;
    if (!nextRefresh) throw authError('no_refresh_token', 'Google did not return a refresh token; sign in again');
    const nextEmail = (await fetchEmail({ fetch: fetchFn, accessToken: tokens.accessToken })) || emailFromIdToken(tokens.idToken) || null;
    refreshToken = nextRefresh;
    email = nextEmail;
    access = { token: tokens.accessToken, expiresAt: now() + tokens.expiresIn * 1000 };
    persisted = tokenStore ? tokenStore.save({ refreshToken, email }).persisted : false;
    return { email };
  }

  async function doRefresh() {
    const current = refreshToken;
    try {
      const tokens = await refreshAccessToken({ fetch: fetchFn, clientId: config.clientId, clientSecret: config.clientSecret, refreshToken: current });
      if (refreshToken !== current) throw authError('auth', 'Signed out during refresh');
      access = { token: tokens.accessToken, expiresAt: now() + tokens.expiresIn * 1000 };
      if (tokens.refreshToken && tokens.refreshToken !== current) {
        refreshToken = tokens.refreshToken;
        persisted = tokenStore ? tokenStore.save({ refreshToken, email }).persisted : false;
      }
      return access.token;
    } catch (e) {
      if (e && e.code === 'auth' && refreshToken === current) forget(); // revoked or expired: sign in again
      throw e;
    }
  }

  return {
    status,

    signIn() {
      if (!configured) return Promise.reject(authError('not_configured', 'Google sign-in is not configured for this app'));
      if (!signingIn) {
        signingIn = doSignIn().finally(() => { signingIn = null; });
      }
      return signingIn;
    },

    async signOut() {
      const token = refreshToken || (access && access.token);
      forget();
      if (token && configured) {
        try { await revokeToken({ fetch: fetchFn, token }); } catch { /* offline: the local sign-out still counts */ }
      }
      return { signedIn: false };
    },

    async getAccessToken({ forceRefresh = false } = {}) {
      if (!configured || !refreshToken) throw authError('auth', 'Not signed in to Google');
      if (!forceRefresh && access && now() < access.expiresAt - EXPIRY_MARGIN_MS) return access.token;
      if (!refreshing) refreshing = doRefresh().finally(() => { refreshing = null; });
      return refreshing;
    }
  };
}

/**
 * Smoke-only auth (BILLABLE_SMOKE=1 with the fake Drive override): no browser,
 * no Google, a fixed fake bearer token for the local fake Drive server.
 */
export function createSmokeAuth({ token }) {
  const ok = typeof token === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(token);
  let signedIn = false;
  return {
    status: () => ({ signedIn: ok && signedIn, email: ok && signedIn ? 'smoke@example.test' : null, configured: ok, persisted: false }),
    async signIn() {
      if (!ok) throw authError('not_configured', 'Smoke sign-in has no fake token');
      signedIn = true;
      return { email: 'smoke@example.test' };
    },
    async signOut() {
      signedIn = false;
      return { signedIn: false };
    },
    async getAccessToken() {
      if (!ok || !signedIn) throw authError('auth', 'Not signed in (smoke)');
      return token;
    }
  };
}
