// Phase 8 feature 5: the guided tour, in the real app over a fake Google Drive
// (tests/helpers/onboardingApp.js). jsdom has no layout: positions come from a
// stubbed getBoundingClientRect.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { useOnboardingApp, WAIT, $, visible, docOf } from '../helpers/onboardingApp.js';
import { TOUR_STEPS, placeCoachMark } from '../../src/ui/onboardingModel.js';

const h = useOnboardingApp();
const DOC = 'local/onboarding';
const COPY = [
  ['settings', '#bizCard', 'Your business details', 'Add your business details', 'Your name and email go at the top of every invoice. Fill them in once, and Billable reuses them.'],
  ['clients', '#clientFormCard', 'Add a client', 'Add the people you bill', 'Each client keeps their own hours, expenses and invoices. A name is enough to start.'],
  ['track', '#timerCard', 'Start Timer', 'Track time as you work', 'Pick a client and start the timer. If you forget, log the hours by hand just below.'],
  ['invoices', '#invGenerateCard', 'Generate an invoice', 'Turn a month into an invoice', 'Choose a client and a month, check the preview, then save the PDF. Tax is worked out for you.'],
  ['track', '#syncBadge', 'This device only', 'Pick up where you left off', 'This badge shows whether your work is synced. Turn on sync, then open Billable on the web or another computer to carry on there.']
];

const tourOpen = () => visible('#tourDialog');
const view = () => $('.view.active').id.replace('view-', '');
const step = () => (tourOpen() ? Number($('#tourStepText').textContent.match(/^Step (\d) of 5$/)[1]) : null);
const buttons = () => [...document.querySelectorAll('#tourDialog button')].filter((b) => !b.hidden).map((b) => b.textContent);
const next = (n = 1) => { for (let i = 0; i < n; i++) $('#tourNextBtn').click(); };
const key = (k, opts = {}) => {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts });
  document.activeElement.dispatchEvent(e);
  return e;
};
/** Lets every queued promise and store write run. */
const flush = () => new Promise((r) => setTimeout(r, 50));
const stored = (app, want) => vi.waitFor(async () => expect(await docOf(app.store, DOC)).toMatchObject(want), WAIT);
const waitTour = () => vi.waitFor(() => expect(tourOpen()).toBe(true), WAIT);
const onboarding = () => import('../../src/ui/onboarding.js');
const seenDoc = (patch) => (s) => s.doc(DOC).set({ welcomeSeen: true, ...patch });

// A tour left open keeps its window listeners, which would move the next test's elements.
afterEach(async () => {
  if (!tourOpen()) return;
  key('Escape');
  await flush();
});

/** First launch, "Use on this device only", tour on screen. */
async function firstRun(opts) {
  const app = await h.bootApp(opts);
  $('#welcomeDeviceOnlyBtn').click();
  await waitTour();
  return app;
}
/** A launch that resumes at `tourStep`. */
async function resumeAt(tourStep, opts = {}) {
  const { before, ...rest } = opts;
  return h.bootApp({ ...rest, before: async (s, control) => { await seenDoc({ tourStep })(s); if (before) await before(s, control); } });
}
function failWrites(app) {
  const doc = app.store.doc.bind(app.store);
  return vi.spyOn(app.store, 'doc').mockImplementation((path) => {
    const ref = doc(path);
    return path === DOC ? { get: () => ref.get(), set: () => Promise.reject(new Error('disk full')) } : ref;
  });
}

describe('start', () => {
  it('starts at step 1 when the welcome closes, without a write of its own', async () => {
    const app = await h.bootApp();
    expect(tourOpen()).toBe(false);
    const changes = [];
    (await onboarding()).onOnboardingChange((o) => changes.push(o.tourStep));
    $('#welcomeDeviceOnlyBtn').click();
    await waitTour();
    await flush();
    expect(step()).toBe(1);
    expect(changes).toEqual([1]);
    expect(await docOf(app.store, DOC)).toMatchObject({ tourStep: 1, tourDone: false });
    expect(h.server.calls).toEqual([]);
  });

  it.each([2, 5])('resumes at the stored step %i', async (n) => {
    await resumeAt(n);
    expect(step()).toBe(n);
    expect(view()).toBe(COPY[n - 1][0]);
    $(n === 5 ? '#tourFinishBtn' : '#tourSkipBtn').click();
    expect(view()).toBe('track');
    expect(document.activeElement).toBe($('.nav-item.active'));
  });

  it('does not start when it was finished, never started, or the user is an existing one', async () => {
    await h.bootApp({ before: seenDoc({ tourStep: null, tourDone: true }) });
    expect(tourOpen()).toBe(false);
    await h.bootApp({ before: (s) => s.collection('clients').doc('c').set({ name: 'Acme' }) });
    await flush();
    expect(tourOpen()).toBe(false);
  });
});

