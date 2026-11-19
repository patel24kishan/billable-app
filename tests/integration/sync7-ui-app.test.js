// Phase 7 feature 7, app level: the sync UI and the engine wired into the
// running app (index.html + src/main.js in jsdom).
//   desktop: a fake window.billableDesktop.sync over a simulated IPC hop to the
//            REAL electron/syncIpc.js + electron/driveProxy.js (fake main auth),
//            upstream = the fake Drive HTTP server.
//   web:     the real REST transport over the same fake HTTP server, with a
//            fake Google Identity Services account (setSyncRuntimeOptions).
//   other device: a headless store + engine on the same fake Drive.
// Engine timers never fire (setTimer is a no-op): every sync is a start/connect,
// a click on "Sync now", a forced pull or an explicit syncNow(); each test waits
// for the engines to be idle and disposes every runtime in afterEach.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createFakeDrive } from '../helpers/fakeDrive.js';
import { createFakeDriveHttp } from '../helpers/fakeDriveHttp.js';
import { createDriveProxy } from '../../electron/driveProxy.js';
import { SYNC_CHANNELS, createSyncHandlers } from '../../electron/syncIpc.js';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(resolve(here, '../../index.html'), 'utf8');
const $ = (s) => document.querySelector(s);
const submit = (form) => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
const WAIT = { timeout: 4000, interval: 10 };
const MONTH = '2026-10';
const EMAIL = 'me@example.test';

let mods;
let drive;
let server;
let engines;
let runtimes;
let errors;
let timerCalls;
const onError = (e) => errors.push(e.error || e.message || e);
const onRejection = (e) => errors.push(e.reason || e);

/* ---------------- fakes ---------------- */
/** Main-process auth stand-in (as in sync5-desktop-bridge.test.js). */
function mainAuth({ signedIn = false, configured = true } = {}) {
  const a = { signedIn, configured, revoked: false, signIns: 0, signOuts: 0, current: server.validToken, signInGate: null };
  a.getAccessToken = async ({ forceRefresh } = {}) => {
    if (!a.signedIn) throw Object.assign(new Error('Not signed in to Google'), { code: 'auth' });
    if (forceRefresh) {
      if (a.revoked) { a.signedIn = false; throw Object.assign(new Error('Google sign-in expired or was revoked; sign in again'), { code: 'auth' }); }
      a.current = server.validToken;
    }
    return a.current;
  };
  a.status = () => ({ signedIn: a.configured && a.signedIn, email: a.signedIn ? EMAIL : null, configured: a.configured, persisted: a.signedIn });
  a.signIn = async () => {
    if (a.signInGate) await a.signInGate;
    a.signIns++; a.signedIn = true; a.revoked = false;
    return { email: EMAIL };
  };
  a.signOut = async () => { a.signOuts++; a.signedIn = false; return { signedIn: false }; };
  return a;
}

function desktopBridge(auth) {
  const proxy = createDriveProxy({ fetch: server.fetch, auth });
  const handlers = createSyncHandlers({ auth, proxy, isTrustedSender: () => true });
  const log = [];
  const invoke = async (channel, arg) => {
    const sent = arg === undefined ? undefined : structuredClone(arg);
    try {
      const out = structuredClone(await handlers[channel]({}, sent));
      log.push({ channel, sent });
      return out;
    } catch (e) {
      log.push({ channel, sent, error: e.message });
      throw new Error("Error invoking remote method '" + channel + "': Error: " + e.message);
    }
  };
  return {
    log,
    sync: {
      signIn: () => invoke(SYNC_CHANNELS.signIn),
      signOut: () => invoke(SYNC_CHANNELS.signOut),
      status: () => invoke(SYNC_CHANNELS.status),
      driveRequest: (d) => invoke(SYNC_CHANNELS.driveRequest, d)
    }
  };
}

/** A fake Google Identity Services account for the web build (token in memory). */
function fakeWebAuth() {
  const w = { signedIn: false, signIns: 0, signOuts: 0, created: 0 };
  w.factory = ({ clientId }) => {
    w.created++;
    w.clientId = clientId;
    return {
      signIn: async () => { w.signIns++; w.signedIn = true; return { email: EMAIL }; },
      getAccessToken: async () => {
        if (!w.signedIn) throw Object.assign(new Error('Not signed in to Google'), { code: 'auth' });
        return server.validToken;
      },
      signOut: async () => { w.signOuts++; w.signedIn = false; },
      isSignedIn: () => w.signedIn,
      getEmail: () => (w.signedIn ? EMAIL : undefined)
    };
  };
  return w;
}

