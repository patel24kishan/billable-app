// Phase 8 feature 4, app level: "I already use Billable on another device" from
// the first launch to two devices in sync. The real app, sync runtime and engine
// over a fake Google Drive (tests/helpers/onboardingApp.js). Device A is
// headless, device B is the app. Details of the screens (focus, busy state,
// texts) are in tests/unit/onboarding8-restore.test.js.
import { describe, it, expect, vi } from 'vitest';
import { useOnboardingApp, WAIT, $, badge, visible, docOf, namesOf } from '../helpers/onboardingApp.js';
import { syncedState } from '../helpers/syncSim.js';

const h = useOnboardingApp();
const DOC = 'local/onboarding';
const DAY = 24 * 60 * 60 * 1000;
const EMPTY = { clients: {}, entries: {}, expenses: {}, invoices: {}, settings: null };
// A's own onboarding state: must stay on A, and must not become B's
const A_ONBOARDING = { welcomeSeen: true, tourStep: 4, tourDone: false, checklistDismissed: true, completedAt: null };
const MENTION = /onboarding|welcomeSeen|tourStep|tourDone|checklistDismissed/;

const shows = (sel) => vi.waitFor(() => expect(visible(sel)).toBe(true), WAIT);
const waitBadge = (state) => vi.waitFor(() => expect(badge().state).toBe(state), WAIT);
const counts = () => Array.from($('#restoreCounts').children, (li) => Array.from(li.children, (x) => x.textContent).join(' '));
const deviceRows = () => Array.from($('#restoreDeviceList').children, (li) => li.textContent);
const clientNames = () => Array.from(document.querySelectorAll('#clientList .client-name'), (el) => el.textContent).sort();
const deviceFiles = () => h.drive.list('device-').map((f) => h.drive.content(f.id).name);
const driveFiles = () => JSON.stringify([...h.drive.files.values()]);

function openDialogs() {
  return ['#welcomeDialog', '#restoreDialog', '#restoreEmptyDialog', '#syncFirstModal'].filter(visible);
}

/** Device A, syncing, with 3 clients, 4 entries, 2 invoices, an expense and settings on Drive. */
async function deviceA() {
  const a = await h.headless('Office desktop');
  const put = (path, data) => a.store.doc(path).set(data);
  await put(DOC, A_ONBOARDING);
  await put('settings/main', { rate: 95, currency: '€', businessName: 'A Studio', businessEmail: 'a@example.test', nextInvoiceNumber: 3 });
  await put('clients/c1', { name: 'Acme', email: 'acme@example.test', rate: 120 });
  await put('clients/c2', { name: 'Globex' });
  await put('clients/c3', { name: 'Initech', archived: true });
  for (let i = 1; i <= 4; i++) await put('entries/e' + i, { clientId: 'c1', clientName: 'Acme', date: '2026-10-0' + i, seconds: 3600 * i, description: 'Work ' + i });
  await put('expenses/x1', { clientId: 'c2', clientName: 'Globex', date: '2026-10-05', title: 'Train', amount: 42.5 });
  for (const n of [1, 2]) await put('invoices/i' + n, { number: n, clientId: 'c1', clientName: 'Acme', month: '2026-0' + (7 + n), totalHours: n, totalAmount: 120 * n, grandTotal: 120 * n, issuedDate: '2026-10-01' });
  expect((await a.engine.syncNow()).state).toBe('idle');
  return a;
}
const COUNTS_OF_A = ['3 Clients', '4 Time entries', '2 Invoices'];

/** From the welcome to the Restore screen, through the UI. */
async function lookUp() {
  expect(openDialogs()).toEqual(['#welcomeDialog']);
  $('#welcomeOtherDeviceBtn').click();
  await shows('#restoreDialog');
  expect(openDialogs()).toEqual(['#restoreDialog']);
}

/** B has stored nothing: no data, no sync state, no answer to the welcome. */
async function expectUntouched(app) {
  expect(await syncedState(app)).toEqual(EMPTY);
  for (const path of [DOC, 'local/sync', 'local/syncEngine']) expect([path, await docOf(app.store, path)]).toEqual([path, undefined]);
  expect(app.control.isSyncEnabled()).toBe(false);
  expect(app.rt.isRunning()).toBe(false);
  expect(badge().state).toBe('device');
}

