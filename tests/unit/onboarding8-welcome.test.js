// Phase 8 feature 3: the welcome popup, in the real app over a fake Google Drive
// (tests/helpers/onboardingApp.js).
import { describe, it, expect, vi } from 'vitest';
import { useOnboardingApp, WAIT, $, badge, visible, docOf, namesOf } from '../helpers/onboardingApp.js';

const h = useOnboardingApp();
const DOC = 'local/onboarding';
const welcomeOpen = () => visible('#welcomeDialog');
const disabled = (sel) => $(sel).getAttribute('aria-disabled') === 'true';
const primary = () => $('#welcomeSignInText').textContent;
const error = () => ($('#welcomeError').hidden ? '' : $('#welcomeError').textContent);
const esc = () => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
const waitClosed = () => vi.waitFor(() => expect(welcomeOpen()).toBe(false), WAIT);
const seen = (app) => vi.waitFor(async () => expect(await docOf(app.store, DOC)).toMatchObject({ welcomeSeen: true, tourStep: 1 }), WAIT);
/** Lets every queued promise and store write run. */
const flush = () => new Promise((r) => setTimeout(r, 50));

describe('when it shows', () => {
  it.each(['none', 'web', 'desktop'])('fresh device (%s): shown, app inert, nothing written, no request', async (platform) => {
    const app = await h.bootApp({ platform });
    expect(welcomeOpen()).toBe(true);
    expect($('.app').hasAttribute('inert')).toBe(true);
    await flush();
    expect(await docOf(app.store, DOC)).toBeUndefined();
    expect(h.server.calls).toEqual([]);
    if (app.auth) expect(app.auth.signIns).toBe(0);
  });

  it('is decided before boot finishes, without waiting for the account', async () => {
    const auth = h.mainAuth();
    let answer;
    auth.status = () => new Promise((r) => { answer = () => r({ signedIn: false, email: null, configured: true, persisted: false }); });
    const boot = h.bootApp({ platform: 'desktop', auth });
    await vi.waitFor(() => { expect(answer).toBeTypeOf('function'); expect(welcomeOpen()).toBe(true); }, WAIT);
    answer();
    await boot;
  });

  it.each([
    ['a client', (s) => s.collection('clients').doc('c').set({ name: 'Acme' })],
    ['settings only', (s) => s.doc('settings/main').set({ rate: 50 })],
    ['sync on', (s, control) => control.enableSync()]
  ])('existing user (%s): not shown, welcomeSeen stored, no tour', async (_, before) => {
    const app = await h.bootApp({ platform: 'desktop', before });
    expect(welcomeOpen()).toBe(false);
    expect($('.app').hasAttribute('inert')).toBe(false);
    expect(await docOf(app.store, DOC)).toMatchObject({ welcomeSeen: true, tourStep: null });
  });

  it('not shown once seen; closing the app without a choice shows it again', async () => {
    let app = await h.bootApp();
    app = await h.bootApp({ factory: app.factory });
    expect(welcomeOpen()).toBe(true);
    $('#welcomeDeviceOnlyBtn').click();
    await seen(app);
    app = await h.bootApp({ factory: app.factory });
    expect(welcomeOpen()).toBe(false);
  });

  it('a store error does not break boot', async () => {
    const app = await h.bootApp({ before: (s) => s.doc(DOC).set({ welcomeSeen: true }) });
    const onboarding = await import('../../src/ui/onboarding.js');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await onboarding.init({ doc: () => { throw new Error('broken'); } });
    expect(log).toHaveBeenCalled();
    expect(welcomeOpen()).toBe(false);
    expect(app.state.store).toBeTruthy();
  });
});

