// Cross-tab exclusive lock for the web app's sync engine (Phase 7, sync
// feature 8 fix; protocol-v1.md 9.5 "a client MUST serialise sync cycles per
// local store"). Every browser tab of the app opens the same IndexedDB store,
// so only one tab's engine may run a cycle (pull, push with its seq
// reservation, compaction) at a time. The engine takes the lock as
// `lock(name, fn)` (engine.js, ONE ENGINE PER STORE).
//
// createTabLock({ win }) picks, in this order:
//   'web-locks'  navigator.locks.request(name, { mode: 'exclusive' }, fn) -
//                the Web Locks API (all current browsers). The browser grants
//                it to one tab at a time and releases it when fn settles or
//                the tab goes away.
//   'lease'      no Web Locks: a lease in localStorage, key
//                "billable-sync-lease:<name>" = { tab, until }. A tab takes it
//                when it is absent, expired or its own, reads it back to check
//                it won, renews it every leaseMs/3 while fn runs and removes it
//                when fn settles; otherwise it polls every pollMs. A tab that
//                dies holding it blocks the others for at most leaseMs.
//                Best effort: localStorage has no compare-and-set, so two tabs
//                writing in the same instant could both win, and a throttled
//                background tab could miss a renewal. Within one tab, calls
//                are queued, so they never overlap.
//   'none'       neither is usable (storage blocked): fn runs directly, as
//                before this fix (one tab is then the user's responsibility).

export const LEASE_PREFIX = 'billable-sync-lease:';

function randomTabId() {
  const c = globalThis.crypto;
  if (c && typeof c.getRandomValues === 'function') {
    const b = new Uint8Array(8);
    c.getRandomValues(b);
    return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  }
  return Math.random().toString(16).slice(2) + Date.now().toString(16);
}

function usableStorage(win) {
  try {
    const s = win && win.localStorage;
    if (!s) return null;
    const k = LEASE_PREFIX + 'probe';
    s.setItem(k, '1');
    s.removeItem(k);
    return s;
  } catch (e) {
    return null;
  }
}

/**
 * A localStorage lease lock (see header). options: storage, now, tabId,
 * leaseMs (30000), pollMs (500), setTimer/clearTimer (real timers by default;
 * never the engine's injected ones).
 */
export function createLeaseLock({ storage, now = () => Date.now(), tabId = randomTabId(), leaseMs = 30000, pollMs = 500, setTimer, clearTimer } = {}) {
  const set = setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clear = clearTimer || ((h) => clearTimeout(h));
  const queues = new Map(); // name -> tail promise (in-tab queue)

  function read(key) {
    try {
      const v = JSON.parse(storage.getItem(key) || 'null');
      return v && typeof v.tab === 'string' && Number.isFinite(v.until) ? v : null;
    } catch (e) {
      return null;
    }
  }
  function write(key) {
    storage.setItem(key, JSON.stringify({ tab: tabId, until: now() + leaseMs }));
  }
  const sleep = (ms) => new Promise((r) => set(r, ms));

  async function acquire(key) {
    for (;;) {
      const cur = read(key);
      if (!cur || cur.until <= now() || cur.tab === tabId) {
        write(key);
        const back = read(key);
        if (back && back.tab === tabId) return;
      }
      await sleep(pollMs);
    }
  }

  async function hold(name, fn) {
    const key = LEASE_PREFIX + name;
    await acquire(key);
    let timer = null;
    let held = true;
    const renew = () => {
      timer = null;
      if (!held) return;
      try { if ((read(key) || {}).tab === tabId) write(key); } catch (e) { /* storage gone: keep going */ }
      timer = set(renew, Math.max(1, Math.floor(leaseMs / 3)));
    };
    timer = set(renew, Math.max(1, Math.floor(leaseMs / 3)));
    try {
      return await fn();
    } finally {
      held = false;
      if (timer !== null) clear(timer);
      try { if ((read(key) || {}).tab === tabId) storage.removeItem(key); } catch (e) { /* ignore */ }
    }
  }

  function lock(name, fn) {
    const prev = queues.get(name) || Promise.resolve();
    const run = prev.then(() => hold(name, fn));
    const tail = run.catch(() => {});
    queues.set(name, tail);
    tail.then(() => { if (queues.get(name) === tail) queues.delete(name); });
    return run;
  }
  return { kind: 'lease', tabId, lock };
}

/** { kind: 'web-locks' | 'lease' | 'none', lock(name, fn) } for this window (see header). */
export function createTabLock({ win = typeof window !== 'undefined' ? window : undefined, log = () => {}, lease = {} } = {}) {
  const locks = win && win.navigator && win.navigator.locks;
  if (locks && typeof locks.request === 'function') {
    return { kind: 'web-locks', lock: (name, fn) => locks.request(name, { mode: 'exclusive' }, () => fn()) };
  }
  const storage = usableStorage(win);
  if (storage) return createLeaseLock(Object.assign({ storage }, lease));
  log('warn', 'no Web Locks API and no localStorage: sync cycles of several tabs are not serialised');
  return { kind: 'none', lock: (name, fn) => Promise.resolve().then(fn) };
}
