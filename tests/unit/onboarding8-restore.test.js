// Phase 8 feature 4: "I already use Billable on another device": the restore
// screens, in the real app over a fake Google Drive (tests/helpers/onboardingApp.js).
import { describe, it, expect, vi } from 'vitest';
import { useOnboardingApp, WAIT, EMAIL, $, badge, visible, docOf, namesOf } from '../helpers/onboardingApp.js';
import { countsView, lastSeenText, deviceView, previewErrorText, restoreErrorText } from '../../src/ui/onboardingModel.js';

const h = useOnboardingApp();
const DOC = 'local/onboarding';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const text = (sel) => $(sel).textContent.replace(/\s+/g, ' ').trim();
const disabled = (sel) => $(sel).getAttribute('aria-disabled') === 'true';
const esc = () => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
const shows = (sel) => vi.waitFor(() => expect(visible(sel)).toBe(true), WAIT);
const seen = (app) => vi.waitFor(async () => expect(await docOf(app.store, DOC)).toMatchObject({ welcomeSeen: true, tourStep: 1 }), WAIT);
const flush = () => new Promise((r) => setTimeout(r, 50));
const toastText = () => ($('#toast').hidden ? '' : $('#toast').textContent);
const driveWrites = () => h.server.calls.filter((c) => c.method !== 'GET');

function onlyDialog(id) {
  for (const d of ['welcomeDialog', 'restoreDialog', 'restoreEmptyDialog']) expect([d, visible('#' + d)]).toEqual([d, d === id]);
  expect($('.app').hasAttribute('inert')).toBe(!!id);
}

/** Another device with data on Drive. */
async function deviceB() {
  const b = await h.headless('Office desktop');
  await b.store.collection('clients').doc('c1').set({ name: 'Acme' });
  await b.store.collection('clients').doc('c2').set({ name: 'Globex' });
  await b.store.collection('entries').doc('e1').set({ clientId: 'c1', date: '2026-10-01', hours: 1 });
  await b.engine.syncNow();
  return b;
}

async function toRestore(platform = 'desktop') {
  const b = await deviceB();
  const app = await h.bootApp({ platform });
  h.server.calls.length = 0;
  $('#welcomeOtherDeviceBtn').click();
  await shows('#restoreDialog');
  return { app, b };
}
async function toEmpty(platform = 'desktop') {
  const app = await h.bootApp({ platform });
  $('#welcomeOtherDeviceBtn').click();
  await shows('#restoreEmptyDialog');
  return app;
}
async function failedRestore() {
  const t = await toRestore();
  h.server.offline = true;
  $('#restoreConfirmBtn').click();
  await shows('#restoreError');
  return t;
}

describe('pure helpers', () => {
  it('countsView', () => {
    expect(countsView({ clients: 1, entries: 1204, invoices: 0 })).toEqual([
      { value: '1', label: 'Client' }, { value: '1,204', label: 'Time entries' }, { value: '0', label: 'Invoices' }]);
    expect(countsView({ clients: 2, entries: 1, invoices: 1 }).map((c) => c.label)).toEqual(['Clients', 'Time entry', 'Invoice']);
  });

  it.each([
    [0, 'just now'], [59 * 1000, 'just now'], [-HOUR, 'just now'], [2 * MIN, '2 min ago'], [59 * MIN, '59 min ago'], [HOUR, '1 hour ago'],
    [23 * HOUR, '23 hours ago'], [24 * HOUR, '1 day ago'], [80 * HOUR, '3 days ago']
  ])('lastSeenText %i -> %s', (ago, want) => expect(lastSeenText(1e12 - ago, 1e12)).toBe(want));

  it('deviceView', () => {
    const now = 1e12;
    const v = (d) => deviceView(d, now);
    expect(v({ name: 'Office', platform: 'desktop', lastSeen: now - 2 * MIN })).toEqual({ icon: 'desktop', name: 'Office', detail: 'Desktop app · Last synced 2 min ago', active: true });
    expect(v({ name: ' ', platform: 'web', lastSeen: now - 72 * HOUR })).toEqual({ icon: 'web', name: 'Unnamed device', detail: 'Web app · Last synced 3 days ago', active: false });
    expect(v({ name: 'Pixel', platform: 'android', lastSeen: null })).toEqual({ icon: 'other', name: 'Pixel', detail: 'Billable', active: false });
    expect(v({ lastSeen: now - 10 * MIN }).active).toBe(true);
    expect(v({ lastSeen: now - 10 * MIN - 1 }).active).toBe(false);
    expect(v({ lastSeen: now + HOUR }).active).toBe(false);
  });

  it('error texts', () => {
    expect(previewErrorText({ code: 'offline' })).toContain('You\'re offline');
    expect(previewErrorText({ code: 'auth' })).toContain('Sign in again');
    expect(previewErrorText(new Error('quota'))).toBe('Could not look in your Google Drive: quota');
    expect(restoreErrorText({ state: 'offline', lastError: { code: 'offline' } })).toContain('You\'re offline');
    expect(restoreErrorText({ state: 'error', lastError: { code: 'auth' } })).toContain('Go back and sign in again');
    expect(restoreErrorText({ state: 'backoff', lastError: { message: 'busy' } })).toContain('(busy)');
  });
});