describe('content and accessibility', () => {
  it('has the approved copy', async () => {
    await h.bootApp();
    const text = $('#welcomeDialog').textContent.replace(/\s+/g, ' ');
    for (const copy of ['Welcome to Billable', 'Your billing, in sync on every device',
      'Sign in once, and your clients, hours and invoices are on every device you use.',
      'Track work for every client', 'Manage invoices in one click.',
      'Works offline', 'Keep working. It catches up when you reconnect.',
      'Private to you', 'Kept in your own Google Drive. Billable has no servers.',
      'Logged on your desktop. On the web about 5 seconds later.',
      'Sign in with Google and sync', 'I already use Billable on another device', 'Use on this device only']) expect(text).toContain(copy);
  });

  it('is a labelled modal with the focus on the headline and a decorative picture', async () => {
    await h.bootApp();
    const d = $('#welcomeDialog');
    expect(d.getAttribute('role')).toBe('dialog');
    expect(d.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(d.getAttribute('aria-labelledby')).textContent).toBe('Your billing, in sync on every device');
    expect(document.getElementById(d.getAttribute('aria-describedby')).textContent).toContain('Sign in once');
    expect(document.activeElement).toBe($('#welcomeTitle'));
    expect($('.welcome-picture').getAttribute('aria-hidden')).toBe('true');
    expect($('#welcomeError').getAttribute('role')).toBe('alert');
  });

  it('keeps Tab inside', async () => {
    await h.bootApp();
    $('#welcomeDeviceOnlyBtn').focus();
    $('#welcomeDeviceOnlyBtn').dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe($('#welcomeSignInBtn'));
  });
});

