// Phase 8 features 1-6 together: the getting-started checklist from the first
// launch to a finished setup, on one and on two devices. The real app, sync
// runtime and engine over a fake Google Drive (tests/helpers/onboardingApp.js).
// The other device is headless. The checklist itself (copy, focus, Start
// targets, failed writes) is in tests/unit/onboarding8-checklist.test.js.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { useOnboardingApp, WAIT, $, badge, visible, docOf, namesOf } from '../helpers/onboardingApp.js';
import { syncedState } from '../helpers/syncSim.js';

const h = useOnboardingApp();
const DOC = 'local/onboarding';
const IDS = ['business', 'client', 'hours', 'invoice', 'sync'];
const LOCAL = IDS.slice(0, 4);
const DIALOGS = ['#welcomeDialog', '#restoreDialog', '#restoreEmptyDialog', '#syncFirstModal', '#confirmModal', '#tourDialog'];
const MENTION = /onboarding|welcomeSeen|tourStep|tourDone|checklistDismissed|completedAt/;
const SYNC_ON = 'Sync is on. This device is up to date with Google Drive.';

const openDialogs = () => DIALOGS.filter(visible);
const view = () => $('.view.active').id.replace('view-', '');
const goTo = (name) => $(`.nav-item[data-view="${name}"]`).click();
const row = (id) => $(`#checklist [data-item="${id}"]`);
const shown = () => visible('#checklist');
const banner = () => visible('#checklistSync');
/** What the user sees of the list: null when it is not there. */
const list = () => (shown() ? {
  count: $('#checklistCount').textContent,
  done: IDS.filter((id) => row(id).classList.contains('done')),
  start: IDS.filter((id) => !row(id).querySelector('.checklist-start').hidden),
  banner: banner()
} : null);
/** The list with these items ticked; the Start button is on the first one that is not. */
const withDone = (...done) => ({
  count: `${done.length} of 5 done`, done, start: IDS.filter((id) => !done.includes(id)).slice(0, 1), banner: !done.includes('sync')
});
const becomes = (fn, want) => vi.waitFor(() => expect(fn()).toEqual(want), WAIT);
const shows = (sel) => becomes(() => visible(sel), true);
const stored = (app, want) => vi.waitFor(async () => expect(await docOf(app.store, DOC)).toMatchObject(want), WAIT);
const writes = () => h.server.calls.filter((c) => c.method !== 'GET');
const expectToast = (text) => becomes(() => [visible('#toast'), $('#toast').textContent], [true, text]);
const pressStart = (id) => {
  expect(list().start).toEqual([id]);
  row(id).querySelector('.checklist-start').click();
};
const pressEsc = () => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

let current = null;
async function boot(opts) {
  current = await h.bootApp(opts);
  return current;
}
/** The same device, started again. The web sign-in is in memory only. */
const relaunch = (app, platform) => boot({ platform, factory: app.factory, auth: platform === 'desktop' ? app.auth : undefined });

// A tour left open keeps its window listeners, which would act in the next test.
// No assertion here: a failing hook would skip the harness teardown.
afterEach(async () => {
  const app = current;
  current = null;
  if (!app || !visible('#tourDialog')) return;
  pressEsc();
  if (!visible('#tourDialog')) await stored(app, { tourDone: true }).catch(() => {});
});

/** Waits for the tour that follows the welcome, and skips it. */
async function skipTour(app) {
  await shows('#tourDialog');
  pressEsc();
  await stored(app, { welcomeSeen: true, tourStep: null, tourDone: true });
  expect(openDialogs()).toEqual([]);
  expect(view()).toBe('track');
}

/** Waits for writes to local/onboarding that are already queued, and returns what is stored. */
async function afterQueuedWrites(app) {
  await (await import('../../src/ui/onboarding.js')).updateOnboarding({});
  return docOf(app.store, DOC);
}