describe('steps', () => {
  it('has the five approved steps in order, on the right view and target', async () => {
    const app = await firstRun();
    expect(COPY).toHaveLength(TOUR_STEPS);
    for (let i = 0; i < COPY.length; i++) {
      const [v, target, contains, title, body] = COPY[i];
      expect($('#tourStepText').textContent).toBe(`Step ${i + 1} of 5`);
      expect($('#tourTitle').textContent).toBe(title);
      expect($('#tourBody').textContent).toBe(body);
      expect(view()).toBe(v);
      expect($(target).textContent).toContain(contains);
      expect(document.querySelectorAll('#tourProgress span')).toHaveLength(5);
      expect(document.querySelectorAll('#tourProgress .on')).toHaveLength(i + 1);
      expect(buttons()).toEqual(i === 0 ? ['Skip tour', 'Next'] : i < 4 ? ['Skip tour', 'Back', 'Next'] : ['Back', 'Finish', 'Turn on sync']);
      expect(document.activeElement).toBe($('#tourTitle'));
      await stored(app, { tourStep: i + 1, tourDone: false });
      if (i < 4) next();
    }
    for (let i = 4; i >= 1; i--) {
      $('#tourBackBtn').click();
      expect(step()).toBe(i);
      expect(document.activeElement).toBe($('#tourTitle'));
    }
    await stored(app, { tourStep: 1 });
  });

  it.each([
    ['Skip tour', 2, () => $('#tourSkipBtn').click()],
    ['Esc', 3, () => key('Escape')],
    ['Finish', 4, () => $('#tourFinishBtn').click()],
    ['Esc on the last step', 4, () => key('Escape')]
  ])('%s: ends it for good, back on Track with the focus there', async (_, moves, act) => {
    const app = await firstRun();
    next(moves);
    act();
    expect(tourOpen()).toBe(false);
    expect(view()).toBe('track');
    expect(document.activeElement).toBe($('.nav-item[data-view="track"]'));
    await stored(app, { welcomeSeen: true, tourStep: null, tourDone: true });
    await flush();
    expect(tourOpen()).toBe(false);
    await h.bootApp({ factory: app.factory });
    expect(tourOpen()).toBe(false);
  });
});

describe('own writes and quick clicks', () => {
  it('late writes neither move nor reopen it', async () => {
    const app = await firstRun();
    next(3);
    expect(step()).toBe(4);
    await flush(); // the writes of 2 and 3 land while 4 is shown
    expect(step()).toBe(4);
    $('#tourBackBtn').click();
    $('#tourSkipBtn').click(); // the write of 3 lands after the end
    await stored(app, { tourStep: null, tourDone: true });
    await (await onboarding()).updateOnboarding({ checklistDismissed: true });
    await flush();
    expect(tourOpen()).toBe(false);
  });

  it('the second click of a double click is dropped; ending twice writes once', async () => {
    const app = await firstRun();
    $('#tourNextBtn').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    $('#tourNextBtn').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
    expect(step()).toBe(2);
    const changes = [];
    (await onboarding()).onOnboardingChange((o) => changes.push(o.tourStep));
    await flush();
    changes.length = 0;
    $('#tourSkipBtn').click();
    $('#tourSkipBtn').click();
    $('#tourNextBtn').click();
    await stored(app, { tourStep: null });
    await flush();
    expect(changes).toEqual([null]);
    expect(view()).toBe('track');
  });

  it('failed writes do not break it, and it does not come back in this run', async () => {
    const app = await firstRun();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const spy = failWrites(app);
    next(2);
    expect(step()).toBe(3);
    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(2), WAIT);
    expect(step()).toBe(3);
    $('#tourSkipBtn').click();
    expect(tourOpen()).toBe(false);
    await vi.waitFor(() => expect($('#toast').textContent).toBe('Could not save that you have seen the tour: disk full'), WAIT);
    spy.mockRestore();
    await (await onboarding()).updateOnboarding({ checklistDismissed: true });
    await flush();
    expect(tourOpen()).toBe(false);
  });
});

