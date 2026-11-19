// Phase 7 feature 6, app level: receipts as Drive blobs with the REAL app on
// one device (index.html + src/main.js in jsdom) and a headless device, both
// on one shared fake Drive (same structure as sync-int-app.test.js). Every
// sync is an explicit syncNow(); engines are never start()ed.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createFakeDrive } from '../helpers/fakeDrive.js';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const PNG2 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// jsdom cannot decode images: stub only the compressor (as steps 3 and 9 do).
vi.mock('../../src/lib/receipts.js', async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, fileToCompressedDataUrl: async () => ({ dataUrl: PNG, type: 'image/png', width: 1, height: 1 }) };
});

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(resolve(here, '../../index.html'), 'utf8');
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const submit = (form) => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
const WAIT = { timeout: 4000, interval: 10 };
const MONTH = '2026-10';

let mods;
let drive;
let engines;
let timerCalls;
let errors;
const onError = (e) => errors.push(e.error || e.message || e);
const onRejection = (e) => errors.push(e.reason || e);

async function loadModules() {
  vi.resetModules();
  const storeMod = await import('../../src/lib/store/index.js');
  const engineMod = await import('../../src/sync/engine.js');
  const blobs = await import('../../src/sync/blobs.js');
  const receipts = await import('../../src/lib/receipts.js');
  return { createStore: storeMod.createStore, getSyncControl: storeMod.getSyncControl, createSyncEngine: engineMod.createSyncEngine, blobs, receipts };
}

async function openStore(factory, name) {
  const prev = globalThis.indexedDB;
  globalThis.indexedDB = factory;
  try { return await mods.createStore({ deviceName: name }); } finally { globalThis.indexedDB = prev; }
}

function wire(dev) {
  dev.sync = mods.getSyncControl(dev.store);
  dev.transport = drive.client();
  // blobsDown: the blob requests fail as offline (the op files still sync)
  const realList = dev.transport.listFiles;
  dev.transport.listFiles = async (o) => {
    if (dev.blobsDown && o && o.namePrefix && o.namePrefix.indexOf('blob-') === 0) {
      const e = new Error('network unreachable'); e.code = 'offline'; e.status = 0; throw e;
    }
    return realList(o);
  };
  dev.engine = mods.createSyncEngine({
    store: dev.store, transport: dev.transport,
    setTimer: (fn, ms) => { timerCalls.push({ dev: dev.name, ms }); return 0; }, clearTimer: () => {}, platform: 'test'
  });
  engines.push(dev.engine);
  return dev;
}

async function headless(name) {
  const dev = { name, factory: new IDBFactory() };
  dev.store = await openStore(dev.factory, name);
  wire(dev);
  expect((await dev.engine.connect({ mode: 'merge' })).state).toBe('idle');
  return dev;
}

async function bootUi(name) {
  const dev = { name, factory: new IDBFactory(), ui: true };
  const pre = await openStore(dev.factory, name);
  await mods.getSyncControl(pre).enableSync();
  globalThis.indexedDB = dev.factory;
  document.documentElement.innerHTML = html.replace(/<script[\s\S]*?<\/script>/gi, '');
  const main = await import('../../src/main.js');
  await main.appReady;
  const { state } = await import('../../src/state.js');
  await vi.waitFor(() => expect($('#taxProvince').options.length).toBe(13), WAIT);
  state.downloads = { save: vi.fn(() => Promise.resolve()) };
  dev.state = state;
  dev.store = state.store;
  wire(dev);
  // what the sync UI (feature 7) does once the engine exists: receipts can now be downloaded
  mods.receipts.setReceiptSource(dev.engine.receiptSource());
  return dev;
}

async function sync(...devs) {
  for (const d of devs) {
    const st = await d.engine.syncNow();
    expect(st.state, d.name + ' sync state').toBe('idle');
    expect(st.pendingOps, d.name + ' pending ops').toBe(0);
    await d.engine.whenIdle();
  }
}

async function docOf(dev, path) {
  const s = await dev.store.doc(path).get();
  return s.exists ? s.data() : undefined;
}
const blobFiles = () => drive.list('blob-');
const allDriveOps = () => drive.list('ops-').flatMap((f) => drive.content(f.id).ops);

function pickTrackReceipt() {
  const input = $('#expReceipt');
  let list = [new File(['x'], 'r.png', { type: 'image/png' })];
  Object.defineProperty(input, 'files', { configurable: true, get: () => list });
  Object.defineProperty(input, 'value', { configurable: true, get: () => (list.length ? 'fakepath/r.png' : ''), set: (v) => { if (v === '') list = []; } });
}

async function uiAddClient(dev, name) {
  $('#clientName').value = name;
  submit($('#clientForm'));
  await vi.waitFor(() => expect(dev.state.clients.some((c) => c.name === name)).toBe(true), WAIT);
  return dev.state.clients.find((c) => c.name === name).id;
}