const seen = (s) => s.doc(DOC).set({ welcomeSeen: true, tourStep: null, tourDone: true });
const DATA = {
  business: (s) => s.doc('settings/main').set({ rate: 95, currency: '$', businessName: 'A Studio', nextInvoiceNumber: 2 }),
  client: (s) => s.doc('clients/a1').set({ name: 'Acme', archived: false }),
  hours: (s) => s.doc('entries/e1').set({ clientId: 'a1', clientName: 'Acme', date: '2026-09-01', seconds: 3600, description: 'Work' }),
  invoice: (s) => s.doc('invoices/i1').set({ number: 1, clientId: 'a1', clientName: 'Acme', month: '2026-09', totalHours: 1, totalAmount: 95, grandTotal: 95, currency: '$', generatedAt: '2026-10-01T10:00:00.000Z' })
};
const put = async (store, ids) => { for (const id of ids) await DATA[id](store); };

/** Another device, syncing, with these items on Drive. */
async function deviceA(ids = LOCAL) {
  const a = await h.headless('Office desktop');
  await put(a.store, ids);
  expect((await a.engine.syncNow()).state).toBe('idle');
  return a;
}
async function expectSame(app, other) {
  await h.settle(app);
  expect(await syncedState(app)).toEqual(await syncedState(other));
}
/** Answers Merge and waits for the end of the first sync. */
async function merge(app) {
  await shows('#syncFirstModal');
  $('#syncMergeBtn').click();
  await expectToast(SYNC_ON);
  await h.settle(app);
}
/** Watches the list from now on. The returned function tells whether it was ever there, even for a moment. */
function watchForList() {
  let seenIt = shown();
  const check = (records) => { if (shown() || records.some((r) => r.oldValue === null)) seenIt = true; }; // null: it was not hidden
  const observer = new MutationObserver(check);
  observer.observe($('#checklist'), { attributes: true, attributeFilter: ['hidden'], attributeOldValue: true });
  return () => { check(observer.takeRecords()); return seenIt; };
}
function expectNotOnDrive() {
  for (const f of h.created) expect(f.name + JSON.stringify(f.json)).not.toMatch(MENTION);
  for (const f of h.drive.files.values()) expect(f.name + f.body).not.toMatch(MENTION);
  for (const c of h.server.calls) expect(c.url + (c.body || '')).not.toMatch(MENTION);
}

describe('from the first launch to a finished setup', () => {
  it.each(['desktop', 'web'])('%s: device only, tour, then every Start button through the real forms; gone for good at 5 of 5', async (platform) => {
    let app = await boot({ platform });
    expect(openDialogs()).toEqual(['#welcomeDialog']);
    expect(shown()).toBe(false);
    $('#welcomeDeviceOnlyBtn').click();
    await shows('#tourDialog');
    for (let i = 0; i < 4; i++) $('#tourNextBtn').click();
    $('#tourFinishBtn').click();
    await stored(app, { tourStep: null, tourDone: true, checklistDismissed: false, completedAt: null });
    expect(openDialogs()).toEqual([]);
    expect(view()).toBe('track');
    expect(list()).toEqual(withDone());

    pressStart('business');
    expect(document.activeElement).toBe($('#setBizName'));
    await h.saveSettings(app, { rate: 80, biz: 'B Studio' });
    goTo('track');
    await becomes(list, withDone('business'));

    pressStart('client');
    expect(document.activeElement).toBe($('#clientName'));
    const clientId = await h.addClient(app, 'Acme');
    goTo('track');
    await becomes(list, withDone('business', 'client'));

    pressStart('hours');
    expect(view()).toBe('track');
    await h.addEntry(app, clientId, '2026-10-15', 2);
    await becomes(list, withDone('business', 'client', 'hours'));

    pressStart('invoice');
    expect(document.activeElement).toBe($('#invClient'));
    $('#invClient').value = clientId;
    $('#invMonth').value = '2026-10';
    $('#invPreviewBtn').click();
    await vi.waitFor(() => expect($('#invPreviewBody').querySelectorAll('tr')).toHaveLength(1), WAIT);
    expect($('#invTotalsFoot').textContent).toContain('$160.00');
    goTo('track');
    expect(list()).toEqual(withDone('business', 'client', 'hours')); // a preview is not an invoice
    goTo('invoices');
    $('#invGenerateBtn').click();
    await vi.waitFor(() => expect(app.state.invoices).toHaveLength(1), WAIT);
    expect(app.state.invoices[0]).toMatchObject({ number: 1, clientId, month: '2026-10', totalHours: 2, grandTotal: 160 });
    expect(app.state.downloads.save).toHaveBeenCalledTimes(1);
    const saved = app.state.downloads.save.mock.calls[0][0];
    expect(saved.filename).toMatch(/Acme.*\.pdf$/);
    expect(saved.data.size).toBeGreaterThan(0);
    await becomes(() => $('#invGenerateBtn').textContent, 'Generate PDF Invoice');
    await becomes(() => visible('#invPreviewWrap'), false);
    goTo('track');
    await becomes(list, withDone(...LOCAL));
    expect(h.server.calls).toEqual([]);
    expect(app.auth.signIns).toBe(0);

    pressStart('sync');
    expect(view()).toBe('settings');
    await merge(app);
    goTo('track');
    await becomes(shown, false);
    expect(banner()).toBe(false);
    await stored(app, { completedAt: expect.any(String), checklistDismissed: false });
    const { completedAt } = await docOf(app.store, DOC);
    expect(app.auth.signIns).toBe(1);
    await expectSame(app, await h.headless('Later device')); // the work did reach Drive

    app = await relaunch(app, platform);
    expect(openDialogs()).toEqual([]);
    expect(shown()).toBe(false);
    goTo('clients');
    $(`#clientList [data-delete="${clientId}"]`).click();
    await shows('#confirmModal');
    $('#confirmOkBtn').click();
    await vi.waitFor(() => expect(app.state.clients).toEqual([]), WAIT);
    goTo('track');
    expect(shown()).toBe(false);
    app = await relaunch(app, platform);
    expect(app.state.clients).toEqual([]);
    expect(shown()).toBe(false);
    expect((await afterQueuedWrites(app)).completedAt).toBe(completedAt);
  });
});

