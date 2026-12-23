// Phase 8: the pure onboarding state model (src/ui/onboardingModel.js).
import { describe, it, expect } from 'vitest';
import {
  TOUR_STEPS, defaultOnboarding, normalizeOnboarding, shouldShowWelcome, isExistingUser,
  checklistItems, checklistView, nextTourStep, badgeState
} from '../../src/ui/onboardingModel.js';
import { DOCS, defaultSettings, isSyncedDocPath } from '../../src/lib/schema.js';

const NOW = 1_800_000_000_000;
const empty = { clients: 0, entries: 0, expenses: 0, invoices: 0, settings: false };
const seen = Object.assign(defaultOnboarding(), { welcomeSeen: true });
const none = { settings: defaultSettings(), clients: 0, entries: 0, invoices: 0, syncEnabled: false };
const all = { settings: { businessName: 'Acme' }, clients: 1, entries: 2, invoices: 1, syncEnabled: true };

describe('onboarding doc', () => {
  it('lives in a local-only doc', () => {
    expect(DOCS.onboarding).toBe('local/onboarding');
    expect(isSyncedDocPath(DOCS.onboarding)).toBe(false);
  });
  it('defaults are fresh each time', () => {
    expect(TOUR_STEPS).toBe(5);
    expect(defaultOnboarding()).toEqual({ welcomeSeen: false, tourStep: null, tourDone: false, checklistDismissed: false, completedAt: null });
    expect(defaultOnboarding()).not.toBe(defaultOnboarding());
  });
  it('normalizes a stored doc', () => {
    expect(normalizeOnboarding(null)).toEqual(defaultOnboarding());
    expect(normalizeOnboarding(undefined)).toEqual(defaultOnboarding());
    const stored = { welcomeSeen: true, tourStep: 3, extra: 1 };
    expect(normalizeOnboarding(stored)).toEqual(Object.assign(defaultOnboarding(), { welcomeSeen: true, tourStep: 3 }));
    expect(stored.extra).toBe(1);
    for (const bad of [0, 6, 2.5, '2', NaN, -1, {}]) expect(normalizeOnboarding({ tourStep: bad }).tourStep).toBe(null);
    for (const ok of [1, 5]) expect(normalizeOnboarding({ tourStep: ok }).tourStep).toBe(ok);
  });
});

describe('welcome', () => {
  it('shows on a fresh device only', () => {
    const fresh = { onboarding: null, counts: empty, syncEnabled: false };
    expect(shouldShowWelcome(fresh)).toBe(true);
    expect(isExistingUser(fresh)).toBe(false);
  });
  it('treats any data, saved settings or sync as an existing user', () => {
    const cases = ['clients', 'entries', 'expenses', 'invoices'].map((k) => ({ counts: { ...empty, [k]: 1 } }));
    cases.push({ counts: { ...empty, settings: true } }, { counts: empty, syncEnabled: true });
    for (const c of cases) {
      const o = { onboarding: null, syncEnabled: false, ...c };
      expect(shouldShowWelcome(o)).toBe(false);
      expect(isExistingUser(o)).toBe(true);
    }
  });
  it('is neither once seen', () => {
    for (const counts of [empty, { ...empty, clients: 2 }]) {
      const o = { onboarding: seen, counts, syncEnabled: false };
      expect(shouldShowWelcome(o)).toBe(false);
      expect(isExistingUser(o)).toBe(false);
    }
  });
});

describe('checklist items', () => {
  const nextId = (d) => checklistItems(d).filter((i) => i.next).map((i) => i.id);
  it('has five items in order with labels', () => {
    expect(checklistItems(none).map((i) => [i.id, i.label])).toEqual([
      ['business', 'Add your business details'],
      ['client', 'Add a client'],
      ['hours', 'Log your first hours'],
      ['invoice', 'Generate your first invoice'],
      ['sync', 'Turn on Google Drive sync']
    ]);
    expect(checklistItems(none).every((i) => !i.done)).toBe(true);
    expect(nextId(none)).toEqual(['business']);
  });
  it('a blank business name does not count', () => {
    for (const settings of [null, {}, { businessName: '   ' }]) {
      expect(checklistItems({ ...none, settings })[0].done).toBe(false);
    }
    expect(checklistItems({ ...none, settings: { businessName: ' A ' } })[0].done).toBe(true);
  });
  it('ticks synced-in data in any order; next is the first gap', () => {
    const d = { ...all, clients: 0, invoices: 3 };
    expect(checklistItems(d).map((i) => i.done)).toEqual([true, false, true, true, true]);
    expect(nextId(d)).toEqual(['client']);
    expect(nextId(all)).toEqual([]);
  });
});

