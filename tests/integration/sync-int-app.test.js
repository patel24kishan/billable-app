// Phase 7 integration: the sync engine (feature 3) over the sync-ready data
// layer (feature 2) AND the real app screens. Several devices share ONE fake
// Drive. The device with the UI boots the real app (index.html + src/main.js)
// in jsdom on its own IndexedDB; the others are headless store + engine pairs,
// each on a fresh IDBFactory. Nothing is timer-driven: every sync is an
// explicit syncNow()/connect() (engines are never start()ed except in the
// sync-off guard, which uses recorded timers), so each test is deterministic.
//
// Module identity: vi.resetModules() runs first in every test, then the store,
// engine and services modules are imported, then (in the same registry)
// src/main.js. So getSyncControl / createSyncEngine see the SAME syncStore
// module instance as the app's state.store.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createFakeDrive } from '../helpers/fakeDrive.js';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(resolve(here, '../../index.html'), 'utf8');

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const submit = (form) => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
const change = (el) => el.dispatchEvent(new Event('change', { bubbles: true }));
const WAIT = { timeout: 4000, interval: 10 };
const SYNCED = ['clients', 'entries', 'expenses', 'invoices'];
const MONTH = '2026-10';

let mods; // modules of the current registry (shared with the booted app)
let drive; // the one shared fake Drive (one Google account)
let engines; // every engine created in the test (drained in afterEach)
let timerCalls; // setTimer calls of non-started engines: must stay empty
let errors;
const onError = (e) => errors.push(e.error || e.message || e);
const onRejection = (e) => errors.push(e.reason || e);

async function loadModules() {
  vi.resetModules();
  const storeMod = await import('../../src/lib/store/index.js');
  const engineMod = await import('../../src/sync/engine.js');
  const svc = await import('../../src/services/invoices.js');
  const schema = await import('../../src/lib/schema.js');
  return {
    createStore: storeMod.createStore,
    getSyncControl: storeMod.getSyncControl,
    createSyncEngine: engineMod.createSyncEngine,
    findDuplicateInvoiceNumbers: engineMod.findDuplicateInvoiceNumbers,
    svc,
    schema
  };
}

async function openStore(factory, name) {
  const prev = globalThis.indexedDB;
  globalThis.indexedDB = factory;
  try {
    return await mods.createStore({ deviceName: name });
  } finally {
    globalThis.indexedDB = prev;
  }
}

function wire(dev) {
  dev.sync = mods.getSyncControl(dev.store);
  expect(dev.sync).toBeTruthy();
  dev.transport = drive.client();
  dev.engine = mods.createSyncEngine({
    store: dev.store,
    transport: dev.transport,
    setTimer: (fn, ms) => { timerCalls.push({ dev: dev.name, ms }); return 0; },
    clearTimer: () => {},
    platform: 'test'
  });
  engines.push(dev.engine);
  return dev;
}

/** A headless device: its own IndexedDB, store and engine. connect: 'merge' | 'replace' | undefined. */
async function headless(name, { connect } = {}) {
  const dev = { name, factory: new IDBFactory() };
  dev.store = await openStore(dev.factory, name);
  wire(dev);
  if (connect) expect((await dev.engine.connect({ mode: connect })).state).toBe('idle');
  return dev;
}

/**
 * Boots the real app on a fresh IndexedDB. syncEnabled: the sync flag is
 * persisted BEFORE boot (an app reopened with sync already on); the app's
 * own createStore() then picks it up. Downloads are stubbed.
 */
async function bootUi(name, { syncEnabled = false } = {}) {
  const dev = { name, factory: new IDBFactory(), ui: true };
  if (syncEnabled) {
    const pre = await openStore(dev.factory, name);
    await mods.getSyncControl(pre).enableSync();
  }
  globalThis.indexedDB = dev.factory;
  document.documentElement.innerHTML = html.replace(/<script[\s\S]*?<\/script>/gi, '');
  const main = await import('../../src/main.js');
  await main.appReady;
  const { state } = await import('../../src/state.js');
  expect(state.store).toBeTruthy();
  await vi.waitFor(() => expect($('#taxProvince').options.length).toBe(13), WAIT);
  state.downloads = { save: vi.fn(() => Promise.resolve()) };
  dev.state = state;
  dev.store = state.store;
  wire(dev);
  expect(dev.sync.isSyncEnabled()).toBe(syncEnabled);
  return dev;
}