describe('Replay tour', () => {
  async function settingsScreen() {
    const app = await h.bootApp({ before: seenDoc({ tourDone: true }) });
    $('.nav-item[data-view="settings"]').click();
    $('#replayTourBtn').focus();
    return app;
  }

  it('is the last card of Settings; restarts at 1 and ends on Settings with the focus on the button', async () => {
    const app = await settingsScreen();
    expect($('#view-settings').lastElementChild.contains($('#replayTourBtn'))).toBe(true);
    for (let round = 0; round < 2; round++) {
      $('#replayTourBtn').click();
      $('#replayTourBtn').click();
      await waitTour();
      await stored(app, { tourStep: 1 });
      expect(step()).toBe(1);
      next(4);
      $('#tourFinishBtn').click();
      expect(view()).toBe('settings');
      expect(document.activeElement).toBe($('#replayTourBtn'));
      await stored(app, { tourStep: null, tourDone: true });
      await flush();
      expect(tourOpen()).toBe(false);
    }
  });

  it('works when nothing can be stored', async () => {
    const app = await settingsScreen();
    failWrites(app);
    $('#replayTourBtn').click();
    await waitTour();
    expect(step()).toBe(1);
  });
});

describe('dialog', () => {
  it('is a labelled modal; the page is covered, not inert', async () => {
    await firstRun();
    const d = $('#tourDialog');
    expect(d.getAttribute('role')).toBe('dialog');
    expect(d.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(d.getAttribute('aria-labelledby'))).toBe($('#tourTitle'));
    expect(document.getElementById(d.getAttribute('aria-describedby'))).toBe($('#tourBody'));
    expect($('#tourProgress').getAttribute('aria-hidden')).toBe('true');
    expect($('.app').hasAttribute('inert')).toBe(false);
    expect($('.app').contains($('#tour'))).toBe(false);
    $('#tour').click(); // the scrim
    expect(step()).toBe(1);
  });

  it('keeps Tab inside', async () => {
    await firstRun();
    next();
    $('#tourNextBtn').focus();
    expect(key('Tab').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe($('#tourSkipBtn'));
    key('Tab', { shiftKey: true });
    expect(document.activeElement).toBe($('#tourNextBtn'));
  });
});

describe('Turn on sync', () => {
  const ended = async (app) => {
    expect(tourOpen()).toBe(false);
    expect(view()).toBe('settings');
    await stored(app, { tourStep: null, tourDone: true });
  };

  it('not configured: opens the sync card, nothing else', async () => {
    const app = await resumeAt(5);
    $('#tourSyncBtn').click();
    await ended(app);
    expect(document.activeElement).toBe($('#syncCard'));
    expect(visible('#syncNotConfigured')).toBe(true);
  });

  it('signed out (web): the sign-in starts inside the click, then sync is on', async () => {
    const app = await resumeAt(5, { platform: 'web' });
    $('#tourSyncBtn').click();
    expect(app.auth.signIns).toBe(1);
    await ended(app);
    await vi.waitFor(() => expect(app.rt.isRunning()).toBe(true), WAIT);
    await h.settle(app);
    expect(app.auth.signIns).toBe(1);
    expect(view()).toBe('settings');
  });

  it('signed in, no data: turns sync on without another sign-in', async () => {
    const app = await resumeAt(5, { platform: 'desktop', auth: h.mainAuth({ signedIn: true }) });
    expect(buttons()).toContain('Turn on sync');
    $('#tourSyncBtn').click();
    await ended(app);
    await vi.waitFor(() => expect(app.control.isSyncEnabled()).toBe(true), WAIT);
    await h.settle(app);
    expect(app.auth.signIns).toBe(0);
  });

  it('signed in, with data: the Merge / Replace dialog decides', async () => {
    const app = await resumeAt(5, {
      platform: 'desktop', auth: h.mainAuth({ signedIn: true }), before: (s) => s.collection('clients').doc('c').set({ name: 'Acme' })
    });
    $('#tourSyncBtn').click();
    await vi.waitFor(() => expect(visible('#syncFirstModal')).toBe(true), WAIT);
    await ended(app);
    expect(app.control.isSyncEnabled()).toBe(false);
  });

  it('a sign-in that is already running is not started again', async () => {
    const app = await resumeAt(5, { platform: 'web' });
    const letIn = app.auth.holdSignIn();
    $('#syncSignInBtn').click();
    $('#tourSyncBtn').click();
    await ended(app);
    expect(app.auth.signIns).toBe(1);
    letIn();
    await vi.waitFor(() => expect(app.rt.isRunning()).toBe(true), WAIT);
    await h.settle(app);
  });

  it('is hidden while sync is on, live, and the focus moves to Finish', async () => {
    const app = await resumeAt(5, { platform: 'desktop', auth: h.mainAuth({ signedIn: true }) });
    $('#tourSyncBtn').focus();
    await app.rt.connect('merge');
    expect(buttons()).toEqual(['Back', 'Finish']);
    expect($('#tourFinishBtn').classList.contains('btn-primary')).toBe(true);
    expect(document.activeElement).toBe($('#tourFinishBtn'));
    await app.rt.signOut();
    expect(buttons()).toEqual(['Back', 'Finish', 'Turn on sync']);
    expect($('#tourFinishBtn').classList.contains('btn-primary')).toBe(false);
  });
});

describe('position', () => {
  let rects;
  const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
  const size = (width, height) => { window.innerWidth = width; window.innerHeight = height; };
  const at = (sel) => [$(sel).style.left, $(sel).style.top];
  const original = [window.innerWidth, window.innerHeight];

  beforeEach(() => {
    size(1280, 800);
    rects = { tourDialog: rect(0, 0, 400, 240), bizCard: rect(276, 24, 900, 400), syncBadge: rect(16, 734, 204, 44) };
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function () { return rects[this.id] || rect(276, 100, 900, 200); });
  });
  afterEach(() => { size(...original); delete Element.prototype.scrollIntoView; delete globalThis.ResizeObserver; });

  it('surrounds the target, and follows it on resize and scroll until the end', async () => {
    await firstRun();
    expect(at('#tourSpot')).toEqual(['270px', '18px']);
    expect([$('#tourSpot').style.width, $('#tourSpot').style.height, $('#tourSpot').style.borderRadius]).toEqual(['912px', '412px', '18px']);
    expect(at('#tourDialog')).toEqual(['526px', '446px']);
    expect($('#tourCaret').dataset.side).toBe('below');

    rects.bizCard = rect(16, 300, 358, 200);
    size(390, 844);
    window.dispatchEvent(new Event('resize'));
    expect(at('#tourSpot')).toEqual(['10px', '294px']);
    expect($('#tourDialog').style.top).toBe('522px');

    rects.bizCard = rect(16, 200, 358, 200);
    window.dispatchEvent(new Event('scroll'));
    expect(at('#tourSpot')).toEqual(['10px', '194px']);

    $('#tourSkipBtn').click();
    rects.bizCard = rect(0, 0, 10, 10);
    window.dispatchEvent(new Event('resize'));
    expect(at('#tourSpot')).toEqual(['10px', '194px']);
  });

  it('step 5 is to the right of the badge', async () => {
    await resumeAt(5);
    expect(at('#tourDialog')).toEqual(['242px', '548px']);
    expect($('#tourCaret').dataset.side).toBe('right');
    expect($('#tourSpot').style.borderRadius).toBe('14px');
  });

  it('follows a target that changes size, when the browser can tell', async () => {
    let notify;
    const seen = new Set();
    globalThis.ResizeObserver = class {
      constructor(cb) { notify = cb; }
      observe(el) { seen.add(el.id); }
      disconnect() { seen.clear(); }
    };
    await firstRun();
    expect([...seen]).toContain('bizCard');
    rects.bizCard = rect(276, 24, 900, 300);
    notify();
    expect($('#tourSpot').style.height).toBe('312px');
    next();
    expect([...seen]).toContain('clientFormCard');
    expect([...seen]).not.toContain('bizCard');
    $('#tourSkipBtn').click();
    expect(seen.size).toBe(0);
  });

  it('scrolls only to a target that does not fit, and never smoothly', async () => {
    const calls = [];
    Element.prototype.scrollIntoView = function (o) { calls.push([this.id, o]); };
    rects.bizCard = rect(276, 900, 900, 400);
    await firstRun();
    expect(calls).toEqual([['bizCard', { block: 'start' }]]);
    next();
    expect(calls).toHaveLength(1);
  });

  it('brings a half-hidden target back when the width changes, not when only the height does', async () => {
    const calls = [];
    Element.prototype.scrollIntoView = function () { calls.push(this.id); };
    await firstRun();
    expect(calls).toEqual([]);
    rects.bizCard = rect(16, 700, 358, 400); // stacked: only its top is on screen
    size(1280, 760);
    window.dispatchEvent(new Event('resize'));
    expect(calls).toEqual([]);
    size(390, 760);
    window.dispatchEvent(new Event('resize'));
    expect(calls).toEqual(['bizCard']);
  });

  it('animates only when motion is welcome', () => {
    const css = readFileSync('src/style.css', 'utf8').split('/* Phase 8: guided tour.')[1].split('/* Phase 8:')[0];
    const [always, motion] = css.split('@media (prefers-reduced-motion: no-preference)');
    expect(always).not.toMatch(/animation|transition|smooth/);
    expect(motion).toContain('animation');
  });
});

