// Guided tour (Phase 8): five coach marks, each with a spotlight on the element
// it explains. The step lives in local/onboarding (tourStep), so an interrupted
// tour resumes at the next launch. This module draws and moves; the step rules
// are in onboardingModel.js, the keyboard handling in dialogFocus.js.
import { $ } from './dom.js';
import { toast } from './toast.js';
import { state } from '../state.js';
import { goToView } from './nav.js';
import { openDialog } from './dialogFocus.js';
import { turnOnSyncFromLink } from './sync.js';
import { getOnboarding, updateOnboarding, onOnboardingChange } from './onboarding.js';
import { TOUR_STEPS, nextTourStep, placeCoachMark } from './onboardingModel.js';

var STEPS=[
  { view:'settings', target:'#bizCard', title:'Add your business details',
    body:'Your name and email go at the top of every invoice. Fill them in once, and Billable reuses them.' },
  { view:'clients', target:'#clientFormCard', title:'Add the people you bill',
    body:'Each client keeps their own hours, expenses and invoices. A name is enough to start.' },
  { view:'track', target:'#timerCard', title:'Track time as you work',
    body:'Pick a client and start the timer. If you forget, log the hours by hand just below.' },
  { view:'invoices', target:'#invGenerateCard', title:'Turn a month into an invoice',
    body:'Choose a client and a month, check the preview, then save the PDF. Tax is worked out for you.' },
  { view:'track', target:'#syncBadge', side:'right', radius:14, title:'Pick up where you left off',
    body:'This badge shows whether your work is synced. Turn on sync, then open Billable on the web or another computer to carry on there.' }
];
var SPOT_PAD=6;     // the spotlight's room around the target
var SPOT_RADIUS=18;

var tour=null;      // while on screen: { step, view, scroll, width, close, observer, unwatchSync }
var storedStep=null; // the stored tourStep as last seen: only null -> a step starts a tour

function page(){ return document.documentElement; }
function viewport(){ return { width:page().clientWidth || window.innerWidth, height:window.innerHeight }; }
function current(){ return STEPS[tour.step-1]; }
function px(n){ return Math.round(n)+'px'; }

/* ---------------- drawing ---------------- */
function draw(){
  var s=current(), last=tour.step===TOUR_STEPS;
  $('#tourStepText').textContent='Step '+tour.step+' of '+TOUR_STEPS;
  $('#tourTitle').textContent=s.title;
  $('#tourBody').textContent=s.body;
  $('#tourProgress').innerHTML=STEPS.map(function(_, i){ return '<span'+(i<tour.step ? ' class="on"' : '')+'></span>'; }).join('');
  $('#tourSkipBtn').hidden=last;
  $('#tourBackBtn').hidden=tour.step===1;
  $('#tourNextBtn').hidden=last;
  $('#tourFinishBtn').hidden=!last;
  drawSyncButton();
  $('#tourDialog').scrollTop=0;
}

/** "Turn on sync" is there only while sync is off; without it, Finish is the main button. */
function drawSyncButton(){
  var r=state.sync;
  var on=!!(r && r.control && r.control.isSyncEnabled());
  var btn=$('#tourSyncBtn'), finish=$('#tourFinishBtn');
  var hadFocus=document.activeElement===btn;
  btn.hidden=on || tour.step!==TOUR_STEPS;
  finish.classList.toggle('btn-primary', on);
  finish.classList.toggle('btn-ghost', !on);
  if(hadFocus && btn.hidden) finish.focus();
}

function onSyncChange(){
  drawSyncButton();
  position();
}

function placement(){
  return placeCoachMark({
    target:$(current().target).getBoundingClientRect(), mark:$('#tourDialog').getBoundingClientRect(),
    viewport:viewport(), side:current().side
  });
}

/** Moves the spotlight and the coach mark to where the target is now. */
function position(){
  if(!tour) return;
  var r=$(current().target).getBoundingClientRect(), p=placement();
  var spot=$('#tourSpot').style, mark=$('#tourDialog').style, caret=$('#tourCaret');
  spot.left=px(r.left-SPOT_PAD); spot.top=px(r.top-SPOT_PAD);
  spot.width=px(r.width+2*SPOT_PAD); spot.height=px(r.height+2*SPOT_PAD);
  spot.borderRadius=px(current().radius || SPOT_RADIUS);
  mark.left=px(p.left); mark.top=px(p.top);
  caret.hidden=!p.caret;
  if(p.caret){
    caret.dataset.side=p.side;
    caret.style.left=px(p.caret.left); caret.style.top=px(p.caret.top);
  }
}

