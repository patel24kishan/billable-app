// Onboarding controller (Phase 8): the local/onboarding doc, the welcome popup
// of the first launch and restoring on a new device. The rules live in
// onboardingModel.js, the sign-in and first-sync path in sync.js, the restore
// screens in restore.js, the keyboard handling in dialogFocus.js.
// Nothing is written to the store until the user acts on the welcome.
import { $ } from './dom.js';
import { toast } from './toast.js';
import { state } from '../state.js';
import { openDialog } from './dialogFocus.js';
import { startSignIn, signInErrorText, startFirstSync, askFirstSync, announceFirstSync } from './sync.js';
import { openRestoreScreen, openEmptyScreen, closeRestoreScreen, setRestoreBusy, setRestoreLabel, showRestoreError } from './restore.js';
import { localDataCounts } from '../sync/runtime.js';
import { getSyncControl } from '../sync/syncStore.js';
import { DOCS } from '../lib/schema.js';
import { defaultOnboarding, normalizeOnboarding, shouldShowWelcome, isExistingUser, previewErrorText, restoreErrorText } from './onboardingModel.js';
import { hasLocalSyncedData } from './syncModel.js';

/* ---------------- local/onboarding ---------------- */
var store=null;
var current=defaultOnboarding();
var writes=Promise.resolve();
var listeners=[];

function readOnboarding(){
  return store.doc(DOCS.onboarding).get().then(function(s){ return normalizeOnboarding(s.exists ? s.data() : null); });
}

/** The onboarding state as last read or written (a copy). */
export function getOnboarding(){ return Object.assign({}, current); }

/** Merges patch into the stored doc, one write at a time. Resolves the new state; rejects when it was not stored. */
export function updateOnboarding(patch){
  var p=writes.then(async function(){
    var next=normalizeOnboarding(Object.assign(await readOnboarding(), patch));
    await store.doc(DOCS.onboarding).set(next);
    current=next;
    listeners.slice().forEach(function(cb){ try{ cb(getOnboarding()); }catch(e){ console.error(e); } });
    return getOnboarding();
  });
  writes=p.catch(function(){}); // a failed write does not block the next one
  return p;
}

/** cb(state) after every stored change. Returns an unsubscribe function. */
export function onOnboardingChange(cb){
  listeners.push(cb);
  return function(){ listeners=listeners.filter(function(f){ return f!==cb; }); };
}

/* ---------------- welcome ---------------- */
var SIGN_IN_LABEL='Sign in with Google and sync';
var closeFocus=null;  // set while the welcome is on screen
var phase='idle';     // 'idle' | 'signingIn' | 'looking' | 'connecting'
var attempt=0;        // a sign-in that ends after the user moved on is ignored

function openWelcome(){
  $('#welcomeModal').hidden=false;
  closeFocus=openDialog($('#welcomeDialog'), { initialFocus:$('#welcomeTitle'), onEscape:useThisDeviceOnly });
}
function hideWelcome(){
  if(!closeFocus) return;
  var close=closeFocus; closeFocus=null;
  $('#welcomeModal').hidden=true;
  close();
}

function setPhase(p){
  phase=p;
  var busy=p!=='idle';
  var label=SIGN_IN_LABEL;
  if(p==='signingIn') label=state.sync && state.sync.info.platform==='desktop' ? 'Finish signing in in your browser…' : 'Waiting for Google sign-in…';
  if(p==='looking') label='Looking in your Google Drive…';
  if(p==='connecting') label='Syncing…';
  $('#welcomeSignInText').textContent=label;
  $('#welcomeStatus').textContent=busy ? label : '';
  $('#welcomeSignInBtn').setAttribute('aria-busy', String(busy));
  // aria-disabled, not disabled: a disabled button would drop the keyboard focus
  $('#welcomeSignInBtn').setAttribute('aria-disabled', String(busy));
  $('#welcomeOtherDeviceBtn').setAttribute('aria-disabled', String(busy));
  $('#welcomeDeviceOnlyBtn').setAttribute('aria-disabled', String(p==='connecting'));
}

function showError(text){
  var el=$('#welcomeError');
  el.textContent=text; el.hidden=!text;
  if(text && el.scrollIntoView) el.scrollIntoView({ block:'nearest' });
}

/** Closes the welcome for good on this device; the tour (tourStep 1) starts from the stored state. */
export function finishWelcome(){
  attempt++;
  setPhase('idle');
  hideWelcome();
  stopWatching();
  closeRestoreScreen();
  return updateOnboarding({ welcomeSeen:true, tourStep:1 })
    .catch(function(err){ toast('Could not save that you have seen the welcome: '+err.message,'error'); });
}

function useThisDeviceOnly(){
  if(!closeFocus || phase==='connecting') return Promise.resolve();
  return finishWelcome();
}

/**
 * Google sign-in from a click, then continueWith(next) with next = 'resume' |
 * 'merge' | 'ask'. The account sign-in is called synchronously (web popup rule).
 */
function signInThen(continueWith){
  if(!closeFocus || phase!=='idle') return Promise.resolve();
  var mine=++attempt;
  var signedIn=startSignIn();
  showError('');
  setPhase('signingIn');
  return signedIn.then(function(next){
    if(mine===attempt) return continueWith(next);
  }).catch(function(err){
    if(mine!==attempt) return;
    setPhase('idle');
    showError(signInErrorText(err));
  });
}