describe('checklist view', () => {
  it('counts and shows the sync banner', () => {
    const v = checklistView({ onboarding: seen, data: { ...none, clients: 1, entries: 1 } });
    expect(v).toMatchObject({ visible: true, done: 2, total: 5, percent: 40, showSyncBanner: true });
    expect(v.items).toHaveLength(5);
  });
  it('no banner with sync on', () => {
    const v = checklistView({ onboarding: seen, data: { ...none, syncEnabled: true } });
    expect(v).toMatchObject({ visible: true, showSyncBanner: false, percent: 20 });
  });
  it('hides when done, dismissed, completed or before the welcome', () => {
    const hidden = [
      { onboarding: seen, data: all },
      { onboarding: { ...seen, checklistDismissed: true }, data: none },
      { onboarding: { ...seen, completedAt: '2026-01-01T00:00:00.000Z' }, data: none },
      { onboarding: null, data: none }
    ];
    for (const o of hidden) expect(checklistView(o)).toMatchObject({ visible: false, showSyncBanner: false });
    expect(checklistView(hidden[0]).percent).toBe(100);
  });
});

describe('tour steps', () => {
  it('next and finish through the end', () => {
    for (let s = 1; s < 5; s++) expect(nextTourStep(s, 'next')).toEqual({ step: s + 1, done: false });
    expect(nextTourStep(5, 'next')).toEqual({ step: null, done: true });
  });
  it('back stops at 1', () => {
    expect(nextTourStep(3, 'back')).toEqual({ step: 2, done: false });
    expect(nextTourStep(1, 'back')).toEqual({ step: 1, done: false });
  });
  it('skip and finish end from every step', () => {
    for (let s = 1; s <= 5; s++) {
      for (const a of ['skip', 'finish']) expect(nextTourStep(s, a)).toEqual({ step: null, done: true });
    }
  });
  it('an invalid step counts as 1', () => {
    for (const bad of [null, undefined, 0, 9, 1.5, '3']) expect(nextTourStep(bad, 'next')).toEqual({ step: 2, done: false });
  });
});

describe('sync badge', () => {
  const on = { configured: true, everEnabled: true, enabled: true, signedIn: true, phase: 'idle', now: NOW };
  const st = (s) => Object.assign({ state: 'idle', lastSyncedAt: null, lastError: null, pendingOps: 0, nextRetryAt: null }, s);
  const badge = (over) => badgeState({ ...on, ...over });

  it('this device only', () => {
    expect(badge({ configured: false })).toEqual({ state: 'device', label: 'This device only', detail: 'Sync is not set up' });
    expect(badge({ enabled: false })).toEqual({ state: 'device', label: 'This device only', detail: 'Sync is off' });
    expect(badge({ configured: false, phase: 'connecting' }).state).toBe('device');
  });
  it('syncing', () => {
    const syncing = { state: 'syncing', label: 'Syncing…', detail: 'Syncing…' };
    expect(badge({ enabled: false, phase: 'connecting' })).toEqual(syncing);
    expect(badge({ status: st({ state: 'syncing', lastSyncedAt: NOW }) })).toEqual(syncing);
    expect(badge({ status: st() })).toEqual({ state: 'syncing', label: 'Syncing…', detail: 'Not synced yet' });
  });
  it('synced', () => {
    expect(badge({ status: st({ lastSyncedAt: NOW - 240_000 }) }))
      .toEqual({ state: 'synced', label: 'Synced · 4 min ago', detail: 'Synced 4 min ago' });
    const big = st({ state: 'error', lastSyncedAt: NOW - 3000, lastError: { code: 'op_too_large' } });
    expect(badge({ status: big })).toEqual({ state: 'synced', label: 'Synced · 3 s ago', detail: 'Some changes did not sync' });
  });
  it('offline', () => {
    const cases = [
      [{ status: st({ state: 'offline', lastSyncedAt: NOW }) }, 'Offline'],
      [{ status: st({ state: 'backoff' }) }, 'Sync paused'],
      [{ status: st({ state: 'error', lastSyncedAt: NOW, lastError: { code: 'auth' } }) }, 'Sync error: sign in again'],
      [{ status: st({ state: 'error', lastError: { code: 'op_too_large' } }) }, 'Some changes did not sync'],
      [{ status: st({ state: 'error' }) }, 'Sync error'],
      [{ signedIn: false, status: st({ lastSyncedAt: NOW }) }, 'Sign in to resume sync'],
      [{ status: null }, 'Not synced yet']
    ];
    for (const [over, detail] of cases) expect(badge(over)).toEqual({ state: 'offline', label: 'Offline', detail });
  });
});