describe('looking in Drive', () => {
  it('busy label, nothing written, then the Restore screen', async () => {
    await deviceB();
    const app = await h.bootApp({ platform: 'desktop' });
    h.server.calls.length = 0;
    const release = h.holdDrive();
    $('#welcomeOtherDeviceBtn').click();
    await vi.waitFor(() => expect(text('#welcomeSignInText')).toBe('Looking in your Google Drive…'), WAIT);
    expect(['#welcomeSignInBtn', '#welcomeOtherDeviceBtn', '#welcomeDeviceOnlyBtn'].map(disabled)).toEqual([true, true, false]);
    release();
    await shows('#restoreDialog');
    onlyDialog('restoreDialog');
    expect(document.activeElement).toBe($('#restoreTitle'));
    expect(Array.from($('#restoreCounts').children, (li) => Array.from(li.children, (x) => x.textContent))).toEqual([['2', 'Clients'], ['1', 'Time entry'], ['0', 'Invoices']]);
    expect(text('#restoreDeviceList')).toContain('Office desktop');
    expect(app.control.isSyncEnabled()).toBe(false);
    expect(driveWrites()).toEqual([]);
    expect(await docOf(app.store, 'local/sync')).toBeUndefined();
    expect(await docOf(app.store, 'local/syncEngine')).toBeUndefined();
    expect(await docOf(app.store, DOC)).toBeUndefined();
  });

  it('web: the sign-in runs inside the click', async () => {
    const app = await h.bootApp({ platform: 'web' });
    $('#welcomeOtherDeviceBtn').click();
    expect(app.auth.signIns).toBe(1);
    await shows('#restoreEmptyDialog');
  });

  it.each([['the button', () => $('#welcomeDeviceOnlyBtn').click()], ['Esc', esc]])('%s is a way out; the late result opens nothing', async (_, act) => {
    const app = await h.bootApp({ platform: 'desktop' });
    const release = h.holdDrive();
    $('#welcomeOtherDeviceBtn').click();
    await vi.waitFor(() => expect(h.held).toBeGreaterThan(0), WAIT);
    act();
    await seen(app);
    release();
    await app.rt.whenIdle();
    await flush();
    onlyDialog(null);
    expect(app.control.isSyncEnabled()).toBe(false);
  });

  it('offline: the error is on the welcome, a retry works', async () => {
    const app = await h.bootApp({ platform: 'desktop' });
    h.server.offline = true;
    $('#welcomeOtherDeviceBtn').click();
    await shows('#welcomeError');
    expect(text('#welcomeError')).toContain('You\'re offline');
    onlyDialog('welcomeDialog');
    expect(disabled('#welcomeOtherDeviceBtn')).toBe(false);
    expect(app.control.isSyncEnabled()).toBe(false);
    h.server.offline = false;
    $('#welcomeOtherDeviceBtn').click();
    await shows('#restoreEmptyDialog');
  });

  it('sync already on: finishes without a preview', async () => {
    const app = await h.bootApp({ platform: 'desktop' });
    await app.control.enableSync();
    const preview = vi.spyOn(app.rt, 'previewRemote');
    $('#welcomeOtherDeviceBtn').click();
    await seen(app);
    expect(preview).not.toHaveBeenCalled();
    onlyDialog(null);
  });

  it('data appeared before the sign-in: the Merge / Replace dialog', async () => {
    const app = await h.bootApp({ platform: 'desktop' });
    await app.store.collection('clients').doc('c').set({ name: 'Local' });
    $('#welcomeOtherDeviceBtn').click();
    await shows('#syncFirstModal');
    onlyDialog(null);
  });
});

