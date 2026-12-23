// Drive sync UI (Phase 7, feature 7): the Settings "Sync with Google Drive"
// card, the sidebar sync badge (Phase 8), the nav status dot, the first-sync dialog (Merge / Replace) and the
// duplicate-invoice-number warning. The wiring (engine, account, platform)
// lives in src/sync/runtime.js; this module only draws it and handles clicks.
// With sync never set up, the card says so and nothing else changes.
import { $, esc } from './dom.js';
import { toast } from './toast.js';
import { state } from '../state.js';
import { goToView } from './nav.js';
import { confirmDialog } from './dialogs.js';
import { renderInvoices } from './invoices.js';
import { createSyncRuntime, localDataCounts } from '../sync/runtime.js';
import { groupDuplicateInvoiceNumbers } from '../sync/duplicates.js';
import { COLLECTIONS, DOCS } from '../lib/schema.js';
import { syncStatusView, formatAgo, firstSyncAction, duplicateMarks, nextFreeInvoiceNumber } from './syncModel.js';
import { badgeState } from './onboardingModel.js';
import { monthLabel } from '../domain/dates.js';

var TICK_MS = 5000;
var ticker = null;
var lastState = null;
var lastEverOn = false;
var dupSeq = 0;
var firstModalReturn = null;
var firstModalDecide = null; // resolves askFirstSync()

function rt(){ return state.sync; }
function invNo(n){ return '#'+String(n).padStart(4,'0'); }

/** The one input behind both syncStatusView and badgeState. */
function viewInput(){
  var r=rt();
  if(!r) return { configured:false };
  var i=r.info;
  return {
    configured:i.configured, everEnabled:i.everEnabled, enabled:r.control ? r.control.isSyncEnabled() : false,
    signedIn:i.signedIn, phase:i.phase, status:r.isRunning() ? r.status() : null, now:Date.now()
  };
}

// Not a live region: the relative time ticks every few seconds.
function renderBadge(input){
  var badge=badgeState(input);
  var el=$('#syncBadge'), text=$('#syncBadgeText');
  el.dataset.state=badge.state;
  if(text.textContent!==badge.label) text.textContent=badge.label;
  el.title='Sync: '+badge.detail;
  // the accessible name starts with the visible text
  el.setAttribute('aria-label', badge.label+(badge.detail!==badge.label ? '. '+badge.detail : '')+'. Open sync settings.');
}

function syncTicker(){
  var r=rt();
  var want=!!(r && r.isRunning());
  if(want && !ticker) ticker=setInterval(render, TICK_MS);
  else if(!want && ticker){ clearInterval(ticker); ticker=null; }
}

function renderStatusLine(view){
  var el=$('#syncStatusLine');
  var st=rt() && rt().isRunning() ? rt().status() : null;
  if(view.dot==='ok' && st && st.lastSyncedAt){
    // the ticking relative time is not re-announced every few seconds
    var ago=formatAgo(st.lastSyncedAt, Date.now());
    var rest=view.line.slice(('Synced '+ago).length);
    el.innerHTML='Synced <span aria-hidden="true">'+esc(ago)+'</span>'+esc(rest);
  } else if(el.textContent!==view.line){
    el.textContent=view.line;
  }
}

