// Phase 8 features 1-5 together: the guided tour between the welcome, the
// restore, the first sync and a relaunch. The real app, sync runtime and engine
// over a fake Google Drive (tests/helpers/onboardingApp.js). Device A is
// headless, device B is the app. The tour itself (copy, buttons, positions,
// focus) is in tests/unit/onboarding8-tour.test.js.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { useOnboardingApp, WAIT, $, badge, visible, docOf, namesOf } from '../helpers/onboardingApp.js';
import { syncedState } from '../helpers/syncSim.js';

const h = useOnboardingApp();
const DOC = 'local/onboarding';
const DIALOGS = ['#welcomeDialog', '#restoreDialog', '#restoreEmptyDialog', '#syncFirstModal', '#confirmModal', '#tourDialog'];
const MENTION = /onboarding|welcomeSeen|tourStep|tourDone|checklistDismissed/;
const DONE = { welcomeSeen: true, tourStep: null, tourDone: true };

const openDialogs = () => DIALOGS.filter(visible);
const tourOpen = () => visible('#tourDialog');
const step = () => (tourOpen() ? Number($('#tourStepText').textContent.match(/^Step (\d) of 5$/)[1]) : null);
const view = () => $('.view.active').id.replace('view-', '');
const next = (n) => { for (let i = 0; i < n; i++) $('#tourNextBtn').click(); };
const goTo = (name) => $(`.nav-item[data-view="${name}"]`).click();
const clientNames = () => Array.from(document.querySelectorAll('#clientList .client-name'), (el) => el.textContent).sort();
const waitClients = (names) => vi.waitFor(() => expect(clientNames()).toEqual(names), WAIT);
const shows = (sel) => vi.waitFor(() => expect(visible(sel)).toBe(true), WAIT);
const waitBadge = (state) => vi.waitFor(() => expect(badge().state).toBe(state), WAIT);
const stored = (app, want) => vi.waitFor(async () => expect(await docOf(app.store, DOC)).toMatchObject(want), WAIT);
const writes = () => h.server.calls.filter((c) => c.method !== 'GET');
const expectToast = (text) => vi.waitFor(() => {
  expect($('#toast').hidden).toBe(false);
  expect($('#toast').textContent).toBe(text);
}, WAIT);
const SUCCESS = 'Sync is on. This device is up to date with Google Drive.';

let current = null;
async function boot(opts) {
  current = await h.bootApp(opts);
  return current;
}
/** The same device, started again. The web sign-in is in memory only. */
const relaunch = (app, platform, before) =>
  boot({ platform, factory: app.factory, auth: platform === 'desktop' ? app.auth : undefined, before });

// A tour left open keeps its window listeners, which would act in the next test.
// No assertion here: a failing hook would skip the harness teardown and break the tests after it.
afterEach(async () => {
  const app = current;
  current = null;
  if (!app || !tourOpen()) return;
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  if (!tourOpen()) await stored(app, DONE).catch(() => {});
});

/** Device A, syncing, with a client, an entry and settings on Drive. */
async function deviceA() {
  const a = await h.headless('Office desktop');
  await a.store.doc('settings/main').set({ rate: 95, currency: '€', businessName: 'A Studio', nextInvoiceNumber: 3 });
  await a.store.doc('clients/a1').set({ name: 'Acme' });
  await a.store.doc('entries/e1').set({ clientId: 'a1', clientName: 'Acme', date: '2026-10-01', seconds: 3600, description: 'Work' });
  expect((await a.engine.syncNow()).state).toBe('idle');
  return a;
}
async function changeOnA(a, id, name) {
  await a.store.doc('clients/' + id).set({ name });
  await a.engine.syncNow();
}

async function deviceOnly(platform) {
  const app = await boot({ platform });
  expect(openDialogs()).toEqual(['#welcomeDialog']);
  $('#welcomeDeviceOnlyBtn').click();
  await shows('#tourDialog');
  expect(openDialogs()).toEqual(['#tourDialog']);
  expect(step()).toBe(1);
  return app;
}

/** Welcome -> "Sign in with Google and sync" -> tour at step 1. */
async function signInOnWelcome(platform) {
  const app = await boot({ platform });
  $('#welcomeSignInBtn').click();
  await shows('#tourDialog');
  await h.settle(app);
  await waitBadge('synced');
  return app;
}

async function expectSame(app, a) {
  await h.settle(app);
  expect(await syncedState(app)).toEqual(await syncedState(a));
}

