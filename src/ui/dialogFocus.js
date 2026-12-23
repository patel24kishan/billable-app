// Keyboard and focus handling for modal dialogs (Phase 8: welcome, restore, tour).
//
//   $('#myModal').hidden=false;                      // the caller shows the element...
//   var close=openDialog(dialogEl, { initialFocus, onEscape, returnFocus });
//   $('#myModal').hidden=true; close();              // ...and hides (or removes) it
//
//   initialFocus  element (or a function returning one) to focus; default: dialogEl
//   onEscape      called on Esc; without it Esc does nothing
//   returnFocus   element (or a function returning one) to focus on close;
//                 default: what had the focus when the dialog opened
//   inert         false: `.app` stays as it is (the tour, which points at it)
//
// Tab and Shift+Tab stay inside the topmost open dialog, and `.app` is inert
// while at least one is open (unless opened with inert:false). There is no focusin listener on purpose: the
// older modals (confirm, first sync) can take the focus and handle their own keys.
import { $ } from './dom.js';

var FOCUSABLE='a[href],button,input,select,textarea,summary,[tabindex],[contenteditable="true"]';
var OTHER_DIALOG='.modal-overlay,[role="dialog"]';

var openDialogs=[];         // the last one is on top
var inertCount=new WeakMap(); // .app element -> number of open dialogs

function holdInert(){
  var app=$('.app'); if(!app) return function(){};
  inertCount.set(app, (inertCount.get(app)||0)+1);
  app.setAttribute('inert','');
  return function(){
    var n=inertCount.get(app)-1;
    inertCount.set(app, n);
    if(n<=0) app.removeAttribute('inert');
  };
}

function isVisible(el){
  if(getComputedStyle(el).visibility==='hidden') return false;
  for(var n=el; n && n.nodeType===1; n=n.parentElement){
    if(n.hidden || getComputedStyle(n).display==='none') return false;
  }
  return true;
}

/** True when el.focus() can work: in the document, enabled, visible, not inert. */
function canFocus(el){
  return !!(el && el.focus && el.isConnected && el.matches(FOCUSABLE) && !el.matches(':disabled') && !el.closest('[inert]') && isVisible(el));
}

/** The elements Tab stops at inside root, in document order. */
export function tabbables(root){
  return Array.from(root.querySelectorAll(FOCUSABLE)).filter(function(el){ return el.tabIndex>=0 && canFocus(el); });
}

function resolve(target){ return typeof target==='function' ? target() : target; }

function focusElement(el){
  if(!el || !el.focus) return false;
  el.focus();
  return document.activeElement===el;
}

function trapTab(e, el){
  var list=tabbables(el);
  if(!list.length){ e.preventDefault(); return; }
  var active=document.activeElement;
  var edge=e.shiftKey ? list[list.length-1] : list[0]; // where a wrap lands
  if(active && active!==el && el.contains(active)){
    var wanted=e.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
    // another stop in that direction: the browser moves there itself
    if(list.some(function(x){ return x!==active && (active.compareDocumentPosition(x) & wanted); })) return;
  }
  e.preventDefault();
  edge.focus();
}

function restoreFocus(target){
  if(canFocus(target) && focusElement(target)) return;
  // The opener is gone (or there was none, at launch): the dialog below, else the current screen's nav item.
  var below=openDialogs[openDialogs.length-1];
  if(below){ if(!focusElement(tabbables(below.el)[0])) focusElement(below.el); return; }
  var nav=$('.nav-item.active');
  if(canFocus(nav)) focusElement(nav);
}

/** Traps the keyboard in `el` (already visible) until the returned close() is called. close() may be called twice. */
export function openDialog(el, opts){
  var o=opts || {};
  var opener=document.activeElement;
  var releaseInert=o.inert===false ? function(){} : holdInert();
  var self={ el:el };
  var closed=false;

  function detach(){
    if(closed) return false;
    closed=true;
    document.removeEventListener('keydown', onKeydown);
    openDialogs=openDialogs.filter(function(d){ return d!==self; });
    releaseInert();
    return true;
  }

  function onKeydown(e){
    if(!el.isConnected){ detach(); return; } // removed without close()
    if(openDialogs[openDialogs.length-1]!==self || e.defaultPrevented || e.isComposing) return;
    var t=e.target;
    if(!el.contains(t) && t.closest && t.closest(OTHER_DIALOG)) return; // another modal is in use
    if(e.key==='Tab') trapTab(e, el);
    else if(e.key==='Escape' && !e.repeat && o.onEscape){ e.preventDefault(); o.onEscape(); }
  }

  openDialogs.push(self);
  document.addEventListener('keydown', onKeydown);
  if(!el.hasAttribute('tabindex')) el.setAttribute('tabindex','-1');
  if(!focusElement(resolve(o.initialFocus))) focusElement(el);

  return function close(){
    var wasTop=openDialogs[openDialogs.length-1]===self;
    if(!detach() || !wasTop) return; // a dialog above keeps the focus
    restoreFocus(resolve(o.returnFocus) || opener);
  };
}
