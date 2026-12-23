// Pure helpers for onboarding (welcome, guided tour, checklist, sync badge).
// No DOM, no store. tests/unit/onboarding8-model.test.js covers them.
// The state lives in local/onboarding (DOCS.onboarding), which never syncs.

import { formatAgo, syncStatusView, hasLocalSyncedData } from './syncModel.js';

export const TOUR_STEPS = 5;

/** A fresh onboarding doc (never shared, safe to mutate). */
export function defaultOnboarding() {
  return { welcomeSeen:false, tourStep:null, tourDone:false, checklistDismissed:false, completedAt:null };
}

function isTourStep(n) { return Number.isInteger(n) && n >= 1 && n <= TOUR_STEPS; }

/** Defaults merged with a stored doc (or null/undefined). Unknown keys are dropped. */
export function normalizeOnboarding(data) {
  var out = defaultOnboarding();
  var d = data || {};
  Object.keys(out).forEach(function(k){ if (d[k] !== undefined) out[k] = d[k]; });
  if (!isTourStep(out.tourStep)) out.tourStep = null;
  return out;
}

/** True only for a device that has not seen the welcome, holds no synced data and has sync off. */
export function shouldShowWelcome(opts) {
  var o = opts || {};
  return !normalizeOnboarding(o.onboarding).welcomeSeen && !hasLocalSyncedData(o.counts) && !o.syncEnabled;
}

/**
 * Welcome not seen, but the device already has data or sync on (an upgrade from
 * before onboarding). The caller then stores welcomeSeen = true.
 */
export function isExistingUser(opts) {
  var o = opts || {};
  return !normalizeOnboarding(o.onboarding).welcomeSeen && (hasLocalSyncedData(o.counts) || !!o.syncEnabled);
}

/**
 * The getting-started checklist. data: { settings, clients, entries, invoices,
 * syncEnabled } where clients, entries and invoices are counts.
 * returns [{ id, label, done, next }]; next marks the first item not done.
 */
export function checklistItems(data) {
  var d = data || {};
  var name = (d.settings && d.settings.businessName) || '';
  var items = [
    { id: 'business', label: 'Add your business details', done: String(name).trim() !== '' },
    { id: 'client', label: 'Add a client', done: d.clients >= 1 },
    { id: 'hours', label: 'Log your first hours', done: d.entries >= 1 },
    { id: 'invoice', label: 'Generate your first invoice', done: d.invoices >= 1 },
    { id: 'sync', label: 'Turn on Google Drive sync', done: !!d.syncEnabled }
  ];
  var found = false;
  items.forEach(function(item){
    item.next = !found && !item.done;
    if (item.next) found = true;
  });
  return items;
}

/** What the checklist card shows. returns { visible, items, done, total, percent, showSyncBanner } */
export function checklistView(opts) {
  var o = opts || {};
  var ob = normalizeOnboarding(o.onboarding);
  var items = checklistItems(o.data);
  var total = items.length;
  var done = items.filter(function(item){ return item.done; }).length;
  var visible = ob.welcomeSeen && !ob.checklistDismissed && !ob.completedAt && done < total;
  visible = !!visible;
  return {
    visible: visible,
    items: items,
    done: done,
    total: total,
    percent: Math.round(done / total * 100),
    showSyncBanner: visible && !(o.data && o.data.syncEnabled)
  };
}

/**
 * The tour after a button press. action: 'next' | 'back' | 'skip' | 'finish'.
 * returns { step, done }; step is null once the tour is over. An invalid step
 * counts as 1; an unknown action stays on the step.
 */
export function nextTourStep(step, action) {
  var s = isTourStep(step) ? step : 1;
  var over = { step: null, done: true };
  if (action === 'skip' || action === 'finish') return over;
  if (action === 'next') return s >= TOUR_STEPS ? over : { step: s + 1, done: false };
  if (action === 'back') return { step: Math.max(1, s - 1), done: false };
  return { step: s, done: false };
}

var MARK_GAP = 22;    // target to coach mark: the spotlight ring and the caret fit in between
var MARK_MARGIN = 12; // coach mark to the edge of the viewport
var CARET_INSET = 28; // the caret stays clear of the rounded corners

function clamp(n, min, max) { return Math.max(min, Math.min(n, max)); }

/**
 * Where the tour's coach mark goes. opts: { target: a DOMRect, mark: { width,
 * height }, viewport: { width, height }, side: 'right' = try that side first }.
 * Tries below, above, then right; when none has the room it covers a part of the
 * target. Always inside the viewport.
 * returns { side, left, top, fits, caret }; side is where the mark is, caret
 * { left, top } is the point on its edge facing the target (null: target off screen)
 */