/** Redraws the card, the sidebar badge and the nav dot from the runtime. */
export function render(){
  var r=rt();
  var input=viewInput();
  var view=syncStatusView(input);
  renderBadge(input);
  var nav=$('#navSyncBtn');
  nav.hidden=!view.visible;
  nav.dataset.dot=view.dot;
  nav.title='Sync: '+view.label;
  nav.setAttribute('aria-label','Sync status: '+view.label+'. Open sync settings.');
  $('#navSyncLabel').textContent='Sync status: '+view.label;

  var i=r && r.info;
  var configured=!!(i && i.configured);
  var signingIn=configured && i.phase==='signingIn';
  var signedIn=configured && !signingIn && i.signedIn;
  var enabled=!!(r && r.control && r.control.isSyncEnabled());
  $('#syncNotConfigured').hidden=configured;
  $('#syncSigningIn').hidden=!signingIn;
  $('#syncSignedOut').hidden=!configured || signingIn || signedIn;
  $('#syncSignedIn').hidden=!signedIn;
  if(signingIn) $('#syncSigningInText').textContent = i.platform==='desktop' ? 'Finish signing in in your browser…' : 'Waiting for Google sign-in…';
  if(configured && !signingIn && !signedIn){
    $('#syncSignedOutText').textContent = enabled ? 'Sync is paused on this device. Sign in to resume sync.' : 'Sign in with your Google account to turn on sync.';
  }
  if(signedIn){
    $('#syncEmail').textContent=i.email||'your Google account';
    $('#syncPersistNote').hidden = !(i.platform==='desktop' && !i.persisted);
    var connecting=i.phase==='connecting';
    $('#syncOffBox').hidden = enabled || connecting;
    $('#syncStatusRow').hidden = !enabled && !connecting;
    $('#syncStatusRow').dataset.dot=view.dot;
    renderStatusLine(view);
    $('#syncErrorActions').hidden = view.action!=='signInAgain';
    var st=r.isRunning() ? r.status() : null;
    $('#syncNowBtn').disabled = !r.isRunning() || connecting || !!(st && st.state==='syncing');
    $('#syncNowBtn').textContent = st && st.state==='syncing' ? 'Syncing…' : 'Sync now';
  }
  syncTicker();
}

function onRuntimeChange(){
  render();
  var r=rt(); if(!r) return;
  var s=r.isRunning() ? r.status().state : null;
  if(s!==lastState){
    lastState=s;
    if(s && s!=='syncing') refreshRejected();
  }
  // Applied invoices re-check through the invoices snapshot; this covers sync being turned on.
  var ever=syncEverOn();
  if(ever!==lastEverOn){ lastEverOn=ever; checkDuplicates(); }
}

var REJECT_KIND={ clients:'Client', entries:'Time entry', expenses:'Expense', invoices:'Invoice', settings:'Settings' };
function refreshRejected(){
  var r=rt(); if(!r) return Promise.resolve();
  return r.rejectedOps().then(function(list){
    var box=$('#syncRejected');
    if(!list || !list.length){ box.hidden=true; return; }
    $('#syncRejectedTitle').textContent=list.length+(list.length===1?' change is':' changes are')+' too large to sync and stay on this device only:';
    $('#syncRejectedList').innerHTML=list.slice(-10).reverse().map(function(op){
      var what=(REJECT_KIND[op.collection]||op.collection)+' '+op.id;
      var why=op.reason==='blob_too_large' ? 'its receipt image is too large' : 'too large';
      var mb=op.bytes ? ' ('+(Math.round(op.bytes/104857.6)/10)+' MB)' : '';
      return '<li>'+esc(what)+' — '+esc(why)+esc(mb)+'</li>';
    }).join('');
    box.hidden=false;
  }).catch(function(){});
}

function fillDeviceName(){
  var r=rt(); if(!r || !r.engine) return Promise.resolve();
  return r.getDevice().then(function(d){
    var input=$('#syncDeviceName');
    if(document.activeElement!==input) input.value=d.name||'';
  }).catch(function(){});
}

/* ---------------- sign in / first sync ---------------- */
/** A failed Google sign-in in plain words (a toast here, inside the dialog on the welcome). */
export function signInErrorText(err){
  var code=err && err.code;
  if(code==='timeout') return 'Sign-in timed out. Try again.';
  if(code==='access_denied') return 'Google sign-in was cancelled.';
  if(code==='browser_failed') return 'Could not open your browser to sign in.';
  if(code==='offline') return 'You\'re offline — connect to the internet and try again.';
  if(code==='not_configured') return 'Google sign-in is not set up in this copy of Billable.';
  return 'Could not sign in: '+((err && err.message) || 'unknown error');
}

/** The toast after a first sync. */
export function announceFirstSync(status){
  if(!status) return;
  if(status.state==='idle') toast('Sync is on. This device is up to date with Google Drive.','success');
  else if(status.state==='offline') toast('You\'re offline — sync starts when you\'re back online.');
  else if(status.lastError) toast('Sync error: '+status.lastError.message,'error');
}