describe('restore from another device', () => {
  async function restore() {
    const app = await boot({ platform: 'desktop' });
    const everShown = watchForList();
    $('#welcomeOtherDeviceBtn').click();
    await shows('#restoreDialog');
    $('#restoreConfirmBtn').click();
    await skipTour(app);
    await h.settle(app);
    return { app, everShown };
  }

  it('that has everything: the list never appears, and that is remembered', async () => {
    const a = await deviceA();
    const { app, everShown } = await restore();
    await stored(app, { completedAt: expect.any(String) });
    await expectSame(app, a);
    expect(everShown()).toBe(false);
    expect(shown()).toBe(false);

    await a.store.doc('invoices/i1').delete();
    await h.syncAll(app, a);
    await becomes(() => app.state.invoices, []);
    expect(shown()).toBe(false);
  });

  it("without invoices: only that item is left, and A's first invoice finishes the list live", async () => {
    const a = await deviceA(['business', 'client', 'hours']);
    const { app } = await restore();
    await becomes(list, withDone('business', 'client', 'hours', 'sync'));
    expect((await afterQueuedWrites(app)).completedAt).toBeNull();

    await DATA.invoice(a.store);
    await a.engine.syncNow();
    window.dispatchEvent(new Event('online')); // the engine syncs by itself
    await becomes(shown, false);
    await becomes(() => row('invoice').classList.contains('done'), true);
    await stored(app, { completedAt: expect.any(String) });
    await expectSame(app, a);
  });
});

describe('signed in from the welcome, nothing on Drive', () => {
  async function signedIn(platform) {
    const app = await boot({ platform });
    $('#welcomeSignInBtn').click();
    await skipTour(app);
    await h.settle(app);
    expect(list()).toEqual(withDone('sync')); // no banner, next is the first item
    return app;
  }

  it('sign out brings the banner back and unticks sync; the banner turns it on again', async () => {
    const app = await signedIn('desktop');
    await h.signOut(app);
    await becomes(list, withDone());
    goTo('track');
    $('#checklistSyncBtn').click(); // still nothing on this device: no question
    await expectToast(SYNC_ON);
    await becomes(list, withDone('sync'));
    expect(app.auth.signIns).toBe(2);
    expect(openDialogs()).toEqual([]);
  });

  it('web, reloaded: sync is on though signed out, so it still counts, also after signing in again', async () => {
    const app = await relaunch(await signedIn('web'), 'web');
    expect(openDialogs()).toEqual([]);
    expect(app.rt.info.signedIn).toBe(false);
    expect(badge().state).toBe('offline');
    expect(list()).toEqual(withDone('sync'));
    await h.signInAndSync(app);
    expect(list()).toEqual(withDone('sync'));
  });
});

