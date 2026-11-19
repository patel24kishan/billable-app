// Sync configuration read from Vite env (web build). Client ids are public
// identifiers (not secrets). Set VITE_GOOGLE_WEB_CLIENT_ID in .env.local.
// See docs/sync/google-cloud-setup.md.

/** @param {Record<string,string>} [env] defaults to import.meta.env */
export function getWebSyncConfig(env) {
  let e = env;
  if (!e) {
    try { e = import.meta.env || {}; } catch (err) { e = {}; }
  }
  const id = String(e.VITE_GOOGLE_WEB_CLIENT_ID || '').trim();
  return { webClientId: id, configured: !!id, reason: id ? '' : 'not_configured' };
}
