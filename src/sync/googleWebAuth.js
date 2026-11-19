// Browser Google sign-in using the Google Identity Services (GIS) token model.
// The GIS script is loaded lazily, only when signIn() is called (never at app
// boot, never in the desktop app). Access tokens live in memory only.
//
//   const auth = createGoogleWebAuth({ clientId, loadScript, now, fetch });
//   await auth.signIn()                       // must run from a user gesture (popup)
//   await auth.getAccessToken({ forceRefresh })
//   await auth.signOut()                      // revokes the token
//
// Errors are DriveErrors with code 'auth' (not signed in, refresh needs the
// user, popup closed/blocked, access denied) so the UI can ask to sign in again.
import { createDriveError } from './transport.js';

export const GOOGLE_GSI_URL = 'https://accounts.google.com/gsi/client';
export const GOOGLE_SYNC_SCOPES = 'https://www.googleapis.com/auth/drive.appdata openid email';
export const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
const EXPIRY_MARGIN_MS = 60 * 1000;

export function createGoogleWebAuth({ clientId, loadScript, now = () => Date.now(), fetch: fetchFn, getGoogle } = {}) {
  let loading = null;
  let tokenClient = null;
  let pending = null; // { resolve, reject }
  let token = null; // { value, expiresAt }
  let signedIn = false;
  let email;
  let refreshing = null;

  const google = () => (getGoogle ? getGoogle() : globalThis.google);

  async function ensureClient() {
    if (tokenClient) return tokenClient;
    if (!clientId) throw createDriveError('auth', 'Google sign-in is not configured (no client id)');
    if (typeof loadScript !== 'function') throw new Error('createGoogleWebAuth: loadScript is required');
    if (!loading) loading = Promise.resolve().then(() => loadScript(GOOGLE_GSI_URL));
    try {
      await loading;
    } catch (e) {
      loading = null; // allow a retry
      throw createDriveError('offline', 'Could not load Google sign-in: ' + ((e && e.message) || e), 0);
    }
    const oauth2 = google() && google().accounts && google().accounts.oauth2;
    if (!oauth2) {
      loading = null;
      throw createDriveError('offline', 'Google sign-in did not load', 0);
    }
    tokenClient = oauth2.initTokenClient({
      client_id: clientId,
      scope: GOOGLE_SYNC_SCOPES,
      callback: (resp) => {
        const p = pending;
        pending = null;
        if (!p) return;
        if (!resp || resp.error || !resp.access_token) {
          p.reject(createDriveError('auth', (resp && (resp.error_description || resp.error)) || 'Google sign-in failed'));
        } else {
          p.resolve(resp);
        }
      },
      error_callback: (err) => {
        const p = pending;
        pending = null;
        if (p) p.reject(createDriveError('auth', 'Google sign-in was cancelled or blocked' + (err && err.type ? ' (' + err.type + ')' : '')));
      }
    });
    return tokenClient;
  }

  async function requestToken(prompt) {
    const client = await ensureClient();
    if (pending) pending.reject(createDriveError('auth', 'Superseded by a newer sign-in request'));
    const resp = await new Promise((resolve, reject) => {
      pending = { resolve, reject };
      try {
        client.requestAccessToken({ prompt });
      } catch (e) {
        pending = null;
        reject(createDriveError('auth', (e && e.message) || 'Google sign-in failed'));
      }
    });
    const ttl = Number(resp.expires_in) > 0 ? Number(resp.expires_in) * 1000 : 3600 * 1000;
    token = { value: resp.access_token, expiresAt: now() + ttl };
    signedIn = true;
    return token.value;
  }

  async function fetchEmail(accessToken) {
    const f = fetchFn || (typeof fetch === 'function' ? fetch : null);
    if (!f) return undefined;
    try {
      const res = await f(USERINFO_URL, { headers: { Authorization: 'Bearer ' + accessToken } });
      if (!res || !res.ok) return undefined;
      const body = await res.json();
      return (body && body.email) || undefined;
    } catch (e) {
      return undefined;
    }
  }

  return {
    async signIn() {
      const t = await requestToken('select_account');
      email = await fetchEmail(t);
      return email ? { email } : {};
    },

    async getAccessToken({ forceRefresh = false } = {}) {
      if (!signedIn) throw createDriveError('auth', 'Not signed in to Google');
      if (!forceRefresh && token && now() < token.expiresAt - EXPIRY_MARGIN_MS) return token.value;
      if (!refreshing) {
        refreshing = requestToken('').finally(() => { refreshing = null; });
      }
      return refreshing;
    },

    async signOut() {
      const old = token;
      token = null;
      signedIn = false;
      email = undefined;
      if (pending) {
        pending.reject(createDriveError('auth', 'Signed out'));
        pending = null;
      }
      const oauth2 = google() && google().accounts && google().accounts.oauth2;
      if (old && oauth2 && typeof oauth2.revoke === 'function') {
        await new Promise((resolve) => {
          try {
            oauth2.revoke(old.value, () => resolve());
          } catch (e) {
            resolve();
          }
        });
      }
    },

    isSignedIn() {
      return signedIn;
    },

    getEmail() {
      return email;
    }
  };
}

/** Default lazy script loader for browsers: appends a <script> tag once. */
export function loadScriptTag(src, doc = typeof document !== 'undefined' ? document : null) {
  return new Promise((resolve, reject) => {
    if (!doc) return reject(new Error('No document'));
    const existing = doc.querySelector('script[src="' + src + '"]');
    if (existing && existing.dataset.loaded === '1') return resolve();
    const s = existing || doc.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => { s.dataset.loaded = '1'; resolve(); };
    s.onerror = () => { s.remove(); reject(new Error('Failed to load ' + src)); };
    if (!existing) doc.head.appendChild(s);
  });
}