/** The restore has ended: no dialog, answer stored, synced, and B holds the same documents as A. */
async function expectRestored(app, a) {
  await vi.waitFor(async () => expect(await docOf(app.store, DOC)).toMatchObject({ welcomeSeen: true, tourStep: 1, tourDone: false, checklistDismissed: false }), WAIT);
  expect(openDialogs()).toEqual([]);
  expect($('.app').hasAttribute('inert')).toBe(false);
  await h.settle(app);
  await waitBadge('synced');
  expect(app.control.isSyncEnabled()).toBe(true);
  expect(app.rt.isRunning()).toBe(true);
  await expectSame(app, a);
}

async function expectSame(app, a) {
  const mine = await syncedState(app);
  expect(mine).toEqual(await syncedState(a));
  expect(Object.keys(mine.clients).length).toBeGreaterThan(0); // not two empty devices
}

function expectSuccessToast() {
  expect($('#toast').hidden).toBe(false);
  expect($('#toast').className).toBe('toast success');
  expect($('#toast').textContent).toBe('Sync is on. This device is up to date with Google Drive.');
}

/** A change on each side reaches the other one. */
async function expectBothWays(app, a) {
  await h.addClient(app, 'Added on B');
  await a.store.doc('clients/c2').update({ name: 'Renamed on A' });
  await a.store.doc('entries/e4').delete();
  await h.syncAll(app, a);
  await expectSame(app, a);
  expect(await namesOf(a.store, 'clients')).toContain('Added on B');
  await vi.waitFor(() => expect(clientNames()).toContain('Renamed on A'), WAIT);
  expect(await docOf(app.store, 'entries/e4')).toBeUndefined();
}

async function expectOnboardingStayedLocal(a) {
  for (const f of h.created) expect(f.name + JSON.stringify(f.json)).not.toMatch(MENTION);
  for (const f of h.drive.files.values()) expect(f.name + f.body).not.toMatch(MENTION);
  for (const c of h.server.calls) expect(c.url + (c.body || '')).not.toMatch(MENTION);
  expect(await docOf(a.store, DOC)).toEqual({ ...A_ONBOARDING, updatedAt: expect.any(String) }); // updatedAt: the store's stamp
}

/** Drive becomes unreachable after n more successful requests of the app. */
function dropAfter(n) {
  const fetch = h.server.fetch;
  let left = n;
  h.server.fetch = (...args) => {
    if (left-- === 0) { h.server.offline = true; h.server.fetch = fetch; }
    return fetch(...args);
  };
}