/* ---------------- devices ---------------- */
async function loadModules() {
  vi.resetModules();
  const storeMod = await import('../../src/lib/store/index.js');
  const engineMod = await import('../../src/sync/engine.js');
  const runtime = await import('../../src/sync/runtime.js');
  return { createStore: storeMod.createStore, getSyncControl: storeMod.getSyncControl, createSyncEngine: engineMod.createSyncEngine, runtime };
}

async function openStore(factory, name) {
  const prev = globalThis.indexedDB;
  globalThis.indexedDB = factory;
  try { return await mods.createStore({ deviceName: name }); } finally { globalThis.indexedDB = prev; }
}

async function headless(name) {
  const dev = { name, factory: new IDBFactory() };
  dev.store = await openStore(dev.factory, name);
  dev.sync = mods.getSyncControl(dev.store);
  dev.transport = drive.client();
  dev.engine = mods.createSyncEngine({ store: dev.store, transport: dev.transport, setTimer: () => 0, clearTimer: () => {}, platform: 'test' });
  engines.push(dev.engine);
  expect((await dev.engine.connect({ mode: 'merge' })).state).toBe('idle');
  return dev;
}

/**
 * Boots the real app. platform: 'desktop' (auth = mainAuth), 'web' (web = fakeWebAuth) or 'none'.
 * A second boot of the same device passes its `factory`.
 */
async function bootApp({ platform, auth, web, factory = new IDBFactory(), intervals, before } = {}) {
  if (before) {
    const pre = await openStore(factory, 'pre');
    await before(pre, mods.getSyncControl(pre));
  }
  // fresh module graph per boot (main.js boots on import)
  mods = await loadModules();
  const bridge = platform === 'desktop' ? desktopBridge(auth) : null;
  if (bridge) window.billableDesktop = { sync: bridge.sync }; else delete window.billableDesktop;
  mods.runtime.setSyncRuntimeOptions({
    env: platform === 'web' ? { VITE_GOOGLE_WEB_CLIENT_ID: 'web-client.test' } : {},
    createWebAuth: web ? web.factory : undefined,
    fetch: server.fetch,
    setTimer: (fn, ms) => { timerCalls.push(ms); return 0; },
    clearTimer: () => {},
    intervals
  });
  globalThis.indexedDB = factory;
  document.documentElement.innerHTML = html.replace(/<script[\s\S]*?<\/script>/gi, '');
  const main = await import('../../src/main.js');
  await main.appReady;
  const { state } = await import('../../src/state.js');
  await vi.waitFor(() => expect($('#taxProvince').options.length).toBe(13), WAIT);
  await state.syncReady;
  state.downloads = { save: vi.fn(() => Promise.resolve()) };
  if (state.sync) runtimes.push(state.sync);
  return { state, factory, bridge, rt: state.sync, store: state.store };
}

async function settle(app, ...others) {
  await app.rt.whenIdle();
  for (const o of others) await o.engine.whenIdle();
}

async function syncAll(app, ...others) {
  for (const o of others) await o.engine.syncNow();
  if (app.rt.isRunning()) await app.rt.syncNow();
  for (const o of others) await o.engine.syncNow();
  await settle(app, ...others);
}

/* ---------------- UI helpers ---------------- */
const visible = (sel) => !$(sel).hidden && !$(sel).closest('[hidden]');
const navDot = () => $('#navSyncBtn').dataset.dot;
const statusLine = () => $('#syncStatusLine').textContent;

async function uiAddClient(app, name) {
  $('#clientName').value = name;
  submit($('#clientForm'));
  await vi.waitFor(() => expect(app.state.clients.some((c) => c.name === name)).toBe(true), WAIT);
  return app.state.clients.find((c) => c.name === name).id;
}

async function uiAddEntry(app, clientId, date, hours) {
  $('#manClient').value = clientId;
  $('#manDate').value = date;
  $('#manHours').value = String(hours);
  const before = app.state.entries.length;
  submit($('#manualForm'));
  await vi.waitFor(() => expect(app.state.entries.length).toBe(before + 1), WAIT);
}

async function uiSaveSettings(app, { rate, biz }) {
  $('#setRate').value = String(rate);
  $('#setBizName').value = biz;
  $('#saveSettingsBtn').click();
  await vi.waitFor(() => expect(app.state.settings.rate).toBe(rate), WAIT);
}

async function uiPreview(app, clientId) {
  $('#invClient').value = clientId;
  $('#invMonth').value = MONTH;
  $('#invPreviewBtn').click();
  await vi.waitFor(() => expect($('#invPreviewWrap').hidden).toBe(false), WAIT);
  await vi.waitFor(() => expect(app.state.invPreviewRows && app.state.invPreviewRows.length).toBeGreaterThan(0), WAIT);
}

