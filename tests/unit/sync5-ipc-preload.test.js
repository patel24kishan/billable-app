// @vitest-environment node
// Phase 7 feature 5: the sync IPC surface (electron/syncIpc.js), what the preload
// exposes (evaluated with a fake electron module), the client config and its
// build-time copy, and static checks that no token or secret can cross IPC.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { SYNC_CHANNELS, createSyncHandlers, publicStatus, syncIpcError } from '../../electron/syncIpc.js';
import { loadSyncConfig, parseSyncConfig } from '../../electron/syncConfig.js';
import { copySyncConfig } from '../../scripts/copy-sync-config.mjs';
import { buildCsp } from '../../electron/csp.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const GOOD_CFG = { desktopClientId: '42-xyz.apps.googleusercontent.com', desktopClientSecret: 'GOCSPX-s3cret', webClientId: 'w.apps.googleusercontent.com' };

const tmp = [];
afterEach(() => { while (tmp.length) fs.rmSync(tmp.pop(), { recursive: true, force: true }); });
function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'billable-sync5-'));
  tmp.push(d);
  return d;
}

/** Runs electron/preload.cjs in a sandbox-like context with a fake electron module. */
function loadPreload() {
  const exposed = {};
  const invoked = [];
  const electron = {
    contextBridge: { exposeInMainWorld: (name, api) => { exposed[name] = api; } },
    ipcRenderer: { invoke: (channel, arg) => { invoked.push({ channel, arg }); return Promise.resolve({ channel }); } }
  };
  const context = vm.createContext({ require: (m) => { if (m !== 'electron') throw new Error('preload required ' + m); return electron; } });
  vm.runInContext(read('electron/preload.cjs'), context, { filename: 'preload.cjs' });
  return { exposed, invoked };
}

describe('feature 5: preload exposes exactly the save bridge and the sync API', () => {
  it('window.billableDesktop = { saveFile, sync: { signIn, signOut, status, driveRequest } }', () => {
    const { exposed } = loadPreload();
    expect(Object.keys(exposed)).toEqual(['billableDesktop']);
    const api = exposed.billableDesktop;
    expect(Object.keys(api).sort()).toEqual(['saveFile', 'sync']);
    expect(Object.keys(api.sync).sort()).toEqual(['driveRequest', 'signIn', 'signOut', 'status']);
    for (const f of Object.values(api.sync)) expect(typeof f).toBe('function');
  });

  it('each sync function invokes its own billable:sync:* channel; driveRequest forwards only descriptor fields', async () => {
    const { exposed, invoked } = loadPreload();
    const s = exposed.billableDesktop.sync;
    await s.signIn('ignored');
    await s.signOut();
    await s.status();
    await s.driveRequest({ method: 'GET', path: '/drive/v3/files', query: { spaces: 'appDataFolder' }, headers: {}, body: undefined, extra: 'dropped', token: 'x' });
    expect(invoked.map((c) => c.channel)).toEqual([SYNC_CHANNELS.signIn, SYNC_CHANNELS.signOut, SYNC_CHANNELS.status, SYNC_CHANNELS.driveRequest]);
    expect(invoked[0].arg).toBeUndefined();
    expect(Object.keys(invoked[3].arg).sort()).toEqual(['body', 'headers', 'method', 'path', 'query']);
    await exposed.billableDesktop.saveFile({ filename: 'a.pdf', data: new ArrayBuffer(1) });
    expect(invoked[4].channel).toBe('billable:save-file');
  });

  it('the preload source exposes no other Electron API and names no token', () => {
    const src = read('electron/preload.cjs');
    expect(src.match(/ipcRenderer\.\w+/g)).toEqual(['ipcRenderer.invoke']);
    expect(src).not.toMatch(/ipcRenderer\.(on|send|sendSync|postMessage)|shell|safeStorage|webFrame|process\./);
    const channels = [...src.matchAll(/'(billable:[^']+)'/g)].map((m) => m[1]).sort();
    expect(channels).toEqual(['billable:save-file', ...Object.values(SYNC_CHANNELS)].sort());
    expect(src).not.toMatch(/accessToken|refreshToken|clientSecret|getAccessToken/);
  });
});