describe('placeCoachMark', () => {
  const box = (left, top, width, height) => ({ left, top, right: left + width, bottom: top + height });
  const place = (target, viewport, mark = [400, 240], side) =>
    placeCoachMark({ target, mark: { width: mark[0], height: mark[1] }, viewport: { width: viewport[0], height: viewport[1] }, side });

  it('goes below, then above, then right, centred on the target', () => {
    expect(place(box(276, 100, 900, 200), [1280, 800])).toEqual({ side: 'below', left: 526, top: 322, fits: true, caret: { left: 726, top: 322 } });
    expect(place(box(276, 400, 900, 300), [1280, 800])).toEqual({ side: 'above', left: 526, top: 138, fits: true, caret: { left: 726, top: 378 } });
    expect(place(box(10, 100, 300, 600), [1280, 800])).toEqual({ side: 'right', left: 332, top: 280, fits: true, caret: { left: 332, top: 400 } });
  });

  it('the badge: right of it when there is room, below it on a phone', () => {
    expect(place(box(16, 734, 204, 44), [1280, 800], [400, 260], 'right')).toEqual({ side: 'right', left: 242, top: 528, fits: true, caret: { left: 242, top: 756 } });
    expect(place(box(14, 102, 362, 44), [390, 844], [366, 260], 'right')).toMatchObject({ side: 'below', left: 12, top: 168 });
  });

  it('without room it covers the lower part of the target, or the upper part of a low one', () => {
    expect(place(box(276, 24, 708, 406), [1024, 560])).toMatchObject({ side: 'below', top: 308, fits: false, caret: { top: 308 } });
    expect(place(box(276, 200, 708, 340), [1024, 400])).toMatchObject({ side: 'above', top: 12, fits: false });
  });

  it('has no caret when the target is off the screen', () => {
    expect(place(box(276, -500, 900, 400), [1280, 800]).caret).toBe(null);
    expect(place(box(276, 900, 900, 400), [1280, 800]).caret).toBe(null);
  });

  it('is always inside the viewport, whatever the target', () => {
    for (const [w, hgt] of [[1280, 800], [1024, 560], [390, 844], [320, 480], [740, 340]]) {
      const mark = [Math.min(400, w - 24), Math.min(300, hgt - 24)];
      for (let x = -600; x <= w + 200; x += 170) for (let y = -900; y <= hgt + 200; y += 130) for (const tall of [44, 400, 1500]) for (const side of [undefined, 'right']) {
        const p = place(box(x, y, 300, tall), [w, hgt], mark, side);
        expect(p.left >= 12 && p.left + mark[0] <= w - 12 && p.top >= 12 && p.top + mark[1] <= hgt - 12).toBe(true);
        if (p.caret) expect(p.caret.left >= p.left && p.caret.left <= p.left + mark[0] && p.caret.top >= p.top && p.caret.top <= p.top + mark[1]).toBe(true);
      }
    }
  });
});