/** After the sign-in: turn sync on, then finish. */
async function syncAndFinish(next){
  if(next==='resume') return finishWelcome();
  setPhase('connecting');
  var mode='merge';
  if(next==='ask'){
    // Data appeared meanwhile: the Merge / Replace dialog takes the welcome's place.
    hideWelcome();
    try{ mode=await askFirstSync(); }
    catch(err){ openWelcome(); throw err; }
    if(!mode) return finishWelcome();
    openWelcome();
  }
  try{
    // Offline or a busy Drive resolves: sync is on and catches up.
    await startFirstSync(mode);
  }catch(err){
    await undoFailedConnect();
    setPhase('idle');
    showError(connectErrorText(err));
    return;
  }
  return finishWelcome();
}

function connectErrorText(err){ return 'Could not start sync: '+((err && err.message)||'unknown error'); }

/** A connect that failed half-way may have left sync on; "this device only" must stay true. */
async function undoFailedConnect(){
  var r=state.sync;
  try{ if(r.control.isSyncEnabled()) await r.engine.disconnect(); }catch(e){ /* the connect error is what the user sees */ }
}

function signInAndSync(){ return signInThen(syncAndFinish); }

/* ---------------- restore on a new device ---------------- */
/** "I already use Billable on another device": sign in, look in Drive, then one of the restore screens. */
function signInOnAnotherDevice(){ return signInThen(lookInDrive); }

async function lookInDrive(next){
  if(next!=='merge') return syncAndFinish(next); // sync already on, or data appeared here
  var mine=attempt;
  setPhase('looking');
  var preview;
  try{ preview=await state.sync.previewRemote(); }
  catch(err){
    if(mine!==attempt) return;
    setPhase('idle');
    showError(previewErrorText(err));
    return;
  }
  if(mine!==attempt) return; // "this device only" meanwhile
  setPhase('idle');
  hideWelcome();
  if(preview.empty) openEmptyScreen(state.sync.info.email, { onBack:backFromEmpty, onConfirm:startFresh });
  else openRestoreScreen(preview, { onBack:backFromRestore, onConfirm:restoreHere });
}

function reopenWelcome(){
  closeRestoreScreen();
  openWelcome();
}

/** Keeps the Google sign-in: signing out revokes the grant, which the user's other devices use too. */
async function backFromRestore(){
  stopWatching();
  if(state.sync.control.isSyncEnabled()){ // after a failed restore: also ends the engine's retries
    setRestoreBusy('Stopping…');
    await undoFailedConnect();
  }
  reopenWelcome();
}

/** Forgets the account, so that the next sign-in can use another one. */
function backFromEmpty(){
  // Signed out here at once; only revoking the grant at Google goes on in the background.
  state.sync.forgetAccount().catch(function(){});
  reopenWelcome();
}

/**
 * True when this device got data since the sign-in: then nothing is replaced or
 * published without asking, and the Merge / Replace dialog has taken over.
 */
async function askedInstead(){
  if(!hasLocalSyncedData(await localDataCounts(store))) return false;
  await undoFailedConnect(); // no retry of the replace behind the dialog
  closeRestoreScreen();
  try{ await syncAndFinish('ask'); }
  catch(err){
    setPhase('idle');
    showError(connectErrorText(err));
  }
  return true;
}

/** "Restore to this device" and "Try again". */
async function restoreHere(){
  stopWatching();
  showRestoreError('');
  setRestoreBusy('Restoring…');
  var status;
  try{
    if(await askedInstead()) return;
    status=await startFirstSync('replace', true);
  }catch(err){
    await undoFailedConnect();
    setRestoreBusy('');
    showRestoreError(connectErrorText(err));
    return;
  }
  if(state.sync.engine.hasDownloaded()) return finishRestore(status);
  showRestoreFailure(status);
  watchRetries();
}

function finishRestore(status){
  var saved=finishWelcome();
  announceFirstSync(status); // now that no dialog covers the toast
  return saved;
}

function showRestoreFailure(status){
  setRestoreLabel('Try again');
  setRestoreBusy('');
  showRestoreError(restoreErrorText(status));
}

// A failed Replace stays pending in the engine, which tries again by itself
// (on a timer and when the device is back online). The screen follows it.
var unwatch=null;
function stopWatching(){
  if(unwatch){ unwatch(); unwatch=null; }
}
function watchRetries(){
  var r=state.sync;
  unwatch=r.onChange(function(){
    var status=r.status();
    if(status.state==='syncing') setRestoreBusy('Restoring…');
    else if(r.engine.hasDownloaded()) finishRestore(status);
    else showRestoreFailure(status);
  });
}

/** "Start fresh and sync": as on the welcome, offline or a busy Drive still counts as on. */
async function startFresh(){
  showRestoreError('');
  setRestoreBusy('Syncing…');
  try{
    if(await askedInstead()) return;
    await startFirstSync('merge');
  }catch(err){
    await undoFailedConnect();
    setRestoreBusy('');
    showRestoreError(connectErrorText(err));
    return;
  }
  return finishWelcome();
}

/* ---------------- boot ---------------- */
export function bind(){
  $('#welcomeSignInBtn').addEventListener('click', function(){ signInAndSync(); });
  $('#welcomeOtherDeviceBtn').addEventListener('click', function(){ signInOnAnotherDevice(); });
  $('#welcomeDeviceOnlyBtn').addEventListener('click', function(){ useThisDeviceOnly(); });
}

/**
 * Decides whether this launch shows the welcome. Local reads only (never the
 * network or the account state). Never rejects: onboarding must not break boot.
 */
export async function init(s){
  store=s;
  try{
    current=await readOnboarding();
    var facts={ onboarding:current, counts:await localDataCounts(s), syncEnabled:getSyncControl(s).isSyncEnabled() };
    if(shouldShowWelcome(facts)) openWelcome();
    else if(isExistingUser(facts)) await updateOnboarding({ welcomeSeen:true });
  }catch(err){
    console.error('Onboarding could not start', err);
  }
}
