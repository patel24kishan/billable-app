// Desktop OAuth client configuration (pure, injectable, unit-tested).
//
// Packaged app: electron/sync.config.json, copied in at build time by
// scripts/copy-sync-config.mjs from the repo's sync.config.local.json (both
// git-ignored, never committed). Development (`electron .`): that copy, or the
// repo-root sync.config.local.json directly. Missing or invalid -> null, and
// sync reports configured:false; the app runs normally.
//
// The Desktop client secret is not confidential for installed apps (Google's
// native-app guidance); it stays in the main process and never reaches the renderer.

export const PACKAGED_CONFIG_NAME = 'sync.config.json';
export const LOCAL_CONFIG_NAME = 'sync.config.local.json';
const CLIENT_ID_RE = /^[A-Za-z0-9._-]{1,200}\.apps\.googleusercontent\.com$/;

/** { clientId, clientSecret } from the parsed JSON, or null when incomplete/invalid. */
export function parseSyncConfig(json) {
  if (!json || typeof json !== 'object') return null;
  const clientId = typeof json.desktopClientId === 'string' ? json.desktopClientId.trim() : '';
  const clientSecret = typeof json.desktopClientSecret === 'string' ? json.desktopClientSecret.trim() : '';
  if (!CLIENT_ID_RE.test(clientId) || !clientSecret || clientSecret.length > 200) return null;
  return { clientId, clientSecret };
}

/**
 * loadSyncConfig({ electronDir, isPackaged, readFile, joinPath })
 *  electronDir  folder of main.js (electron/)
 *  readFile     (path) => string (throws when missing)
 * Returns { clientId, clientSecret, source } or null.
 */
export function loadSyncConfig({ electronDir, isPackaged, readFile, joinPath }) {
  const candidates = [joinPath(electronDir, PACKAGED_CONFIG_NAME)];
  if (!isPackaged) candidates.push(joinPath(electronDir, '..', LOCAL_CONFIG_NAME));
  for (const file of candidates) {
    let text;
    try {
      text = readFile(file);
    } catch {
      continue;
    }
    let parsed = null;
    try {
      parsed = parseSyncConfig(JSON.parse(text));
    } catch {
      parsed = null;
    }
    if (parsed) return Object.assign(parsed, { source: file });
  }
  return null;
}
