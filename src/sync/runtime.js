// Drive sync wiring for the running app (Phase 7, feature 7). No DOM rendering:
// ui/sync.js draws the card, the nav dot and the dialogs from this object.
//
// Platform:
//   desktop  window.billableDesktop.sync exists (Electron preload): sign-in, the
//            refresh token and all Drive HTTP live in the main process
//            (desktopBridge.js). status() tells whether it is configured and
//            signed in; a persisted sign-in survives restarts.
//   web      VITE_GOOGLE_WEB_CLIENT_ID is set (config.js): Google Identity
//            Services token in memory only, so after a reload the user signs in
//            again ("Sign in to resume sync"); never a popup without a click.
//   none     neither: the card says sync is not set up and nothing is created.
//
// Rules:
//   - Nothing starts unless sync is enabled on this device (local/sync) AND the
//     account is signed in. Sync stays fully off by default.
//   - The engine is created at boot when the platform is configured, and
//     receipts.js gets engine.receiptSource() right away.
//   - While running: document visibilitychange -> engine.setVisibility;
//     window online/offline -> engine.syncNow().
//   - Sign out = engine.disconnect() (sync off, data kept) + stop + account signOut.
//   - One engine per store (protocol-v1.md 9.5): on the web every tab opens the
//     same IndexedDB, so the engine gets a cross-tab lock (tabLock.js: Web
//     Locks API, else a localStorage lease) and every sync cycle holds it.
//     Desktop has one renderer per store: no lock (the engine default).
import { createSyncEngine } from './engine.js';
import { createTabLock } from './tabLock.js';
import { getSyncControl } from './syncStore.js';
import { getDesktopSync, createDesktopSyncTransport, createDesktopSyncAccount } from './desktopBridge.js';
import { createDriveRestTransport } from './driveRest.js';
import { createGoogleWebAuth, loadScriptTag } from './googleWebAuth.js';
import { getWebSyncConfig } from './config.js';
import { setReceiptSource } from '../lib/receipts.js';
import { DOCS, syncedCollections } from '../lib/schema.js';
import { firstSyncAction } from '../ui/syncModel.js';

let runtimeOptions = {};
/**
 * Test / tool seam, read when the runtime is created: { env, intervals,
 * setTimer, clearTimer, now, createWebAuth, fetch, loadScript, log, lock }.
 * lock: (name, fn) => Promise, replaces the web cross-tab lock.
 */
export function setSyncRuntimeOptions(opts) { runtimeOptions = opts || {}; }

function webAccount(auth) {
  return {
    signIn: () => auth.signIn(),
    signOut: () => auth.signOut(),
    status: async () => ({ signedIn: !!auth.isSignedIn(), email: auth.getEmail() || null, configured: true, persisted: false })
  };
}

/** Counts of local synced data, for the first-sync decision. */
export async function localDataCounts(store) {
  const counts = {};
  for (const c of syncedCollections()) counts[c] = (await store.collection(c).limit(1).get()).docs.length;
  counts.settings = (await store.doc(DOCS.settings).get()).exists;
  return counts;
}

