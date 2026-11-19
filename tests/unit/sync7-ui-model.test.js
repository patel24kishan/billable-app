// Phase 7 feature 7: pure helpers behind the sync UI (src/ui/syncModel.js).
import { describe, it, expect } from 'vitest';
import {
  formatAgo, formatIn, syncStatusView, hasLocalSyncedData, firstSyncAction, nextFreeInvoiceNumber, duplicateMarks
} from '../../src/ui/syncModel.js';
import { groupDuplicateInvoiceNumbers } from '../../src/sync/duplicates.js';

const NOW = 1_800_000_000_000;
const on = { configured: true, everEnabled: true, enabled: true, signedIn: true, phase: 'idle', now: NOW };
const st = (s) => Object.assign({ state: 'idle', lastSyncedAt: null, lastError: null, pendingOps: 0, nextRetryAt: null }, s);

describe('formatAgo / formatIn', () => {
  it('relative past times', () => {
    expect(formatAgo(NOW, NOW)).toBe('just now');
    expect(formatAgo(NOW - 999, NOW)).toBe('just now');
    expect(formatAgo(NOW - 3000, NOW)).toBe('3 s ago');
    expect(formatAgo(NOW - 59_999, NOW)).toBe('59 s ago');
    expect(formatAgo(NOW - 60_000, NOW)).toBe('1 min ago');
    expect(formatAgo(NOW - 3_599_000, NOW)).toBe('59 min ago');
    expect(formatAgo(NOW - 2 * 3_600_000, NOW)).toBe('2 h ago');
    expect(formatAgo(NOW - 3 * 86_400_000, NOW)).toBe('3 d ago');
    expect(formatAgo(NOW + 5000, NOW)).toBe('just now'); // clock skew never shows "in the future"
    expect(formatAgo(null, NOW)).toBe('');
  });
  it('relative future times', () => {
    expect(formatIn(NOW + 12_000, NOW)).toBe('in 12 s');
    expect(formatIn(NOW + 200, NOW)).toBe('in 1 s');
    expect(formatIn(NOW, NOW)).toBe('now');
    expect(formatIn(NOW + 125_000, NOW)).toBe('in 3 min');
    expect(formatIn(undefined, NOW)).toBe('');
  });
});

describe('syncStatusView: dot class, label and line', () => {
  it('never shown when sync was never enabled or the platform cannot sync', () => {
    expect(syncStatusView({ configured: false, everEnabled: true, enabled: true, now: NOW })).toMatchObject({ visible: false, dot: 'off' });
    expect(syncStatusView({ configured: true, everEnabled: false, enabled: false, now: NOW })).toMatchObject({ visible: false, dot: 'off', label: 'Sync is off' });
    expect(syncStatusView(null).visible).toBe(false);
  });
  it('neutral when sync is off after having been on; resume prompt when signed out with sync on', () => {
    expect(syncStatusView({ ...on, enabled: false, signedIn: false })).toMatchObject({ visible: true, dot: 'off', label: 'Sync is off', action: null });
    expect(syncStatusView({ ...on, signedIn: false })).toMatchObject({ visible: true, dot: 'off', label: 'Sign in to resume sync', action: 'signIn' });
  });
  it('signing in / connecting are busy', () => {
    expect(syncStatusView({ ...on, phase: 'signingIn' })).toMatchObject({ dot: 'busy', label: 'Signing in…' });
    expect(syncStatusView({ ...on, enabled: false, phase: 'connecting' })).toMatchObject({ dot: 'busy', line: 'Connecting to Google Drive…' });
  });
  it('green synced with relative time and pending count', () => {
    expect(syncStatusView({ ...on, status: st({ lastSyncedAt: NOW - 3000 }) })).toMatchObject({ dot: 'ok', label: 'Synced 3 s ago', line: 'Synced 3 s ago' });
    expect(syncStatusView({ ...on, status: st({ lastSyncedAt: NOW - 3000, pendingOps: 2 }) }).line).toBe('Synced 3 s ago (2 changes waiting)');
    expect(syncStatusView({ ...on, status: st({}) })).toMatchObject({ dot: 'off', line: 'Not synced yet' });
    expect(syncStatusView({ ...on, status: null })).toMatchObject({ dot: 'off', label: 'Not synced yet' });
  });
  it('blue syncing', () => {
    expect(syncStatusView({ ...on, status: st({ state: 'syncing' }) })).toMatchObject({ dot: 'busy', label: 'Syncing…', line: 'Syncing…' });
  });
  it('amber offline with pending count, amber backoff with next retry', () => {
    expect(syncStatusView({ ...on, status: st({ state: 'offline', pendingOps: 1 }) })).toMatchObject({
      dot: 'warn', label: 'Offline', line: 'Offline — changes will sync when you\'re back online (1 change waiting)'
    });
    const b = syncStatusView({ ...on, status: st({ state: 'backoff', nextRetryAt: NOW + 20_000, lastError: { code: 'rate_limit', message: 'Rate limit' } }) });
    expect(b).toMatchObject({ dot: 'warn', label: 'Sync paused' });
    expect(b.line).toBe('Google Drive is busy or unreachable (Rate limit). Retrying in 20 s.');
  });
  it('red error; auth errors offer "Sign in again"; too-large ops are amber', () => {
    expect(syncStatusView({ ...on, status: st({ state: 'error', lastError: { code: 'auth', message: 'Google sign-in expired' } }) })).toMatchObject({
      dot: 'error', line: 'Error: Google sign-in expired', action: 'signInAgain'
    });
    expect(syncStatusView({ ...on, status: st({ state: 'error', lastError: { code: 'weird', message: 'Boom' } }) })).toMatchObject({ dot: 'error', line: 'Error: Boom', action: null });
    expect(syncStatusView({ ...on, status: st({ state: 'error', lastError: { code: 'op_too_large', message: '1 change is too large' } }) })).toMatchObject({
      dot: 'warn', line: 'Error: 1 change is too large', action: null
    });
  });
});

