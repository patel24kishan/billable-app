// Pure helpers for the Drive sync UI (Phase 7, feature 7). No DOM, no store.
// ui/sync.js renders what these return; tests/unit/sync7-ui-model.test.js covers them.

/** "just now", "3 s ago", "4 min ago", "2 h ago", "5 d ago" for a past time (ms) relative to now (ms). */
export function formatAgo(thenMs, nowMs) {
  if (typeof thenMs !== 'number' || !isFinite(thenMs)) return '';
  var s = Math.floor(Math.max(0, nowMs - thenMs) / 1000);
  if (s < 1) return 'just now';
  if (s < 60) return s + ' s ago';
  var m = Math.floor(s / 60);
  if (m < 60) return m + ' min ago';
  var h = Math.floor(m / 60);
  if (h < 24) return h + ' h ago';
  return Math.floor(h / 24) + ' d ago';
}

/** "in 12 s", "in 3 min" for a future time (ms); "now" when it is due. */
export function formatIn(atMs, nowMs) {
  if (typeof atMs !== 'number' || !isFinite(atMs)) return '';
  var s = Math.ceil((atMs - nowMs) / 1000);
  if (s <= 0) return 'now';
  if (s < 60) return 'in ' + s + ' s';
  return 'in ' + Math.ceil(s / 60) + ' min';
}

function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

/**
 * What the status line, the nav dot and the card's error action show.
 * input: {
 *   configured   the platform can sign in at all (desktop client config / web client id)
 *   everEnabled  sync was turned on on this device at some point (local/sync exists)
 *   enabled      sync is on now (control.isSyncEnabled())
 *   signedIn     the Google account is signed in on this device (this session for web)
 *   phase        'idle' | 'signingIn' | 'connecting'
 *   status       the engine status ({ state, lastSyncedAt, lastError, pendingOps, nextRetryAt }) or null
 *   now          wall ms
 * }
 * returns { visible, dot, label, line, action }
 *   visible  false: the nav dot is not shown at all (sync never enabled, or not configured)
 *   dot      'off' (neutral) | 'ok' (green) | 'busy' (blue) | 'warn' (amber) | 'error' (red)
 *   label    short text for the dot's accessible name / tooltip
 *   line     the card's status line
 *   action   null | 'signIn' (resume after a reload, web) | 'signInAgain' (auth error)
 */
export function syncStatusView(input) {
  var i = input || {};
  var st = i.status || null;
  var now = typeof i.now === 'number' ? i.now : Date.now();
  var visible = !!(i.configured && (i.everEnabled || i.enabled));
  function out(dot, label, line, action) { return { visible: visible, dot: dot, label: label, line: line || label, action: action || null }; }

  if (!i.configured) return out('off', 'Sync is not set up', 'Sync is not set up on this device.');
  if (i.phase === 'signingIn') return out('busy', 'Signing in…');
  if (i.phase === 'connecting') return out('busy', 'Syncing…', 'Connecting to Google Drive…');
  if (!i.enabled) return out('off', 'Sync is off');
  if (!i.signedIn) return out('off', 'Sign in to resume sync', 'Sync is paused on this device. Sign in to resume sync.', 'signIn');
  if (!st) return out('off', 'Not synced yet');

  var pending = st.pendingOps > 0 ? ' (' + plural(st.pendingOps, 'change', 'changes') + ' waiting)' : '';
  var err = st.lastError || {};
  switch (st.state) {
    case 'syncing':
      return out('busy', 'Syncing…');
    case 'offline':
      return out('warn', 'Offline', 'Offline — changes will sync when you\'re back online' + pending);
    case 'backoff':
      return out('warn', 'Sync paused', 'Google Drive is busy or unreachable' + (err.message ? ' (' + err.message + ')' : '') +
        '. Retrying ' + (formatIn(st.nextRetryAt, now) || 'soon') + pending + '.');
    case 'error':
      if (err.code === 'auth') return out('error', 'Sync error: sign in again', 'Error: ' + (err.message || 'Google sign-in expired') + pending, 'signInAgain');
      if (err.code === 'op_too_large') return out('warn', 'Some changes did not sync', 'Error: ' + (err.message || 'some changes are too large to sync'));
      return out('error', 'Sync error', 'Error: ' + (err.message || err.code || 'unknown error') + pending);
    default:
      if (st.lastSyncedAt) {
        var ago = formatAgo(st.lastSyncedAt, now);
        return out('ok', 'Synced ' + ago, 'Synced ' + ago + pending);
      }
      return out('off', 'Not synced yet', 'Not synced yet' + pending);
  }
}

/** True when the device holds data that a first sync would publish (any synced record, or saved settings). */
export function hasLocalSyncedData(counts) {
  var c = counts || {};
  return (c.clients || 0) + (c.entries || 0) + (c.expenses || 0) + (c.invoices || 0) > 0 || !!c.settings;
}

/**
 * After a successful sign-in: 'resume' (sync is already on: just start),
 * 'merge' (nothing local to lose or publish: connect with merge silently),
 * 'ask' (show the Merge / Replace dialog).
 */
export function firstSyncAction(opts) {
  var o = opts || {};
  if (o.syncEnabled) return 'resume';
  return hasLocalSyncedData(o.counts) ? 'ask' : 'merge';
}

function numberValue(n) {
  var v = Number(n);
  return isFinite(v) ? v : 0;
}

/** The next invoice number that no invoice uses and that is not below settings.nextInvoiceNumber. */
export function nextFreeInvoiceNumber(invoices, nextInvoiceNumber) {
  var max = 0;
  (invoices || []).forEach(function(inv){ if (inv) max = Math.max(max, numberValue(inv.number)); });
  return Math.max(Math.floor(numberValue(nextInvoiceNumber)) || 1, max + 1);
}

/**
 * From groupDuplicateInvoiceNumbers() groups (each sorted oldest first): the
 * invoice to renumber in each group is the NEWEST one (the oldest keeps its
 * number). Returns { numbers: { '<number>': true }, newer: { <id>: true }, targets: [invoice] }.
 */
export function duplicateMarks(groups) {
  var numbers = {}, newer = {}, targets = [];
  (groups || []).forEach(function(g){
    if (!g || !g.invoices || g.invoices.length < 2) return;
    numbers[String(g.number)] = true;
    var last = g.invoices[g.invoices.length - 1];
    newer[last.id] = true;
    targets.push(last);
  });
  return { numbers: numbers, newer: newer, targets: targets };
}