function handlersWith({ trusted = true, auth, proxy } = {}) {
  const leaky = {
    status: () => ({ signedIn: true, email: 'me@example.test', configured: true, persisted: true, accessToken: 'AT', refreshToken: 'RT', clientSecret: 'CS' }),
    signIn: async () => ({ email: 'me@example.test', accessToken: 'AT', refreshToken: 'RT', idToken: 'ID' }),
    signOut: async () => ({ signedIn: false, revokedToken: 'RT' })
  };
  const leakyProxy = { request: async (d) => ({ status: 200, body: '{"ok":true}', headers: { authorization: 'Bearer AT' }, token: 'AT', seen: d }) };
  return createSyncHandlers({ auth: auth || leaky, proxy: proxy || leakyProxy, isTrustedSender: () => trusted });
}

describe('feature 5: sync IPC handlers', () => {
  it('registers exactly the four billable:sync:* channels', () => {
    expect(Object.keys(handlersWith()).sort()).toEqual(['billable:sync:driveRequest', 'billable:sync:signIn', 'billable:sync:signOut', 'billable:sync:status']);
  });

  it('results are rebuilt from a field allowlist: no token or secret ever crosses', async () => {
    const h = handlersWith();
    const results = [
      await h[SYNC_CHANNELS.signIn]({}),
      await h[SYNC_CHANNELS.signOut]({}),
      await h[SYNC_CHANNELS.status]({}),
      await h[SYNC_CHANNELS.driveRequest]({}, { method: 'GET' })
    ];
    expect(results).toEqual([
      { email: 'me@example.test' },
      { signedIn: false },
      { signedIn: true, email: 'me@example.test', configured: true, persisted: true },
      { status: 200, body: '{"ok":true}' }
    ]);
    const text = JSON.stringify(results);
    for (const s of ['AT', 'RT', 'CS', 'ID', 'Bearer']) expect(text).not.toContain(s);
  });

  it('refuses untrusted senders on every channel before touching auth or the proxy', async () => {
    let touched = 0;
    const auth = { status: () => { touched++; }, signIn: async () => { touched++; }, signOut: async () => { touched++; } };
    const proxy = { request: async () => { touched++; } };
    const h = handlersWith({ trusted: false, auth, proxy });
    for (const ch of Object.values(SYNC_CHANNELS)) {
      await expect(h[ch]({}, {})).rejects.toThrow(/^sync:untrusted:/);
    }
    expect(touched).toBe(0);
  });

  it('errors cross as "sync:<code>: message"', async () => {
    const auth = { status: () => ({}), signIn: async () => { throw Object.assign(new Error('Google sign-in is not configured'), { code: 'not_configured' }); }, signOut: async () => {} };
    const proxy = { request: async () => { throw Object.assign(new Error('Invalid Drive request: path not allowed'), { code: 'invalid_request' }); } };
    const h = handlersWith({ auth, proxy });
    await expect(h[SYNC_CHANNELS.signIn]({})).rejects.toThrow('sync:not_configured: Google sign-in is not configured');
    await expect(h[SYNC_CHANNELS.driveRequest]({}, {})).rejects.toThrow(/^sync:invalid_request: /);
    expect(syncIpcError('Bad Code!', 'x').message).toBe('sync:failed: x');
    expect(publicStatus(null)).toEqual({ signedIn: false, email: null, configured: false, persisted: false });
  });
});