describe('Use on this device only', () => {
  it.each([['the button', () => $('#welcomeDeviceOnlyBtn').click()], ['Esc', esc]])('%s: closes, one write, no Google call, focus back in the app', async (_, act) => {
    const app = await h.bootApp({ platform: 'desktop' });
    const onboarding = await import('../../src/ui/onboarding.js');
    const changes = [];
    onboarding.onOnboardingChange((o) => changes.push(o));
    act();
    expect(welcomeOpen()).toBe(false);
    expect($('.app').hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe($('.nav-item.active'));
    await seen(app);
    await vi.waitFor(() => expect(changes).toHaveLength(1), WAIT);
    expect(changes).toEqual([{ welcomeSeen: true, tourStep: 1, tourDone: false, checklistDismissed: false, completedAt: null }]);
    expect(onboarding.getOnboarding()).toEqual(changes[0]);
    expect(app.auth.signIns).toBe(0);
    expect(h.server.calls).toEqual([]);
  });

  it('a click on the backdrop does nothing', async () => {
    await h.bootApp();
    $('#welcomeModal').click();
    expect(welcomeOpen()).toBe(true);
  });
});

describe('Sign in with Google and sync', () => {
  it('desktop: busy states, then sync is on and the welcome is done', async () => {
    const b = await h.headless('B');
    await b.store.collection('clients').doc('cb').set({ name: 'From B' });
    await b.engine.syncNow();
    const app = await h.bootApp({ platform: 'desktop' });
    const letIn = app.auth.holdSignIn();
    const releaseDrive = h.holdDrive();

    $('#welcomeSignInBtn').focus();
    $('#welcomeSignInBtn').click();
    expect(primary()).toBe('Finish signing in in your browser…');
    expect(['#welcomeSignInBtn', '#welcomeOtherDeviceBtn', '#welcomeDeviceOnlyBtn'].map(disabled)).toEqual([true, true, false]);
    expect(document.activeElement).toBe($('#welcomeSignInBtn'));
    $('#welcomeSignInBtn').click();
    $('#welcomeOtherDeviceBtn').click(); // both ignored

    letIn();
    await vi.waitFor(() => expect(h.held).toBeGreaterThan(0), WAIT);
    expect(primary()).toBe('Syncing…');
    expect(disabled('#welcomeDeviceOnlyBtn')).toBe(true);
    $('#welcomeDeviceOnlyBtn').click();
    esc();
    expect(welcomeOpen()).toBe(true);
    expect(await docOf(app.store, DOC)).toBeUndefined();

    releaseDrive();
    await waitClosed();
    await seen(app);
    expect(app.auth.signIns).toBe(1);
    expect(app.rt.isRunning()).toBe(true);
    expect(await namesOf(app.store, 'clients')).toEqual(['From B']);
    expect(badge().state).toBe('synced');
  });

  it('web: the account sign-in runs inside the click', async () => {
    const app = await h.bootApp({ platform: 'web' });
    $('#welcomeSignInBtn').click();
    expect(app.auth.signIns).toBe(1);
    expect(primary()).toBe('Waiting for Google sign-in…');
    await waitClosed();
    await seen(app);
    expect(app.control.isSyncEnabled()).toBe(true);
  });

  it('Drive unreachable: still a success, sync is on and catches up', async () => {
    const app = await h.bootApp({ platform: 'desktop' });
    h.server.offline = true;
    $('#welcomeSignInBtn').click();
    await waitClosed();
    await seen(app);
    expect(app.control.isSyncEnabled()).toBe(true);
    expect(badge().state).toBe('offline');
  });

  it('sign-in fails: the message is inside the dialog, a retry works', async () => {
    const app = await h.bootApp({ platform: 'desktop' });
    const signIn = app.auth.signIn;
    app.auth.signIn = async () => { throw Object.assign(new Error('no'), { code: 'access_denied' }); };
    $('#welcomeSignInBtn').click();
    await vi.waitFor(() => expect(error()).toBe('Google sign-in was cancelled.'), WAIT);
    expect($('#welcomeDialog').contains($('#welcomeError'))).toBe(true);
    expect($('#toast').hidden).toBe(true);
    expect(welcomeOpen()).toBe(true);
    expect(primary()).toBe('Sign in with Google and sync');
    expect(disabled('#welcomeSignInBtn')).toBe(false);
    expect(await docOf(app.store, DOC)).toBeUndefined();

    app.auth.signIn = signIn;
    $('#welcomeSignInBtn').click();
    expect(error()).toBe('');
    await waitClosed();
    await seen(app);
  });

  it('no Google sign-in in this copy: says so and stays', async () => {
    await h.bootApp({ platform: 'none' });
    $('#welcomeSignInBtn').click();
    await vi.waitFor(() => expect(error()).toBe('Google sign-in is not set up in this copy of Billable.'), WAIT);
    expect(welcomeOpen()).toBe(true);
  });

  it('connect rejected: stays with the message and leaves sync off', async () => {
    const app = await h.bootApp({ platform: 'desktop' });
    vi.spyOn(app.rt, 'connect').mockImplementationOnce(async () => { await app.control.enableSync(); throw new Error('disk full'); });
    $('#welcomeSignInBtn').click();
    await vi.waitFor(() => expect(error()).toBe('Could not start sync: disk full'), WAIT);
    expect(welcomeOpen()).toBe(true);
    expect(disabled('#welcomeDeviceOnlyBtn')).toBe(false);
    expect(app.control.isSyncEnabled()).toBe(false);
    expect(await docOf(app.store, DOC)).toBeUndefined();
  });

  it('sync was turned on meanwhile (another tab): just finishes', async () => {
    const app = await h.bootApp({ platform: 'desktop' });
    await app.control.enableSync();
    const connect = vi.spyOn(app.rt, 'connect');
    $('#welcomeSignInBtn').click();
    await waitClosed();
    await seen(app);
    expect(connect).not.toHaveBeenCalled();
  });
});

describe.each(['#welcomeSignInBtn', '#welcomeOtherDeviceBtn'])('a sign-in that ends late (%s)', (button) => {
  it.each(['completes', 'fails'])('%s after "Use on this device only": sync stays off, nothing reopens', async (how) => {
    const app = await h.bootApp({ platform: 'desktop' });
    const letIn = app.auth.holdSignIn();
    if (how === 'fails') {
      const signIn = app.auth.signIn;
      app.auth.signIn = async () => { await signIn(); throw new Error('late'); };
    }
    const connect = vi.spyOn(app.rt, 'connect');
    $(button).click();
    $('#welcomeDeviceOnlyBtn').click();
    await seen(app);
    letIn();
    await vi.waitFor(() => expect(app.auth.signIns).toBe(1), WAIT);
    await vi.waitFor(() => expect(app.rt.info.phase).toBe('idle'), WAIT);
    await flush();
    expect(connect).not.toHaveBeenCalled();
    expect(app.control.isSyncEnabled()).toBe(false);
    expect(welcomeOpen()).toBe(false);
    expect($('#syncFirstModal').hidden).toBe(true);
    expect($('#toast').hidden).toBe(true);
  });
});

describe('data appeared meanwhile: the Merge / Replace dialog decides', () => {
  async function toDialog() {
    const app = await h.bootApp({ platform: 'desktop' });
    await app.store.collection('clients').doc('c').set({ name: 'Local' });
    $('#welcomeSignInBtn').click();
    await vi.waitFor(() => expect($('#syncFirstModal').hidden).toBe(false), WAIT);
    expect(welcomeOpen()).toBe(false); // never both
    expect(document.activeElement).toBe($('#syncMergeBtn'));
    expect(await docOf(app.store, DOC)).toBeUndefined();
    return app;
  }

  it('Merge: connects, then finishes', async () => {
    const app = await toDialog();
    $('#syncMergeBtn').click();
    await seen(app);
    expect(welcomeOpen()).toBe(false);
    expect(app.rt.isRunning()).toBe(true);
    expect(await namesOf(app.store, 'clients')).toEqual(['Local']);
  });

  it('Replace (confirmed): connects, then finishes', async () => {
    const app = await toDialog();
    $('#syncReplaceBtn').click();
    $('#confirmOkBtn').click();
    await seen(app);
    expect(welcomeOpen()).toBe(false);
    expect(await namesOf(app.store, 'clients')).toEqual([]);
  });

  it('Cancel (Esc): finishes with sync off', async () => {
    const app = await toDialog();
    esc();
    await seen(app);
    expect(welcomeOpen()).toBe(false);
    expect(app.control.isSyncEnabled()).toBe(false);
  });

  it('connect rejected: back on the welcome with the message', async () => {
    const app = await toDialog();
    vi.spyOn(app.rt, 'connect').mockRejectedValueOnce(new Error('disk full'));
    $('#syncMergeBtn').click();
    await vi.waitFor(() => expect(error()).toBe('Could not start sync: disk full'), WAIT);
    expect(welcomeOpen()).toBe(true);
    expect(await docOf(app.store, DOC)).toBeUndefined();
  });
});

describe('updateOnboarding', () => {
  it('merges concurrent patches, drops unknown keys, and goes on after a failed write', async () => {
    const app = await h.bootApp({ before: (s) => s.doc(DOC).set({ welcomeSeen: true }) });
    const { updateOnboarding, getOnboarding, onOnboardingChange } = await import('../../src/ui/onboarding.js');
    const cb = vi.fn();
    const off = onOnboardingChange(cb);
    await Promise.all([updateOnboarding({ tourStep: 2 }), updateOnboarding({ checklistDismissed: true, junk: 1 })]);
    const want = { welcomeSeen: true, tourStep: 2, tourDone: false, checklistDismissed: true, completedAt: null };
    expect(getOnboarding()).toEqual(want);
    expect(await docOf(app.store, DOC)).toMatchObject(want);
    expect(await docOf(app.store, DOC)).not.toHaveProperty('junk');
    expect(cb).toHaveBeenCalledTimes(2);

    off();
    vi.spyOn(app.store, 'doc').mockImplementationOnce(() => { throw new Error('broken'); });
    await expect(updateOnboarding({ tourDone: true })).rejects.toThrow('broken');
    expect(getOnboarding().tourDone).toBe(false);
    await updateOnboarding({ tourStep: 3 });
    expect(getOnboarding().tourStep).toBe(3);
    expect(cb).toHaveBeenCalledTimes(2);
  });
});