describe('Restore screen', () => {
  it('is a labelled modal with the approved copy; names are escaped; the list hides when empty and scrolls when long', async () => {
    const { app } = await toRestore();
    const d = $('#restoreDialog');
    expect([d.getAttribute('role'), d.getAttribute('aria-modal'), d.getAttribute('aria-labelledby')]).toEqual(['dialog', 'true', 'restoreTitle']);
    for (const copy of ['Welcome back', 'We found your Billable data in Google Drive.', 'Your devices', 'This device will join your sync. Receipt images download when you open them.', 'Back', 'Restore to this device']) expect(text('#restoreDialog')).toContain(copy);

    const { openRestoreScreen } = await import('../../src/ui/restore.js');
    const evil = '<img src=x onerror=alert(1)>';
    const row = { name: evil, platform: 'web', lastSeen: Date.now() };
    openRestoreScreen({ counts: {}, devices: [row, row, row, row] }, {});
    expect($('#restoreDeviceList img')).toBeNull();
    expect($('.restore-device-name').textContent).toBe(evil);
    expect($('#restoreDeviceList').querySelectorAll('.restore-active')).toHaveLength(4);
    expect($('#restoreDeviceList').getAttribute('tabindex')).toBe('0');
    openRestoreScreen({ counts: {}, devices: [] }, {});
    expect($('#restoreDevices').hidden).toBe(true);
    expect($('#restoreDeviceList').hasAttribute('tabindex')).toBe(false);
    expect(app.control.isSyncEnabled()).toBe(false);
  });

  it.each([['Back', () => $('#restoreBackBtn').click()], ['Esc', esc]])('%s: the welcome again, still signed in, nothing written', async (_, act) => {
    const { app } = await toRestore();
    act();
    onlyDialog('welcomeDialog');
    expect(document.activeElement).toBe($('#welcomeTitle'));
    await flush();
    expect(app.auth.signOuts).toBe(0);
    expect(app.control.isSyncEnabled()).toBe(false);
    expect(driveWrites()).toEqual([]);
    expect(await docOf(app.store, 'local/sync')).toBeUndefined();
    expect(await docOf(app.store, DOC)).toBeUndefined();
  });

  it('restores: busy, then the data is here, sync is on and the toast is not covered', async () => {
    const { app } = await toRestore();
    const connect = vi.spyOn(app.rt, 'connect');
    const release = h.holdDrive();
    $('#restoreConfirmBtn').focus();
    $('#restoreConfirmBtn').click();
    $('#restoreConfirmBtn').click(); // ignored
    expect(text('#restoreConfirmBtn')).toBe('Restoring…');
    expect(['#restoreConfirmBtn', '#restoreBackBtn'].map(disabled)).toEqual([true, true]);
    expect(document.activeElement).toBe($('#restoreConfirmBtn'));
    await vi.waitFor(() => expect(h.held).toBeGreaterThan(0), WAIT);
    esc();
    $('#restoreBackBtn').click();
    onlyDialog('restoreDialog');
    expect(toastText()).toBe('');
    release();
    await seen(app);
    onlyDialog(null);
    expect(connect.mock.calls).toEqual([['replace']]);
    expect(await namesOf(app.store, 'clients')).toEqual(['Acme', 'Globex']);
    expect(app.rt.isRunning()).toBe(true);
    expect(badge().state).toBe('synced');
    expect(toastText()).toContain('Sync is on');
  });

  it('the device got data meanwhile: asks instead of replacing', async () => {
    const { app } = await toRestore();
    await app.store.collection('clients').doc('mine').set({ name: 'Mine' });
    const connect = vi.spyOn(app.rt, 'connect');
    $('#restoreConfirmBtn').click();
    await shows('#syncFirstModal');
    onlyDialog(null);
    expect(connect).not.toHaveBeenCalled();
    $('#syncMergeBtn').click();
    await seen(app);
    expect(await namesOf(app.store, 'clients')).toEqual(['Acme', 'Globex', 'Mine']);
  });

  it('connect rejected: the message in the dialog, sync off', async () => {
    const { app } = await toRestore();
    vi.spyOn(app.rt, 'connect').mockImplementationOnce(async () => { await app.control.enableSync(); throw new Error('disk full'); });
    $('#restoreConfirmBtn').click();
    await shows('#restoreError');
    expect(text('#restoreError')).toBe('Could not start sync: disk full');
    expect(app.control.isSyncEnabled()).toBe(false);
    expect(disabled('#restoreBackBtn')).toBe(false);
  });
});