async function uiAddExpenseWithReceipt(dev, { clientId, title, amount, date }) {
  $('#expClient').value = clientId;
  $('#expDate').value = date;
  $('#expTitle').value = title;
  $('#expAmount').value = String(amount);
  pickTrackReceipt();
  submit($('#expenseForm'));
  await vi.waitFor(() => expect(dev.state.expenses.some((x) => x.title === title)).toBe(true), WAIT);
  await vi.waitFor(() => expect($('#expSubmitBtn').disabled).toBe(false), WAIT);
  return dev.state.expenses.find((x) => x.title === title).id;
}

async function pageCount(save) {
  const blob = save.mock.calls[save.mock.calls.length - 1][0].data;
  const pdf = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsBinaryString(blob); });
  return (pdf.match(/\/Type\s*\/Page(?![s\w])/g) || []).length;
}

beforeEach(async () => {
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
  for (const e of engines) { e.stop(); await e.whenIdle(); }
  mods.receipts.setReceiptSource(null);
  window.removeEventListener('error', onError);
  window.removeEventListener('unhandledrejection', onRejection);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('sync feature 6: receipts as Drive blobs through the real app', () => {
  it('1. A attaches a receipt in the Track form -> one blob + a ref op; B gets the ref and the bytes lazily; B edits -> A still shows the receipt', async () => {
    const a = await bootUi('A');
    const b = await headless('B');
    const acme = await uiAddClient(a, 'Acme');
    const id = await uiAddExpenseWithReceipt(a, { clientId: acme, title: 'Taxi', amount: 23, date: MONTH + '-07' });
    expect(await docOf(a, 'expenses/' + id)).toMatchObject({ receiptData: PNG, receiptType: 'image/png' });
    expect($('#expensesBody [data-view-receipt="' + id + '"]')).toBeTruthy();

    await sync(a);
    const sha = await mods.blobs.sha256Hex(PNG);
    expect(blobFiles().map((f) => f.name)).toEqual([mods.blobs.blobName(sha)]);
    const op = allDriveOps().find((o) => o.collection === 'expenses' && o.id === id);
    expect(op.data.receiptRef).toBe(sha);
    expect('receiptData' in op.data).toBe(false);

    await sync(b);
    const onB = await docOf(b, 'expenses/' + id);
    expect(onB).toMatchObject({ receiptRef: sha, receiptType: 'image/png', title: 'Taxi' });
    expect(onB.receiptData).toBeUndefined();
    expect(b.engine.receiptSource().get(sha)).toMatchObject({ dataUrl: PNG }); // background download done
    expect(b.sync.outboxSize()).toBe(0);

    // B edits the amount (its record has only the ref); A's record becomes ref-only too
    await b.store.collection('expenses').doc(id).update({ amount: 25 });
    await sync(b, a);
    await vi.waitFor(() => expect(a.state.expenses.find((x) => x.id === id).amount).toBe(25), WAIT);
    const onA = await docOf(a, 'expenses/' + id);
    expect(onA.receiptData).toBeUndefined();
    expect(onA.receiptRef).toBe(sha);
    expect(blobFiles().length).toBe(1);

    // the view still works on A (bytes from its cache / Drive)
    await vi.waitFor(() => expect($('#expensesBody [data-view-receipt="' + id + '"]')).toBeTruthy(), WAIT);
    $('#expensesBody [data-view-receipt="' + id + '"]').click();
    await vi.waitFor(() => expect($('#receiptViewImg').getAttribute('src')).toBe(PNG), WAIT);
    expect($('#receiptViewImg').hidden).toBe(false);
    expect($('#receiptViewStatus').hidden).toBe(true);
    $('#receiptViewCloseBtn').click();
    expect(errors).toEqual([]);
    expect(timerCalls).toEqual([]);
  });

  it('2. B attaches receipts; A offline for blobs: "unavailable" in view, edit dialog and preview, Generate refuses; back online everything resolves and the invoice embeds the bytes', async () => {
    const a = await bootUi('A');
    const b = await headless('B');
    const acme = await uiAddClient(a, 'Acme');
    await sync(a, b);
    const add = (eid, title, url) => b.store.collection('expenses').doc(eid).set({ clientId: acme, clientName: 'Acme', date: MONTH + '-0' + (eid === 'x1' ? 2 : 3), title, amount: 10, invoiced: false, receiptData: url, receiptType: 'image/png', receiptW: 1, receiptH: 1 });
    await add('x1', 'Paper', PNG);
    await add('x2', 'Ink', PNG2);
    await sync(b);
    expect(blobFiles().length).toBe(2);

    a.blobsDown = true;
    await sync(a);
    await vi.waitFor(() => expect($('#expensesBody [data-view-receipt="x1"]')).toBeTruthy(), WAIT);
    expect($('#expensesBody [data-view-receipt="x2"]')).toBeTruthy();
    expect(await a.store.collection(mods.blobs.BLOB_CACHE_COLLECTION).get().then((s) => s.docs.length)).toBe(0);

    // view: downloading... -> unavailable offline
    $('#expensesBody [data-view-receipt="x1"]').click();
    expect($('#receiptViewModal').hidden).toBe(false);
    expect($('#receiptViewImg').hidden).toBe(true);
    expect($('#receiptViewStatus').textContent).toBe('Downloading receipt…');
    await vi.waitFor(() => expect($('#receiptViewStatus').textContent).toBe('Receipt unavailable offline.'), WAIT);
    expect($('#receiptViewImg').hidden).toBe(true);
    $('#receiptViewCloseBtn').click();

    // edit dialog thumbnail: unavailable, the receipt is still there (Remove shown)
    $('#expensesBody [data-edit-exp="x1"]').click();
    await vi.waitFor(() => expect($('#editExpenseReceiptStatus').textContent).toBe('Receipt unavailable offline.'), WAIT);
    expect($('#editExpenseReceiptCurrent').hidden).toBe(false);
    expect($('#editExpenseReceiptThumb').hidden).toBe(true);
    $('#editExpenseCancelBtn').click();

    // preview: both receipts listed with their checkbox and the unavailable state
    $('#invClient').value = acme;
    $('#invMonth').value = MONTH;
    $('#invPreviewBtn').click();
    await vi.waitFor(() => expect($$('#invPreviewBody tr').length).toBe(2), WAIT);
    expect($$('#invPreviewBody input[data-attach-receipt]').length).toBe(2);
    await vi.waitFor(() => expect($$('#invPreviewBody [data-receipt-state="unavailable"]').length).toBe(2), WAIT);

    // Generate while the receipts cannot be downloaded: nothing saved or recorded
    const save = vi.fn(async () => {});
    a.state.downloads = { save };
    $('#invGenerateBtn').click();
    await vi.waitFor(() => expect($('#toast').textContent).toContain('could not be downloaded'), WAIT);
    expect(save).not.toHaveBeenCalled();
    expect(a.state.settings.nextInvoiceNumber || 1).toBe(1);
    expect($('#invGenerateBtn').textContent).toBe('Generate PDF Invoice');
    expect($('#invPreviewWrap').hidden).toBe(false);

    // back online: the view resolves on demand
    a.blobsDown = false;
    $('#expensesBody [data-view-receipt="x1"]').click();
    await vi.waitFor(() => expect($('#receiptViewImg').getAttribute('src')).toBe(PNG), WAIT);
    expect($('#receiptViewStatus').hidden).toBe(true);
    $('#receiptViewCloseBtn').click();

    // Generate awaits ensureReceipt for x2 (still not downloaded) and embeds both
    expect(mods.receipts.getReceipt(await docOf(a, 'expenses/x2'))).toBe(null);
    $('#invGenerateBtn').click();
    await vi.waitFor(() => expect(a.state.settings.nextInvoiceNumber).toBe(2), WAIT);
    await vi.waitFor(() => expect($('#invPreviewWrap').hidden).toBe(true), WAIT);
    expect(save).toHaveBeenCalledTimes(1);
    expect(await pageCount(save)).toBe(3); // invoice + two receipt pages
    const inv = (await a.store.collection('invoices').get()).docs[0].data();
    expect(inv.receipts.map((r) => [r.title, r.dataUrl])).toEqual([['Paper', PNG], ['Ink', PNG2]]);

    // the invoice reaches B with receipt refs only; no Drive op file carries receipt bytes
    await sync(a, b);
    const onB = (await b.store.collection('invoices').get()).docs.map((d) => d.data());
    expect(onB.length).toBe(1);
    expect(onB[0].receipts.map((r) => r.ref)).toEqual([await mods.blobs.sha256Hex(PNG), await mods.blobs.sha256Hex(PNG2)]);
    expect(onB[0].receipts.some((r) => 'dataUrl' in r)).toBe(false);
    expect(JSON.stringify(drive.list('ops-').map((f) => drive.content(f.id)))).not.toContain('base64');
    expect(blobFiles().length).toBe(2);
    expect(errors).toEqual([]);
    expect(timerCalls).toEqual([]);
  });

  it('4. an invoice generated on A (with receipts) arrives on B with refs; B re-downloads: offline -> error and nothing saved; online -> PDF with the receipt pages', async () => {
    const b = await bootUi('B');
    const a = await headless('A');
    const svc = await import('../../src/services/invoices.js');
    await a.store.collection('clients').doc('c1').set({ name: 'Acme' });
    const ex = (id, title, url) => a.store.collection('expenses').doc(id).set({ clientId: 'c1', clientName: 'Acme', date: MONTH + '-02', title, amount: 10, invoiced: false, receiptData: url, receiptType: 'image/png', receiptW: 1, receiptH: 1 });
    await ex('x1', 'Paper', PNG);
    await ex('x2', 'Ink', PNG2);
    // A generates through the app's own invoice services (the invoice snapshot embeds the bytes locally)
    const rows = svc.buildPreviewRows([], (await a.store.collection('expenses').get()).docs.map((d) => Object.assign({ id: d.id }, d.data())), false);
    svc.applyAttachReceipt(rows, null);
    const built = svc.buildInvoiceDoc({ rows, meta: { client: { name: 'Acme' }, month: MONTH }, settings: { rate: 50, nextInvoiceNumber: 1, currency: '$', businessName: '', businessEmail: '', businessAddress: '', notes: '' }, generatedAt: new Date().toISOString() });
    await svc.recordInvoice(a.store, { invoiceDoc: built.invoiceDoc, entryIds: [], expenseIds: ['x1', 'x2'], clientId: 'c1', clientName: 'Acme' });
    expect((await a.store.collection('invoices').get()).docs[0].data().receipts[0].dataUrl).toBe(PNG);
    await sync(a);
    expect(JSON.stringify(drive.list('ops-').map((f) => drive.content(f.id)))).not.toContain('base64');

    b.blobsDown = true;
    await sync(b);
    await vi.waitFor(() => expect($$('#invoicesBody [data-redownload]').length).toBe(1), WAIT);
    const inv = b.state.invoices[0];
    expect(inv.receipts.map((r) => r.title)).toEqual(['Paper', 'Ink']);
    expect(inv.receipts.every((r) => r.ref && !r.dataUrl)).toBe(true);
    const invoicesBefore = (await b.store.collection('invoices').get()).docs.length;

    const save = vi.fn(async () => {});
    b.state.downloads = { save };
    $('#invoicesBody [data-redownload]').click();
    expect($('#invoicesBody [data-redownload]').textContent).toBe('Downloading receipts…');
    await vi.waitFor(() => expect($('#toast').textContent).toContain('could not be downloaded'), WAIT);
    expect(save).not.toHaveBeenCalled();
    expect($('#invoicesBody [data-redownload]').textContent).toBe('Re-download');
    expect((await b.store.collection('invoices').get()).docs.length).toBe(invoicesBefore);
    expect(b.sync.outboxSize()).toBe(0);

    b.blobsDown = false;
    $('#invoicesBody [data-redownload]').click();
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1), WAIT);
    expect(await pageCount(save)).toBe(3); // invoice + two receipt pages
    expect(save.mock.calls[0][0].filename).toMatch(/^Invoice-0001-Acme-/);
    // the stored invoice is unchanged (refs), nothing was written
    expect(b.state.invoices[0].receipts.every((r) => r.ref && !r.dataUrl)).toBe(true);
    expect(b.sync.outboxSize()).toBe(0);

    // a second re-download uses the cached bytes (no download step)
    $('#invoicesBody [data-redownload]').click();
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2), WAIT);
    expect(await pageCount(save)).toBe(3);
    expect(errors).toEqual([]);
    expect(timerCalls).toEqual([]);
  });

  it('3. sync off: the app stores receipts inline exactly as before and writes nothing to the blob cache', async () => {
    const dev = { name: 'S', factory: new IDBFactory() };
    globalThis.indexedDB = dev.factory;
    document.documentElement.innerHTML = html.replace(/<script[\s\S]*?<\/script>/gi, '');
    const main = await import('../../src/main.js');
    await main.appReady;
    const { state } = await import('../../src/state.js');
    await vi.waitFor(() => expect($('#taxProvince').options.length).toBe(13), WAIT);
    dev.state = state;
    dev.store = state.store;
    const acme = await uiAddClient(dev, 'Acme');
    const id = await uiAddExpenseWithReceipt(dev, { clientId: acme, title: 'Taxi', amount: 5, date: MONTH + '-07' });
    const rec = await docOf(dev, 'expenses/' + id);
    expect(rec).toMatchObject({ receiptData: PNG, receiptType: 'image/png', receiptW: 1, receiptH: 1 });
    expect(rec.receiptRef).toBeUndefined();
    expect(rec._hlc).toBeUndefined();
    expect((await state.store.collection('local_blobs').get()).docs.length).toBe(0);
    $('#expensesBody [data-view-receipt="' + id + '"]').click();
    expect($('#receiptViewImg').getAttribute('src')).toBe(PNG);
    expect($('#receiptViewStatus').hidden).toBe(true);
    expect(errors).toEqual([]);
  });
});