describe('first-sync decision', () => {
  it('local data = any synced record or saved settings', () => {
    expect(hasLocalSyncedData({})).toBe(false);
    expect(hasLocalSyncedData(null)).toBe(false);
    expect(hasLocalSyncedData({ clients: 0, entries: 0, expenses: 0, invoices: 0, settings: false })).toBe(false);
    ['clients', 'entries', 'expenses', 'invoices'].forEach((c) => expect(hasLocalSyncedData({ [c]: 1 })).toBe(true));
    expect(hasLocalSyncedData({ settings: true })).toBe(true);
  });
  it('resume when sync is on; silent merge without local data; ask otherwise', () => {
    expect(firstSyncAction({ syncEnabled: true, counts: { clients: 5 } })).toBe('resume');
    expect(firstSyncAction({ syncEnabled: false, counts: {} })).toBe('merge');
    expect(firstSyncAction({ syncEnabled: false, counts: { entries: 1 } })).toBe('ask');
    expect(firstSyncAction({ syncEnabled: false, counts: { settings: true } })).toBe('ask');
  });
});

describe('duplicate invoice numbers: renumber target and next free number', () => {
  const invs = [
    { id: 'a', number: 5, generatedAt: '2026-10-01T10:00:00Z' },
    { id: 'b', number: 5, generatedAt: '2026-10-01T10:00:03Z' },
    { id: 'c', number: '7', generatedAt: '2026-10-02T00:00:00Z' },
    { id: 'd', number: 7, generatedAt: '2026-10-01T00:00:00Z' },
    { id: 'e', number: 6, generatedAt: '2026-10-01T00:00:00Z' }
  ];
  it('marks every duplicated number and the newer invoice of each group', () => {
    const marks = duplicateMarks(groupDuplicateInvoiceNumbers(invs));
    expect(marks.numbers).toEqual({ 5: true, 7: true });
    expect(marks.newer).toEqual({ b: true, c: true });
    expect(marks.targets.map((x) => x.id)).toEqual(['b', 'c']);
    expect(duplicateMarks([])).toEqual({ numbers: {}, newer: {}, targets: [] });
  });
  it('next free number is above every invoice and not below settings.nextInvoiceNumber', () => {
    expect(nextFreeInvoiceNumber(invs, 6)).toBe(8);
    expect(nextFreeInvoiceNumber(invs, 20)).toBe(20);
    expect(nextFreeInvoiceNumber([], undefined)).toBe(1);
    expect(nextFreeInvoiceNumber([{ number: 'x' }], 0)).toBe(1);
  });
});
