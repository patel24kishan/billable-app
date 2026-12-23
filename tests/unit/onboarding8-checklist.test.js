// Phase 8 feature 6: the getting-started checklist on the Track screen, in the
// real app over a fake Google Drive (tests/helpers/onboardingApp.js). The rules
// themselves are covered by onboarding8-model.test.js.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { useOnboardingApp, WAIT, $, visible, docOf } from '../helpers/onboardingApp.js';

const h = useOnboardingApp();
const DOC = 'local/onboarding';
const IDS = ['business', 'client', 'hours', 'invoice', 'sync'];
const LABELS = ['Add your business details', 'Add a client', 'Log your first hours', 'Generate your first invoice', 'Turn on Google Drive sync'];

const shown = () => visible('#checklist');
const view = () => $('.view.active').id.replace('view-', '');
const row = (id) => $(`#checklist [data-item="${id}"]`);
const done = () => IDS.filter((id) => row(id).classList.contains('done'));
const startButtons = () => IDS.filter((id) => !row(id).querySelector('button').hidden);
const start = (id) => row(id).querySelector('button');
const count = () => $('#checklistCount').textContent;
const banner = () => visible('#checklistSync');
const flush = () => new Promise((r) => setTimeout(r, 50));
const becomes = (fn, want) => vi.waitFor(() => expect(fn()).toEqual(want), WAIT);

const seen = (s, patch) => s.doc(DOC).set({ welcomeSeen: true, tourStep: null, tourDone: true, ...patch });
const biz = (s) => s.doc('settings/main').set({ businessName: 'Jordan Lee', rate: 100 });
const client = (s) => s.collection('clients').doc('c').set({ name: 'Acme', archived: false });
// long before the fake "today": outside any month filter a user would pick
const entry = (s) => s.collection('entries').doc('e').set({ clientId: 'c', clientName: 'Acme', date: '2024-02-03', seconds: 3600, createdAt: '2024-02-03T10:00:00.000Z' });
const invoice = (s) => s.collection('invoices').doc('i').set({ number: 1, clientId: 'c', clientName: 'Acme', month: '2024-02', totalHours: 1, total: 100, generatedAt: '2024-03-01T10:00:00.000Z' });
const ALL_LOCAL = [biz, client, entry, invoice];

/** A device past the welcome and the tour, holding what `seed` writes. */
function boot(seed = [], opts = {}) {
  return h.bootApp({ ...opts, before: async (s) => { await seen(s); for (const f of seed) await f(s); } });
}
/** Turns sync on from Settings on a device that already holds data: Merge. */
async function mergeSync(app) {
  $('#syncSignInBtn').click();
  await vi.waitFor(() => expect(visible('#syncFirstModal')).toBe(true), WAIT);
  $('#syncMergeBtn').click();
  await vi.waitFor(() => expect(app.rt.isRunning() && app.rt.info.phase).toBe('idle'), WAIT);
  await h.settle(app);
}
function failWrites(app) {
  const doc = app.store.doc.bind(app.store);
  return vi.spyOn(app.store, 'doc').mockImplementation((path) => {
    const ref = doc(path);
    return path === DOC ? { get: () => ref.get(), set: () => Promise.reject(new Error('disk full')) } : ref;
  });
}

// A tour left open keeps its window listeners.
afterEach(async () => {
  if (!visible('#tourDialog')) return;
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await flush();
});