describe('restore on a new device', () => {
  it.each(['desktop', 'web'])('%s: the preview shows A and changes nothing; Restore makes B equal to A; then both ways', async (platform) => {
    const a = await deviceA();
    const app = await h.bootApp({ platform });
    const files = driveFiles();
    const events = h.drive.log.length;

    await lookUp();
    expect(counts()).toEqual(COUNTS_OF_A);
    expect(deviceRows()).toHaveLength(1);
    expect(deviceRows()[0]).toMatch(/Office desktop.*Last synced just now.*Active/);
    expect(h.server.calls.length).toBeGreaterThan(0);
    expect(h.server.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    expect(driveFiles()).toBe(files);
    expect(h.drive.log.length).toBe(events); // nor created and deleted again
    expect(deviceFiles()).toEqual(['Office desktop']);
    await expectUntouched(app);
    expect(clientNames()).toEqual([]);

    $('#restoreConfirmBtn').click();
    await expectRestored(app, a);
    expectSuccessToast();
    expect(app.state.settings).toMatchObject({ rate: 95, currency: '€', businessName: 'A Studio', nextInvoiceNumber: 3 });
    await vi.waitFor(() => expect($('#invoicesBody').textContent).toContain('Acme'), WAIT);
    expect(deviceFiles()).toHaveLength(2); // now B has joined

    await expectBothWays(app, a);
    await app.rt.engine.compactNow(); // a snapshot written by B
    await h.syncAll(app, a);
    await expectOnboardingStayedLocal(a);
    expect(await docOf(app.store, DOC)).toMatchObject({ tourStep: 1, checklistDismissed: false });
  });

  it('data in a snapshot plus newer ops: deleted records are neither counted nor restored', async () => {
    const a = await deviceA();
    await a.store.doc('entries/e1').delete(); // the snapshot holds the delete
    await a.engine.syncNow();
    h.advance(8 * DAY); // past the grace period, so the batches go and only the snapshot has their data
    await a.engine.compactNow();
    expect(h.drive.list('snapshot-')).toHaveLength(1);
    expect(h.drive.list('ops-')).toEqual([]);
    await a.store.doc('clients/c4').set({ name: 'Newer' });
    await a.store.doc('clients/c2').update({ name: 'Globex 2' });
    await a.store.doc('invoices/i2').delete(); // in the snapshot, deleted by a newer op
    await a.engine.syncNow();
    expect(h.drive.list('ops-').length).toBeGreaterThan(0);

    const app = await h.bootApp({ platform: 'desktop' });
    await lookUp();
    expect(counts()).toEqual(['4 Clients', '3 Time entries', '1 Invoice']);
    $('#restoreConfirmBtn').click();
    await expectRestored(app, a);
    expect(await namesOf(app.store, 'clients')).toEqual(['Acme', 'Globex 2', 'Initech', 'Newer']);
    expect(await docOf(app.store, 'entries/e1')).toBeUndefined();
    expect(await docOf(app.store, 'invoices/i2')).toBeUndefined();
    await expectBothWays(app, a);
  });
});

describe('Back from the Restore screen', () => {
  async function backAgain() {
    const a = await deviceA();
    const app = await h.bootApp({ platform: 'desktop' });
    const files = driveFiles();
    await lookUp();
    $('#restoreBackBtn').click();
    await shows('#welcomeDialog');
    expect(openDialogs()).toEqual(['#welcomeDialog']);
    await h.settle(app);
    await expectUntouched(app);
    expect(driveFiles()).toBe(files);
    return { a, app, files };
  }

  it('then this device only: works without sync, and Drive is left alone', async () => {
    const { a, app, files } = await backAgain();
    const requests = h.server.calls.length;
    $('#welcomeDeviceOnlyBtn').click();
    await vi.waitFor(async () => expect(await docOf(app.store, DOC)).toMatchObject({ welcomeSeen: true, tourStep: 1 }), WAIT);
    expect(openDialogs()).toEqual([]);
    await h.addClient(app, 'Local');
    await h.settle(app);
    expect(await namesOf(app.store, 'clients')).toEqual(['Local']);
    expect(app.control.isSyncEnabled()).toBe(false);
    expect(badge().state).toBe('device');
    expect(h.server.calls.length).toBe(requests);
    expect(driveFiles()).toBe(files);
    await a.engine.syncNow();
    expect(await namesOf(a.store, 'clients')).not.toContain('Local');
  });

  it('then restore again: the preview is fresh, and the restore completes', async () => {
    const { a, app } = await backAgain();
    await a.store.doc('clients/c4').set({ name: 'Meanwhile' });
    await a.engine.syncNow();
    await lookUp();
    expect(counts()).toEqual(['4 Clients', '4 Time entries', '2 Invoices']);
    $('#restoreConfirmBtn').click();
    await expectRestored(app, a);
  });
});

describe('empty Drive', () => {
  async function toEmpty(platform) {
    const app = await h.bootApp({ platform });
    $('#welcomeOtherDeviceBtn').click();
    await shows('#restoreEmptyDialog');
    expect(openDialogs()).toEqual(['#restoreEmptyDialog']);
    await expectUntouched(app);
    expect(h.created).toEqual([]);
    return app;
  }

  it.each(['desktop', 'web'])('%s: Start fresh and sync turns sync on, and what is added here reaches another device', async (platform) => {
    const app = await toEmpty(platform);
    $('#restoreEmptyConfirmBtn').click();
    await vi.waitFor(async () => expect(await docOf(app.store, DOC)).toMatchObject({ welcomeSeen: true, tourStep: 1 }), WAIT);
    expect(openDialogs()).toEqual([]);
    await h.settle(app);
    await waitBadge('synced');
    expect(app.control.isSyncEnabled()).toBe(true);

    const id = await h.addClient(app, 'First');
    await h.addEntry(app, id, '2026-10-15', 2);
    await h.saveSettings(app, { rate: 80, biz: 'B Studio' });
    await h.syncAll(app);
    const other = await h.headless('Later device');
    await expectSame(app, other);
    expect(await docOf(other.store, 'settings/main')).toMatchObject({ rate: 80, businessName: 'B Studio' });
    expect(await docOf(other.store, DOC)).toBeUndefined();
  });

  it('Back: the welcome with the account forgotten; signing in again finds data that is there by then', async () => {
    const app = await toEmpty('desktop');
    $('#restoreEmptyBackBtn').click();
    await shows('#welcomeDialog');
    expect(openDialogs()).toEqual(['#welcomeDialog']);
    await vi.waitFor(() => expect(app.auth.signOuts).toBe(1), WAIT);
    expect(app.auth.signedIn).toBe(false);
    expect(app.rt.info).toMatchObject({ signedIn: false, email: null });
    await expectUntouched(app);
    expect(h.created).toEqual([]);

    const a = await deviceA();
    await lookUp();
    expect(app.auth.signIns).toBe(2);
    expect(counts()).toEqual(COUNTS_OF_A);
    $('#restoreConfirmBtn').click();
    await expectRestored(app, a);
  });
});

describe('connection lost', () => {
  it('during the preview: the error is on the welcome, and the retry gets to a full restore', async () => {
    const a = await deviceA();
    const app = await h.bootApp({ platform: 'desktop' });
    dropAfter(2); // part of the way
    $('#welcomeOtherDeviceBtn').click();
    await shows('#welcomeError');
    expect(h.server.offline).toBe(true);
    expect($('#welcomeError').textContent).toContain('You\'re offline');
    expect(openDialogs()).toEqual(['#welcomeDialog']);
    await expectUntouched(app);

    h.server.offline = false;
    await lookUp();
    expect(counts()).toEqual(COUNTS_OF_A);
    $('#restoreConfirmBtn').click();
    await expectRestored(app, a);
  });

  /** A restore whose download breaks off part of the way. */
  async function brokenRestore(platform) {
    const a = await deviceA();
    const app = await h.bootApp({ platform });
    await lookUp();
    dropAfter(2);
    $('#restoreConfirmBtn').click();
    await shows('#restoreError');
    expect(h.server.offline).toBe(true);
    expect(openDialogs()).toEqual(['#restoreDialog']);
    expect($('#restoreError').textContent).toContain('You\'re offline, so your data is not on this device yet.');
    expect($('#restoreConfirmText').textContent).toBe('Try again');
    expect(await syncedState(app)).toEqual(EMPTY); // no half-restored data
    expect((await app.rt.engine.debugState()).replacePending).toBe(true); // a Replace, still to be finished
    expect(await docOf(app.store, DOC)).toBeUndefined();
    expect($('#toast').hidden).toBe(true);
    await a.store.doc('clients/c4').set({ name: 'Meanwhile' });
    await a.engine.syncNow();
    h.server.offline = false;
    return { a, app };
  }

  it('during the restore: Try again completes it', async () => {
    const { a, app } = await brokenRestore('desktop');
    $('#restoreConfirmBtn').click();
    await expectRestored(app, a);
    expectSuccessToast();
    await expectBothWays(app, a);
  });

  it.each(['desktop', 'web'])("during the restore (%s): the engine's own retry on `online` completes it without a click", async (platform) => {
    const { a, app } = await brokenRestore(platform);
    window.dispatchEvent(new Event('online'));
    await expectRestored(app, a);
    expectSuccessToast();
    await expectBothWays(app, a);
  });
});

describe('relaunch', () => {
  it.each(['desktop', 'web'])('%s, after a restore: no welcome, sync resumes and brings what A changed meanwhile', async (platform) => {
    const a = await deviceA();
    let app = await h.bootApp({ platform });
    await lookUp();
    $('#restoreConfirmBtn').click();
    await expectRestored(app, a);
    await h.closeApp();
    await a.store.doc('clients/c4').set({ name: 'While closed' });
    await a.store.doc('invoices/i1').delete();
    await a.engine.syncNow();

    app = await h.bootApp({ platform, factory: app.factory, auth: platform === 'desktop' ? app.auth : undefined });
    expect(openDialogs()).toEqual([]);
    expect(app.control.isSyncEnabled()).toBe(true);
    if (platform === 'web') await h.signInAndSync(app); // the token was in memory only
    await expectRestored(app, a);
    await vi.waitFor(() => expect(clientNames()).toContain('While closed'), WAIT);
    expect(await docOf(app.store, 'invoices/i1')).toBeUndefined();
    expect(app.auth.signIns).toBe(1); // desktop: only the first one; web: only the one above
  });

  it('with the Restore screen open but not confirmed: the welcome again, and nothing was restored', async () => {
    const a = await deviceA();
    let app = await h.bootApp({ platform: 'desktop' });
    await lookUp();
    app = await h.bootApp({ platform: 'desktop', factory: app.factory, auth: app.auth });
    expect(openDialogs()).toEqual(['#welcomeDialog']);
    await h.settle(app);
    await expectUntouched(app);
    await lookUp();
    $('#restoreConfirmBtn').click();
    await expectRestored(app, a);
  });
});