/** The tour is over for good on this device. */
async function expectEnded(app) {
  await stored(app, DONE);
  expect(openDialogs()).toEqual([]);
}

function expectNotOnDrive() {
  for (const f of h.created) expect(f.name + JSON.stringify(f.json)).not.toMatch(MENTION);
  for (const f of h.drive.files.values()) expect(f.name + f.body).not.toMatch(MENTION);
  for (const c of h.server.calls) expect(c.url + (c.body || '')).not.toMatch(MENTION);
}

describe('first launch, this device only', () => {
  it.each(['desktop', 'web'])('%s: the whole tour, then a usable app without Drive; a relaunch shows neither welcome nor tour', async (platform) => {
    let app = await deviceOnly(platform);
    next(4);
    expect(step()).toBe(5);
    $('#tourFinishBtn').click();
    await expectEnded(app);
    expect($('.app').hasAttribute('inert')).toBe(false);

    goTo('clients');
    const id = await h.addClient(app, 'Local');
    expect(clientNames()).toEqual(['Local']);
    goTo('track');
    await h.addEntry(app, id, '2026-10-15', 2);
    expect($('#entriesBody').textContent).toContain('Local');
    goTo('settings');
    await h.saveSettings(app, { rate: 80, biz: 'B Studio' });
    expect(view()).toBe('settings');

    app = await relaunch(app, platform);
    expect(openDialogs()).toEqual([]);
    expect(clientNames()).toEqual(['Local']);
    expect(app.state.entries).toHaveLength(1);
    expect(app.state.settings).toMatchObject({ rate: 80, businessName: 'B Studio' });
    expect(badge().state).toBe('device');
    expect(app.auth.signIns).toBe(0);
    expect(h.server.calls).toEqual([]);
    await expectEnded(app);
  });
});

describe('after the first sync', () => {
  it.each(['desktop', 'web'])('%s, sign in and sync: the tour waits for the welcome to close, and sync keeps running behind it', async (platform) => {
    const a = await deviceA();
    const app = await boot({ platform });
    const release = h.holdDrive();
    $('#welcomeSignInBtn').click();
    await vi.waitFor(() => expect(h.held).toBeGreaterThan(0), WAIT);
    expect(openDialogs()).toEqual(['#welcomeDialog']); // the first sync is still running
    expect(await docOf(app.store, DOC)).toBeUndefined();
    release();
    await shows('#tourDialog');
    expect(openDialogs()).toEqual(['#tourDialog']);
    expect(step()).toBe(1);
    await expectSame(app, a);

    next(1);
    await changeOnA(a, 'a2', 'During the tour');
    window.dispatchEvent(new Event('online')); // the engine syncs by itself
    await waitClients(['Acme', 'During the tour']);
    await h.settle(app);
    expect(step()).toBe(2);
    expect(view()).toBe('clients');
    expect(document.activeElement).toBe($('#tourTitle'));

    next(3);
    expect(step()).toBe(5);
    expect(badge().state).toBe('synced');
    expect(visible('#tourSyncBtn')).toBe(false);
    $('#tourFinishBtn').click();
    await expectEnded(app);
    await expectSame(app, a);
  });

  it('restore from another device: the tour starts with the success toast above it, on the data of A', async () => {
    const a = await deviceA();
    const app = await boot({ platform: 'desktop' });
    $('#welcomeOtherDeviceBtn').click();
    await shows('#restoreDialog');
    expect(openDialogs()).toEqual(['#restoreDialog']);
    $('#restoreConfirmBtn').click();
    await shows('#tourDialog');
    expect(openDialogs()).toEqual(['#tourDialog']);
    expect(step()).toBe(1);
    await expectToast(SUCCESS);
    const css = readFileSync('src/style.css', 'utf8');
    const layer = (cls) => Number(css.match(new RegExp(`^\\.${cls}\\{[^}]*z-index:(\\d+)`, 'm'))[1]);
    expect(layer('toast')).toBeGreaterThan(layer('tour'));

    await expectSame(app, a);
    await waitClients(['Acme']);
    expect($('#setBizName').value).toBe('A Studio'); // what step 1 points at
    next(4);
    expect(visible('#tourSyncBtn')).toBe(false);
  });

  it("the Merge / Replace dialog in the welcome's place, cancelled: the tour starts only then, and can still turn sync on", async () => {
    const a = await deviceA();
    const app = await boot({ platform: 'desktop' });
    const letIn = app.auth.holdSignIn();
    $('#welcomeSignInBtn').click();
    await app.store.doc('clients/b1').set({ name: 'Local' }); // meanwhile, e.g. from another tab
    letIn();
    await shows('#syncFirstModal');
    expect(openDialogs()).toEqual(['#syncFirstModal']);
    expect(await docOf(app.store, DOC)).toBeUndefined(); // so no tour is on its way either

    $('#syncFirstCancelBtn').click();
    await shows('#tourDialog');
    expect(openDialogs()).toEqual(['#tourDialog']);
    expect(step()).toBe(1);
    expect(document.activeElement).toBe($('#tourTitle'));
    expect(app.control.isSyncEnabled()).toBe(false);
    expect(writes()).toEqual([]);

    next(4);
    $('#tourSyncBtn').click(); // signed in already: straight to the question
    await shows('#syncFirstModal');
    $('#syncMergeBtn').click();
    await waitClients(['Acme', 'Local']);
    await h.syncAll(app, a);
    await expectSame(app, a);
    expect(app.auth.signIns).toBe(1);
  });
});

