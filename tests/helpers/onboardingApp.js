// Reusable harness for the Phase 8 (onboarding) integration tests: boots the
// REAL app (index.html + src/main.js in jsdom) with the real sync runtime and
// engine over a fake Google Drive. Modelled on tests/integration/sync7-ui-app.test.js.
//
//   const h = useOnboardingApp();            // registers beforeEach / afterEach
//   const app = await h.bootApp({ platform: 'desktop' });   // 'none' (default) | 'web' | 'desktop'
//   const again = await h.bootApp({ platform: 'desktop', factory: app.factory, auth: app.auth });  // same device, relaunched
//   const release = h.holdDrive();           // Drive requests wait until release()
//   const letIn = app.auth.holdSignIn();     // sign-in waits until letIn()
//   h.server.offline = true;                 // Drive unreachable
//
// Time: Date and setInterval are fake (Date also follows real time), so
// h.advance(ms) moves the clock and fires the UI's relative-time ticker.
// Engine timers never fire (they are recorded in h.timerCalls): a sync is a
// start/connect, "Sync now", an online/offline event or an explicit syncNow().
import { beforeEach, afterEach, expect, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createFakeDrive } from './fakeDrive.js';
import { createFakeDriveHttp } from './fakeDriveHttp.js';
import { createDriveProxy } from '../../electron/driveProxy.js';
import { SYNC_CHANNELS, createSyncHandlers } from '../../electron/syncIpc.js';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(resolve(here, '../../index.html'), 'utf8');

export const WAIT = { timeout: 4000, interval: 10 };
export const EMAIL = 'me@example.test';
export const $ = (s) => document.querySelector(s);
export const visible = (sel) => !$(sel).closest('[hidden]');
export const submit = (form) => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

/** What the sidebar sync badge shows. */
export function badge() {
  const el = $('#syncBadge');
  return { state: el.dataset.state, text: $('#syncBadgeText').textContent, title: el.title, name: el.getAttribute('aria-label') };
}

export async function docOf(store, path) {
  const s = await store.doc(path).get();
  return s.exists ? s.data() : undefined;
}

export async function namesOf(store, collection) {
  return (await store.collection(collection).get()).docs.map((d) => d.data().name).sort();
}

function authError(message) { return Object.assign(new Error(message), { code: 'auth' }); }