/**
 * Runs the first sync with mode 'merge' | 'replace'. Resolves the engine status;
 * rejects when sync could not start. quiet: no toast (see announceFirstSync).
 */
export function startFirstSync(mode, quiet){
  var r=rt(); if(!r) return Promise.resolve(null);
  return r.connect(mode).then(function(status){ if(!quiet) announceFirstSync(status); fillDeviceName(); return status; });
}

/** startFirstSync with a failure shown as a toast (resolves null then). */
export function connect(mode){
  return startFirstSync(mode)
    .catch(function(err){ toast('Could not start sync: '+((err && err.message)||'unknown error'),'error'); return null; });
}

function decideFirstSync(next){
  if(next==='resume'){ toast('Signed in. Sync resumed.','success'); return Promise.resolve(); }
  if(next==='merge') return connect('merge');
  return askFirstSync().then(function(mode){ if(mode) return connect(mode); });
}

/**
 * Google sign-in only; the account's signIn() runs synchronously (web: inside
 * the click). Resolves the next step ('resume' | 'merge' | 'ask'); rejects with
 * an error for signInErrorText().
 */
export function startSignIn(){
  var r=rt(); if(!r) return Promise.reject(Object.assign(new Error('Sync is not available'), { code:'not_configured' }));
  var p=r.signIn();
  fillDeviceName();
  return p;
}

/** Click handler for the Settings "Sign in" buttons. */
export function signIn(){
  if(!rt()) return Promise.resolve();
  return startSignIn().then(decideFirstSync).catch(function(err){ toast(signInErrorText(err),'error'); });
}

function turnOnSync(){
  var r=rt(); if(!r) return Promise.resolve();
  return localDataCounts(state.store).then(function(counts){
    return decideFirstSync(firstSyncAction({ syncEnabled:r.control.isSyncEnabled(), counts:counts }));
  }).catch(function(err){ toast('Could not start sync: '+err.message,'error'); });
}

/** The Merge / Replace dialog. Resolves 'merge', 'replace' (confirmed) or null (cancelled); starts nothing itself. */
export function askFirstSync(){
  return localDataCounts(state.store).then(function(counts){
    $('#syncMergeSettingsWarn').hidden=!counts.settings;
    firstModalReturn=document.activeElement;
    $('#syncFirstModal').hidden=false;
    $('#syncMergeBtn').focus();
    return new Promise(function(resolve){ firstModalDecide=resolve; });
  });
}
function closeFirstSyncDialog(mode){
  $('#syncFirstModal').hidden=true;
  var back=firstModalReturn; firstModalReturn=null;
  if(back && back.focus && document.body.contains(back) && !back.closest('[hidden]')) back.focus();
  var decide=firstModalDecide; firstModalDecide=null;
  if(decide) decide(mode);
}

var REPLACE_CONFIRM='Replace this device\'s data with the Drive copy? Every client, time entry, expense, invoice and the settings on this device are deleted and replaced by what is on Google Drive. Anything that is only on this device is lost. This can\'t be undone.';

/* ---------------- sign out, sync now, device name ---------------- */
function signOut(){
  var r=rt(); if(!r) return Promise.resolve();
  var st=r.isRunning() ? r.status() : null;
  var pending=st && st.pendingOps ? ' '+st.pendingOps+(st.pendingOps===1?' change hasn\'t':' changes haven\'t')+' reached Drive yet; they are kept and sent if you sign in again and choose Merge.' : '';
  return confirmDialog('Sign out of Google Drive sync? Your data stays on this device; changes you make here stop syncing.'+pending).then(function(ok){
    if(!ok) return;
    return r.signOut().then(function(){ toast('Signed out. Your data stays on this device.','success'); })
      .catch(function(err){ toast('Signed out of sync, but Google sign-out failed: '+((err && err.message)||'unknown error'),'error'); });
  });
}

function syncNow(){
  var r=rt(); if(!r || !r.isRunning()) return Promise.resolve();
  return r.syncNow();
}

