// Phase 8 (onboarding), app level: the real app, sync runtime and engine over a
// fake Google Drive (tests/helpers/onboardingApp.js). One describe per feature.
import { describe, it, expect, vi } from 'vitest';
import { useOnboardingApp, WAIT, $, badge, visible, docOf, namesOf } from '../helpers/onboardingApp.js';

const h = useOnboardingApp();
const SYNCED = /^Synced · (just now|\d+ s ago)$/;
const waitBadge = (state) => vi.waitFor(() => expect(badge().state).toBe(state), WAIT);

// the doc id and every field name that only this doc has
const MENTION = /onboarding|welcomeSeen|tourStep|tourDone|checklistDismissed/;

function expectNotOnDrive() {
  for (const f of h.created) expect(f.name + JSON.stringify(f.json)).not.toMatch(MENTION);
  for (const f of h.drive.files.values()) expect(f.name + f.body).not.toMatch(MENTION);
  for (const c of h.server.calls) expect(c.url + (c.body || '')).not.toMatch(MENTION);
}

describe('feature 1: local/onboarding stays on its device', () => {
  const ONBOARDING = { welcomeSeen: true, tourStep: 3, tourDone: false, checklistDismissed: true, completedAt: null };

  it('written with sync on: no op, snapshot or file mentions it, and device B never gets it', async () => {
    const b = await h.headless('B');
    const app = await h.bootApp({ platform: 'desktop' });
    await h.signInAndSync(app);

    const pending = app.control.outboxSize();
    await app.store.doc('local/onboarding').set(ONBOARDING);
    expect(app.control.outboxSize()).toBe(pending);
    await app.store.doc('local/onboarding').update({ tourStep: 4 });
    expect(app.control.outboxSize()).toBe(pending);

    await h.addClient(app, 'Acme');
    await h.syncAll(app, b);
    await app.rt.engine.compactNow();
    await h.syncAll(app, b);

    // the client went through an op batch and a snapshot; the onboarding doc through neither
    const holdsAcme = (prefix) => h.created.some((f) => f.name.startsWith(prefix) && JSON.stringify(f.json).includes('Acme'));
    expect(holdsAcme('ops-')).toBe(true);
    expect(holdsAcme('snapshot-')).toBe(true);
    expectNotOnDrive();
    expect(await namesOf(b.store, 'clients')).toEqual(['Acme']);
    expect(await docOf(b.store, 'local/onboarding')).toBeUndefined();
    expect(await docOf(app.store, 'local/onboarding')).toMatchObject({ ...ONBOARDING, tourStep: 4 });
  });

  it('written before sync was turned on: a merge does not publish it either', async () => {
    const b = await h.headless('B');
    const app = await h.bootApp({ platform: 'desktop', before: (store) => store.doc('local/onboarding').set(ONBOARDING) });
    await h.addClient(app, 'Local');
    expect((await app.rt.signIn())).toBe('ask');
    expect((await app.rt.connect('merge')).state).toBe('idle');
    await h.syncAll(app, b);
    expect(await namesOf(b.store, 'clients')).toEqual(['Local']);
    expectNotOnDrive();
    expect(await docOf(b.store, 'local/onboarding')).toBeUndefined();
  });

  it("survives connect({ mode: 'replace' }) and a relaunch", async () => {
    const b = await h.headless('B');
    await b.store.collection('clients').doc('cb').set({ name: 'From B' });
    await b.store.doc('local/onboarding').set({ welcomeSeen: true, tourStep: null, tourDone: true });
    await b.engine.syncNow();

    let app = await h.bootApp({ platform: 'desktop', before: (store) => store.doc('local/onboarding').set(ONBOARDING) });
    await h.addClient(app, 'Local only');
    expect(await app.rt.signIn()).toBe('ask');
    expect((await app.rt.connect('replace')).state).toBe('idle');
    await h.settle(app);
    expect(await namesOf(app.store, 'clients')).toEqual(['From B']); // the replace did happen
    expect(await docOf(app.store, 'local/onboarding')).toMatchObject(ONBOARDING);
    expectNotOnDrive();

    app = await h.bootApp({ platform: 'desktop', factory: app.factory, auth: app.auth });
    await h.settle(app);
    expect(await namesOf(app.store, 'clients')).toEqual(['From B']);
    expect(await docOf(app.store, 'local/onboarding')).toMatchObject(ONBOARDING);
  });
});

