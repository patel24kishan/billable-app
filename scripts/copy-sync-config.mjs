// Copies the Desktop OAuth client config into the app folder that electron-builder
// packages: sync.config.local.json (repo root) -> electron/sync.config.json.
// Both files are git-ignored and never committed. Runs automatically before
// `npm run dist` and `npm run electron:dev` (npm "pre" scripts). Only the two
// desktop fields are copied. No local config -> nothing is copied and the app
// runs with sync "not configured".
//   node scripts/copy-sync-config.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseSyncConfig, LOCAL_CONFIG_NAME, PACKAGED_CONFIG_NAME } from '../electron/syncConfig.js';

/** Returns { copied: boolean, reason, target }. */
export function copySyncConfig({ root, fsApi = fs }) {
  const source = path.join(root, LOCAL_CONFIG_NAME);
  const target = path.join(root, 'electron', PACKAGED_CONFIG_NAME);
  let text;
  try {
    text = fsApi.readFileSync(source, 'utf8');
  } catch {
    return { copied: false, reason: 'missing', target };
  }
  let cfg = null;
  try {
    cfg = parseSyncConfig(JSON.parse(text));
  } catch {
    cfg = null;
  }
  if (!cfg) return { copied: false, reason: 'invalid', target };
  const out = JSON.stringify({ desktopClientId: cfg.clientId, desktopClientSecret: cfg.clientSecret }, null, 2) + '\n';
  fsApi.writeFileSync(target, out, 'utf8');
  return { copied: true, reason: 'ok', target };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const r = copySyncConfig({ root });
  if (r.copied) console.log('sync config: copied ' + LOCAL_CONFIG_NAME + ' -> electron/' + PACKAGED_CONFIG_NAME);
  else if (r.reason === 'invalid') console.warn('sync config: ' + LOCAL_CONFIG_NAME + ' is missing desktopClientId/desktopClientSecret; not copied (Google sync stays "not configured")');
  else console.log('sync config: no ' + LOCAL_CONFIG_NAME + ' (Google sync stays "not configured" unless electron/' + PACKAGED_CONFIG_NAME + ' already exists)');
}
