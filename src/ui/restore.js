// The two screens after "I already use Billable on another device" (Phase 8):
// "Welcome back" (what is on Drive) and "No Billable data in this Google
// Drive". They only draw and report clicks; onboarding.js decides what happens.
// One screen is open at a time, in the welcome's place.
import { $, esc } from './dom.js';
import { openDialog } from './dialogFocus.js';
import { countsView, deviceView } from './onboardingModel.js';

function icon(paths){
  return '<svg aria-hidden="true" focusable="false" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'+paths+'</svg>';
}
var ICONS={
  desktop:icon('<rect x="3" y="4" width="18" height="12" rx="2"></rect><path d="M8 20h8M12 16v4"></path>'),
  web:icon('<circle cx="12" cy="12" r="9"></circle><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"></path>'),
  other:icon('<path d="M5 3l2 1.5L9 3l3 1.5L15 3l2 1.5L19 3v18l-2-1.5L15 21l-3-1.5L9 21l-2-1.5L5 21z"></path><path d="M9 9h6M9 13h6"></path>')
};
var ROWS_IN_VIEW=3; // more devices than this scroll in their own box

var open=null; // { id, label, close, busy }: id prefixes the element ids of the open screen
function part(name){ return $('#'+open.id+name); }

/** handlers: { onBack, onConfirm }; neither is called while the screen is busy. Esc = Back. */
function openScreen(id, label, handlers){
  closeRestoreScreen();
  open={ id:id, label:label, busy:false, close:null };
  function unlessBusy(fn){ return function(){ if(open && open.id===id && !open.busy) fn(); }; }
  part('BackBtn').onclick=unlessBusy(handlers.onBack);
  part('ConfirmBtn').onclick=unlessBusy(handlers.onConfirm);
  setRestoreBusy('');
  showRestoreError('');
  part('Modal').hidden=false;
  part('Dialog').scrollTop=0;
  open.close=openDialog(part('Dialog'), { initialFocus:part('Title'), onEscape:unlessBusy(handlers.onBack) });
}

/** "Welcome back": preview is what engine.previewRemote() resolved. */
export function openRestoreScreen(preview, handlers){
  $('#restoreCounts').innerHTML=countsView(preview.counts).map(function(c){
    return '<li><span class="num">'+esc(c.value)+'</span><span class="restore-count-label">'+esc(c.label)+'</span></li>';
  }).join('');
  var now=Date.now();
  var list=$('#restoreDeviceList');
  list.innerHTML=preview.devices.map(function(device){
    var d=deviceView(device, now);
    return '<li>'+ICONS[d.icon]+'<div class="restore-device-text"><div class="restore-device-name">'+esc(d.name)+'</div><div class="restore-device-sub">'+esc(d.detail)+'</div></div>'+
      (d.active ? '<span class="pill restore-active">Active</span>' : '')+'</li>';
  }).join('');
  if(preview.devices.length>ROWS_IN_VIEW) list.setAttribute('tabindex','0'); // the keyboard can scroll it
  else list.removeAttribute('tabindex');
  $('#restoreDevices').hidden=!preview.devices.length;
  openScreen('restore', 'Restore to this device', handlers);
  list.scrollTop=0;
}

/** "No Billable data in this Google Drive"; email may be unknown (null). */
export function openEmptyScreen(email, handlers){
  $('#restoreEmptyAccount').innerHTML=email ? 'as <strong>'+esc(email)+'</strong>' : 'to Google';
  openScreen('restoreEmpty', 'Start fresh and sync', handlers);
}

export function closeRestoreScreen(){
  if(!open) return;
  part('Modal').hidden=true;
  var close=open.close; open=null;
  close();
}

/** label: what is going on ("Restoring…"), shown on the main button; '' = ready for a click. */
export function setRestoreBusy(label){
  if(!open) return;
  open.busy=!!label;
  part('ConfirmText').textContent=label || open.label;
  part('Status').textContent=label;
  part('ConfirmBtn').setAttribute('aria-busy', String(open.busy));
  // aria-disabled, not disabled: a disabled button would drop the keyboard focus
  part('ConfirmBtn').setAttribute('aria-disabled', String(open.busy));
  part('BackBtn').setAttribute('aria-disabled', String(open.busy));
}

/** The main button's text from now on, when it is not busy. */
export function setRestoreLabel(label){
  if(!open) return;
  open.label=label;
  if(!open.busy) part('ConfirmText').textContent=label;
}

export function showRestoreError(text){
  if(!open) return;
  var el=part('Error');
  if(!el.hidden && el.textContent===text) return; // an automatic retry failed the same way: not announced again
  el.textContent=text;
  el.hidden=!text;
  if(text && el.scrollIntoView) el.scrollIntoView({ block:'nearest' });
}