describe('feature 2: sidebar sync badge', () => {
  it.each([
    ['none', 'Sync is not set up'],
    ['web', 'Sync is off'],
    ['desktop', 'Sync is off']
  ])('fresh device, sync off (%s): "This device only" and no Drive request', async (platform, reason) => {
    const app = await h.bootApp({ platform });
    const expected = { state: 'device', text: 'This device only', title: 'Sync: ' + reason, name: 'This device only. ' + reason + '. Open sync settings.' };
    expect(badge()).toEqual(expected);
    await h.addClient(app, 'Acme'); // using the app does not change that
    await h.settle(app);
    expect(badge()).toEqual(expected);
    expect(app.rt.isRunning()).toBe(false);
    expect(h.server.calls).toEqual([]);
    expect(h.timerCalls).toEqual([]);
  });

  it('desktop sign-in: device -> syncing -> synced', async () => {
    const app = await h.bootApp({ platform: 'desktop' });
    const seen = h.recordBadge(app);
    const letIn = app.auth.holdSignIn();
    const releaseDrive = h.holdDrive();

    $('#syncSignInBtn').click();
    await vi.waitFor(() => expect(badge().title).toBe('Sync: Signing in…'), WAIT);
    expect(badge()).toMatchObject({ state: 'device', text: 'This device only' });

    letIn();
    await vi.waitFor(() => expect(h.held).toBeGreaterThan(0), WAIT); // the first sync waits for Drive
    expect(badge()).toEqual({ state: 'syncing', text: 'Syncing…', title: 'Sync: Syncing…', name: 'Syncing…. Open sync settings.' });
    expect(h.server.calls).toEqual([]);

    releaseDrive();
    await waitBadge('synced');
    await h.settle(app);
    expect(badge().text).toMatch(SYNCED);
    expect(badge().title).toMatch(/^Sync: Synced (just now|\d+ s ago)$/);
    expect(badge().name).toMatch(/^Synced · .+\. Synced .+\. Open sync settings\.$/);
    expect(seen.map((b) => b.state)).toEqual(['device', 'syncing', 'synced']);
    expect(seen[2].text).toMatch(SYNCED);
  });

  it('the relative time moves on with the ticker, and a new sync resets it', async () => {
    const app = await h.bootApp({ platform: 'desktop' });
    await h.signInAndSync(app);
    const calls = h.server.calls.length;

    h.advance(10000); // the last 5 s tick is at most 5 s old
    expect(badge()).toMatchObject({ state: 'synced', text: expect.stringMatching(/^Synced · ([5-9]|1\d) s ago$/) });
    h.advance(120000);
    expect(badge()).toMatchObject({ state: 'synced', text: 'Synced · 2 min ago', title: 'Sync: Synced 2 min ago' });
    expect(h.server.calls.length).toBe(calls); // only the label moved

    const seen = h.recordBadge(app);
    $('#syncNowBtn').click();
    await h.settle(app);
    await waitBadge('synced');
    expect(badge().text).toMatch(SYNCED);
    expect(seen.map((b) => b.state)).toEqual(['syncing', 'synced']);
  });

  it('Drive unreachable: "Offline"; coming back online returns to synced and sends the waiting change', async () => {
    const b = await h.headless('B');
    const app = await h.bootApp({ platform: 'desktop' });
    await h.signInAndSync(app);

    h.server.offline = true;
    await h.addClient(app, 'Offline edit');
    window.dispatchEvent(new Event('offline'));
    await waitBadge('offline');
    await h.settle(app);
    expect(badge()).toEqual({ state: 'offline', text: 'Offline', title: 'Sync: Offline', name: 'Offline. Open sync settings.' });

    h.server.offline = false;
    window.dispatchEvent(new Event('online'));
    await waitBadge('synced');
    await h.settle(app);
    expect(badge().text).toMatch(SYNCED);
    await b.engine.syncNow();
    expect(await namesOf(b.store, 'clients')).toEqual(['Offline edit']);
  });

  it('revoked sign-in: "Offline" with the reason in the title and the name, and a red nav dot', async () => {
    const app = await h.bootApp({ platform: 'desktop' });
    await h.signInAndSync(app);

    app.auth.revoked = true;
    h.server.validToken = 'google-token-2';
    $('#syncNowBtn').click();
    await waitBadge('offline');
    await h.settle(app);
    expect(badge()).toEqual({
      state: 'offline', text: 'Offline',
      title: 'Sync: Sync error: sign in again',
      name: 'Offline. Sync error: sign in again. Open sync settings.'
    });
    expect($('#navSyncBtn').dataset.dot).toBe('error');

    $('#syncSignInAgainBtn').click();
    await waitBadge('synced');
    await h.settle(app);
    expect($('#navSyncBtn').dataset.dot).toBe('ok');
  });

  it('web reload with sync on: "Offline", the name says to sign in to resume; signing in resumes', async () => {
    let app = await h.bootApp({ platform: 'web' });
    await h.signInAndSync(app);
    const calls = h.server.calls.length;

    app = await h.bootApp({ platform: 'web', factory: app.factory }); // the token was in memory only
    expect(app.control.isSyncEnabled()).toBe(true);
    expect(app.rt.isRunning()).toBe(false);
    expect(badge()).toEqual({
      state: 'offline', text: 'Offline',
      title: 'Sync: Sign in to resume sync',
      name: 'Offline. Sign in to resume sync. Open sync settings.'
    });
    expect(app.auth.signIns).toBe(0);
    expect(h.server.calls.length).toBe(calls);

    await h.signInAndSync(app);
    expect(badge().text).toMatch(SYNCED);
  });

  it('sign out: back to "This device only"', async () => {
    const app = await h.bootApp({ platform: 'desktop' });
    await h.signInAndSync(app);
    await h.signOut(app);
    expect(badge()).toEqual({ state: 'device', text: 'This device only', title: 'Sync: Sync is off', name: 'This device only. Sync is off. Open sync settings.' });
    const calls = h.server.calls.length;
    h.advance(20000); // no ticker or late status brings the old state back
    expect(badge().state).toBe('device');
    expect(h.server.calls.length).toBe(calls);
  });

  it('click opens Settings on the sync card, whatever the state', async () => {
    const app = await h.bootApp({ platform: 'desktop' });
    const clickBadge = () => {
      $('#nav [data-view="track"]').click();
      expect($('#view-settings').classList.contains('active')).toBe(false);
      $('#syncBadge').click();
      expect($('#view-settings').classList.contains('active')).toBe(true);
      expect($('#nav [data-view="settings"]').classList.contains('active')).toBe(true);
      expect(document.activeElement).toBe($('#syncCard'));
    };
    clickBadge();
    await h.signInAndSync(app);
    document.activeElement.blur();
    clickBadge();
  });
});

