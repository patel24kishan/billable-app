// Getting-started checklist (Phase 8) on the Track screen: the sync banner and
// five items ticked from real data. The rules (ticks, next item, when it shows)
// are checklistView() in onboardingModel.js; this module reads the data, draws
// and handles the clicks. It only reads the store and local state.
import { $ } from './dom.js';
import { toast } from './toast.js';
import { state } from '../state.js';
import { goToView } from './nav.js';
import { turnOnSyncFromLink } from './sync.js';
import { getOnboarding, updateOnboarding, onOnboardingChange } from './onboarding.js';
import { checklistView } from './onboardingModel.js';
import { COLLECTIONS, DOCS } from '../lib/schema.js';

var data={ settings:null, clients:0, entries:0, invoices:0 };
var ready=false;        // false until every subscription has delivered once
var drawn='';           // what is on screen; sync changes come often and must not redraw
var dismissing=false;   // hidden at once, while the write runs
var completeTried=false; // one write per launch: a failing disk must not be hammered

function syncEnabled(){
  var r=state.sync;
  return !!(r && r.control && r.control.isSyncEnabled());
}

/* ---------------- drawing ---------------- */
function draw(view){
  var key=JSON.stringify([view.visible, view.showSyncBanner, view.items.map(function(i){ return [i.done, i.next]; })]);
  if(key===drawn) return;
  drawn=key;
  var root=$('#checklist');
  var focused=document.activeElement;
  var hadFocus=root.contains(focused);

  root.hidden=!view.visible;
  $('#checklistSync').hidden=!view.showSyncBanner;
  $('#checklistCount').textContent=view.done+' of '+view.total+' done';
  $('#checklistBar').style.width=view.percent+'%';
  view.items.forEach(function(item){
    var row=root.querySelector('[data-item="'+item.id+'"]');
    row.classList.toggle('done', item.done);
    row.classList.toggle('next', item.next);
    row.querySelector('.checklist-label').textContent=item.label;
    row.querySelector('.checklist-done-text').hidden=!item.done;
    var start=row.querySelector('.checklist-start');
    start.hidden=!item.next;
    start.setAttribute('aria-label','Start: '+item.label);
  });

  // The focused control went away (its item ticked, or the list closed): keep the keyboard somewhere useful.
  if(hadFocus && focused.closest('[hidden]')){
    var target=(view.visible && root.querySelector('.checklist-start:not([hidden])')) || $('.nav-item.active');
    target.focus();
  }
}

/** All five done: remembered, so that deleting something later does not bring the list back. */
function storeCompletion(view, onboarding){
  if(completeTried || !onboarding.welcomeSeen || onboarding.completedAt || view.done<view.total) return;
  // A first sync that is still running can fail and leave sync off again.
  if(state.sync && state.sync.info.phase==='connecting') return;
  completeTried=true;
  updateOnboarding({ completedAt:new Date().toISOString() })
    .catch(function(err){ console.error('The finished checklist was not stored', err); });
}

/** Never throws: it runs inside store listeners, where an exception would fail the write (or a sync cycle). */
function update(){
  if(!ready) return;
  try{
    var onboarding=getOnboarding();
    var view=checklistView({
      onboarding:dismissing ? Object.assign({}, onboarding, { checklistDismissed:true }) : onboarding,
      data:Object.assign({ syncEnabled:syncEnabled() }, data)
    });
    draw(view);
    storeCompletion(view, onboarding);
  }catch(err){
    console.error('The checklist could not be drawn', err);
  }
}

/* ---------------- actions ---------------- */
function scrollToCard(sel){
  var card=$(sel);
  if(card.scrollIntoView) card.scrollIntoView({ block:'start' });
}

var START={
  business:function(){
    goToView('settings');
    scrollToCard('#bizCard');
    $('#setBizName').focus({ preventScroll:true });
  },
  client:function(){
    goToView('clients');
    $('#clientName').focus();
  },
  hours:function(){
    scrollToCard('#timerCard');
    // a timer that is already running has no client select to start from
    $($('#timerIdle').hidden ? '#timerActiveNote' : '#timerClient').focus({ preventScroll:true });
  },
  invoice:function(){
    goToView('invoices');
    $('#invClient').focus();
  },
  sync:function(){ turnOnSyncFromLink(); } // synchronous: the sign-in popup must open inside the click
};

function dismiss(){
  dismissing=true;
  update();
  var movedTo=document.activeElement;
  updateOnboarding({ checklistDismissed:true }).then(function(){
    dismissing=false;
  }, function(err){
    dismissing=false;
    update();
    // back to the × unless the user has moved on since
    if(document.activeElement===movedTo && !$('#checklist').hidden && $('#view-track').classList.contains('active')) $('#checklistDismissBtn').focus();
    toast('Could not dismiss the getting-started list: '+err.message,'error');
  });
}

/* ---------------- boot ---------------- */
export function bind(){
  $('#checklist').addEventListener('click', function(e){
    var start=e.target.closest('.checklist-start');
    if(start) START[start.closest('[data-item]').dataset.item]();
  });
  $('#checklistSyncBtn').addEventListener('click', START.sync);
  $('#checklistDismissBtn').addEventListener('click', dismiss);
}

/**
 * After onboarding.init() and before tour.init(), so the tour measures the final
 * layout. state.entries and friends are filtered or limited lists, so the data
 * comes from the store; only existence matters, hence limit(1).
 */
export function init(store){
  function watch(collection, field){
    store.collection(collection).limit(1).onSnapshot(function(snap){ data[field]=snap.docs.length; update(); });
  }
  watch(COLLECTIONS.clients, 'clients');
  watch(COLLECTIONS.entries, 'entries');
  watch(COLLECTIONS.invoices, 'invoices');
  store.doc(DOCS.settings).onSnapshot(function(snap){ data.settings=snap.exists ? snap.data() : null; update(); });
  if(state.sync) state.sync.onChange(update);
  onOnboardingChange(update);
  ready=true;
  update();
}