describe('feature 5: desktop client config and build copy', () => {
  it('parses only a complete desktop client config', () => {
    expect(parseSyncConfig(GOOD_CFG)).toEqual({ clientId: GOOD_CFG.desktopClientId, clientSecret: GOOD_CFG.desktopClientSecret });
    expect(parseSyncConfig({ desktopClientId: 'nope', desktopClientSecret: 'x' })).toBeNull();
    expect(parseSyncConfig({ desktopClientId: GOOD_CFG.desktopClientId })).toBeNull();
    expect(parseSyncConfig(null)).toBeNull();
  });

  it('loads electron/sync.config.json first; the repo-root local file only when not packaged; missing -> null', () => {
    const files = {};
    const readFile = (p) => { if (!(p in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return files[p]; };
    const opts = { electronDir: path.join('R', 'electron'), readFile, joinPath: path.join };
    expect(loadSyncConfig({ ...opts, isPackaged: false })).toBeNull();
    files[path.join('R', 'sync.config.local.json')] = JSON.stringify(GOOD_CFG);
    expect(loadSyncConfig({ ...opts, isPackaged: false })).toMatchObject({ clientId: GOOD_CFG.desktopClientId });
    expect(loadSyncConfig({ ...opts, isPackaged: true })).toBeNull();
    files[path.join('R', 'electron', 'sync.config.json')] = JSON.stringify({ desktopClientId: '7-p.apps.googleusercontent.com', desktopClientSecret: 'p' });
    expect(loadSyncConfig({ ...opts, isPackaged: true })).toMatchObject({ clientId: '7-p.apps.googleusercontent.com' });
    files[path.join('R', 'electron', 'sync.config.json')] = '{broken';
    expect(loadSyncConfig({ ...opts, isPackaged: true })).toBeNull();
  });

  it('copy script copies only the desktop fields when the local file exists, and nothing otherwise', () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, 'electron'));
    expect(copySyncConfig({ root: dir })).toMatchObject({ copied: false, reason: 'missing' });
    expect(fs.existsSync(path.join(dir, 'electron', 'sync.config.json'))).toBe(false);
    fs.writeFileSync(path.join(dir, 'sync.config.local.json'), JSON.stringify({ desktopClientId: 'bad' }));
    expect(copySyncConfig({ root: dir })).toMatchObject({ copied: false, reason: 'invalid' });
    fs.writeFileSync(path.join(dir, 'sync.config.local.json'), JSON.stringify(GOOD_CFG));
    expect(copySyncConfig({ root: dir })).toMatchObject({ copied: true });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'electron', 'sync.config.json'), 'utf8'))).toEqual({
      desktopClientId: GOOD_CFG.desktopClientId, desktopClientSecret: GOOD_CFG.desktopClientSecret
    });
  });

  it('both config files are git-ignored; dist and electron:dev run the copy first; packaged files unchanged', () => {
    const ignore = read('.gitignore').split(/\r?\n/);
    expect(ignore).toContain('sync.config.local.json');
    expect(ignore).toContain('electron/sync.config.json');
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.scripts.predist).toBe('node scripts/copy-sync-config.mjs');
    expect(pkg.scripts['preelectron:dev']).toBe('node scripts/copy-sync-config.mjs');
    expect(pkg.build.files).toEqual(['dist/**', '!dist/**/*.map', 'electron/**', 'package.json']);
  });
});

describe('feature 5: static security checks', () => {
  const main = read('electron/main.js');

  it('renderer CSP still allows no network origin (connect-src self only)', () => {
    expect(buildCsp()).toMatch(/connect-src 'self';/);
    expect(buildCsp()).not.toMatch(/googleapis|accounts\.google|127\.0\.0\.1/);
  });

  it('main registers the sync handlers with the trusted-sender check and keeps the window locked down', () => {
    expect(main).toContain('createSyncHandlers({ auth, proxy, isTrustedSender })');
    expect(main).toMatch(/for \(const \[channel, handler\] of Object\.entries\(syncHandlers\)\) ipcMain\.handle\(channel, handler\)/);
    for (const flag of ['contextIsolation: true', 'nodeIntegration: false', 'sandbox: true']) expect(main).toContain(flag);
    expect(main).toContain("openExternal: (url) => shell.openExternal(url)");
  });

  it('the fake-Drive override is read only through resolveDriveBaseUrl with the smoke guard; smoke never uses the real config', () => {
    expect(main.match(/BILLABLE_SMOKE_DRIVE_URL/g)).toHaveLength(2); // one comment, one read
    expect(main).toContain('resolveDriveBaseUrl({ smoke: SMOKE, smokeUserDataOk: SMOKE && !!smokeOutDir, override: process.env.BILLABLE_SMOKE_DRIVE_URL })');
    expect(main).toContain('config: SMOKE ? null : loadSyncConfig(');
    expect(main).toMatch(/if \(drive\.smokeOverride\) \{\s*auth = createSmokeAuth/);
  });

  it('no module that feeds IPC results returns token fields; the renderer bridge never asks for one', () => {
    const ipc = read('electron/syncIpc.js');
    const returns = [...ipc.matchAll(/return \{([^}]*)\}/g)].map((m) => m[1]).join(' ');
    expect(returns).not.toMatch(/token|secret/i);
    const bridge = read('src/sync/desktopBridge.js');
    expect(bridge).not.toMatch(/refreshToken|clientSecret|safeStorage/);
    // the renderer bundle source never imports main-process modules
    for (const f of fs.readdirSync(path.join(root, 'src/sync'))) {
      const imports = read('src/sync/' + f).split('\n').filter((l) => /^\s*import\b|import\(/.test(l)).join('\n');
      expect(imports).not.toMatch(/electron|googleAuth|driveProxy|syncIpc|syncConfig/);
    }
  });
});