export function createSyncRuntime({ store, win = typeof window !== 'undefined' ? window : undefined, doc = typeof document !== 'undefined' ? document : undefined } = {}) {
  const o = runtimeOptions;
  const control = getSyncControl(store);
  const desktop = getDesktopSync(win);
  let platform = null;
  let account = null;
  let transport = null;
  if (desktop) {
    platform = 'desktop';
    account = createDesktopSyncAccount(desktop);
    transport = createDesktopSyncTransport({ sync: desktop });
  } else {
    const cfg = getWebSyncConfig(o.env);
    if (cfg.configured) {
      platform = 'web';
      const auth = (o.createWebAuth || createGoogleWebAuth)({ clientId: cfg.webClientId, loadScript: o.loadScript || loadScriptTag, fetch: o.fetch });
      account = webAccount(auth);
      transport = createDriveRestTransport({ fetch: o.fetch, getAccessToken: (opts) => auth.getAccessToken(opts) });
    }
  }

  const lock = o.lock || (platform === 'web' ? createTabLock({ win, log: o.log }).lock : undefined);
  const engine = transport && control ? createSyncEngine({
    store, transport, platform, lock,
    intervals: o.intervals, setTimer: o.setTimer, clearTimer: o.clearTimer, now: o.now, log: o.log
  }) : null;
  if (engine) setReceiptSource(engine.receiptSource());

  const info = {
    platform,
    configured: !!engine,     // desktop: refined by status().configured in init()
    everEnabled: false,
    signedIn: false,
    email: null,
    persisted: false,
    phase: 'idle'             // 'idle' | 'signingIn' | 'connecting'
  };
  const listeners = new Set();
  const disposers = [];
  let started = false;
  let unsubEngine = null;

  function emit() {
    listeners.forEach((cb) => { try { cb(); } catch (e) { /* a broken listener must not stop sync */ } });
  }
  if (engine) unsubEngine = engine.onStatus(emit);

  const onVisibility = () => { if (engine) engine.setVisibility(!(doc && doc.hidden)); };
  const onNetwork = () => { if (started && control.isSyncEnabled()) engine.syncNow(); };

  function start() {
    if (!engine || started) return;
    started = true;
    if (doc) doc.addEventListener('visibilitychange', onVisibility);
    if (win) { win.addEventListener('online', onNetwork); win.addEventListener('offline', onNetwork); }
    engine.setVisibility(!(doc && doc.hidden));
    engine.start();
    emit();
  }

  function stop() {
    if (!started) return;
    started = false;
    if (doc) doc.removeEventListener('visibilitychange', onVisibility);
    if (win) { win.removeEventListener('online', onNetwork); win.removeEventListener('offline', onNetwork); }
    engine.stop();
    emit();
  }

  function setPhase(p) { info.phase = p; emit(); }

  const rt = {
    info,
    engine,
    control,
    /** Reads whether sync was ever on and the account state; auto-starts a previous session's sync. */
    async init() {
      if (!engine) return rt;
      try { info.everEnabled = (await store.doc(DOCS.sync).get()).exists; } catch (e) { info.everEnabled = control.isSyncEnabled(); }
      try {
        const s = await account.status();
        if (s && s.configured === false) info.configured = false;
        info.signedIn = !!(s && s.signedIn);
        info.email = (s && s.email) || null;
        info.persisted = !!(s && s.persisted);
      } catch (e) {
        info.signedIn = false;
      }
      if (info.configured && info.signedIn && control.isSyncEnabled()) start();
      emit();
      return rt;
    },
    isRunning() { return started && !!engine && control.isSyncEnabled(); },
    status() { return engine ? engine.status() : null; },
    onChange(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    /**
     * Sign in. Calls the account's signIn() synchronously (web: inside the
     * click). Resolves the next step: 'resume' (sync already on: started),
     * 'merge' or 'ask' (sync off: the UI decides, see firstSyncAction).
     */
    signIn() {
      if (!engine) return Promise.reject(Object.assign(new Error('Google sign-in is not set up'), { code: 'not_configured' }));
      let p;
      try { p = Promise.resolve(account.signIn()); } catch (e) { p = Promise.reject(e); }
      setPhase('signingIn');
      return p.then(async (res) => {
        info.signedIn = true;
        info.email = (res && res.email) || info.email;
        try {
          const s = await account.status();
          if (s) { info.persisted = !!s.persisted; info.email = s.email || info.email; }
        } catch (e) { /* the sign-in itself worked */ }
        info.phase = 'idle';
        if (control.isSyncEnabled()) {
          info.everEnabled = true;
          if (started) engine.syncNow(); else start();
          emit();
          return 'resume';
        }
        const next = firstSyncAction({ syncEnabled: false, counts: await localDataCounts(store) });
        emit();
        return next;
      }, (err) => {
        info.phase = 'idle';
        emit();
        throw err;
      });
    },
    /** First sync on this device: mode 'merge' | 'replace'. Starts the engine. Resolves the engine status. */
    async connect(mode) {
      setPhase('connecting');
      try {
        start();
        const status = await engine.connect({ mode });
        info.everEnabled = true;
        return status;
      } finally {
        setPhase('idle');
      }
    },
    /** What is on Drive, read-only (engine.previewRemote): works after the sign-in with sync still off. */
    previewRemote() {
      return engine ? engine.previewRemote() : Promise.reject(Object.assign(new Error('Google sign-in is not set up'), { code: 'not_configured' }));
    },
    /** Sync off (data kept), engine stopped, Google sign-in revoked. */
    async signOut() {
      if (!engine) return;
      await engine.disconnect();
      await rt.forgetAccount();
    },
    /** The Google sign-in alone, for a device where sync is off: revoked and forgotten; no sync doc is written. */
    async forgetAccount() {
      if (!engine) return;
      stop();
      info.signedIn = false;
      info.email = null;
      info.persisted = false;
      emit();
      await account.signOut();
    },
    syncNow() { return engine ? engine.syncNow() : Promise.resolve(null); },
    /** Pull before Generate; resolves the engine status (or null when sync is not running). */
    forcePull() { return rt.isRunning() ? engine.forcePull() : Promise.resolve(null); },
    async getDevice() { return control.getDevice(); },
    async setDeviceName(name) {
      await control.setDeviceName(name);
      if (rt.isRunning()) engine.announceDevice();
      emit();
    },
    rejectedOps() { return engine ? engine.rejectedOps() : Promise.resolve([]); },
    /** Registers cleanup for dispose() (the UI's relative-time ticker). */
    addDisposer(fn) { disposers.push(fn); },
    /** Stops everything this runtime started (engine, listeners, UI timers). */
    dispose() {
      stop();
      if (unsubEngine) { unsubEngine(); unsubEngine = null; }
      disposers.splice(0).forEach((fn) => { try { fn(); } catch (e) { /* ignore */ } });
      listeners.clear();
    },
    /** Resolves when the engine has no queued work (tests and tools). */
    whenIdle() { return engine ? engine.whenIdle() : Promise.resolve(null); }
  };
  return rt;
}
