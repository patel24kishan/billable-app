// Desktop (Electron) side of Drive sync in the renderer. The page never holds a
// Google token: sign-in, the encrypted refresh token and every Drive HTTP call
// live in the main process (electron/googleAuth.js, electron/driveProxy.js),
// reached through window.billableDesktop.sync (electron/preload.cjs):
//   signIn() -> { email }, signOut(), status() -> { signedIn, email, configured, persisted },
//   driveRequest({ method, path, query, headers, body }) -> { status, body }
//
// createDesktopSyncTransport() plugs an IPC-backed `fetch` and a placeholder
// `getAccessToken` into the ordinary REST transport (driveRest.js), so the
// engine runs unchanged.
//
// 401 / refresh contract (the choice for the desktop):
//   The main-process proxy injects the bearer token and, on a 401 from Google,
//   refreshes the access token ONCE and retries by itself. It returns 401 only
//   when the refresh failed (not signed in, refresh token revoked/expired).
//   driveRest.js reacts to a 401 by asking getAccessToken({ forceRefresh: true });
//   here that throws code 'auth' immediately (main already tried), so the
//   transport reports 'auth' without a second, pointless round trip and the
//   engine stops with status 'error' / code 'auth' until the user signs in again.
//   A network failure comes back as status 0 -> 'offline'.
import { createDriveRestTransport } from './driveRest.js';
import { createDriveError } from './transport.js';

/** The base URL driveRest builds request URLs with (default). Only its path and query cross IPC. */
export const DESKTOP_DRIVE_ORIGIN = 'https://www.googleapis.com';
/** Placeholder bearer value the transport puts in its Authorization header; stripped before IPC. */
export const DESKTOP_TOKEN_PLACEHOLDER = 'desktop-main-process';

/** window.billableDesktop.sync when running in the desktop app with sync support, else null. */
export function getDesktopSync(win) {
  const w = win || (typeof window !== 'undefined' ? window : undefined);
  const s = w && w.billableDesktop && w.billableDesktop.sync;
  return s && typeof s.driveRequest === 'function' && typeof s.signIn === 'function' ? s : null;
}

/** The code carried by an IPC error message "...sync:<code>: ..." ('failed' when absent). */
export function ipcErrorCode(err) {
  const m = /sync:([a-z_]+):/.exec(String((err && err.message) || err || ''));
  return m ? m[1] : (err && err.code) || 'failed';
}

function ipcError(err) {
  const code = ipcErrorCode(err);
  const msg = String((err && err.message) || err || code).replace(/^.*?sync:[a-z_]+:\s*/, '');
  return Object.assign(new Error(msg || code), { code });
}

/**
 * A fetch(url, init) for driveRest.js that sends a validated descriptor over IPC.
 * Returns a minimal Response: { status, ok, text() }. A rejected IPC call for an
 * invalid request becomes a 400 response; any other IPC failure throws (offline).
 */
export function createDesktopDriveFetch(sync) {
  return async function desktopFetch(url, init = {}) {
    const u = new URL(String(url));
    if (u.origin !== DESKTOP_DRIVE_ORIGIN) throw new TypeError('desktop Drive fetch: unexpected origin ' + u.origin);
    const query = {};
    for (const [k, v] of u.searchParams) {
      if (Object.prototype.hasOwnProperty.call(query, k)) throw new TypeError('desktop Drive fetch: duplicate query key ' + k);
      query[k] = v;
    }
    const headers = {};
    Object.keys(init.headers || {}).forEach((k) => {
      if (k.toLowerCase() === 'authorization') return; // main adds the real token
      headers[k] = init.headers[k];
    });
    const descriptor = { method: init.method || 'GET', path: u.pathname, query, headers };
    if (init.body !== undefined && init.body !== null) descriptor.body = init.body;
    let r;
    try {
      r = await sync.driveRequest(descriptor);
    } catch (e) {
      if (ipcErrorCode(e) === 'invalid_request') {
        const text = JSON.stringify({ error: { code: 400, message: String(e.message || e), status: 'INVALID_ARGUMENT' } });
        return { status: 400, ok: false, text: async () => text };
      }
      throw e;
    }
    const status = r && Number.isInteger(r.status) ? r.status : 0;
    const body = r && typeof r.body === 'string' ? r.body : '';
    return { status, ok: status >= 200 && status < 300, text: async () => body };
  };
}

/** getAccessToken for driveRest: a placeholder (main injects auth); a forced refresh means main's refresh already failed. */
export function createDesktopAccessToken() {
  return async function getAccessToken({ forceRefresh } = {}) {
    if (forceRefresh) throw createDriveError('auth', 'Google sign-in expired or was revoked; sign in again', 401);
    return DESKTOP_TOKEN_PLACEHOLDER;
  };
}

/** A DriveTransport for the desktop app: driveRest.js over the IPC proxy. */
export function createDesktopSyncTransport({ sync = getDesktopSync(), onAuthError } = {}) {
  if (!sync) throw new Error('createDesktopSyncTransport: the desktop sync bridge is not available');
  return createDriveRestTransport({
    fetch: createDesktopDriveFetch(sync),
    getAccessToken: createDesktopAccessToken(),
    onAuthError,
    baseUrl: DESKTOP_DRIVE_ORIGIN
  });
}

/**
 * Account actions for the UI (feature 7). Errors carry err.code:
 * 'not_configured' | 'timeout' | 'access_denied' | 'browser_failed' | 'offline' | 'auth' | ...
 */
export function createDesktopSyncAccount(sync = getDesktopSync()) {
  if (!sync) throw new Error('createDesktopSyncAccount: the desktop sync bridge is not available');
  const call = (fn) => Promise.resolve().then(fn).catch((e) => { throw ipcError(e); });
  return {
    signIn: () => call(() => sync.signIn()),
    signOut: () => call(() => sync.signOut()),
    status: () => call(() => sync.status())
  };
}