describe('Turn on sync from the banner', () => {
  it.each(['desktop', 'web'])('%s, a client here and data on Drive: Cancel changes nothing, Merge ticks what both devices have', async (platform) => {
    const a = await deviceA(['business', 'client', 'hours']);
    const app = await boot({ platform, before: async (s) => { await seen(s); await s.doc('clients/b1').set({ name: 'Local' }); } });
    expect(list()).toEqual(withDone('client'));
    $('#checklistSyncBtn').click();
    await shows('#syncFirstModal');
    $('#syncFirstCancelBtn').click();
    await expectToast('Sync is not on yet. Use "Turn on sync" in Settings when you\'re ready.');
    await h.settle(app);
    goTo('track');
    expect(list()).toEqual(withDone('client'));
    expect(app.control.isSyncEnabled()).toBe(false);
    expect(writes()).toEqual([]);

    $('#checklistSyncBtn').click(); // signed in already: straight to the question
    await merge(app);
    await becomes(list, withDone('business', 'client', 'hours', 'sync'));
    await h.syncAll(app, a);
    expect(await namesOf(a.store, 'clients')).toEqual(['Acme', 'Local']);
    await expectSame(app, a);
    expect(app.auth.signIns).toBe(1);
  });

  it('access denied: a toast, the banner stays, and pressing it again works', async () => {
    const a = await deviceA(['client']);
    const app = await boot({ platform: 'desktop', before: seen });
    vi.spyOn(app.auth, 'signIn').mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'access_denied' }));
    $('#checklistSyncBtn').click();
    await expectToast('Google sign-in was cancelled.');
    goTo('track');
    expect(list()).toEqual(withDone());
    expect(h.server.calls).toEqual([]);

    $('#checklistSyncBtn').click();
    await expectToast(SYNC_ON);
    await becomes(list, withDone('client', 'sync'));
    await expectSame(app, a);
  });

  it('a first sync that fails half-way is not a finished setup; the retry is', async () => {
    const app = await boot({ platform: 'desktop', before: async (s) => { await seen(s); await put(s, LOCAL); } });
    let duringConnect;
    vi.spyOn(app.rt.engine, 'connect').mockImplementationOnce(async () => {
      await app.control.enableSync();
      await app.store.doc('clients/b1').set({ name: 'Meanwhile' }); // the list is recomputed: all five true for now
      duringConnect = { phase: app.rt.info.phase, ticked: row('sync').classList.contains('done') };
      await app.control.disableSync();
      throw new Error('disk full');
    });
    $('#checklistSyncBtn').click();
    await shows('#syncFirstModal');
    $('#syncMergeBtn').click();
    await expectToast('Could not start sync: disk full');
    expect(duringConnect).toEqual({ phase: 'connecting', ticked: true });
    goTo('track');
    await becomes(list, withDone(...LOCAL));
    expect((await afterQueuedWrites(app)).completedAt).toBeNull();

    $('#checklistSyncBtn').click();
    await merge(app);
    await becomes(shown, false);
    await stored(app, { completedAt: expect.any(String) });
  });
});

describe('existing user after the upgrade', () => {
  it('with all their data and sync off: only the sync item, without welcome or tour', async () => {
    const app = await boot({ platform: 'desktop', before: (s) => put(s, LOCAL) });
    await stored(app, { welcomeSeen: true, tourStep: null, completedAt: null });
    expect(openDialogs()).toEqual([]);
    expect(list()).toEqual(withDone(...LOCAL));
    pressStart('sync');
    await merge(app);
    await becomes(shown, false);
    await stored(app, { completedAt: expect.any(String) });
    expect(openDialogs()).toEqual([]);
  });

  it('with sync on as well: never shown, also when another device deletes something later', async () => {
    const a = await deviceA();
    const auth = h.mainAuth({ signedIn: true });
    const app = await boot({ platform: 'desktop', auth, before: async (s, control) => { await put(s, LOCAL); await control.enableSync(); } });
    expect(openDialogs()).toEqual([]);
    expect(shown()).toBe(false);
    const everShown = watchForList();
    await stored(app, { welcomeSeen: true, completedAt: expect.any(String) });
    await h.syncAll(app, a);
    await a.store.doc('clients/a1').delete();
    await h.syncAll(app, a);
    await vi.waitFor(() => expect(app.state.clients).toEqual([]), WAIT);
    expect(everShown()).toBe(false);
    await relaunch(app, 'desktop');
    expect(shown()).toBe(false);
  });
});