describe('interrupted at step 3', () => {
  async function interrupted(platform) {
    const a = await deviceA();
    const app = await signInOnWelcome(platform);
    next(2);
    await stored(app, { tourStep: 3, tourDone: false });
    await h.closeApp();
    await changeOnA(a, 'a2', 'While closed');
    const again = await relaunch(app, platform);
    expect(openDialogs()).toEqual(['#tourDialog']);
    expect(step()).toBe(3);
    expect(view()).toBe('track');
    expect(again.control.isSyncEnabled()).toBe(true);
    return { a, app: again };
  }

  it('desktop: resumes there, with sync resumed behind it', async () => {
    const { a, app } = await interrupted('desktop');
    await waitClients(['Acme', 'While closed']);
    await expectSame(app, a);
    await waitBadge('synced');
    expect(step()).toBe(3);
    next(2);
    expect(visible('#tourSyncBtn')).toBe(false);
    $('#tourFinishBtn').click();
    await expectEnded(app);
    expect(app.auth.signIns).toBe(1);
  });

  it('web: resumes there signed out; sync is still on, so step 5 does not offer it, and the card resumes it', async () => {
    const { a, app } = await interrupted('web');
    expect(app.rt.isRunning()).toBe(false);
    expect(badge().state).toBe('offline');
    next(2);
    expect(step()).toBe(5);
    expect(visible('#tourSyncBtn')).toBe(false);
    $('#tourFinishBtn').click();
    await expectEnded(app);
    expect(app.auth.signIns).toBe(0); // no popup without a click
    await h.signInAndSync(app);
    await waitClients(['Acme', 'While closed']);
    await expectSame(app, a);
    expect(openDialogs()).toEqual([]);
  });
});

describe('Turn on sync on the last step, after this device only', () => {
  it.each(['desktop', 'web'])("%s, nothing on the device: connects without a question and brings A's data", async (platform) => {
    const a = await deviceA();
    const app = await deviceOnly(platform);
    next(4);
    expect(h.server.calls).toEqual([]);
    $('#tourSyncBtn').click();
    await expectToast(SUCCESS);
    await waitClients(['Acme']);
    await expectSame(app, a);
    await waitBadge('synced');
    expect(view()).toBe('settings');
    expect(app.auth.signIns).toBe(1);
    await expectEnded(app);
  });

  /** Device B at step 5 with a client of its own, asked Merge or Replace. */
  async function asked() {
    const a = await deviceA();
    let app = await deviceOnly('desktop');
    next(4);
    await stored(app, { tourStep: 5 });
    app = await relaunch(app, 'desktop', (s) => s.doc('clients/b1').set({ name: 'Local' }));
    expect(step()).toBe(5);
    $('#tourSyncBtn').click();
    await shows('#syncFirstModal');
    expect(openDialogs()).toEqual(['#syncFirstModal']);
    expect(document.activeElement).toBe($('#syncMergeBtn'));
    await stored(app, DONE);
    expect(app.control.isSyncEnabled()).toBe(false);
    expect(writes()).toEqual([]);
    return { a, app };
  }

  it('with a client here: Merge puts both clients on both devices', async () => {
    const { a, app } = await asked();
    $('#syncMergeBtn').click();
    await waitClients(['Acme', 'Local']);
    await h.syncAll(app, a);
    expect(await namesOf(a.store, 'clients')).toEqual(['Acme', 'Local']);
    await expectSame(app, a);
    await expectEnded(app);
  });

  it('with a client here: Cancel leaves sync off and both devices as they were', async () => {
    const { a, app } = await asked();
    $('#syncFirstCancelBtn').click();
    await expectToast('Sync is not on yet. Use "Turn on sync" in Settings when you\'re ready.');
    await h.settle(app);
    expect(app.control.isSyncEnabled()).toBe(false);
    expect(badge().state).toBe('device');
    expect(writes()).toEqual([]);
    expect(await namesOf(app.store, 'clients')).toEqual(['Local']);
    await a.engine.syncNow();
    expect(await namesOf(a.store, 'clients')).toEqual(['Acme']);
    expect(view()).toBe('settings');
    expect(visible('#syncTurnOnBtn')).toBe(true);
    await expectEnded(app);
  });

  it('sign-in refused: a toast, sync off, the tour stays ended, and the card can retry', async () => {
    const a = await deviceA();
    const app = await deviceOnly('desktop');
    next(4);
    const signIn = vi.spyOn(app.auth, 'signIn').mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'access_denied' }));
    $('#tourSyncBtn').click();
    await expectToast('Google sign-in was cancelled.');
    expect(signIn).toHaveBeenCalledTimes(1);
    await expectEnded(app);
    expect(view()).toBe('settings');
    expect(app.control.isSyncEnabled()).toBe(false);
    expect(badge().state).toBe('device');
    expect(h.server.calls).toEqual([]);

    expect(visible('#syncSignInBtn')).toBe(true);
    await h.signInAndSync(app);
    await waitClients(['Acme']);
    await expectSame(app, a);
    await expectEnded(app);
  });
});