async function clickSignIn() {
  $('#syncSignInBtn').click();
}

async function docOf(store, path) {
  const s = await store.doc(path).get();
  return s.exists ? s.data() : undefined;
}
async function namesOf(store, col) {
  return (await store.collection(col).get()).docs.map((d) => d.data().name).sort();
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 9, 15, 12, 0, 0), shouldAdvanceTime: true });
  engines = [];
  runtimes = [];
  errors = [];
  timerCalls = [];
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);
  mods = await loadModules();
  drive = createFakeDrive({ now: () => Date.now() });
  server = createFakeDriveHttp(drive, { token: 'google-token-1' });
});

afterEach(async () => {
  for (const r of runtimes) { r.dispose(); await r.whenIdle(); }
  for (const e of engines) { e.stop(); await e.whenIdle(); }
  delete window.billableDesktop;
  window.removeEventListener('error', onError);
  window.removeEventListener('unhandledrejection', onRejection);
  vi.restoreAllMocks();
  vi.useRealTimers();
  expect(errors).toEqual([]);
});

describe('sync feature 7: sync UI wired into the app', () => {
  it('legacy: without a sync platform the card says "not set up", no engine exists and nothing starts (even with sync enabled before)', async () => {
    const app = await bootApp({ platform: 'none', before: async (pre, ctl) => { await ctl.enableSync(); } });
    expect(visible('#syncNotConfigured')).toBe(true);
    expect($('#syncNotConfigured').textContent).toContain('docs/sync/google-cloud-setup.md');
    expect($('#syncNotConfigured button')).toBeNull();
    expect(visible('#syncSignedOut')).toBe(false);
    expect(visible('#syncSignedIn')).toBe(false);
    expect($('#navSyncBtn').hidden).toBe(true);
    expect(app.rt.engine).toBeNull();
    expect(app.rt.isRunning()).toBe(false);
    await uiAddClient(app, 'Acme');
    expect(server.calls.length).toBe(0);
    expect(timerCalls).toEqual([]);
  });

  it('legacy: web and desktop builds that can sync, but sync never enabled -> signed-out card, no dot, no requests, no timers', async () => {
    const web = fakeWebAuth();
    let app = await bootApp({ platform: 'web', web });
    expect(visible('#syncSignedOut')).toBe(true);
    expect($('#syncSignedOutText').textContent).toBe('Sign in with your Google account to turn on sync.');
    expect(visible('#syncNotConfigured')).toBe(false);
    expect($('#navSyncBtn').hidden).toBe(true);
    expect(app.rt.isRunning()).toBe(false);
    expect(web.clientId).toBe('web-client.test');
    expect(web.signIns).toBe(0); // never a popup without a click
    await uiAddClient(app, 'Acme');
    expect(await docOf(app.store, 'local/sync')).toBeUndefined();
    expect(mods.getSyncControl(app.store).outboxSize()).toBe(0);
    app.rt.dispose();

    const auth = mainAuth({ signedIn: false });
    app = await bootApp({ platform: 'desktop', auth });
    expect(visible('#syncSignedOut')).toBe(true);
    expect($('#navSyncBtn').hidden).toBe(true);
    expect(app.bridge.log.map((l) => l.channel)).toEqual([SYNC_CHANNELS.status]);
    expect(server.calls.length).toBe(0);
    expect(timerCalls).toEqual([]);

    // desktop without a client config: "not set up"
    app.rt.dispose();
    app = await bootApp({ platform: 'desktop', auth: mainAuth({ configured: false }) });
    expect(visible('#syncNotConfigured')).toBe(true);
    expect(visible('#syncSignedOut')).toBe(false);
  });

  it('desktop sign-in with no local data: waiting state, silent merge, green dot "Synced"', async () => {
    const other = await headless('B');
    await other.store.collection('clients').doc('cb').set({ name: 'From B' });
    await other.engine.syncNow();
    const auth = mainAuth();
    let release;
    auth.signInGate = new Promise((r) => { release = r; });
    const app = await bootApp({ platform: 'desktop', auth });
    const dots = [];
    app.rt.onChange(() => dots.push(navDot()));

    await clickSignIn();
    await vi.waitFor(() => expect(visible('#syncSigningIn')).toBe(true), WAIT);
    expect($('#syncSigningInText').textContent).toBe('Finish signing in in your browser…');
    release();
    await vi.waitFor(() => expect(visible('#syncSignedIn')).toBe(true), WAIT);
    await settle(app);
    await vi.waitFor(() => expect(navDot()).toBe('ok'), WAIT);
    expect($('#syncFirstModal').hidden).toBe(true);
    expect($('#navSyncBtn').hidden).toBe(false);
    expect($('#syncEmail').textContent).toBe(EMAIL);
    expect(statusLine()).toMatch(/^Synced (just now|\d+ s ago)$/);
    expect($('#syncStatusLine').getAttribute('aria-live')).toBe('polite');
    expect($('#navSyncBtn').getAttribute('aria-label')).toMatch(/^Sync status: Synced .*Open sync settings\.$/);
    expect(dots).toContain('busy');
    expect(app.rt.isRunning()).toBe(true);
    await vi.waitFor(() => expect(app.state.clients.map((c) => c.name)).toEqual(['From B']), WAIT);
    expect(drive.list('device-').length).toBe(2);
    // the nav dot opens the card
    $('#navSyncBtn').click();
    expect($('#view-settings').classList.contains('active')).toBe(true);
  });

  it('sign-in with local data -> dialog; Merge keeps both sides and warns about settings', async () => {
    const other = await headless('B');
    await other.store.collection('clients').doc('cb').set({ name: 'From B' });
    await other.store.doc('settings/main').set({ rate: 50, businessName: 'Drive Biz', nextInvoiceNumber: 1 });
    await other.engine.syncNow();
    const app = await bootApp({ platform: 'desktop', auth: mainAuth() });
    await uiAddClient(app, 'Local');
    await uiSaveSettings(app, { rate: 90, biz: 'Local Biz' });

    await clickSignIn();
    await vi.waitFor(() => expect($('#syncFirstModal').hidden).toBe(false), WAIT);
    expect(app.rt.isRunning()).toBe(false);
    expect($('#syncMergeSettingsWarn').hidden).toBe(false);
    expect($('#syncFirstModal').textContent).toContain('Merge with Drive');
    expect($('#syncFirstModal').textContent).toContain('Replace this device\'s data with the Drive copy');
    expect(document.activeElement).toBe($('#syncMergeBtn'));
    $('#syncMergeBtn').click();
    expect($('#syncFirstModal').hidden).toBe(true);
    await vi.waitFor(() => expect(app.rt.isRunning()).toBe(true), WAIT);
    await syncAll(app, other);
    await vi.waitFor(() => expect(navDot()).toBe('ok'), WAIT);
    expect(await namesOf(app.store, 'clients')).toEqual(['From B', 'Local']);
    expect(await namesOf(other.store, 'clients')).toEqual(['From B', 'Local']);
    // as warned: this device's saved settings replaced the Drive settings
    expect(await docOf(other.store, 'settings/main')).toMatchObject({ rate: 90, businessName: 'Local Biz' });
  });

  it('Replace asks a second time (Cancel returns to the dialog), then makes the device equal to Drive', async () => {
    const other = await headless('B');
    await other.store.collection('clients').doc('cb').set({ name: 'From B' });
    await other.engine.syncNow();
    const app = await bootApp({ platform: 'desktop', auth: mainAuth() });
    await uiAddClient(app, 'Local only');

    await clickSignIn();
    await vi.waitFor(() => expect($('#syncFirstModal').hidden).toBe(false), WAIT);
    expect($('#syncMergeSettingsWarn').hidden).toBe(true); // no settings saved here
    $('#syncReplaceBtn').click();
    expect($('#syncFirstModal').hidden).toBe(true);
    expect($('#confirmModal').hidden).toBe(false);
    expect($('#confirmText').textContent).toContain('can\'t be undone');
    $('#confirmCancelBtn').click();
    await vi.waitFor(() => expect($('#syncFirstModal').hidden).toBe(false), WAIT);
    expect(app.rt.isRunning()).toBe(false);
    expect(await namesOf(app.store, 'clients')).toEqual(['Local only']);

    $('#syncReplaceBtn').click();
    $('#confirmOkBtn').click();
    await vi.waitFor(() => expect(app.rt.isRunning()).toBe(true), WAIT);
    await settle(app);
    await vi.waitFor(() => expect(app.state.clients.map((c) => c.name)).toEqual(['From B']), WAIT);
    await syncAll(app, other);
    expect(await namesOf(other.store, 'clients')).toEqual(['From B']);
    expect(navDot()).toBe('ok');
  });

  it('Cancel in the first-sync dialog keeps sync off; "Turn on sync" brings the dialog back', async () => {
    const app = await bootApp({ platform: 'desktop', auth: mainAuth() });
    await uiAddClient(app, 'Local');
    await clickSignIn();
    await vi.waitFor(() => expect($('#syncFirstModal').hidden).toBe(false), WAIT);
    $('#syncFirstCancelBtn').click();
    expect($('#syncFirstModal').hidden).toBe(true);
    expect(visible('#syncOffBox')).toBe(true);
    expect(app.rt.isRunning()).toBe(false);
    expect(mods.getSyncControl(app.store).isSyncEnabled()).toBe(false);
    $('#syncTurnOnBtn').click();
    await vi.waitFor(() => expect($('#syncFirstModal').hidden).toBe(false), WAIT);
    $('#syncFirstModal').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect($('#syncFirstModal').hidden).toBe(true);
  });

  it('status dot: syncing -> synced -> offline (pending count) -> auth error with "Sign in again" -> synced; Sync now pulls', async () => {
    const other = await headless('B');
    const auth = mainAuth();
    const app = await bootApp({ platform: 'desktop', auth });
    await clickSignIn();
    await vi.waitFor(() => expect(app.rt.isRunning()).toBe(true), WAIT);
    await settle(app);
    await vi.waitFor(() => expect(navDot()).toBe('ok'), WAIT);

    // Sync now brings the other device's change; the button shows "Syncing…" meanwhile
    await other.store.collection('clients').doc('cb').set({ name: 'From B' });
    await other.engine.syncNow();
    const dots = [];
    const texts = [];
    app.rt.onChange(() => { dots.push(navDot()); texts.push($('#syncNowBtn').textContent); });
    $('#syncNowBtn').click();
    await settle(app);
    await vi.waitFor(() => expect(app.state.clients.map((c) => c.name)).toEqual(['From B']), WAIT);
    expect(dots).toContain('busy');
    expect(texts).toContain('Syncing…');
    expect(navDot()).toBe('ok');

    // offline: amber, with the number of changes waiting
    server.offline = true;
    await uiAddClient(app, 'Offline edit');
    $('#syncNowBtn').click();
    await settle(app);
    await vi.waitFor(() => expect(navDot()).toBe('warn'), WAIT);
    expect(statusLine()).toBe('Offline — changes will sync when you\'re back online (1 change waiting)');
    expect($('#syncStatusRow').dataset.dot).toBe('warn');
    expect($('#navSyncBtn').title).toBe('Sync: Offline');

    // back online, but the sign-in was revoked: red, "Sign in again"
    server.offline = false;
    auth.revoked = true;
    server.validToken = 'google-token-2';
    $('#syncNowBtn').click();
    await settle(app);
    await vi.waitFor(() => expect(navDot()).toBe('error'), WAIT);
    expect(statusLine()).toMatch(/^Error: .*sign in again/i);
    expect(visible('#syncErrorActions')).toBe(true);

    $('#syncSignInAgainBtn').click();
    await vi.waitFor(() => expect(auth.signIns).toBe(2), WAIT);
    await settle(app);
    await vi.waitFor(() => expect(navDot()).toBe('ok'), WAIT);
    expect(visible('#syncErrorActions')).toBe(false);
    expect($('#syncFirstModal').hidden).toBe(true);
    await other.engine.syncNow();
    expect(await namesOf(other.store, 'clients')).toEqual(['From B', 'Offline edit']);
  });

  it('a change too large to sync is listed as a warning', async () => {
    const app = await bootApp({ platform: 'desktop', auth: mainAuth(), intervals: { maxBatchBytes: 4000 } });
    await clickSignIn();
    await vi.waitFor(() => expect(app.rt.isRunning()).toBe(true), WAIT);
    await settle(app);
    $('#clientName').value = 'Huge';
    $('#clientAddress').value = 'x'.repeat(6000);
    submit($('#clientForm'));
    await vi.waitFor(() => expect(app.state.clients.length).toBe(1), WAIT);
    $('#syncNowBtn').click();
    await settle(app);
    await vi.waitFor(() => expect(visible('#syncRejected')).toBe(true), WAIT);
    expect($('#syncRejectedTitle').textContent).toBe('1 change is too large to sync and stay on this device only:');
    expect($('#syncRejectedList').textContent).toContain('Client ' + app.state.clients[0].id);
    expect(navDot()).toBe('warn');
  });

  it('renaming the device updates its device file on Drive (seen by the other device)', async () => {
    const other = await headless('B');
    const app = await bootApp({ platform: 'desktop', auth: mainAuth() });
    await clickSignIn();
    await vi.waitFor(() => expect(app.rt.isRunning()).toBe(true), WAIT);
    await settle(app);
    await vi.waitFor(() => expect($('#syncDeviceName').value).toBe('This device'), WAIT);
    $('#syncDeviceName').value = '  Office laptop  ';
    $('#syncDeviceNameSaveBtn').click();
    await vi.waitFor(() => expect($('#syncDeviceName').value).toBe('Office laptop'), WAIT);
    await settle(app);
    const me = (await mods.getSyncControl(app.store).getDevice()).deviceId;
    const files = await other.transport.listFiles({ namePrefix: 'device-' + me });
    expect(files.length).toBe(1);
    expect(await other.transport.readFile(files[0].id)).toMatchObject({ deviceId: me, name: 'Office laptop', platform: 'desktop' });
  });

  it('Generate pulls first: it takes the number issued elsewhere, stops when the period changed, and still works offline with a note', async () => {
    const other = await headless('B');
    const app = await bootApp({ platform: 'desktop', auth: mainAuth() });
    await clickSignIn();
    await vi.waitFor(() => expect(app.rt.isRunning()).toBe(true), WAIT);
    await uiSaveSettings(app, { rate: 100, biz: 'Biz' });
    const acme = await uiAddClient(app, 'Acme');
    await uiAddEntry(app, acme, MONTH + '-03', 2);
    await syncAll(app, other);

    // B issues invoice #1 meanwhile (only the number moves on in its settings)
    await other.store.collection('invoices').doc('inv-b').set({ number: 1, clientName: 'Other', month: MONTH, generatedAt: '2026-10-15T09:00:00.000Z', totalHours: 1, grandTotal: 10, currency: '$' });
    await other.store.doc('settings/main').update({ nextInvoiceNumber: 2 });
    await other.engine.syncNow();

    const pull = vi.spyOn(app.rt.engine, 'forcePull');
    await uiPreview(app, acme);
    const labels = [];
    const obs = new MutationObserver(() => labels.push($('#invGenerateBtn').textContent));
    obs.observe($('#invGenerateBtn'), { childList: true, characterData: true, subtree: true });
    $('#invGenerateBtn').click();
    await vi.waitFor(() => expect(app.state.downloads.save).toHaveBeenCalledTimes(1), WAIT);
    obs.disconnect();
    expect(pull).toHaveBeenCalledTimes(1);
    expect(labels[0]).toBe('Checking for changes…');
    expect(app.state.downloads.save.mock.calls[0][0].filename).toMatch(/^Invoice-0002-Acme-2026-10\.pdf$/);
    await vi.waitFor(() => expect(app.state.invoices.length).toBe(2), WAIT);
    await vi.waitFor(() => expect(app.state.settings.nextInvoiceNumber).toBe(3), WAIT);
    expect($('#invDupBanner').hidden).toBe(true);

    // another device invoices an entry of the previewed period: nothing is generated, the preview refreshes
    await uiAddEntry(app, acme, MONTH + '-04', 1);
    await uiAddEntry(app, acme, MONTH + '-05', 3);
    await syncAll(app, other);
    await uiPreview(app, acme);
    expect(app.state.invPreviewRows.length).toBe(2);
    const e4 = app.state.invPreviewRows.find((r) => r.date === MONTH + '-04');
    await other.store.collection('entries').doc(e4.id).update({ invoiced: true, invoiceId: 'inv-b' });
    await other.engine.syncNow();
    $('#invGenerateBtn').click();
    await vi.waitFor(() => expect(app.state.invPreviewRows.length).toBe(1), WAIT);
    await settle(app);
    expect($('#toast').textContent).toContain('Another device changed this invoice period');
    expect(app.state.downloads.save).toHaveBeenCalledTimes(1);
    expect($('#invPreviewWrap').hidden).toBe(false);

    // offline: a short note, and the invoice is still generated
    server.offline = true;
    $('#invGenerateBtn').click();
    await vi.waitFor(() => expect(app.state.downloads.save).toHaveBeenCalledTimes(2), WAIT);
    expect($('#invSyncNote').textContent).toBe('You\'re offline, so this invoice was generated from this device\'s data.');
    await vi.waitFor(() => expect($('#invPreviewWrap').hidden).toBe(true), WAIT); // B2 still holds
    expect($('#invSyncNote').hidden).toBe(false); // the note outlives the cleared preview
    server.offline = false;
    await uiAddEntry(app, acme, MONTH + '-06', 1);
    await uiPreview(app, acme);
    expect($('#invSyncNote').hidden).toBe(true);
    expect(app.state.downloads.save.mock.calls[1][0].filename).toMatch(/^Invoice-0003-Acme-2026-10\.pdf$/);
    await settle(app);
  });

  it('duplicate invoice numbers: warning + history marks; renumbering the newer one fixes both devices; re-download shows the new number', async () => {
    const other = await headless('B');
    const app = await bootApp({ platform: 'desktop', auth: mainAuth() });
    await clickSignIn();
    await vi.waitFor(() => expect(app.rt.isRunning()).toBe(true), WAIT);
    await uiSaveSettings(app, { rate: 100, biz: 'Biz' });
    const acme = await uiAddClient(app, 'Acme');
    await uiAddEntry(app, acme, MONTH + '-03', 2);
    await syncAll(app, other);

    // both devices issue #1 while they cannot see each other
    server.offline = true;
    await uiPreview(app, acme);
    $('#invGenerateBtn').click();
    await vi.waitFor(() => expect(app.state.invoices.length).toBe(1), WAIT);
    await settle(app);
    const mine = app.state.invoices[0];
    expect(mine.number).toBe(1);
    await other.store.collection('invoices').doc('inv-b').set({
      number: 1, clientName: 'Beta', month: MONTH, generatedAt: new Date(Date.now() + 60000).toISOString(),
      totalHours: 1, totalAmount: 10, grandTotal: 10, currency: '$', taxLines: [], lineItems: [], receipts: [],
      from: { name: 'Biz' }, to: { name: 'Beta' }, rate: 100
    });
    await other.store.doc('settings/main').update({ nextInvoiceNumber: 2 });
    await other.engine.syncNow();
    server.offline = false;
    await syncAll(app, other);

    await vi.waitFor(() => expect($('#invDupBanner').hidden).toBe(false), WAIT);
    expect($('#invDupBanner').textContent).toContain('Duplicate invoice number #0001');
    expect($('#invDupBanner').textContent).toContain('Beta');
    expect(document.querySelectorAll('#invoicesBody .dup-pill').length).toBe(2);
    expect(document.querySelectorAll('#invoicesBody [data-renumber]').length).toBe(1);
    expect($('#invoicesBody [data-renumber]').dataset.renumber).toBe('inv-b'); // the newer one

    $('#invDupBanner [data-renumber]').click();
    await vi.waitFor(() => expect($('#confirmModal').hidden).toBe(false), WAIT);
    expect($('#confirmText').textContent).toContain('to #0002');
    $('#confirmOkBtn').click();
    await vi.waitFor(() => expect(app.state.invoices.find((i) => i.id === 'inv-b').number).toBe(2), WAIT);
    await vi.waitFor(() => expect($('#invDupBanner').hidden).toBe(true), WAIT);
    expect(document.querySelectorAll('#invoicesBody .dup-pill').length).toBe(0);
    await vi.waitFor(() => expect(app.state.settings.nextInvoiceNumber).toBe(3), WAIT);
    const b = await docOf(app.store, 'invoices/inv-b');
    expect(b).toMatchObject({ number: 2, renumberedFrom: 1, clientName: 'Beta', grandTotal: 10 });
    expect(await docOf(app.store, 'invoices/' + mine.id)).toMatchObject({ number: 1 });

    await syncAll(app, other);
    expect(await docOf(other.store, 'invoices/inv-b')).toMatchObject({ number: 2 });
    expect(await docOf(other.store, 'settings/main')).toMatchObject({ nextInvoiceNumber: 3 });
    const { groupDuplicateInvoiceNumbers } = await import('../../src/sync/duplicates.js');
    const onB = (await other.store.collection('invoices').get()).docs.map((d) => Object.assign({ id: d.id }, d.data()));
    expect(groupDuplicateInvoiceNumbers(onB)).toEqual([]);

    $('#invoicesBody [data-redownload="inv-b"]').click();
    await vi.waitFor(() => expect(app.state.downloads.save.mock.calls.length).toBe(2), WAIT);
    expect(app.state.downloads.save.mock.calls[1][0].filename).toMatch(/^Invoice-0002-Beta-2026-10\.pdf$/);
  });

  it('sign out: confirm, sync off, data kept, Google sign-out called; nothing more is sent', async () => {
    const other = await headless('B');
    const auth = mainAuth();
    const app = await bootApp({ platform: 'desktop', auth });
    await clickSignIn();
    await vi.waitFor(() => expect(app.rt.isRunning()).toBe(true), WAIT);
    await uiAddClient(app, 'Kept');
    await syncAll(app, other);

    $('#syncSignOutBtn').click();
    expect($('#confirmModal').hidden).toBe(false);
    expect($('#confirmText').textContent).toContain('Your data stays on this device');
    $('#confirmOkBtn').click();
    await vi.waitFor(() => expect(auth.signOuts).toBe(1), WAIT);
    await settle(app);
    expect(app.rt.isRunning()).toBe(false);
    expect(mods.getSyncControl(app.store).isSyncEnabled()).toBe(false);
    expect(visible('#syncSignedOut')).toBe(true);
    expect($('#syncSignedOutText').textContent).toBe('Sign in with your Google account to turn on sync.');
    expect($('#navSyncBtn').hidden).toBe(false);
    expect(navDot()).toBe('off');
    expect($('#navSyncBtn').title).toBe('Sync: Sync is off');
    expect(app.state.clients.map((c) => c.name)).toEqual(['Kept']);

    const calls = server.calls.length;
    await uiAddClient(app, 'After sign-out');
    expect(server.calls.length).toBe(calls);
    expect(mods.getSyncControl(app.store).outboxSize()).toBe(0);

    // signing in again asks again (this device has data)
    await clickSignIn();
    await vi.waitFor(() => expect($('#syncFirstModal').hidden).toBe(false), WAIT);
    $('#syncMergeBtn').click();
    await vi.waitFor(() => expect(app.rt.isRunning()).toBe(true), WAIT);
    await syncAll(app, other);
    expect(await namesOf(other.store, 'clients')).toEqual(['After sign-out', 'Kept']);
  });

  it('second boot: desktop with sync on + signed in auto-starts; visibility and online events reach the engine', async () => {
    const other = await headless('B');
    const auth = mainAuth();
    let app = await bootApp({ platform: 'desktop', auth });
    await clickSignIn();
    await vi.waitFor(() => expect(app.rt.isRunning()).toBe(true), WAIT);
    await settle(app);
    const factory = app.factory;
    app.rt.dispose();
    await app.rt.whenIdle();

    await other.store.collection('clients').doc('cb').set({ name: 'While closed' });
    await other.engine.syncNow();
    app = await bootApp({ platform: 'desktop', auth, factory });
    expect(app.rt.isRunning()).toBe(true); // no click
    await settle(app);
    await vi.waitFor(() => expect(app.state.clients.map((c) => c.name)).toEqual(['While closed']), WAIT);
    await vi.waitFor(() => expect(navDot()).toBe('ok'), WAIT);
    expect(visible('#syncSignedIn')).toBe(true);

    const vis = vi.spyOn(app.rt.engine, 'setVisibility');
    const now = vi.spyOn(app.rt.engine, 'syncNow');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(vis).toHaveBeenCalledWith(true);
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('offline'));
    expect(now).toHaveBeenCalledTimes(2);
    await settle(app);

    // desktop signed out while closed (token gone): "Sign in to resume sync", nothing starts
    app.rt.dispose();
    auth.signedIn = false;
    app = await bootApp({ platform: 'desktop', auth, factory });
    expect(app.rt.isRunning()).toBe(false);
    expect($('#syncSignedOutText').textContent).toBe('Sync is paused on this device. Sign in to resume sync.');
    expect($('#navSyncBtn').title).toBe('Sync: Sign in to resume sync');
  });

  it('web: sign-in with no local data merges silently; after a reload it asks to sign in again and resumes without the dialog', async () => {
    const other = await headless('B');
    await other.store.collection('clients').doc('cb').set({ name: 'From B' });
    await other.engine.syncNow();
    const web = fakeWebAuth();
    let app = await bootApp({ platform: 'web', web });
    await clickSignIn();
    expect(web.signIns).toBe(1); // called inside the click
    await vi.waitFor(() => expect(app.rt.isRunning()).toBe(true), WAIT);
    await settle(app);
    await vi.waitFor(() => expect(navDot()).toBe('ok'), WAIT);
    expect($('#syncFirstModal').hidden).toBe(true);
    await vi.waitFor(() => expect(app.state.clients.map((c) => c.name)).toEqual(['From B']), WAIT);
    expect(server.calls.every((c) => c.headers.Authorization === 'Bearer google-token-1')).toBe(true);
    const factory = app.factory;
    app.rt.dispose();

    const web2 = fakeWebAuth(); // a reload: the token was in memory only
    app = await bootApp({ platform: 'web', web: web2, factory });
    expect(app.rt.isRunning()).toBe(false);
    expect(web2.signIns).toBe(0);
    expect(visible('#syncSignedOut')).toBe(true);
    expect($('#syncSignedOutText').textContent).toBe('Sync is paused on this device. Sign in to resume sync.');
    expect($('#navSyncBtn').hidden).toBe(false);
    expect(navDot()).toBe('off');
    await uiAddClient(app, 'Edited while paused');
    await clickSignIn();
    await vi.waitFor(() => expect(app.rt.isRunning()).toBe(true), WAIT);
    await settle(app);
    expect($('#syncFirstModal').hidden).toBe(true);
    await other.engine.syncNow();
    expect(await namesOf(other.store, 'clients')).toEqual(['Edited while paused', 'From B']);
    await vi.waitFor(() => expect(navDot()).toBe('ok'), WAIT);
  });
});
