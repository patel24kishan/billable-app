// Boot only: bind every screen synchronously, then open the store and subscribe.
import './fonts.css';
import './style.css';
import { createStore } from './lib/store/index.js';
import { createDownloads } from './lib/downloads.js';
import { createReceipts, setReceiptSource } from './lib/receipts.js';
import { getBlobCache } from './sync/blobs.js';
import { state } from './state.js';
import { toast } from './ui/toast.js';
import { bindNav } from './ui/nav.js';
import * as clientsUi from './ui/clients.js';
import * as dialogs from './ui/dialogs.js';
import * as trackUi from './ui/track.js';
import * as invoicesUi from './ui/invoices.js';
import * as settingsUi from './ui/settings.js';
import * as syncUi from './ui/sync.js';
import * as onboardingUi from './ui/onboarding.js';
import * as checklistUi from './ui/checklist.js';
import * as tourUi from './ui/tour.js';

// Listeners and initial field values are attached before the store opens, even if it fails to open.
bindNav();
clientsUi.bind();
dialogs.bind();
trackUi.bind();
invoicesUi.bind();
settingsUi.bind();
syncUi.bind();
onboardingUi.bind();
checklistUi.bind();
tourUi.bind();

async function boot(){
  try{
    state.store = await createStore();
  }catch(err){
    toast('This page can\'t reach its local data store right now — reload to try again.','error');
    return;
  }
  state.downloads = createDownloads();
  state.receipts = createReceipts(state.store);
  // Receipts that arrived by Drive sync resolve from the local blob cache; the
  // sync engine, when the platform can sync, replaces this with engine.receiptSource()
  // (which can also download) inside syncUi.init below.
  var blobCache = getBlobCache(state.store);
  setReceiptSource({ get: blobCache.get, fetch: null });
  // Fixed order: each onSnapshot fires synchronously on subscribe.
  settingsUi.subscribe(function(){ if(state.invPreviewRows) invoicesUi.renderInvoicePreview(); });
  clientsUi.subscribe(invoicesUi.onClientsChanged);
  trackUi.subscribeEntries();
  trackUi.subscribeExpenses();
  invoicesUi.subscribe(syncUi.onInvoicesChanged);
  trackUi.subscribeTimer();
  // Drive sync (Phase 7): never blocks boot; starts nothing unless sync was turned on
  // here before and the account is still signed in. state.syncReady settles once known.
  state.syncReady = syncUi.init(state.store);
  // Desktop smoke run only (electron/main.js opens index.html?smoke=1 when BILLABLE_SMOKE=1).
  if(window.billableDesktop && window.billableDesktop.sync && /[?&]smoke=1(&|$)/.test(location.search)){
    import('./sync/smokeHook.js').then(function(m){ m.installSmokeHook(state.store); });
  }
  // First launch (Phase 8): local reads only, never rejects. Awaited so the welcome is
  // up (or ruled out) before the user can act.
  await onboardingUi.init(state.store);
  checklistUi.init(state.store);
  tourUi.init();
}

export const appReady = boot();