/** Scrolls so that the target and the coach mark fit; the top of the view is kept when they already do. */
function reveal(){
  page().scrollTop=0;
  var el=$(current().target), r=el.getBoundingClientRect();
  var inView=r.top>=0 && r.bottom<=viewport().height;
  if((inView && placement().fits) || !el.scrollIntoView) return;
  // Always instant: the view changes with the step, so there is no movement to follow.
  // The badge below the fold of a low rail only has to come into view.
  el.scrollIntoView({ block:current().side && !inView ? 'nearest' : 'start' });
}

function showTarget(){
  goToView(current().view);
  reveal();
  position();
  if(!tour.observer) return;
  tour.observer.disconnect();
  // the view too: a banner that appears above the target moves it without resizing it
  [$(current().target), $('#view-'+current().view), $('#tourDialog')].forEach(function(el){ tour.observer.observe(el); });
}

function onResize(){
  var r=$(current().target).getBoundingClientRect(), width=viewport().width;
  // Another width is another layout, which can leave the target half off the screen. Not on every
  // resize: a phone's address bar changes the height while the user scrolls.
  if(width!==tour.width || r.bottom<=0 || r.top>=viewport().height) reveal();
  tour.width=width;
  position();
}

/* ---------------- moving ---------------- */
function open(step){
  if(tour) return;
  storedStep=step;
  tour={ step:step, view:$('.view.active').id.slice('view-'.length), scroll:page().scrollTop, width:viewport().width, close:null, observer:null, unwatchSync:null };
  draw();
  $('#tour').hidden=false;
  // .app is not inert: the scrim catches the clicks and the trap keeps the keyboard in
  tour.close=openDialog($('#tourDialog'), { initialFocus:$('#tourTitle'), onEscape:function(){ end(true); }, inert:false });
  if(typeof ResizeObserver==='function') tour.observer=new ResizeObserver(position);
  if(state.sync) tour.unwatchSync=state.sync.onChange(onSyncChange);
  window.addEventListener('resize', onResize);
  window.addEventListener('scroll', position, true); // capture: the rail scrolls on its own
  showTarget();
}

/** back: return to the view (and place) where the tour started. */
function end(back){
  if(!tour) return;
  var t=tour; tour=null;
  if(t.observer) t.observer.disconnect();
  if(t.unwatchSync) t.unwatchSync();
  window.removeEventListener('resize', onResize);
  window.removeEventListener('scroll', position, true);
  $('#tour').hidden=true;
  if(back){
    goToView(t.view);
    page().scrollTop=t.scroll;
  }
  t.close(); // after goToView: the focus goes back to an element of that view
  updateOnboarding({ tourStep:null, tourDone:true })
    .catch(function(err){ toast('Could not save that you have seen the tour: '+err.message,'error'); });
}

function move(action){
  if(!tour) return;
  var next=nextTourStep(tour.step, action);
  if(next.done){ end(true); return; }
  if(next.step===tour.step) return;
  tour.step=next.step;
  draw();
  showTarget();
  $('#tourTitle').focus({ preventScroll:true }); // read out, and the pressed button may be gone
  // Not awaited: only a resume needs the stored step.
  updateOnboarding({ tourStep:next.step }).catch(function(err){ console.error('The tour step was not stored', err); });
}

function turnOnSync(){
  if(!tour) return;
  end(false);
  turnOnSyncFromLink(); // still inside the click (web popup rule)
}

var replaying=false;
function replay(){
  if(tour || replaying) return;
  replaying=true;
  function start(){ replaying=false; open(1); }
  // Opened here too, not only from the change: the tour also runs when the write failed.
  updateOnboarding({ tourStep:1 }).then(start, start);
}

/** A stored change starts the tour when a step appears; the tour's own writes never do. */
function onChange(o){
  var before=storedStep;
  storedStep=o.tourStep;
  if(o.tourStep && !before) open(o.tourStep);
}

/* ---------------- boot ---------------- */
export function bind(){
  function on(sel, fn){
    // The second click of a double click is dropped: it could land on a button of the next step.
    $(sel).addEventListener('click', function(e){ if(e.detail<2) fn(); });
  }
  on('#tourSkipBtn', function(){ move('skip'); });
  on('#tourBackBtn', function(){ move('back'); });
  on('#tourNextBtn', function(){ move('next'); });
  on('#tourFinishBtn', function(){ move('finish'); });
  on('#tourSyncBtn', turnOnSync);
  on('#replayTourBtn', replay);
}

/** After onboarding.init(): resumes a tour that was not finished, and starts one when the welcome ends. */
export function init(){
  onOnboardingChange(onChange);
  var o=getOnboarding();
  if(!o.welcomeSeen || !o.tourStep) return;
  // After a reload the browser would put the old scroll position back over the tour's own.
  if('scrollRestoration' in window.history) window.history.scrollRestoration='manual';
  open(o.tourStep);
}