export function placeCoachMark(opts) {
  var t = opts.target, m = opts.mark, v = opts.viewport;
  var room = {
    below: t.bottom + MARK_GAP + m.height + MARK_MARGIN <= v.height,
    above: t.top - MARK_GAP - m.height - MARK_MARGIN >= 0,
    right: t.right + MARK_GAP + m.width + MARK_MARGIN <= v.width
  };
  var order = opts.side === 'right' ? ['right', 'below', 'above'] : ['below', 'above', 'right'];
  var side = order.filter(function(s){ return room[s]; })[0];
  var fits = !!side;
  // Covering its lower part keeps the heading of the target readable.
  if (!side) side = t.top >= v.height / 2 ? 'above' : 'below';

  var midX = (t.left + t.right) / 2, midY = (t.top + t.bottom) / 2;
  var left = side === 'right' ? t.right + MARK_GAP : midX - m.width / 2;
  var top = side === 'right' ? midY - m.height / 2 : side === 'below' ? t.bottom + MARK_GAP : t.top - MARK_GAP - m.height;
  left = clamp(left, MARK_MARGIN, Math.max(MARK_MARGIN, v.width - MARK_MARGIN - m.width));
  top = clamp(top, MARK_MARGIN, Math.max(MARK_MARGIN, v.height - MARK_MARGIN - m.height));

  var caret = null;
  if (t.bottom > 0 && t.top < v.height && t.right > 0 && t.left < v.width) {
    caret = side === 'right'
      ? { left: left, top: clamp(midY, top + CARET_INSET, top + m.height - CARET_INSET) }
      : { left: clamp(midX, left + CARET_INSET, left + m.width - CARET_INSET), top: side === 'below' ? top : top + m.height };
  }
  return { side: side, left: left, top: top, fits: fits, caret: caret };
}

/**
 * The compact sync badge. input: exactly the input of syncStatusView.
 * returns { state, label, detail }
 *   state   'device' | 'syncing' | 'synced' | 'offline'
 *   label   short visible text
 *   detail  the precise reason (tooltip / accessible name)
 */
export function badgeState(input) {
  var i = input || {};
  var now = typeof i.now === 'number' ? i.now : Date.now();
  var detail = syncStatusView(Object.assign({}, i, { now: now })).label;
  function out(state, label) { return { state: state, label: label, detail: detail }; }
  function device() { return out('device', 'This device only'); }
  function syncing() { return out('syncing', 'Syncing…'); }
  function offline() { return out('offline', 'Offline'); }
  function synced(at) { return out('synced', 'Synced · ' + formatAgo(at, now)); }

  if (!i.configured) return device();
  if (i.phase === 'connecting') return syncing();
  if (!i.enabled) return device();
  var st = i.status;
  if (!i.signedIn || !st) return offline();

  switch (st.state) {
    case 'syncing':
      return syncing();
    case 'offline':
    case 'backoff':
      return offline();
    case 'error':
      // One oversized change does not stop the rest from syncing.
      if (st.lastError && st.lastError.code === 'op_too_large' && st.lastSyncedAt) return synced(st.lastSyncedAt);
      return offline();
    default:
      return st.lastSyncedAt ? synced(st.lastSyncedAt) : syncing();
  }
}

/* ---------------- restore on a new device ---------------- */
var ACTIVE_MS = 10 * 60 * 1000;

function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

/** The three count tiles of the Restore screen: [{ value: '1,204', label: 'Time entries' }]. */
export function countsView(counts) {
  var c = counts || {};
  function tile(n, one, many) { return { value: (n || 0).toLocaleString('en-US'), label: n === 1 ? one : many }; }
  return [tile(c.clients, 'Client', 'Clients'), tile(c.entries, 'Time entry', 'Time entries'), tile(c.invoices, 'Invoice', 'Invoices')];
}

/** "just now", "2 min ago", "5 hours ago", "3 days ago"; '' when unknown. A time in the future counts as now. */
export function lastSeenText(thenMs, nowMs) {
  if (typeof thenMs !== 'number' || !isFinite(thenMs)) return '';
  var min = Math.floor(Math.max(0, nowMs - thenMs) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return min + ' min ago';
  var h = Math.floor(min / 60);
  if (h < 24) return plural(h, 'hour', 'hours') + ' ago';
  return plural(Math.floor(h / 24), 'day', 'days') + ' ago';
}

/**
 * One row of "Your devices". device: { name, platform, lastSeen } of
 * previewRemote(). returns { icon: 'desktop' | 'web' | 'other', name, detail, active }
 */
export function deviceView(device, nowMs) {
  var d = device || {};
  var known = d.platform === 'desktop' || d.platform === 'web';
  var app = d.platform === 'desktop' ? 'Desktop app' : d.platform === 'web' ? 'Web app' : 'Billable';
  var ago = lastSeenText(d.lastSeen, nowMs);
  return {
    icon: known ? d.platform : 'other',
    name: String(d.name || '').trim() || 'Unnamed device',
    detail: app + (ago ? ' · Last synced ' + ago : ''),
    // both ways: a device whose clock is far ahead is not active for days
    active: ago !== '' && Math.abs(nowMs - d.lastSeen) <= ACTIVE_MS
  };
}

function reason(err) { return (err && err.message) || 'unknown error'; }

/** Why looking in Google Drive failed, for the welcome. err: a transport error. */
export function previewErrorText(err) {
  var code = err && err.code;
  if (code === 'offline') return 'You\'re offline, so Billable can\'t look in your Google Drive. Connect to the internet and try again.';
  if (code === 'auth') return 'Your Google sign-in is no longer valid. Sign in again.';
  return 'Could not look in your Google Drive: ' + reason(err);
}

/** Why a restore has not finished; the engine keeps trying (except after 'auth'). status: the engine status. */
export function restoreErrorText(status) {
  var st = status || {};
  var err = st.lastError || {};
  if (err.code === 'auth') return 'Your Google sign-in is no longer valid, so your data is not on this device yet. Go back and sign in again.';
  var again = ' Billable keeps trying, or you can try again now.';
  if (st.state === 'offline') return 'You\'re offline, so your data is not on this device yet.' + again;
  return 'The restore has not finished (' + reason(err) + ').' + again;
}