/** One explicit sync cycle; it must finish idle with nothing left to push. */
async function sync(...devs) {
  for (const d of devs) {
    const st = await d.engine.syncNow();
    expect(st.state, d.name + ' sync state').toBe('idle');
    expect(st.pendingOps, d.name + ' pending ops').toBe(0);
  }
}

async function syncedState(dev) {
  const out = {};
  for (const c of SYNCED) {
    const snap = await dev.store.collection(c).get();
    out[c] = {};
    snap.docs.forEach((d) => { out[c][d.id] = d.data(); });
  }
  const s = await dev.store.doc('settings/main').get();
  out.settings = s.exists ? s.data() : null;
  return out;
}

async function docOf(dev, path) {
  const s = await dev.store.doc(path).get();
  return s.exists ? s.data() : undefined;
}

const later = (ms = 5000) => vi.setSystemTime(new Date(Date.now() + ms));
const allDriveOps = () => drive.list('ops-').flatMap((f) => drive.content(f.id).ops);

/* ---------------------------------------------------------------- UI drivers */
async function uiAddClient(dev, name) {
  $('#clientName').value = name;
  submit($('#clientForm'));
  await vi.waitFor(() => expect(dev.state.clients.some((c) => c.name === name)).toBe(true), WAIT);
  await vi.waitFor(() => expect($('#clientName').value).toBe(''), WAIT);
  return dev.state.clients.find((c) => c.name === name).id;
}

async function uiAddEntry(dev, { clientId, hours, desc, date }) {
  $('#manClient').value = clientId;
  $('#manDate').value = date;
  $('#manHours').value = String(hours);
  $('#manDesc').value = desc;
  submit($('#manualForm'));
  await vi.waitFor(() => expect($('#manHours').value).toBe(''), WAIT); // form reset after the add resolved
  await vi.waitFor(() => expect(dev.state.entries.some((e) => e.description === desc)).toBe(true), WAIT);
  return dev.state.entries.find((e) => e.description === desc).id;
}

async function uiAddExpense(dev, { clientId, title, amount, date }) {
  $('#expClient').value = clientId;
  $('#expDate').value = date;
  $('#expTitle').value = title;
  $('#expAmount').value = String(amount);
  submit($('#expenseForm'));
  await vi.waitFor(() => expect($('#expTitle').value).toBe(''), WAIT);
  await vi.waitFor(() => expect($('#expSubmitBtn').disabled).toBe(false), WAIT);
  await vi.waitFor(() => expect(dev.state.expenses.some((x) => x.title === title)).toBe(true), WAIT);
  return dev.state.expenses.find((x) => x.title === title).id;
}

async function uiEditEntryHours(id, hours) {
  $('#entriesBody [data-edit-entry="' + id + '"]').click();
  await vi.waitFor(() => expect($('#editEntryModal').hidden).toBe(false), WAIT);
  expect($('#editEntryId').value).toBe(id);
  $('#editEntryHours').value = String(hours);
  $('#editEntrySaveBtn').click();
  await vi.waitFor(() => expect($('#editEntryModal').hidden).toBe(true), WAIT);
}

async function uiDeleteEntry(id) {
  $('#entriesBody [data-del-entry="' + id + '"]').click();
  expect($('#confirmModal').hidden).toBe(false);
  $('#confirmOkBtn').click();
  await vi.waitFor(() => expect($('#entriesBody [data-del-entry="' + id + '"]')).toBeNull(), WAIT);
}

async function uiSaveSettings({ rate, province, bizName }) {
  $('#setRate').value = String(rate);
  $('#taxCountry').value = 'Canada';
  change($('#taxCountry'));
  $('#taxProvince').value = province;
  change($('#taxProvince'));
  $('#setBizName').value = bizName;
  $('#saveSettingsBtn').click();
}

async function uiPreview(dev, clientId, rowCount) {
  $('#invClient').value = clientId;
  $('#invMonth').value = MONTH;
  $('#invPreviewBtn').click();
  await vi.waitFor(() => expect($('#invPreviewWrap').hidden).toBe(false), WAIT);
  await vi.waitFor(() => expect($$('#invPreviewBody tr').length).toBe(rowCount), WAIT);
}