describe('feature 3: welcome popup', () => {
  const DOC = 'local/onboarding';
  const DEVICE_ONLY = { state: 'device', text: 'This device only', title: 'Sync: Sync is off', name: 'This device only. Sync is off. Open sync settings.' };
  const welcomeOpen = () => visible('#welcomeDialog');
  const clientNames = () => [...document.querySelectorAll('#clientList .client-name')].map((el) => el.textContent).sort();
  const entryRows = () => [...document.querySelectorAll('#entriesBody tr')].map((tr) => tr.textContent);
  const waitClients = (names) => vi.waitFor(() => expect(clientNames()).toEqual(names), WAIT);

  /** Device B, already syncing, with one record of each kind the screens show. */
  async function deviceWithData() {
    const b = await h.headless('B');
    await b.store.collection('clients').doc('cb').set({ name: 'From B', email: 'b@example.test' });
    await b.store.collection('entries').doc('eb').set({ clientId: 'cb', clientName: 'From B', date: '2026-10-14', seconds: 5400, description: 'Logged on B' });
    await b.store.collection('invoices').doc('ib').set({ number: 7, clientId: 'cb', clientName: 'From B', month: '2026-09', totalHours: 1.5, totalAmount: 150, grandTotal: 150, issuedDate: '2026-10-01' });
    await b.store.doc('settings/main').set({ rate: 100, businessName: 'B Studio', nextInvoiceNumber: 8 });
    await b.engine.syncNow();
    return b;
  }

  async function expectRecordsOfB(app) {
    await waitClients(['From B']);
    await vi.waitFor(() => {
      expect(entryRows()).toHaveLength(1);
      expect(entryRows()[0]).toContain('Logged on B');
      expect(entryRows()[0]).toContain('1.50h');
      expect($('#invoicesBody').textContent).toContain('From B');
      expect(app.state.settings).toMatchObject({ rate: 100, businessName: 'B Studio', nextInvoiceNumber: 8 });
    }, WAIT);
    expect(await docOf(app.store, 'invoices/ib')).toMatchObject({ number: 7, grandTotal: 150 });
  }

  /** The welcome has ended: closed, app usable, and its outcome stored. */
  async function finished(app) {
    await vi.waitFor(async () => expect(await docOf(app.store, DOC)).toMatchObject({ welcomeSeen: true, tourStep: 1, tourDone: false }), WAIT);
    expect(welcomeOpen()).toBe(false);
    expect($('.app').hasAttribute('inert')).toBe(false);
    await h.settle(app);
  }

  async function useDeviceOnly(app) {
    expect(welcomeOpen()).toBe(true);
    $('#welcomeDeviceOnlyBtn').click();
    await finished(app);
  }

  async function welcomeSignIn(app) {
    expect(welcomeOpen()).toBe(true);
    $('#welcomeSignInBtn').click();
    await finished(app);
    expect(app.control.isSyncEnabled()).toBe(true);
  }

  describe("first launch with another device's data on Drive", () => {
    it.each(['desktop', 'web'])('%s: sign in and sync -> syncing -> synced, the records are on screen, and it syncs both ways', async (platform) => {
      const b = await deviceWithData();
      const app = await h.bootApp({ platform });
      expect(welcomeOpen()).toBe(true);
      expect(badge()).toEqual(DEVICE_ONLY);
      const seen = h.recordBadge(app);
      const letIn = app.auth.holdSignIn();
      const releaseDrive = h.holdDrive();

      $('#welcomeSignInBtn').click();
      await vi.waitFor(() => expect(badge().title).toBe('Sync: Signing in…'), WAIT);
      expect(badge().state).toBe('device');
      letIn();
      await vi.waitFor(() => expect(h.held).toBeGreaterThan(0), WAIT);
      expect(badge()).toMatchObject({ state: 'syncing', text: 'Syncing…' });
      expect(welcomeOpen()).toBe(true); // it stays until the first sync ends
      expect(clientNames()).toEqual([]);

      releaseDrive();
      await finished(app);
      await waitBadge('synced');
      expect(badge().text).toMatch(SYNCED);
      expect(seen.map((x) => x.state)).toEqual(['device', 'syncing', 'synced']);
      expect($('#syncFirstModal').hidden).toBe(true); // an empty device is not asked
      await expectRecordsOfB(app);

      await h.addClient(app, 'Added here');
      await h.syncAll(app, b);
      expect(await namesOf(b.store, 'clients')).toEqual(['Added here', 'From B']);
      expect(await docOf(b.store, 'settings/main')).toMatchObject({ businessName: 'B Studio' }); // not overwritten by the new device
      expect(await docOf(b.store, DOC)).toBeUndefined();
      expectNotOnDrive();
    });

    it('desktop relaunch: no welcome, sync resumes by itself and brings what changed meanwhile', async () => {
      const b = await deviceWithData();
      let app = await h.bootApp({ platform: 'desktop' });
      await welcomeSignIn(app);
      await h.closeApp();
      await b.store.collection('clients').doc('cb2').set({ name: 'While closed' });
      await b.engine.syncNow();

      app = await h.bootApp({ platform: 'desktop', factory: app.factory, auth: app.auth });
      expect(welcomeOpen()).toBe(false);
      expect(app.rt.isRunning()).toBe(true);
      await h.settle(app);
      await waitBadge('synced');
      await waitClients(['From B', 'While closed']);
      expect(app.auth.signIns).toBe(1);
      expect(await docOf(app.store, DOC)).toMatchObject({ welcomeSeen: true, tourStep: 1 });
    });

    it('web reload: sync is on but signed out: no welcome, no request; signing in resumes without a dialog', async () => {
      const b = await deviceWithData();
      let app = await h.bootApp({ platform: 'web' });
      await welcomeSignIn(app);
      await h.closeApp();
      await b.store.collection('clients').doc('cb2').set({ name: 'While closed' });
      await b.engine.syncNow();
      const calls = h.server.calls.length;

      app = await h.bootApp({ platform: 'web', factory: app.factory }); // a new account: the token was in memory
      expect(welcomeOpen()).toBe(false);
      expect(app.control.isSyncEnabled()).toBe(true);
      expect(app.rt.isRunning()).toBe(false);
      expect(badge()).toMatchObject({ state: 'offline', title: 'Sync: Sign in to resume sync' });
      expect(clientNames()).toEqual(['From B']); // the local copy is there
      expect(app.auth.signIns).toBe(0);
      expect(h.server.calls.length).toBe(calls);

      await h.signInAndSync(app);
      expect($('#syncFirstModal').hidden).toBe(true);
      expect(welcomeOpen()).toBe(false);
      await waitClients(['From B', 'While closed']);
    });
  });

  describe('Use on this device only', () => {
    it('no Drive traffic, the forms work, and a relaunch has no welcome', async () => {
      await deviceWithData();
      const files = h.created.length;
      let app = await h.bootApp({ platform: 'desktop' });
      await useDeviceOnly(app);
      expect(badge()).toEqual(DEVICE_ONLY);
      const id = await h.addClient(app, 'Local');
      await h.addEntry(app, id, '2026-10-15', 2);
      await h.saveSettings(app, { rate: 80, biz: 'Local Biz' });
      expect(entryRows()[0]).toContain('2.00h');

      app = await h.bootApp({ platform: 'desktop', factory: app.factory, auth: app.auth });
      expect(welcomeOpen()).toBe(false);
      expect(clientNames()).toEqual(['Local']);
      expect(entryRows()).toHaveLength(1);
      expect(app.state.settings).toMatchObject({ rate: 80, businessName: 'Local Biz' });
      expect(badge()).toEqual(DEVICE_ONLY);
      expect(await docOf(app.store, DOC)).toMatchObject({ welcomeSeen: true, tourStep: 1 });
      expect(app.auth.signIns).toBe(0);
      expect(h.server.calls).toEqual([]);
      expect(h.created.length).toBe(files);
    });

    it('turning sync on later from Settings still asks; Merge puts both sides on both devices', async () => {
      const b = await deviceWithData();
      const app = await h.bootApp({ platform: 'desktop' });
      await useDeviceOnly(app);
      const id = await h.addClient(app, 'Local');
      await h.addEntry(app, id, '2026-10-15', 2);

      $('#syncSignInBtn').click();
      await vi.waitFor(() => expect(visible('#syncFirstModal')).toBe(true), WAIT);
      expect(welcomeOpen()).toBe(false);
      expect(app.control.isSyncEnabled()).toBe(false);
      expect(h.server.calls).toEqual([]);
      $('#syncMergeBtn').click();
      await waitBadge('synced');
      await h.syncAll(app, b);
      await waitClients(['From B', 'Local']);
      expect(entryRows()).toHaveLength(2);
      expect(await namesOf(b.store, 'clients')).toEqual(['From B', 'Local']);
      expect((await b.store.collection('entries').get()).docs.map((d) => d.data().seconds).sort()).toEqual([5400, 7200]);
      expect(await docOf(app.store, DOC)).toMatchObject({ welcomeSeen: true, tourStep: 1 }); // the merge left it alone
      expectNotOnDrive();
    });
  });

  describe('upgrade from Phase 7', () => {
    /** A device as Phase 7 left it: real data, sync as asked, and no onboarding doc. Returns the relaunched app. */
    async function upgraded(platform, sync) {
      const app = await h.bootApp({ platform });
      await useDeviceOnly(app);
      await h.addClient(app, 'Existing');
      if (sync) {
        $('#syncSignInBtn').click();
        await vi.waitFor(() => expect(visible('#syncFirstModal')).toBe(true), WAIT);
        $('#syncMergeBtn').click();
        await waitBadge('synced');
        await h.settle(app);
      }
      return h.bootApp({
        platform, factory: app.factory, auth: platform === 'desktop' ? app.auth : undefined,
        before: async (store) => {
          await store.doc(DOC).delete();
          expect(await docOf(store, DOC)).toBeUndefined();
        }
      });
    }

    it.each([
      ['desktop', true, 'synced'],
      ['web', true, 'offline'], // signed out by the reload
      ['desktop', false, 'device'],
      ['web', false, 'device']
    ])('%s, sync on: %s -> no welcome, welcomeSeen stored on this device only', async (platform, sync, state) => {
      const b = await h.headless('B');
      const app = await upgraded(platform, sync);
      expect(welcomeOpen()).toBe(false);
      expect($('.app').hasAttribute('inert')).toBe(false);
      expect(await docOf(app.store, DOC)).toMatchObject({ welcomeSeen: true, tourStep: null, tourDone: false });
      expect(app.control.isSyncEnabled()).toBe(sync);
      await h.settle(app);
      await waitBadge(state);
      expect(clientNames()).toEqual(['Existing']);

      if (sync) {
        if (!app.rt.isRunning()) await h.signInAndSync(app);
        await h.addClient(app, 'After upgrade');
        await h.syncAll(app, b);
        await app.rt.engine.compactNow();
        await h.syncAll(app, b);
        expect(await namesOf(b.store, 'clients')).toEqual(['After upgrade', 'Existing']);
      } else {
        expect(h.server.calls).toEqual([]);
      }
      expect(await docOf(b.store, DOC)).toBeUndefined();
      expectNotOnDrive();
    });
  });

  describe('data arrives on the device during the sign-in', () => {
    /** Up to the Merge / Replace dialog, which has taken the welcome's place. */
    async function toDialog() {
      const b = await deviceWithData();
      const app = await h.bootApp({ platform: 'desktop' });
      const letIn = app.auth.holdSignIn();
      $('#welcomeSignInBtn').click();
      await app.store.collection('clients').doc('local').set({ name: 'Local' }); // e.g. from another tab
      letIn();
      await vi.waitFor(() => expect(visible('#syncFirstModal')).toBe(true), WAIT);
      expect(welcomeOpen()).toBe(false);
      expect($('.app').hasAttribute('inert')).toBe(false);
      expect(app.control.isSyncEnabled()).toBe(false);
      expect(badge().state).toBe('device');
      expect(h.server.calls).toEqual([]);
      return { app, b };
    }

    it('Merge: both sides on both devices, sync on', async () => {
      const { app, b } = await toDialog();
      $('#syncMergeBtn').click();
      await finished(app);
      await waitBadge('synced');
      await h.syncAll(app, b);
      await waitClients(['From B', 'Local']);
      expect(await namesOf(b.store, 'clients')).toEqual(['From B', 'Local']);
      expect(app.control.isSyncEnabled()).toBe(true);
      expect($('#syncFirstModal').hidden).toBe(true);
    });

    it('Replace: a declined confirm changes nothing; confirmed, the device equals Drive and Drive is untouched', async () => {
      const { app, b } = await toDialog();
      $('#syncReplaceBtn').click();
      expect(visible('#confirmModal')).toBe(true);
      $('#confirmCancelBtn').click();
      await vi.waitFor(() => expect(visible('#syncFirstModal')).toBe(true), WAIT);
      expect(clientNames()).toEqual(['Local']);
      expect(await docOf(app.store, DOC)).toBeUndefined();
      expect(h.server.calls).toEqual([]);

      $('#syncReplaceBtn').click();
      $('#confirmOkBtn').click();
      await finished(app);
      await waitBadge('synced');
      await expectRecordsOfB(app);
      await h.syncAll(app, b);
      expect(await namesOf(app.store, 'clients')).toEqual(['From B']);
      expect(await namesOf(b.store, 'clients')).toEqual(['From B']);
      expect(app.control.isSyncEnabled()).toBe(true);
    });

    it('Cancel: sync stays off, nothing moves either way; the dialog comes back from Settings', async () => {
      const { app, b } = await toDialog();
      $('#syncFirstCancelBtn').click();
      await finished(app);
      expect(app.control.isSyncEnabled()).toBe(false);
      expect(app.rt.isRunning()).toBe(false);
      expect(badge()).toEqual(DEVICE_ONLY);
      expect(h.server.calls).toEqual([]);
      await b.engine.syncNow();
      expect(clientNames()).toEqual(['Local']);
      expect(await namesOf(b.store, 'clients')).toEqual(['From B']);

      $('#syncTurnOnBtn').click();
      await vi.waitFor(() => expect(visible('#syncFirstModal')).toBe(true), WAIT);
      $('#syncMergeBtn').click();
      await waitBadge('synced');
      await waitClients(['From B', 'Local']);
      expect(app.auth.signIns).toBe(1);
    });
  });

  it.each(['desktop', 'web'])('%s: a failed sign-in leaves the device alone; the retry brings the data', async (platform) => {
    await deviceWithData();
    const auth = platform === 'desktop' ? h.mainAuth() : h.webAuth();
    let fail = true;
    const denied = () => Object.assign(new Error('access_denied'), { code: 'access_denied' });
    if (platform === 'desktop') {
      const signIn = auth.signIn;
      auth.signIn = async () => { if (fail) throw denied(); return signIn(); };
    } else {
      const factory = auth.factory;
      auth.factory = (...args) => {
        const account = factory(...args);
        const signIn = account.signIn;
        return { ...account, signIn: async () => { if (fail) throw denied(); return signIn(); } };
      };
    }
    const app = await h.bootApp({ platform, auth });
    $('#welcomeSignInBtn').click();
    await vi.waitFor(() => expect(visible('#welcomeError')).toBe(true), WAIT);
    expect($('#welcomeError').textContent).toBe('Google sign-in was cancelled.');
    expect(welcomeOpen()).toBe(true);
    expect(app.control.isSyncEnabled()).toBe(false);
    expect(badge()).toEqual(DEVICE_ONLY);
    expect(h.server.calls).toEqual([]);

    fail = false;
    await welcomeSignIn(app);
    await waitBadge('synced');
    await expectRecordsOfB(app);
    expect($('#welcomeError').hidden).toBe(true);
  });

  describe('Drive unreachable during the first sync', () => {
    async function startOffline() {
      const b = await deviceWithData();
      const app = await h.bootApp({ platform: 'desktop' });
      h.server.offline = true;
      await welcomeSignIn(app);
      await waitBadge('offline');
      expect(badge().text).toBe('Offline');
      expect(clientNames()).toEqual([]);
      await h.addClient(app, 'Added offline');
      return { app, b };
    }

    it('the welcome finishes with "Offline"; back online, data goes both ways', async () => {
      const { app, b } = await startOffline();
      h.server.offline = false;
      window.dispatchEvent(new Event('online'));
      await waitBadge('synced');
      await h.syncAll(app, b);
      await waitClients(['Added offline', 'From B']);
      expect(await namesOf(b.store, 'clients')).toEqual(['Added offline', 'From B']);
    });

    it('closed while offline: the relaunch has no welcome and completes the first sync', async () => {
      const first = await startOffline();
      await h.closeApp();
      h.server.offline = false;
      const app = await h.bootApp({ platform: 'desktop', factory: first.app.factory, auth: first.app.auth });
      expect(welcomeOpen()).toBe(false);
      await waitBadge('synced');
      await h.syncAll(app, first.b);
      await waitClients(['Added offline', 'From B']);
      expect(await namesOf(first.b.store, 'clients')).toEqual(['Added offline', 'From B']);
    });
  });

  it('two devices: each gets its own welcome, and neither answer reaches the other', async () => {
    const one = await h.bootApp({ platform: 'desktop' });
    await welcomeSignIn(one);
    await h.addClient(one, 'From one');
    await h.syncAll(one);

    const two = await h.bootApp({ platform: 'web' });
    expect(welcomeOpen()).toBe(true); // although device one has seen it and synced
    expect(await docOf(two.store, DOC)).toBeUndefined();
    await welcomeSignIn(two);
    await waitClients(['From one']);
    const { updateOnboarding } = await import('../../src/ui/onboarding.js');
    await updateOnboarding({ tourStep: 4 });
    await h.addClient(two, 'From two');
    await h.syncAll(two);

    const again = await h.bootApp({ platform: 'desktop', factory: one.factory, auth: one.auth });
    expect(welcomeOpen()).toBe(false);
    await h.settle(again);
    await waitClients(['From one', 'From two']);
    expect(await docOf(again.store, DOC)).toMatchObject({ welcomeSeen: true, tourStep: 1 }); // not two's 4
    expectNotOnDrive();

    await h.bootApp({ platform: 'desktop' }); // a third device starts from the welcome too
    expect(welcomeOpen()).toBe(true);
  });
});