describe('existing user', () => {
  it('no tour by itself; Replay tour while syncing ends back in Settings and sends nothing to Drive', async () => {
    const a = await deviceA();
    const app = await boot({ platform: 'desktop', before: (s) => s.doc('clients/b1').set({ name: 'Local' }) });
    await stored(app, { welcomeSeen: true, tourStep: null, tourDone: false });
    expect(openDialogs()).toEqual([]);
    goTo('settings');
    $('#syncSignInBtn').click();
    await shows('#syncFirstModal');
    $('#syncMergeBtn').click();
    await waitClients(['Acme', 'Local']);
    await h.syncAll(app, a);
    await waitBadge('synced');
    expect(openDialogs()).toEqual([]);

    const requests = h.server.calls.length;
    const batches = h.drive.list('ops-').length;
    $('#replayTourBtn').click();
    await shows('#tourDialog');
    expect(step()).toBe(1);
    next(4);
    expect(visible('#tourSyncBtn')).toBe(false);
    $('#tourFinishBtn').click();
    await expectEnded(app);
    expect(view()).toBe('settings');
    await h.settle(app);
    expect(app.control.outboxSize()).toBe(0);
    expect(h.server.calls.length).toBe(requests);
    await app.rt.syncNow(); // nothing was waiting for the next sync either
    expect(h.drive.list('ops-').length).toBe(batches);
    expectNotOnDrive();
    await expectSame(app, a);
  });
});

describe('two devices', () => {
  it('each has its own tour: the step goes into no op batch or snapshot, and the other device neither gets nor changes it', async () => {
    const a = await deviceA();
    const first = await signInOnWelcome('desktop');
    next(2);
    await stored(first, { tourStep: 3 });
    await first.store.doc('clients/b1').set({ name: 'From the first' });
    await h.syncAll(first, a);
    await first.rt.engine.compactNow();
    await h.syncAll(first, a);
    const holdsClient = (prefix) => h.created.some((f) => f.name.startsWith(prefix) && JSON.stringify(f.json).includes('From the first'));
    expect(holdsClient('ops-')).toBe(true);
    expect(holdsClient('snapshot-')).toBe(true);
    expect(await docOf(a.store, DOC)).toBeUndefined();

    const second = await signInOnWelcome('desktop'); // a new device on the same Drive
    expect(step()).toBe(1); // not 3
    await waitClients(['Acme', 'From the first']);
    next(4);
    $('#tourFinishBtn').click();
    await expectEnded(second);
    await second.store.doc('clients/c1').set({ name: 'From the second' });
    await h.syncAll(second, a);
    await second.rt.engine.compactNow();

    const again = await relaunch(first, 'desktop');
    await waitClients(['Acme', 'From the first', 'From the second']);
    expect(step()).toBe(3); // not ended by the second device
    await stored(again, { tourStep: 3, tourDone: false });
    await h.syncAll(again, a);
    await expectSame(again, a);
    expect(await docOf(a.store, DOC)).toBeUndefined();
    expectNotOnDrive();
  });
});