/** Registers the per-test setup/teardown and returns the harness. */
export function useOnboardingApp({ now = new Date(2026, 9, 15, 12, 0, 0) } = {}) {
  const h = {
    drive: null, server: null,
    /** Delays of the engine timers that were requested (none ever fires). */
    timerCalls: null,
    /** Uncaught errors and rejections; must be empty at teardown. */
    errors: null,
    /** Every file ever created on Drive: { name, json } (also ones deleted since). */
    created: null,
    /** Requests waiting at the holdDrive() gate. */
    held: 0
  };
  let mods;
  let engines;
  let runtimes;
  let releases;
  let driveGate;

  /* ---------------- gates ---------------- */
  function makeGate(onOpen) {
    let open;
    const promise = new Promise((r) => { open = r; });
    const release = () => { onOpen(promise); open(); };
    releases.push(release);
    return { promise, release };
  }

  /** Every Drive request of the app waits until the returned release() is called. */
  h.holdDrive = () => {
    const g = makeGate((p) => { if (driveGate === p) driveGate = null; });
    driveGate = g.promise;
    return g.release;
  };

  async function gatedFetch(...args) {
    if (driveGate) {
      h.held += 1;
      try { while (driveGate) await driveGate; } finally { h.held -= 1; }
    }
    return h.server.fetch(...args);
  }

  function withSignInGate(a) {
    a.gate = null;
    a.holdSignIn = () => {
      const g = makeGate((p) => { if (a.gate === p) a.gate = null; });
      a.gate = g.promise;
      return g.release;
    };
    return a;
  }

  /* ---------------- accounts ---------------- */
  /** Main-process Google auth (desktop). Set `revoked` + change h.server.validToken to revoke the sign-in. */
  h.mainAuth = ({ signedIn = false, configured = true } = {}) => {
    const a = withSignInGate({ signedIn, configured, revoked: false, signIns: 0, signOuts: 0, current: h.server.validToken });
    a.getAccessToken = async ({ forceRefresh } = {}) => {
      if (!a.signedIn) throw authError('Not signed in to Google');
      if (forceRefresh) {
        if (a.revoked) { a.signedIn = false; throw authError('Google sign-in expired or was revoked; sign in again'); }
        a.current = h.server.validToken;
      }
      return a.current;
    };
    a.status = () => ({ signedIn: a.configured && a.signedIn, email: a.signedIn ? EMAIL : null, configured: a.configured, persisted: a.signedIn });
    a.signIn = async () => {
      if (a.gate) await a.gate;
      a.signIns++; a.signedIn = true; a.revoked = false;
      return { email: EMAIL };
    };
    a.signOut = async () => { a.signOuts++; a.signedIn = false; return { signedIn: false }; };
    return a;
  };

  /** Google Identity Services account (web). The token is in memory: a reload is a boot with a new one. */
  h.webAuth = () => {
    const w = withSignInGate({ signedIn: false, signIns: 0, signOuts: 0 });
    w.factory = () => ({
      signIn: async () => {
        w.signIns++; // counted at the call: it must happen inside the click
        if (w.gate) await w.gate;
        w.signedIn = true;
        return { email: EMAIL };
      },
      getAccessToken: async () => {
        if (!w.signedIn) throw authError('Not signed in to Google');
        return h.server.validToken;
      },
      signOut: async () => { w.signOuts++; w.signedIn = false; },
      isSignedIn: () => w.signedIn,
      getEmail: () => (w.signedIn ? EMAIL : undefined)
    });
    return w;
  };

  /** window.billableDesktop.sync over a simulated IPC hop to the real main-process handlers. */
  function desktopBridge(auth) {
    const handlers = createSyncHandlers({ auth, proxy: createDriveProxy({ fetch: gatedFetch, auth }), isTrustedSender: () => true });
    const log = [];
    const invoke = async (channel, arg) => {
      const sent = arg === undefined ? undefined : structuredClone(arg);
      log.push({ channel, sent });
      try {
        return structuredClone(await handlers[channel]({}, sent));
      } catch (e) {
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

  /* ---------------- devices ---------------- */
  // A fresh module graph (main.js boots on import).
  async function loadModules() {
    vi.resetModules();
    const { createStore, getSyncControl } = await import('../../src/lib/store/index.js');
    const { createSyncEngine } = await import('../../src/sync/engine.js');
    const runtime = await import('../../src/sync/runtime.js');
    return { createStore, getSyncControl, createSyncEngine, runtime };
  }

  async function openStore(factory, name) {
    const prev = globalThis.indexedDB;
    globalThis.indexedDB = factory;
    try { return await mods.createStore({ deviceName: name }); } finally { globalThis.indexedDB = prev; }
  }

  /** Another device: a store + engine on the same Drive, already connected. { store, control, engine, transport } */
  h.headless = async (name) => {
    const store = await openStore(new IDBFactory(), name);
    const transport = h.drive.client();
    const engine = mods.createSyncEngine({ store, transport, setTimer: () => 0, clearTimer: () => {}, platform: 'test' });
    engines.push(engine);
    expect((await engine.connect({ mode: 'merge' })).state).toBe('idle');
    return { name, store, control: mods.getSyncControl(store), engine, transport };
  };

  /** Closes the running app, if any (bootApp does it too). */
  h.closeApp = async () => {
    for (const r of runtimes.splice(0)) { r.dispose(); await r.whenIdle(); }
  };

  /**
   * Boots the app on a new device, or on the same one when given its `factory`.
   *   platform   'none' | 'web' | 'desktop'
   *   auth       h.mainAuth() (desktop) or h.webAuth() (web); created when omitted
   *   before     async (store, control) => {}: writes to the device's store before the app starts
   *   intervals  engine interval overrides
   * Resolves { state, store, rt, control, auth, bridge, factory }.
   */
  h.bootApp = async ({ platform = 'none', auth, factory = new IDBFactory(), before, intervals } = {}) => {
    await h.closeApp();
    if (before) {
      const pre = await openStore(factory, 'This device');
      await before(pre, mods.getSyncControl(pre));
    }
    mods = await loadModules();
    const account = auth || (platform === 'desktop' ? h.mainAuth() : platform === 'web' ? h.webAuth() : null);
    const bridge = platform === 'desktop' ? desktopBridge(account) : null;
    if (bridge) window.billableDesktop = { sync: bridge.sync }; else delete window.billableDesktop;
    mods.runtime.setSyncRuntimeOptions({
      env: platform === 'web' ? { VITE_GOOGLE_WEB_CLIENT_ID: 'web-client.test' } : {},
      createWebAuth: platform === 'web' ? account.factory : undefined,
      fetch: gatedFetch,
      setTimer: (fn, ms) => { h.timerCalls.push(ms); return 0; },
      clearTimer: () => {},
      intervals
    });
    globalThis.indexedDB = factory;
    document.documentElement.innerHTML = html.replace(/<script[\s\S]*?<\/script>/gi, '');
    const main = await import('../../src/main.js');
    await main.appReady;
    const { state } = await import('../../src/state.js');
    if (state.sync) runtimes.push(state.sync);
    await vi.waitFor(() => expect($('#taxProvince').options.length).toBe(13), WAIT);
    await state.syncReady;
    state.downloads = { save: vi.fn(() => Promise.resolve()) };
    return { state, store: state.store, rt: state.sync, control: state.sync.control, auth: account, bridge, factory };
  };

  /* ---------------- driving ---------------- */
  /** Moves the clock and fires the interval timers (the UI ticker) on the way. */
  h.advance = (ms) => { vi.advanceTimersByTime(ms); };

  /** Resolves once the app's engine and the given devices have no queued work. */
  h.settle = async (app, ...others) => {
    await app.rt.whenIdle();
    for (const o of others) await o.engine.whenIdle();
  };

  /** Everything written anywhere so far reaches every device. */
  h.syncAll = async (app, ...others) => {
    for (const o of others) await o.engine.syncNow();
    if (app.rt.isRunning()) await app.rt.syncNow();
    for (const o of others) await o.engine.syncNow();
    await h.settle(app, ...others);
  };

  /** Signs in from the Settings card on a device without data, and waits for the first sync. */
  h.signInAndSync = async (app) => {
    $('#syncSignInBtn').click();
    await vi.waitFor(() => expect(app.rt.isRunning()).toBe(true), WAIT);
    await h.settle(app);
    await vi.waitFor(() => expect(badge().state).toBe('synced'), WAIT);
  };

  /** Signs out from the Settings card, confirming the dialog. */
  h.signOut = async (app) => {
    const before = app.auth.signOuts;
    $('#syncSignOutBtn').click();
    await vi.waitFor(() => expect(visible('#confirmModal')).toBe(true), WAIT);
    $('#confirmOkBtn').click();
    await vi.waitFor(() => expect(app.auth.signOuts).toBe(before + 1), WAIT);
    await h.settle(app);
  };

  /** Records the badge at every runtime change, without consecutive repeats of a state. */
  h.recordBadge = (app) => {
    const seen = [];
    app.rt.onChange(() => {
      const b = badge();
      if (!seen.length || seen[seen.length - 1].state !== b.state) seen.push(b);
    });
    return seen;
  };

  h.addClient = async (app, name) => {
    $('#clientName').value = name;
    submit($('#clientForm'));
    await vi.waitFor(() => expect(app.state.clients.map((c) => c.name)).toContain(name), WAIT);
    return app.state.clients.find((c) => c.name === name).id;
  };

  h.addEntry = async (app, clientId, date, hours) => {
    const before = app.state.entries.length;
    $('#manClient').value = clientId;
    $('#manDate').value = date;
    $('#manHours').value = String(hours);
    submit($('#manualForm'));
    await vi.waitFor(() => expect(app.state.entries.length).toBe(before + 1), WAIT);
  };

  h.saveSettings = async (app, { rate, biz }) => {
    $('#setRate').value = String(rate);
    $('#setBizName').value = biz;
    $('#saveSettingsBtn').click();
    await vi.waitFor(() => expect(app.state.settings).toMatchObject({ rate, businessName: biz }), WAIT);
  };

  /* ---------------- setup / teardown ---------------- */
  const onError = (e) => h.errors.push(e.error || e.message || e);
  const onRejection = (e) => h.errors.push(e.reason || e);

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now, shouldAdvanceTime: true });
    engines = [];
    runtimes = [];
    releases = [];
    driveGate = null;
    Object.assign(h, { errors: [], timerCalls: [], created: [], held: 0 });
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    mods = await loadModules();
    h.drive = createFakeDrive({ now: () => Date.now() });
    h.drive.onCreate = (name, json) => h.created.push({ name, json });
    h.server = createFakeDriveHttp(h.drive, { token: 'google-token-1' });
  });

  afterEach(async () => {
    releases.forEach((release) => release()); // a gate left closed would block whenIdle()
    await h.closeApp();
    for (const e of engines) { e.stop(); await e.whenIdle(); }
    delete window.billableDesktop;
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
    vi.restoreAllMocks();
    vi.useRealTimers();
    expect(h.errors).toEqual([]);
  });

  return h;
}