describe('when it shows', () => {
  it('is hidden until the welcome is answered, then has the approved copy', async () => {
    await h.bootApp();
    expect(shown()).toBe(false);
    $('#welcomeDeviceOnlyBtn').click();
    await becomes(shown, true);
    expect($('#checklistSync h2').textContent).toBe('Sync desktop and web');
    expect($('#checklistSync p').textContent).toBe('Keep the same clients, hours and invoices on both, through your own Google Drive.');
    expect($('#checklistSyncBtn').textContent).toBe('Turn on sync');
    expect($('#checklist .card-title').textContent).toBe('Get set up');
    expect($('#checklistDismissBtn').getAttribute('aria-label')).toBe('Dismiss the getting-started list');
    expect(count()).toBe('0 of 5 done');
    expect(IDS.map((id) => row(id).querySelector('.checklist-label').textContent)).toEqual(LABELS);
    expect($('.checklist-bar').getAttribute('aria-hidden')).toBe('true');
    expect($('#checklistBar').style.width).toBe('0%');
    expect(h.server.calls).toEqual([]);
  });

  it('never shows for an existing user with everything done, and remembers that', async () => {
    const app = await h.bootApp({ platform: 'desktop', before: async (s, control) => {
      for (const f of ALL_LOCAL) await f(s);
      await control.enableSync();
    } });
    expect(shown()).toBe(false);
    await vi.waitFor(async () => expect((await docOf(app.store, DOC)).completedAt).toEqual(expect.any(String)), WAIT);
  });

  it('shows an existing user with something missing what is left', async () => {
    const app = await h.bootApp({ before: async (s) => { await client(s); await entry(s); } });
    expect(shown()).toBe(true);
    expect(done()).toEqual(['client', 'hours']);
    expect(startButtons()).toEqual(['business']);
    expect((await docOf(app.store, DOC)).completedAt).toBeNull();
  });
});

describe('ticks from real data', () => {
  it('ticks each item as the data appears, the next one moving on', async () => {
    const app = await boot();
    const steps = [[biz, 'client'], [client, 'hours'], [entry, 'invoice'], [invoice, 'sync']];
    expect(startButtons()).toEqual(['business']);
    for (let i = 0; i < steps.length; i++) {
      const [write, next] = steps[i];
      await write(app.store);
      await becomes(count, `${i + 1} of 5 done`);
      expect(done()).toEqual(IDS.slice(0, i + 1));
      expect(startButtons()).toEqual([next]);
      expect(row(next).classList.contains('next')).toBe(true);
      expect($('#checklistBar').style.width).toBe(`${(i + 1) * 20}%`);
    }
    expect(row('business').querySelector('.checklist-done-text').hidden).toBe(false);
    expect(row('sync').querySelector('.checklist-done-text').hidden).toBe(true);
    expect(start('sync').getAttribute('aria-label')).toBe('Start: Turn on Google Drive sync');
  });

  it('counts an entry that the Recent entries filter leaves out', async () => {
    const app = await boot([client]);
    $('#entriesMonth').value = '2026-10';
    $('#entriesMonth').dispatchEvent(new Event('change', { bubbles: true }));
    await entry(app.store);
    await becomes(done, ['client', 'hours']);
    expect(app.state.entries).toEqual([]);
  });

  it('unticks an item whose data goes away', async () => {
    const app = await boot([client]);
    await app.store.collection('clients').doc('c').remove();
    await becomes(done, []);
  });

  it('ticks what arrives by sync from another device', async () => {
    const other = await h.headless('Laptop');
    const app = await boot([], { platform: 'desktop' });
    await h.signInAndSync(app);
    expect(done()).toEqual(['sync']);
    await client(other.store);
    await entry(other.store);
    await h.syncAll(app, other);
    await becomes(done, ['client', 'hours', 'sync']);
  });
});

describe('Start', () => {
  it.each([
    [[], 'business', 'settings', '#setBizName'],
    [[biz], 'client', 'clients', '#clientName'],
    [[biz, client], 'hours', 'track', '#timerClient'],
    [[biz, client, entry], 'invoice', 'invoices', '#invClient']
  ])('%#: leads to the right field', async (seed, id, wantView, field) => {
    await boot(seed);
    expect(start(id).textContent).toBe('Start');
    expect(start(id).getAttribute('aria-label')).toBe('Start: ' + LABELS[IDS.indexOf(id)]);
    start(id).click();
    expect(view()).toBe(wantView);
    expect(document.activeElement).toBe($(field));
  });

  it('goes to the description of a timer that is already running', async () => {
    await boot([biz, client]);
    $('#startTimerBtn').click();
    await becomes(() => $('#timerIdle').hidden, true);
    start('hours').click();
    expect(document.activeElement).toBe($('#timerActiveNote'));
  });
});