function saveDeviceName(){
  var r=rt(); if(!r || !r.engine) return Promise.resolve();
  var name=$('#syncDeviceName').value;
  return r.setDeviceName(name).then(function(){
    return r.getDevice();
  }).then(function(d){
    $('#syncDeviceName').value=d.name;
    toast('Device name saved.','success');
  }).catch(function(err){ toast('Could not save the device name: '+err.message,'error'); });
}

/* ---------------- duplicate invoice numbers ---------------- */
function syncEverOn(){
  var r=rt();
  return !!(r && r.engine && (r.info.everEnabled || r.control.isSyncEnabled()));
}

function invoiceLabel(inv){
  return (inv.clientName||'Client')+' · '+monthLabel(inv.month);
}

function renderDupBanner(groups, marks){
  var banner=$('#invDupBanner');
  if(!marks.targets.length){ banner.hidden=true; banner.innerHTML=''; return; }
  banner.innerHTML=groups.map(function(g){
    var target=g.invoices[g.invoices.length-1];
    return '<div class="dup-line"><strong>Duplicate invoice number '+esc(invNo(g.number))+'</strong>: used by '+
      g.invoices.map(function(inv){ return esc(invoiceLabel(inv)); }).join(' and ')+
      '. Two devices issued it at the same time. <button type="button" class="btn btn-ghost btn-sm" data-renumber="'+esc(target.id)+'">Renumber the newer one ('+esc(invoiceLabel(target))+')</button></div>';
  }).join('');
  banner.hidden=false;
}

/** Recomputes the duplicate-number marks from every stored invoice (only once sync has been used). */
export function checkDuplicates(){
  var seq=++dupSeq;
  if(!state.store || !syncEverOn()){
    if(state.syncDuplicates){ state.syncDuplicates=null; renderInvoices(); }
    $('#invDupBanner').hidden=true;
    return Promise.resolve([]);
  }
  return state.store.collection(COLLECTIONS.invoices).get().then(function(snap){
    if(seq!==dupSeq) return [];
    var groups=groupDuplicateInvoiceNumbers(snap.docs.map(function(d){ return Object.assign({id:d.id}, d.data()); }));
    var marks=duplicateMarks(groups);
    var had=!!state.syncDuplicates;
    state.syncDuplicates=marks.targets.length ? marks : null;
    renderDupBanner(groups, marks);
    if(had || state.syncDuplicates) renderInvoices();
    return groups;
  }).catch(function(){ return []; });
}

/** Called after every invoice-history snapshot. */
export function onInvoicesChanged(){ checkDuplicates(); }

function allInvoices(){
  return state.store.collection(COLLECTIONS.invoices).get().then(function(snap){
    return snap.docs.map(function(d){ return Object.assign({id:d.id}, d.data()); });
  });
}

/**
 * Gives invoice `id` the next free number and moves settings.nextInvoiceNumber
 * past it (both synced). Only `number` (plus renumberedFrom/At) changes on the
 * invoice. Resolves the new number, or null when nothing was changed.
 */
export function renumberInvoice(id){
  var r=rt();
  if(!state.store) return Promise.resolve(null);
  return allInvoices().then(function(list){
    var inv=list.find(function(x){ return x.id===id; }); if(!inv) return null;
    var n=nextFreeInvoiceNumber(list, state.settings.nextInvoiceNumber);
    return confirmDialog('Renumber invoice '+invNo(inv.number)+' ('+invoiceLabel(inv)+') to '+invNo(n)+'? If you already sent its PDF, re-download it and send the new one.').then(function(ok){
      if(!ok) return null;
      // pick up anything another device issued in the meantime, then recompute the number
      var pulled=r && r.isRunning() ? r.forcePull() : Promise.resolve(null);
      return pulled.then(allInvoices).then(function(fresh){
        var cur=fresh.find(function(x){ return x.id===id; }); if(!cur) return null;
        var settingsSnap=state.store.doc(DOCS.settings).get();
        return settingsSnap.then(function(s){
          var next=(s.exists && s.data().nextInvoiceNumber) || state.settings.nextInvoiceNumber;
          var num=nextFreeInvoiceNumber(fresh, next);
          return state.store.collection(COLLECTIONS.invoices).doc(id).update({ number:num, renumberedFrom:cur.number, renumberedAt:new Date().toISOString() })
            .then(function(){ return state.store.doc(DOCS.settings).update({ nextInvoiceNumber:num+1 }); })
            .then(function(){ toast('Invoice renumbered to '+invNo(num)+'. Re-download it for the PDF with the new number.','success'); return num; });
        });
      });
    });
  }).catch(function(err){ toast('Could not renumber: '+err.message,'error'); return null; });
}