describe('dismissed on one device', () => {
  it('stays dismissed there, also after Replay tour; another device has its own list, and Drive knows nothing of it', async () => {
    const a = await deviceA(['client']);
    const first = await boot({ platform: 'desktop', before: seen });
    $('#checklistSyncBtn').click();
    await expectToast(SYNC_ON);
    await becomes(list, withDone('client', 'sync'));
    goTo('track');
    $('#checklistDismissBtn').click();
    expect(shown()).toBe(false);
    await stored(first, { checklistDismissed: true });
    await first.store.doc('clients/b1').set({ name: 'From the first' });
    await h.syncAll(first, a);
    await first.rt.engine.compactNow();
    const holdsClient = (prefix) => h.created.some((f) => f.name.startsWith(prefix) && JSON.stringify(f.json).includes('From the first'));
    expect([holdsClient('ops-'), holdsClient('snapshot-')]).toEqual([true, true]);

    const second = await boot({ platform: 'desktop' }); // a new device on the same Drive
    $('#welcomeSignInBtn').click();
    await skipTour(second);
    await becomes(list, withDone('client', 'sync'));
    expect((await docOf(second.store, DOC)).checklistDismissed).toBe(false);
    await DATA.business(second.store);
    await becomes(list, withDone('business', 'client', 'sync'));
    await h.syncAll(second, a);
    await second.rt.engine.compactNow();

    const again = await relaunch(first, 'desktop');
    expect(shown()).toBe(false);
    await h.syncAll(again, a);
    await expectSame(again, a);
    expect(again.state.settings.businessName).toBe('A Studio');
    goTo('settings');
    $('#replayTourBtn').click();
    await shows('#tourDialog');
    for (let i = 0; i < 4; i++) $('#tourNextBtn').click();
    $('#tourFinishBtn').click();
    await stored(again, { tourStep: null, tourDone: true, checklistDismissed: true });
    goTo('track');
    expect(shown()).toBe(false);
    expect(await docOf(a.store, DOC)).toBeUndefined();
    expectNotOnDrive();
  });
});

describe('a large batch from another device', () => {
  /** B syncs with an empty Drive; then A adds 63 records at once. */
  async function flood(prepare) {
    const a = await deviceA([]);
    const app = await boot({ platform: 'desktop', before: seen });
    await h.signInAndSync(app);
    expect(list()).toEqual(withDone('sync'));
    if (prepare) prepare();
    await put(a.store, ['business', 'client', 'hours']);
    for (let i = 0; i < 30; i++) {
      await a.store.doc('clients/m' + i).set({ name: 'Client ' + i });
      await a.store.doc('entries/m' + i).set({ clientId: 'm' + i, clientName: 'Client ' + i, date: '2026-10-01', seconds: 60 * i });
    }
    await a.engine.syncNow();
    const status = await app.rt.syncNow();
    expect(status).toMatchObject({ state: 'idle', lastError: null });
    expect(app.control.outboxSize()).toBe(0);
    await expectSame(app, a);
    expect(await namesOf(app.store, 'clients')).toHaveLength(31);
    expect(badge().state).toBe('synced');
    return app;
  }

  it('ticks its items, and the sync ends idle', async () => {
    const app = await flood();
    await becomes(list, withDone('business', 'client', 'hours', 'sync'));
    expect((await afterQueuedWrites(app)).completedAt).toBeNull();
  });

  it('is applied in full even when the list cannot be drawn', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await flood(() => row('client').remove());
    expect(log.mock.calls.some((c) => c[0] === 'The checklist could not be drawn')).toBe(true);
  });
});