async function uiGenerate(dev, expectedNumber) {
  $('#invGenerateBtn').click();
  await vi.waitFor(() => expect(dev.state.settings.nextInvoiceNumber).toBe(expectedNumber + 1), WAIT);
  await vi.waitFor(() => expect($('#invPreviewWrap').hidden).toBe(true), WAIT);
  await vi.waitFor(() => expect($('#invGenerateBtn').textContent).toBe('Generate PDF Invoice'), WAIT);
  expect($('#invGenerateBtn').disabled).toBe(false);
}

const entryRow = (id) => {
  const b = $('#entriesBody [data-edit-entry="' + id + '"]');
  return b ? b.closest('tr') : null;
};
const entryHoursText = (id) => entryRow(id).querySelector('td.hours').textContent;
const footer = () => $$('#invTotalsFoot tr').map((tr) => tr.querySelector('td.amount').textContent);

/* -------------------------------------------------------- headless helpers */
function addEntryOn(dev, { clientId, clientName, date, hours, desc }) {
  return dev.store.collection('entries').add({
    clientId, clientName, date, seconds: Math.round(hours * 3600), description: desc, invoiced: false, createdAt: new Date().toISOString()
  });
}

/** The same steps as the Invoices screen's Generate, through the app's own invoice services. */
async function headlessGenerate(dev, clientId) {
  const settings = Object.assign(mods.schema.defaultSettings(), (await docOf(dev, 'settings/main')) || {});
  const range = { start: MONTH + '-01', end: MONTH + '-31' };
  const read = async (c) => (await dev.store.collection(c).where('clientId', '==', clientId).where('date', '>=', range.start).where('date', '<=', range.end).get())
    .docs.map((d) => Object.assign({ id: d.id }, d.data()));
  const rows = mods.svc.buildPreviewRows(await read('entries'), await read('expenses'), false);
  const client = await docOf(dev, 'clients/' + clientId);
  const built = mods.svc.buildInvoiceDoc({ rows, meta: { client, month: MONTH }, settings, generatedAt: new Date().toISOString() });
  await mods.svc.recordInvoice(dev.store, {
    invoiceDoc: built.invoiceDoc,
    entryIds: built.timeRows.map((r) => r.id),
    expenseIds: built.expenseRows.map((r) => r.id),
    clientId,
    clientName: client.name
  });
  return built.invoiceDoc.number;
}

/** Every record in a device's raw IndexedDB (bypasses the store). */
function rawRecords(factory) {
  return new Promise((res, rej) => {
    const req = factory.open('billable', 1);
    req.onsuccess = () => {
      const idb = req.result;
      const tx = idb.transaction('documents', 'readonly');
      const all = tx.objectStore('documents').getAll();
      all.onsuccess = () => { idb.close(); res(all.result); };
      all.onerror = () => rej(all.error);
    };
    req.onerror = () => rej(req.error);
  });
}

/* ------------------------------------------------------------------- setup */
beforeEach(async () => {
  // A fixed local midday (the clock keeps running) so the month/date fields
  // and the HLC wall clock are stable; later() moves it forward explicitly.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 9, 15, 12, 0, 0), shouldAdvanceTime: true });
  engines = [];
  timerCalls = [];
  errors = [];
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);
  mods = await loadModules();
  drive = createFakeDrive({ now: () => Date.now() });
});