describe('a restore that downloads nothing', () => {
  it('offline: says so, claims nothing, and Try again works', async () => {
    const { app } = await failedRestore();
    expect(text('#restoreError')).toContain('You\'re offline, so your data is not on this device yet.');
    expect(text('#restoreConfirmBtn')).toBe('Try again');
    onlyDialog('restoreDialog');
    expect(toastText()).toBe('');
    expect(await docOf(app.store, DOC)).toBeUndefined();
    h.server.offline = false;
    $('#restoreConfirmBtn').click();
    expect(visible('#restoreError')).toBe(false);
    await seen(app);
    expect(await namesOf(app.store, 'clients')).toEqual(['Acme', 'Globex']);
  });

  it('the engine\'s own retry succeeds: finishes', async () => {
    const { app } = await failedRestore();
    window.dispatchEvent(new Event('online')); // still unreachable
    await app.rt.whenIdle();
    onlyDialog('restoreDialog');
    expect(disabled('#restoreBackBtn')).toBe(false);
    h.server.offline = false;
    window.dispatchEvent(new Event('online'));
    await seen(app);
    onlyDialog(null);
    expect(await namesOf(app.store, 'clients')).toEqual(['Acme', 'Globex']);
    expect(toastText()).toContain('Sync is on');
  });

  it('Back: sync off, still signed in, and no retry fires', async () => {
    const { app } = await failedRestore();
    $('#restoreBackBtn').click();
    await shows('#welcomeDialog');
    onlyDialog('welcomeDialog');
    expect(app.control.isSyncEnabled()).toBe(false);
    expect((await app.rt.engine.debugState()).replacePending).toBe(false);
    expect(app.auth.signOuts).toBe(0);
    h.server.offline = false;
    h.server.calls.length = 0;
    const timers = h.timerCalls.length;
    window.dispatchEvent(new Event('online'));
    await app.rt.syncNow(); // what a timer that was already due would run
    await flush();
    expect(h.timerCalls).toHaveLength(timers);
    expect(h.server.calls).toEqual([]);
    expect(await namesOf(app.store, 'clients')).toEqual([]);
    onlyDialog('welcomeDialog');

    $('#welcomeOtherDeviceBtn').click();
    await shows('#restoreDialog');
    expect(text('#restoreConfirmBtn')).toBe('Restore to this device');
    expect(visible('#restoreError')).toBe(false);
  });

  it('downloaded, but writing to Drive failed afterwards: that is a restore', async () => {
    const { app } = await toRestore();
    const fetch = h.server.fetch;
    h.server.fetch = async (url, init) => { if (init && init.method && init.method !== 'GET') throw new TypeError('Failed to fetch'); return fetch(url, init); };
    $('#restoreConfirmBtn').click();
    await seen(app);
    onlyDialog(null);
    expect(await namesOf(app.store, 'clients')).toEqual(['Acme', 'Globex']);
    h.server.fetch = fetch;
  });
});

describe('No Billable data in this Google Drive', () => {
  it('shows the account; without an email the text still reads well', async () => {
    await toEmpty();
    onlyDialog('restoreEmptyDialog');
    expect(document.activeElement).toBe($('#restoreEmptyTitle'));
    expect(text('#restoreEmptyDialog')).toContain('No Billable data in this Google Drive');
    expect(text('#restoreEmptyIntro')).toBe('You\'re signed in as ' + EMAIL + '. If your data is under another Google account, go back and sign in with that one.');
    const { openEmptyScreen } = await import('../../src/ui/restore.js');
    openEmptyScreen(null, {});
    expect(text('#restoreEmptyIntro')).toContain('You\'re signed in to Google. If');
  });

  it.each(['desktop', 'web'])('Back (%s): forgets the account, writes no sync doc, and another sign-in works', async (platform) => {
    const app = await toEmpty(platform);
    $('#restoreEmptyBackBtn').click();
    onlyDialog('welcomeDialog');
    await vi.waitFor(() => expect(app.auth.signOuts).toBe(1), WAIT);
    expect(app.rt.info).toMatchObject({ signedIn: false, email: null });
    expect(await docOf(app.store, 'local/sync')).toBeUndefined();
    expect(await docOf(app.store, 'local/syncEngine')).toBeUndefined();
    expect(h.created).toEqual([]);
    $('#welcomeOtherDeviceBtn').click();
    await shows('#restoreEmptyDialog');
    expect(app.auth.signIns).toBe(2);
  });

  it.each([false, true])('Start fresh and sync (offline: %s): sync is on, done', async (offline) => {
    const app = await toEmpty();
    h.server.offline = offline;
    const connect = vi.spyOn(app.rt, 'connect');
    $('#restoreEmptyConfirmBtn').click();
    expect(text('#restoreEmptyConfirmBtn')).toBe('Syncing…');
    await seen(app);
    onlyDialog(null);
    expect(connect.mock.calls).toEqual([['merge']]);
    expect(app.control.isSyncEnabled()).toBe(true);
  });

  it('Start fresh rejected: the message in the dialog, sync off', async () => {
    const app = await toEmpty();
    vi.spyOn(app.rt, 'connect').mockRejectedValueOnce(new Error('disk full'));
    $('#restoreEmptyConfirmBtn').click();
    await shows('#restoreEmptyError');
    expect(text('#restoreEmptyError')).toBe('Could not start sync: disk full');
    expect(app.control.isSyncEnabled()).toBe(false);
    expect(text('#restoreEmptyConfirmBtn')).toBe('Start fresh and sync');
  });
});