/* ---------------- boot ---------------- */
/** Settings, scrolled to and focused on the sync card (sidebar badge and nav dot). */
export function openSyncSettings(){
  goToView('settings');
  var card=$('#syncCard'); if(!card) return;
  if(card.scrollIntoView) card.scrollIntoView({ block:'start' });
  card.focus({ preventScroll:true });
}

/**
 * "Turn on sync" outside the card (tour, checklist): opens the card, then does
 * what its button would do. The sign-in starts synchronously (web popup rule).
 */
export function turnOnSyncFromLink(){
  openSyncSettings();
  var r=rt();
  if(!r || !r.info.configured || r.info.phase!=='idle') return Promise.resolve(); // the card says why
  if(!r.info.signedIn) return signIn();
  return r.control.isSyncEnabled() ? Promise.resolve() : turnOnSync();
}

export function bind(){
  $('#navSyncBtn').addEventListener('click', openSyncSettings);
  $('#syncBadge').addEventListener('click', openSyncSettings);
  $('#syncSignInBtn').addEventListener('click', function(){ signIn(); });
  $('#syncSignInAgainBtn').addEventListener('click', function(){ signIn(); });
  $('#syncTurnOnBtn').addEventListener('click', function(){ turnOnSync(); });
  $('#syncNowBtn').addEventListener('click', function(){ syncNow(); });
  $('#syncSignOutBtn').addEventListener('click', function(){ signOut(); });
  $('#syncDeviceNameSaveBtn').addEventListener('click', function(){ saveDeviceName(); });
  $('#syncDeviceName').addEventListener('keydown', function(e){ if(e.key==='Enter'){ e.preventDefault(); saveDeviceName(); } });

  $('#syncMergeBtn').addEventListener('click', function(){ closeFirstSyncDialog('merge'); });
  $('#syncReplaceBtn').addEventListener('click', function(){
    $('#syncFirstModal').hidden=true;
    confirmDialog(REPLACE_CONFIRM).then(function(ok){
      if(ok) closeFirstSyncDialog('replace');
      else { $('#syncFirstModal').hidden=false; $('#syncReplaceBtn').focus(); }
    });
  });
  $('#syncFirstCancelBtn').addEventListener('click', function(){
    closeFirstSyncDialog(null);
    toast('Sync is not on yet. Use "Turn on sync" in Settings when you\'re ready.');
  });
  $('#syncFirstModal').addEventListener('keydown', function(e){
    if(e.key==='Escape'){ e.preventDefault(); $('#syncFirstCancelBtn').click(); }
  });

  function onRenumberClick(e){
    var btn=e.target.closest && e.target.closest('[data-renumber]'); if(!btn) return;
    renumberInvoice(btn.dataset.renumber);
  }
  $('#invDupBanner').addEventListener('click', onRenumberClick);
  $('#invoicesBody').addEventListener('click', onRenumberClick);
  render();
}

/**
 * Creates the sync runtime for this store (state.sync) and draws the card.
 * Never blocks boot: resolves once the account state is known (and a previous
 * session's sync was auto-started).
 */
export function init(store){
  var r=createSyncRuntime({ store:store });
  state.sync=r;
  r.addDisposer(function(){ if(ticker){ clearInterval(ticker); ticker=null; } });
  r.onChange(onRuntimeChange);
  render();
  return r.init().then(function(){
    render();
    fillDeviceName();
    if(r.isRunning()) refreshRejected();
    checkDuplicates();
    return r;
  }).catch(function(err){ render(); toast('Sync could not start: '+((err && err.message)||'unknown error'),'error'); return r; });
}
