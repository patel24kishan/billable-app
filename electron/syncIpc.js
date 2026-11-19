// IPC surface of desktop Drive sync (pure, no Electron imports, unit-tested).
//
// Four channels, each behind the same trusted-sender check as the save bridge
// (main frame + the app's own URL):
//   billable:sync:signIn        ()           -> { email }
//   billable:sync:signOut       ()           -> { signedIn: false }
//   billable:sync:status        ()           -> { signedIn, email, configured, persisted }
//   billable:sync:driveRequest  (descriptor) -> { status, body }
// Every result is rebuilt from an explicit field list here, so no token, client
// secret or other field of the auth/proxy objects can ever cross IPC. Errors
// cross as "sync:<code>: <message>" (Electron passes only the message), which
// src/sync/desktopBridge.js turns back into err.code.

export const SYNC_CHANNELS = Object.freeze({
  signIn: 'billable:sync:signIn',
  signOut: 'billable:sync:signOut',
  status: 'billable:sync:status',
  driveRequest: 'billable:sync:driveRequest'
});

const CODE_RE = /^[a-z_]{1,40}$/;

/** Error whose message carries a stable code across IPC. */
export function syncIpcError(code, message) {
  const c = CODE_RE.test(String(code)) ? String(code) : 'failed';
  return Object.assign(new Error('sync:' + c + ': ' + (message || c)), { code: c });
}

const str = (v) => (typeof v === 'string' ? v : null);

/** The status fields the renderer may see, nothing else. */
export function publicStatus(s) {
  const o = s || {};
  return { signedIn: o.signedIn === true, email: str(o.email), configured: o.configured === true, persisted: o.persisted === true };
}

/**
 * createSyncHandlers({ auth, proxy, isTrustedSender }) -> { [channel]: handler(event, ...args) }
 *  auth   googleAuth.js controller (status, signIn, signOut)
 *  proxy  driveProxy.js (request)
 */
export function createSyncHandlers({ auth, proxy, isTrustedSender }) {
  if (typeof isTrustedSender !== 'function') throw new Error('createSyncHandlers: isTrustedSender is required');
  const guarded = (fn) => async (event, ...args) => {
    if (!isTrustedSender(event)) throw syncIpcError('untrusted', 'Sync request from an untrusted page was refused');
    try {
      return await fn(...args);
    } catch (e) {
      if (e && typeof e.message === 'string' && e.message.startsWith('sync:')) throw e;
      throw syncIpcError(e && e.code, e && e.message ? e.message : String(e));
    }
  };
  return {
    [SYNC_CHANNELS.signIn]: guarded(async () => {
      const r = await auth.signIn();
      return { email: str(r && r.email) };
    }),
    [SYNC_CHANNELS.signOut]: guarded(async () => {
      await auth.signOut();
      return { signedIn: false };
    }),
    [SYNC_CHANNELS.status]: guarded(async () => publicStatus(auth.status())),
    [SYNC_CHANNELS.driveRequest]: guarded(async (descriptor) => {
      const r = await proxy.request(descriptor);
      return { status: Number.isInteger(r && r.status) ? r.status : 0, body: str(r && r.body) || '' };
    })
  };
}