describe('sync banner', () => {
  it('is there only while sync is off', async () => {
    const app = await boot([client], { platform: 'desktop' });
    expect(banner()).toBe(true);
    await mergeSync(app);
    await becomes(banner, false);
    expect(done()).toContain('sync');
    expect(shown()).toBe(true);
  });

  it.each([
    ['the banner', () => $('#checklistSyncBtn').click()],
    ['the Start of the sync item', () => start('sync').click()]
  ])('%s signs in inside the click and opens the sync card', async (_, press) => {
    const app = await boot(ALL_LOCAL, { platform: 'web' });
    press();
    expect(app.auth.signIns).toBe(1);
    expect(view()).toBe('settings');
    expect(document.activeElement).toBe($('#syncCard'));
  });
});

describe('completion', () => {
  it('stores completedAt once, and the list stays away after a delete', async () => {
    const app = await boot(ALL_LOCAL, { platform: 'desktop' });
    const changes = [];
    (await import('../../src/ui/onboarding.js')).onOnboardingChange((o) => changes.push(o.completedAt));
    await mergeSync(app);
    await becomes(shown, false);
    await vi.waitFor(() => expect(changes).toHaveLength(1), WAIT); // told right after the write, so the doc is there
    const at = changes[0];
    expect((await docOf(app.store, DOC)).completedAt).toBe(at);
    expect(new Date(at).toISOString()).toBe(at);
    await app.store.collection('clients').doc('c').remove();
    await app.rt.syncNow();
    await flush();
    expect(changes).toEqual([at]);
    expect(shown()).toBe(false);
    await h.bootApp({ platform: 'desktop', factory: app.factory, auth: app.auth });
    expect(shown()).toBe(false);
  });

  it('only logs a failed write, and does not retry in a loop', async () => {
    const app = await boot([biz, client, entry], { platform: 'desktop' });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const spy = failWrites(app);
    await invoice(app.store);
    await mergeSync(app);
    await app.rt.syncNow();
    await flush();
    expect(shown()).toBe(false);
    expect(log.mock.calls.filter((c) => c[0] === 'The finished checklist was not stored')).toHaveLength(1);
    expect(spy.mock.calls.filter((c) => c[0] === DOC).length).toBeLessThan(5);
  });
});

describe('dismiss', () => {
  it('hides the list and the banner at once, for good, with the focus on the current screen', async () => {
    const app = await boot();
    $('#checklistDismissBtn').focus();
    $('#checklistDismissBtn').click();
    expect(shown()).toBe(false);
    expect(banner()).toBe(false);
    expect(document.activeElement).toBe($('.nav-item.active'));
    await vi.waitFor(async () => expect((await docOf(app.store, DOC)).checklistDismissed).toBe(true), WAIT);
    await h.bootApp({ factory: app.factory });
    expect(shown()).toBe(false);
  });

  it('comes back with a message when it could not be stored', async () => {
    const app = await boot();
    failWrites(app);
    $('#checklistDismissBtn').focus();
    $('#checklistDismissBtn').click();
    expect(shown()).toBe(false);
    await becomes(shown, true);
    expect(banner()).toBe(true);
    expect($('#toast').textContent).toBe('Could not dismiss the getting-started list: disk full');
    expect(document.activeElement).toBe($('#checklistDismissBtn'));
  });
});

describe('redraws and focus', () => {
  it('leaves the page alone when a change makes no difference', async () => {
    const app = await boot([client], { platform: 'desktop' });
    await mergeSync(app);
    await flush();
    const mutations = [];
    const observer = new MutationObserver((list) => mutations.push(...list));
    observer.observe($('#checklist'), { subtree: true, childList: true, attributes: true, characterData: true });
    await app.rt.syncNow();
    await app.store.collection('clients').doc('d').set({ name: 'Second' });
    await h.settle(app);
    await flush();
    observer.disconnect();
    expect(mutations).toEqual([]);
  });

  it('moves the focus to the new Start button when its item ticks', async () => {
    const app = await boot();
    start('business').focus();
    await biz(app.store);
    await becomes(() => document.activeElement === start('client'), true);
  });

  it('does not take the focus from elsewhere', async () => {
    const app = await boot();
    $('#timerNote').focus();
    await biz(app.store);
    await becomes(count, '1 of 5 done');
    expect(document.activeElement).toBe($('#timerNote'));
  });
});