afterEach(async () => {
  // Let every queued engine cycle finish before the next test swaps globals.
  for (const e of engines) {
    e.stop();
    await e.whenIdle();
  }
  window.removeEventListener('error', onError);
  window.removeEventListener('unhandledrejection', onRejection);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function expectClean() {
  expect(errors).toEqual([]);
  expect(timerCalls).toEqual([]);
  if ($('#toast') && !$('#toast').hidden) expect($('#toast').className).not.toContain('error');
}

/* =================================================================== tests */
describe('sync integration: two app data layers through one fake Drive, UI on one device', () => {
  it('1. add through the real forms on A -> identical on B; B edits hours and deletes the expense -> A\'s screens follow', async () => {
    const a = await bootUi('A', { syncEnabled: true });
    const b = await headless('B');

    const acme = await uiAddClient(a, 'Acme');
    const entryId = await uiAddEntry(a, { clientId: acme, hours: 1.5, desc: 'Design review', date: MONTH + '-06' });
    const expId = await uiAddExpense(a, { clientId: acme, title: 'Paper', amount: 12.5, date: MONTH + '-07' });

    // change capture: three put ops, docs stamped with _hlc + schemaVersion
    const ops = a.sync.drainOutbox();
    expect(ops.map((o) => o.collection + ':' + o.kind)).toEqual(['clients:put', 'entries:put', 'expenses:put']);
    expect(await docOf(a, 'entries/' + entryId)).toMatchObject({ _hlc: ops[1].hlc, schemaVersion: mods.schema.SCHEMA_VERSION, seconds: 5400 });

    await sync(a);
    expect(a.sync.outboxSize()).toBe(0);
    expect(drive.list('ops-').length).toBe(1);
    expect((await b.engine.connect({ mode: 'merge' })).state).toBe('idle');

    const sa = await syncedState(a);
    expect(Object.keys(sa.clients)).toEqual([acme]);
    expect(Object.keys(sa.entries)).toEqual([entryId]);
    expect(Object.keys(sa.expenses)).toEqual([expId]);
    expect(await syncedState(b)).toEqual(sa); // every synced field, including _hlc/schemaVersion/createdAt/updatedAt

    // B edits the entry hours and deletes the expense
    await b.store.collection('entries').doc(entryId).update({ seconds: Math.round(2.25 * 3600) });
    await b.store.collection('expenses').doc(expId).remove();
    await sync(b, a);

    await vi.waitFor(() => expect(entryHoursText(entryId)).toBe('2.25h'), WAIT);
    expect($$('#entriesBody tr').length).toBe(1);
    expect(entryRow(entryId).textContent).toContain('Design review');
    expect($$('#expensesBody tr').length).toBe(0);
    expect($('#expensesEmpty').hidden).toBe(false);
    expect(a.state.expenses).toEqual([]);
    expect(a.sync.listTombstones().map((t) => t.collection + '|' + t.id)).toEqual(['expenses|' + expId]);
    expect(a.sync.outboxSize()).toBe(0); // applying remote ops never re-logs
    expect(await syncedState(a)).toEqual(await syncedState(b));
    expectClean();
  });

  it('2. settings: B changes the rate and tax province; A\'s Settings screen and the showing invoice preview re-render', async () => {
    const a = await bootUi('A', { syncEnabled: true });
    await uiSaveSettings({ rate: 65, province: 'Ontario', bizName: 'Jordan Lee Design' });
    await vi.waitFor(() => expect(a.state.settings.rate).toBe(65), WAIT);
    const acme = await uiAddClient(a, 'Acme');
    await uiAddEntry(a, { clientId: acme, hours: 2, desc: 'Build', date: MONTH + '-03' });
    await sync(a);
    const b = await headless('B', { connect: 'merge' });
    expect((await docOf(b, 'settings/main'))).toMatchObject({ rate: 65, taxCountry: 'Canada', taxRegion: 'Ontario', businessName: 'Jordan Lee Design' });

    await uiPreview(a, acme, 1);
    expect(footer()).toEqual(['$130.00', '$16.90', '$146.90']);

    await b.store.doc('settings/main').update({ rate: 80, taxRegion: 'Quebec' });
    await sync(b, a);

    await vi.waitFor(() => expect($('#setRate').value).toBe('80'), WAIT);
    expect($('#taxCountry').value).toBe('Canada');
    expect($('#taxProvinceField').hidden).toBe(false);
    expect($('#taxProvince').value).toBe('Quebec');
    expect($('#taxPreview').textContent).toBe('Applied to invoices: GST 5%  +  QST 9.975%');
    expect($('#setBizName').value).toBe('Jordan Lee Design');
    // the preview that was showing re-rendered with B's settings (no click)
    await vi.waitFor(() => expect(footer()).toEqual(['$160.00', '$8.00', '$15.96', '$183.96']), WAIT);
    expect($('#invTaxJurisdiction').textContent).toBe('Tax jurisdiction: Quebec, Canada');
    expect($$('#invTotalsFoot tr')[1].textContent).toContain('GST (5%)');
    expect($$('#invTotalsFoot tr')[2].textContent).toContain('QST (9.975%)');
    expect(await syncedState(a)).toEqual(await syncedState(b));
    expectClean();
  });

  it('3. invoices across devices: B\'s entries in A\'s preview, A generates, B gets the snapshot; then an offline duplicate number is detected, both kept', async () => {
    const a = await bootUi('A', { syncEnabled: true });
    await uiSaveSettings({ rate: 65, province: 'Ontario', bizName: 'Jordan Lee Design' });
    await vi.waitFor(() => expect(a.state.settings.rate).toBe(65), WAIT);
    const acme = await uiAddClient(a, 'Acme');
    await sync(a);
    const b = await headless('B', { connect: 'merge' });

    const e1 = (await addEntryOn(b, { clientId: acme, clientName: 'Acme', date: MONTH + '-02', hours: 1, desc: 'From B one' })).id;
    const e2 = (await addEntryOn(b, { clientId: acme, clientName: 'Acme', date: MONTH + '-04', hours: 2, desc: 'From B two' })).id;
    await sync(b, a);

    await vi.waitFor(() => expect(entryRow(e1)).not.toBeNull(), WAIT);
    await uiPreview(a, acme, 2);
    const rows = $$('#invPreviewBody tr');
    expect(rows[0].cells[1].textContent).toBe('From B one');
    expect(rows[1].cells[1].textContent).toBe('From B two');
    expect($('#invTotalsFoot td.hours').textContent).toBe('3.00 hrs');
    expect(footer()).toEqual(['$195.00', '$25.35', '$220.35']);

    await uiGenerate(a, 1);
    expect(a.state.downloads.save).toHaveBeenCalledTimes(1);
    expect(a.state.downloads.save.mock.calls[0][0].filename).toBe('Invoice-0001-Acme-' + MONTH + '.pdf');
    await vi.waitFor(() => expect($$('#invoicesBody tr').length).toBe(1), WAIT);
    expect($('#invoicesBody').textContent).toContain('#0001');
    const inv1 = a.state.invoices[0].id;

    await sync(a, b);
    const bInv = await docOf(b, 'invoices/' + inv1);
    expect(bInv).toEqual(await docOf(a, 'invoices/' + inv1));
    expect(bInv).toMatchObject({ number: 1, clientId: acme, clientName: 'Acme', grandTotal: 220.35, entryIds: [e1, e2], expenseIds: [] });
    expect(bInv.lineItems.map((l) => l.description)).toEqual(['From B one', 'From B two']);
    for (const id of [e1, e2]) expect(await docOf(b, 'entries/' + id)).toMatchObject({ invoiced: true, invoiceId: inv1 });
    expect((await docOf(b, 'settings/main')).nextInvoiceNumber).toBe(2);
    expect(await syncedState(b)).toEqual(await syncedState(a));
    expect(await mods.findDuplicateInvoiceNumbers(a.store)).toEqual([]);

    // Both issue the next number (#2) while not seeing each other.
    b.transport.offline = true;
    await uiAddEntry(a, { clientId: acme, hours: 1, desc: 'A late work', date: MONTH + '-10' });
    await uiPreview(a, acme, 1);
    await uiGenerate(a, 2);
    await addEntryOn(b, { clientId: acme, clientName: 'Acme', date: MONTH + '-11', hours: 0.5, desc: 'B late work' });
    expect(await headlessGenerate(b, acme)).toBe(2);
    const offline = await b.engine.syncNow();
    expect(offline.state).toBe('offline');
    expect(offline.pendingOps).toBeGreaterThan(0); // nothing lost while offline
    b.transport.offline = false;
    await sync(a, b, a);

    for (const dev of [a, b]) {
      const dups = await mods.findDuplicateInvoiceNumbers(dev.store);
      expect(dups.length).toBe(1);
      expect(dups[0].number).toBe(2);
      expect(dups[0].invoices.length).toBe(2);
      expect(new Set(dups[0].invoices.map((i) => i.id)).size).toBe(2);
      expect(dups[0].invoices.map((i) => i.lineItems[0].description).sort()).toEqual(['A late work', 'B late work']);
      expect((await dev.store.collection('invoices').get()).docs.length).toBe(3);
      expect((await docOf(dev, 'settings/main')).nextInvoiceNumber).toBe(3);
    }
    await vi.waitFor(() => expect($$('#invoicesBody tr').length).toBe(3), WAIT);
    expect($$('#invoicesBody tr').filter((tr) => tr.cells[0].textContent === '#0002').length).toBe(2);
    expect(await syncedState(a)).toEqual(await syncedState(b));
    expectClean();
  });

  it('4. the running timer stays local; the saved timer ENTRY syncs', async () => {
    const a = await bootUi('A', { syncEnabled: true });
    const acme = await uiAddClient(a, 'Acme');
    await sync(a);
    const b = await headless('B', { connect: 'merge' });
    await b.store.doc('state/timer').set({ status: 'paused', clientId: 'b-only', clientName: 'B client', description: 'B session' });

    $('#timerClient').value = acme;
    $('#timerNote').value = 'Deep work';
    $('#startTimerBtn').click();
    await vi.waitFor(() => expect($('#timerActive').hidden).toBe(false), WAIT);
    await vi.waitFor(() => expect($('#timerNote').value).toBe(''), WAIT);
    expect(a.state.timer.status).toBe('running');
    expect(a.sync.outboxSize()).toBe(0); // a timer write is never an op
    await sync(a, b, a);

    expect(await docOf(b, 'state/timer')).toMatchObject({ status: 'paused', clientName: 'B client' });
    expect(a.state.timer).toMatchObject({ status: 'running', clientName: 'Acme' });
    expect(allDriveOps().some((o) => o.collection === 'state')).toBe(false);
    expect(drive.list().some((f) => drive.content(f.id) && JSON.stringify(drive.content(f.id)).includes('Deep work'))).toBe(false);

    later(1000000);
    $('#stopTimerBtn').click();
    await vi.waitFor(() => expect($('#saveTimerBtn')).not.toBeNull(), WAIT);
    $('#saveTimerBtn').click();
    await vi.waitFor(() => expect($('#timerActive').hidden).toBe(true), WAIT);
    await vi.waitFor(() => expect($$('#entriesBody tr').length).toBe(1), WAIT);
    const saved = a.state.entries[0];
    expect(saved).toMatchObject({ clientId: acme, description: 'Deep work' });
    expect(a.sync.drainOutbox().map((o) => o.collection)).toEqual(['entries']);

    await sync(a, b);
    expect(await docOf(b, 'entries/' + saved.id)).toEqual(await docOf(a, 'entries/' + saved.id));
    expect(await docOf(b, 'state/timer')).toMatchObject({ status: 'paused', clientName: 'B client' });
    expect(allDriveOps().some((o) => o.collection === 'state')).toBe(false);
    expect(await syncedState(a)).toEqual(await syncedState(b));
    expectClean();
  });

  it('5. conflicts through the UI: later HLC wins on both; delete vs concurrent edit follows the tombstone rule', async () => {
    const a = await bootUi('A', { syncEnabled: true });
    const acme = await uiAddClient(a, 'Acme');
    const e1 = await uiAddEntry(a, { clientId: acme, hours: 1, desc: 'Shared', date: MONTH + '-05' });
    await sync(a);
    const b = await headless('B', { connect: 'merge' });
    const hoursOn = async (dev, id) => { const d = await docOf(dev, 'entries/' + id); return d ? d.seconds / 3600 : undefined; };

    // (a) A edits (UI), B edits LATER -> B wins on both
    await uiEditEntryHours(e1, 2);
    later();
    await b.store.collection('entries').doc(e1).update({ seconds: 3 * 3600 });
    await sync(a, b, a);
    expect(await hoursOn(a, e1)).toBe(3);
    expect(await hoursOn(b, e1)).toBe(3);
    await vi.waitFor(() => expect(entryHoursText(e1)).toBe('3.00h'), WAIT);

    // (b) B edits, A edits LATER (UI) -> A wins, whichever device syncs first
    await b.store.collection('entries').doc(e1).update({ seconds: 4 * 3600 });
    later();
    await uiEditEntryHours(e1, 5);
    await sync(b, a, b);
    expect(await hoursOn(a, e1)).toBe(5);
    expect(await hoursOn(b, e1)).toBe(5);
    expect(entryHoursText(e1)).toBe('5.00h');
    expect(await syncedState(a)).toEqual(await syncedState(b));

    // (c) B edits, A deletes LATER (UI) -> deleted on both, the stale edit cannot bring it back
    await b.store.collection('entries').doc(e1).update({ seconds: 6 * 3600 });
    later();
    await uiDeleteEntry(e1);
    await sync(b, a, b);
    expect(await docOf(a, 'entries/' + e1)).toBeUndefined();
    expect(await docOf(b, 'entries/' + e1)).toBeUndefined();
    expect(a.sync.listTombstones().map((t) => t.id)).toEqual([e1]);
    expect(b.sync.listTombstones().map((t) => t.id)).toEqual([e1]);
    expect(entryRow(e1)).toBeNull();
    expect($('#entriesEmpty').hidden).toBe(false);

    // (d) B deletes, A edits LATER (UI) -> the newer put re-creates it on both
    const e2 = await uiAddEntry(a, { clientId: acme, hours: 1, desc: 'Second', date: MONTH + '-06' });
    await sync(a, b);
    await b.store.collection('entries').doc(e2).remove();
    later();
    await uiEditEntryHours(e2, 7);
    await sync(b, a, b);
    expect(await hoursOn(a, e2)).toBe(7);
    expect(await hoursOn(b, e2)).toBe(7);
    expect(b.sync.listTombstones().map((t) => t.id)).toEqual([e1]); // e2's tombstone cleared by the newer put
    expect(entryHoursText(e2)).toBe('7.00h');

    // (e) A edits (UI), B deletes LATER -> gone on both, and gone from A's screen
    await uiEditEntryHours(e2, 8);
    later();
    await b.store.collection('entries').doc(e2).remove();
    await sync(a, b, a);
    expect(await docOf(a, 'entries/' + e2)).toBeUndefined();
    expect(await docOf(b, 'entries/' + e2)).toBeUndefined();
    await vi.waitFor(() => expect(entryRow(e2)).toBeNull(), WAIT);
    expect($$('#entriesBody tr').length).toBe(0);

    expect(await syncedState(a)).toEqual(await syncedState(b));
    expectClean();
  });

  it('6. first sign-in: C (UI, local data) Merges both ways; D (local data + timer) Replaces with exactly the Drive copy', async () => {
    const a = await headless('A', { connect: 'merge' });
    const b = await headless('B', { connect: 'merge' });
    const acme = (await a.store.collection('clients').add({ name: 'Acme', email: '', address: '', archived: false })).id;
    await a.store.doc('settings/main').set({ ...mods.schema.defaultSettings(), rate: 70, businessName: 'Jordan', taxCountry: 'Canada', taxRegion: 'Ontario' });
    await sync(a, b);
    const bEntry = (await addEntryOn(b, { clientId: acme, clientName: 'Acme', date: MONTH + '-05', hours: 2, desc: 'B work' })).id;
    await sync(b, a);

    // C: the app has been used without sync; then the user signs in and picks Merge.
    const c = await bootUi('C');
    const cee = await uiAddClient(c, 'Cee Co');
    const cEntry = await uiAddEntry(c, { clientId: cee, hours: 1, desc: 'C work', date: MONTH + '-08' });
    expect(c.sync.outboxSize()).toBe(0);
    expect((await docOf(c, 'clients/' + cee))._hlc).toBeUndefined();
    expect((await c.engine.connect({ mode: 'merge' })).state).toBe('idle');
    expect(c.sync.isSyncEnabled()).toBe(true);
    await sync(a, b, c);

    const sa = await syncedState(a);
    expect(Object.keys(sa.clients).sort()).toEqual([acme, cee].sort());
    expect(Object.keys(sa.entries).sort()).toEqual([bEntry, cEntry].sort());
    expect(await syncedState(b)).toEqual(sa);
    expect(await syncedState(c)).toEqual(sa);
    // C's screens show A's and B's data
    await vi.waitFor(() => expect($('#clientList').textContent).toContain('Acme'), WAIT);
    expect($('#clientList').textContent).toContain('Cee Co');
    expect(Array.from($('#manClient').options).map((o) => o.textContent)).toEqual(['Acme', 'Cee Co']);
    expect($$('#entriesBody tr').length).toBe(2);
    expect(entryRow(bEntry).textContent).toContain('B work');
    expect($('#setRate').value).toBe('70');
    expect($('#taxProvince').value).toBe('Ontario');

    // D: local data and a running timer; the user picks Replace.
    const d = await headless('D');
    await d.store.collection('clients').doc('dee').set({ name: 'Dee Ltd', archived: false });
    await d.store.collection('entries').doc('dee-e').set({ clientId: 'dee', seconds: 60, date: MONTH + '-01' });
    await d.store.doc('settings/main').set({ ...mods.schema.defaultSettings(), rate: 99 });
    await d.store.doc('state/timer').set({ status: 'running', clientId: 'dee', clientName: 'Dee Ltd', startedAt: new Date().toISOString() });
    expect((await d.engine.connect({ mode: 'replace' })).state).toBe('idle');
    expect(d.sync.outboxSize()).toBe(0);
    expect(await syncedState(d)).toEqual(sa); // exactly the Drive state
    expect(await docOf(d, 'clients/dee')).toBeUndefined();
    expect(await docOf(d, 'state/timer')).toMatchObject({ status: 'running', clientName: 'Dee Ltd' });

    // D's old data never reaches anyone; D is now a normal member.
    await sync(a, b, c);
    expect(await syncedState(a)).toEqual(sa);
    expect(allDriveOps().some((o) => o.id === 'dee' || o.id === 'dee-e')).toBe(false);
    await d.store.collection('clients').doc(acme).update({ email: 'billing@acme.test' });
    await sync(d, a, b, c);
    for (const dev of [a, b, c]) expect((await docOf(dev, 'clients/' + acme)).email).toBe('billing@acme.test');
    expect(await syncedState(c)).toEqual(await syncedState(d));
    expect(await docOf(c, 'state/timer')).toBeUndefined(); // D's timer stayed on D
    expect($('#timerActive').hidden).toBe(true);
    expectClean();
  });

  it('7. sync is off by default: the booted app writes no _hlc / outbox / tombstones and an engine does nothing', async () => {
    const a = await bootUi('A');
    await uiSaveSettings({ rate: 65, province: 'Ontario', bizName: 'Jordan Lee Design' });
    await vi.waitFor(() => expect(a.state.settings.rate).toBe(65), WAIT);
    const acme = await uiAddClient(a, 'Acme');
    const e1 = await uiAddEntry(a, { clientId: acme, hours: 1, desc: 'Plain', date: MONTH + '-05' });
    const x1 = await uiAddExpense(a, { clientId: acme, title: 'Paper', amount: 5, date: MONTH + '-05' });
    await uiEditEntryHours(e1, 2);
    $('#expensesBody [data-del-exp="' + x1 + '"]').click();
    $('#confirmOkBtn').click();
    await vi.waitFor(() => expect($$('#expensesBody tr').length).toBe(0), WAIT);

    expect(a.sync.isSyncEnabled()).toBe(false);
    expect(a.sync.outboxSize()).toBe(0);
    expect(a.sync.listTombstones()).toEqual([]);

    const records = await rawRecords(a.factory);
    const paths = records.map((r) => r.path).sort();
    expect(paths).toEqual(['clients/' + acme, 'entries/' + e1, 'settings/main']);
    records.forEach((r) => {
      expect(r.data).not.toHaveProperty('_hlc');
      expect(r.data).not.toHaveProperty('schemaVersion');
    });
    expect(records.find((r) => r.path === 'entries/' + e1).data).toMatchObject({ seconds: 7200, description: 'Plain', invoiced: false });

    // An engine attached to this store (as the sync UI will do) stays inert while sync is off.
    const tm = [];
    const engine = mods.createSyncEngine({ store: a.store, transport: a.transport, setTimer: (fn, ms) => { tm.push(ms); return 1; }, clearTimer: () => {} });
    engines.push(engine);
    engine.start();
    await uiAddEntry(a, { clientId: acme, hours: 1, desc: 'After start', date: MONTH + '-06' });
    const st = await engine.syncNow();
    expect(st).toMatchObject({ state: 'idle', enabled: false, pendingOps: 0 });
    await a.engine.syncNow();
    expect(tm).toEqual([]);
    expect(a.transport.calls).toEqual([]);
    expect(drive.files.size).toBe(0);
    engine.stop();
    // the engine's own bookkeeping doc is local-only; nothing synced was stamped
    expect((await rawRecords(a.factory)).filter((r) => r.path.startsWith('sync_') || r.path === 'local/device' || r.path === 'local/sync')).toEqual([]);
    expect((await rawRecords(a.factory)).filter((r) => r.data && r.data._hlc !== undefined)).toEqual([]);
    expectClean();
  });
});
