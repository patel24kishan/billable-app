// Phase 7 feature 6: receipts as Drive blobs, engine level (fake Drive, headless
// devices). Ref substitution at push, one blob per hash, lazy download into the
// local-only cache, offline -> unavailable -> resolves, replace/remove, blob GC,
// and invoice generation on a device that only has the receiptRef.
import { describe, it, expect, afterEach } from 'vitest';
import { createSim, addDevice, quiesce } from '../helpers/syncSim.js';
import { sha256Hex, blobName, BLOB_CACHE_COLLECTION } from '../../src/sync/blobs.js';
import {
  hasReceipt, getReceipt, ensureReceipt, receiptState, setReceiptSource, receiptUpdateFields,
  invoiceReceiptsMissing, ensureInvoiceReceipts
} from '../../src/lib/receipts.js';
import { buildPreviewRows, applyAttachReceipt, buildInvoiceDoc, recordInvoice } from '../../src/services/invoices.js';
import { buildPdfDoc } from '../../src/services/invoicePdf.js';
import { defaultSettings } from '../../src/lib/schema.js';
import { createSyncEngine } from '../../src/sync/engine.js';

const DAY = 24 * 60 * 60 * 1000;
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const PNG2 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const RC = { receiptData: PNG, receiptType: 'image/png', receiptW: 1, receiptH: 1 };

const docOf = async (store, path) => { const s = await store.doc(path).get(); return s.exists ? s.data() : undefined; };
const blobFiles = (sim) => sim.drive.list('blob-');
const batchOps = (sim) => sim.drive.list('ops-').flatMap((f) => sim.drive.content(f.id).ops);
const cacheIds = async (dev) => (await dev.store.collection(BLOB_CACHE_COLLECTION).get()).docs.map((d) => d.id).sort();

async function connected(seed, intervals = {}) {
  const sim = createSim(seed, { intervals });
  const a = await addDevice(sim, 'A');
  const b = await addDevice(sim, 'B');
  expect((await a.engine.connect({ mode: 'merge' })).state).toBe('idle');
  expect((await b.engine.connect({ mode: 'merge' })).state).toBe('idle');
  return { sim, a, b };
}

function expense(dev, id, extra = {}) {
  return dev.store.collection('expenses').doc(id).set(Object.assign({ clientId: 'c1', clientName: 'Acme', date: '2026-10-07', title: 'Paper ' + id, amount: 10, invoiced: false }, extra));
}

afterEach(() => setReceiptSource(null));

describe('push: expense ops carry receiptRef, the bytes go to one blob per hash', () => {
  it('A adds an expense with a receipt -> exactly one blob + a batch op with receiptRef and no receiptData; the local record keeps its bytes', async () => {
    const { sim, a } = await connected(601);
    await expense(a, 'x1', RC);
    // the outbox keeps the plain local record
    expect(a.sync.drainOutbox()[0].data.receiptData).toBe(PNG);
    expect((await a.engine.syncNow()).state).toBe('idle');

    const sha = await sha256Hex(PNG);
    const blobs = blobFiles(sim);
    expect(blobs.map((f) => f.name)).toEqual([blobName(sha)]);
    expect(sim.drive.content(blobs[0].id)).toEqual({ v: 1, sha256: sha, type: 'image/png', dataUrl: PNG });

    const ops = batchOps(sim).filter((o) => o.collection === 'expenses');
    expect(ops.length).toBe(1);
    expect(ops[0].data).toMatchObject({ receiptRef: sha, receiptType: 'image/png', receiptW: 1, receiptH: 1, title: 'Paper x1' });
    expect('receiptData' in ops[0].data).toBe(false);
    expect(JSON.stringify(sim.drive.list('ops-').map((f) => sim.drive.content(f.id)))).not.toContain('base64');

    // the device that has the bytes keeps them inline (UI and PDF unchanged)
    const local = await docOf(a.store, 'expenses/x1');
    expect(local.receiptData).toBe(PNG);
    expect(local.receiptRef).toBeUndefined();
    expect(a.sync.outboxSize()).toBe(0);
  });

  it('the same receipt on two expenses (and pushed again later) uploads one blob; blobs are listed at most once per cycle', async () => {
    const { sim, a } = await connected(602);
    await expense(a, 'x1', RC);
    await expense(a, 'x2', RC);
    const before = a.transport.calls.length;
    await a.engine.syncNow();
    const cycle = a.transport.calls.slice(before);
    expect(cycle.filter((c) => c === 'listFiles').length).toBe(1);
    expect(blobFiles(sim).length).toBe(1);
    // an unrelated edit of x1 in a later cycle: the blob exists -> not uploaded again
    await a.store.collection('expenses').doc('x1').update({ amount: 11 });
    await a.engine.syncNow();
    expect(blobFiles(sim).length).toBe(1);
    const refs = batchOps(sim).filter((o) => o.collection === 'expenses').map((o) => o.data.receiptRef);
    expect(new Set(refs).size).toBe(1);
  });

  it('pushes without receipts never list or create blob files', async () => {
    const { sim, a } = await connected(603);
    await expense(a, 'x1');
    await a.store.collection('clients').doc('c1').set({ name: 'Acme' });
    const before = a.transport.calls.length;
    await a.engine.syncNow();
    expect(a.transport.calls.slice(before).filter((c) => c === 'listFiles').length).toBe(0);
    expect(blobFiles(sim).length).toBe(0);
  });

  it('uploading the same hash twice (two devices racing) is harmless', async () => {
    const { sim, a, b } = await connected(604);
    await expense(a, 'x1', RC);
    await expense(b, 'x2', RC);
    // both list before either creates
    await Promise.all([a.engine.syncNow(), b.engine.syncNow()]);
    await quiesce(sim);
    expect(blobFiles(sim).length).toBeGreaterThanOrEqual(1);
    setReceiptSource(b.engine.receiptSource());
    const onB = await docOf(b.store, 'expenses/x1');
    expect(getReceipt(onB) || (await ensureReceipt(onB))).toMatchObject({ dataUrl: PNG });
  });
});

describe('pull: lazy download into the local-only cache', () => {
  it('B gets receiptRef only; the background fetch fills local_blobs; getReceipt resolves; nothing is logged to the outbox', async () => {
    const { sim, a, b } = await connected(611);
    await expense(a, 'x1', RC);
    await a.engine.syncNow();
    setReceiptSource(b.engine.receiptSource());
    const sha = await sha256Hex(PNG);

    expect((await b.engine.syncNow()).state).toBe('idle');
    const rec = await docOf(b.store, 'expenses/x1');
    expect(rec.receiptRef).toBe(sha);
    expect(rec.receiptData).toBeUndefined();
    expect(hasReceipt(rec)).toBe(true);

    await b.engine.whenIdle(); // the background prefetch it started
    expect(await cacheIds(b)).toEqual([sha]);
    expect(getReceipt(rec)).toEqual({ dataUrl: PNG, type: 'image/png', width: 1, height: 1 });
    expect(receiptState(rec)).toBe('ready');
    expect(b.sync.outboxSize()).toBe(0);
    // the cache is local-only: B's next push carries nothing about it
    await b.engine.syncNow();
    expect(b.sync.outboxSize()).toBe(0);
    expect(batchOps(sim).some((o) => o.collection === BLOB_CACHE_COLLECTION)).toBe(false);
  });

  it('prefetch downloads at most blobFetchConcurrency blobs at once', async () => {
    const { sim, a, b } = await connected(612, { blobFetchConcurrency: 2 });
    const urls = [PNG, PNG2, PNG + 'AA', PNG2 + 'AA', PNG + 'BB'];
    for (let i = 0; i < urls.length; i++) await expense(a, 'x' + i, { receiptData: urls[i], receiptType: 'image/png' });
    await a.engine.syncNow();
    expect(blobFiles(sim).length).toBe(5);
    let active = 0;
    let peak = 0;
    const real = b.transport.readFile;
    b.transport.readFile = async (id) => {
      active += 1; peak = Math.max(peak, active);
      try { await new Promise((r) => setTimeout(r, 5)); return await real(id); } finally { active -= 1; }
    };
    await b.engine.syncNow();
    await b.engine.whenIdle();
    expect((await cacheIds(b)).length).toBe(5);
    expect(peak).toBe(2);
  });

  it('offline B shows "unavailable", then resolves on reconnect (on demand and by the next pull)', async () => {
    const { a, b } = await connected(613);
    await expense(a, 'x1', RC);
    await expense(a, 'x2', { receiptData: PNG2, receiptType: 'image/png' });
    await a.engine.syncNow();
    setReceiptSource(b.engine.receiptSource());
    // pull succeeds, then the network drops before the background download runs
    const realList = b.transport.listFiles;
    b.transport.listFiles = async (o) => { if (o && o.namePrefix && o.namePrefix.startsWith('blob-')) b.transport.offline = true; return realList(o); };
    await b.engine.syncNow();
    await b.engine.whenIdle();
    b.transport.listFiles = realList;
    const x1 = await docOf(b.store, 'expenses/x1');
    const x2 = await docOf(b.store, 'expenses/x2');
    expect(await cacheIds(b)).toEqual([]);
    expect(getReceipt(x1)).toBe(null);
    expect(receiptState(x1)).toBe('loading'); // not tried by the UI yet
    expect(await ensureReceipt(x1)).toBe(null);
    expect(receiptState(x1)).toBe('unavailable');
    expect(hasReceipt(x1)).toBe(true);

    b.transport.offline = false;
    expect(await ensureReceipt(x1)).toMatchObject({ dataUrl: PNG });
    expect(receiptState(x1)).toBe('ready');
    // x2 is fetched by the background download after the next successful pull
    await b.engine.syncNow();
    await b.engine.whenIdle();
    expect(getReceipt(x2)).toMatchObject({ dataUrl: PNG2 });
  });

  it('a blob that is not on Drive (or does not match its hash) resolves null and is not cached', async () => {
    const { sim, a, b } = await connected(614);
    await expense(a, 'x1', RC);
    await a.engine.syncNow();
    const f = blobFiles(sim)[0];
    sim.drive.files.get(f.id).body = JSON.stringify({ v: 1, sha256: f.name.slice(5, 69), type: 'image/png', dataUrl: PNG2 });
    await b.engine.syncNow();
    await b.engine.whenIdle();
    expect(await cacheIds(b)).toEqual([]);
    expect(await b.engine.fetchReceipt('0'.repeat(64))).toBe(null);
  });
});

describe('merge / LWW of receipt edits', () => {
  it('replace on B (ref-only) syncs the new ref; remove syncs receiptRef null; old blobs are not deleted eagerly; remote apply logs nothing', async () => {
    const { sim, a, b } = await connected(621);
    await expense(a, 'x1', RC);
    await a.engine.syncNow();
    await b.engine.syncNow();
    await b.engine.whenIdle();
    const sha1 = await sha256Hex(PNG);
    const sha2 = await sha256Hex(PNG2);
    const onB = await docOf(b.store, 'expenses/x1');

    // B replaces the receipt (the edit dialog's fields for a ref-only expense)
    await b.store.collection('expenses').doc('x1').update(receiptUpdateFields(onB, { dataUrl: PNG2, type: 'image/png', width: 2, height: 2 }));
    const localB = await docOf(b.store, 'expenses/x1');
    expect(localB).toMatchObject({ receiptData: PNG2, receiptRef: null });
    await b.engine.syncNow();
    expect(blobFiles(sim).map((f) => f.name).sort()).toEqual([blobName(sha1), blobName(sha2)].sort());
    await a.engine.syncNow();
    const onA = await docOf(a.store, 'expenses/x1');
    expect(onA.receiptRef).toBe(sha2);
    expect(onA.receiptData).toBeUndefined();
    expect(onA.receiptW).toBe(2);
    expect(a.sync.outboxSize()).toBe(0);
    await a.engine.whenIdle();
    setReceiptSource(a.engine.receiptSource());
    expect(getReceipt(onA)).toMatchObject({ dataUrl: PNG2 });

    // A removes it (clearedReceiptFields + the ref) -> receiptRef null everywhere
    await a.store.collection('expenses').doc('x1').update(receiptUpdateFields(onA, null));
    await a.engine.syncNow();
    const last = batchOps(sim).filter((o) => o.collection === 'expenses').pop();
    expect(last.data).toMatchObject({ receiptRef: null, receiptType: null });
    expect('receiptData' in last.data).toBe(false);
    await b.engine.syncNow();
    const finalB = await docOf(b.store, 'expenses/x1');
    expect(hasReceipt(finalB)).toBe(false);
    expect(b.sync.outboxSize()).toBe(0);
    // neither blob is deleted by the edits
    expect(blobFiles(sim).length).toBe(2);
  });

  it('a later edit on the device with inline bytes still wins and carries the same ref', async () => {
    const { sim, a, b } = await connected(622);
    await expense(a, 'x1', RC);
    await a.engine.syncNow();
    await b.engine.syncNow();
    await b.store.collection('expenses').doc('x1').update({ amount: 20 }); // ref-only edit on B
    await b.engine.syncNow();
    await a.engine.syncNow();
    const onA = await docOf(a.store, 'expenses/x1');
    expect(onA).toMatchObject({ amount: 20, receiptRef: await sha256Hex(PNG) });
    expect(blobFiles(sim).length).toBe(1);
  });
});

describe('blob garbage collection during compaction', () => {
  const intervals = { compactThreshold: 1000, compactCheckMs: 1e15, deviceFileMs: 1e15, batchGraceMs: 7 * DAY };

  it('deletes a blob only when the newest snapshot no longer references it AND it is older than the grace', async () => {
    const { sim, a, b } = await connected(631, intervals);
    await expense(a, 'keep', RC);
    await expense(a, 'gone', { receiptData: PNG2, receiptType: 'image/png' });
    await a.engine.syncNow();
    await b.engine.syncNow();
    const keep = await sha256Hex(PNG);
    const gone = await sha256Hex(PNG2);
    expect(blobFiles(sim).length).toBe(2);

    // the receipt is removed on B (ref-only there)
    await b.store.collection('expenses').doc('gone').update(receiptUpdateFields(await docOf(b.store, 'expenses/gone'), null));
    await b.engine.syncNow();
    await a.engine.syncNow();

    // within the grace: nothing removed even though no longer referenced
    await a.engine.compactNow();
    const snap = sim.drive.content(sim.drive.list('snapshot-')[0].id);
    expect(JSON.stringify(snap)).not.toContain('base64');
    expect(snap.ops.find((o) => o.id === 'keep').data.receiptRef).toBe(keep);
    expect(blobFiles(sim).map((f) => f.name).sort()).toEqual([blobName(keep), blobName(gone)].sort());

    // after the grace: only the unreferenced one goes
    sim.ms += 8 * DAY;
    await a.engine.compactNow();
    expect(blobFiles(sim).map((f) => f.name)).toEqual([blobName(keep)]);

    // other devices see the removal as a known file (no forced snapshot reload needed) and still converge
    await quiesce(sim);
    setReceiptSource(b.engine.receiptSource());
    const k = await docOf(b.store, 'expenses/keep');
    expect(await ensureReceipt(k)).toMatchObject({ dataUrl: PNG });
  });

  it('keeps an old blob that the snapshot still references, and one a local expense still points at', async () => {
    const { sim, a } = await connected(632, intervals);
    await expense(a, 'x1', RC);
    await a.engine.syncNow();
    sim.ms += 30 * DAY;
    await a.engine.compactNow();
    await a.engine.compactNow();
    expect(blobFiles(sim).length).toBe(1);
    // an orphan blob file (no doc references it anywhere) older than the grace is collected
    const t = a.transport;
    await t.createFile(blobName('f'.repeat(64)), { v: 1, sha256: 'f'.repeat(64), type: 'image/png', dataUrl: PNG2 });
    sim.ms += 8 * DAY;
    await a.engine.compactNow();
    expect(blobFiles(sim).map((f) => f.name)).toEqual([blobName(await sha256Hex(PNG))]);
  });
});

describe('invoice generation on B awaits ensureReceipt', () => {
  it('B builds the invoice from a ref-only expense: ensureReceipt first, the snapshot embeds the dataUrl, the PDF has the receipt page', async () => {
    const { sim, a, b } = await connected(641);
    await a.store.collection('clients').doc('c1').set({ name: 'Acme' });
    await expense(a, 'x1', RC);
    await a.engine.syncNow();
    b.transport.offline = false;
    // B pulls, but its background download has not happened (we skip whenIdle and clear the cache path by a fresh pull without prefetch)
    const realList = b.transport.listFiles;
    b.transport.listFiles = async (o) => { if (o && o.namePrefix && o.namePrefix.startsWith('blob-')) throw Object.assign(new Error('offline'), { code: 'offline' }); return realList(o); };
    await b.engine.syncNow();
    await b.engine.whenIdle();
    b.transport.listFiles = realList;
    setReceiptSource(b.engine.receiptSource());

    const rows = buildPreviewRows([], (await b.store.collection('expenses').get()).docs.map((d) => Object.assign({ id: d.id }, d.data())), false);
    applyAttachReceipt(rows, null);
    expect(rows[0].attachReceipt).toBe(true);
    expect(getReceipt(rows[0])).toBe(null);
    // the same steps as the Invoices screen: fetch ticked receipts, then build
    const got = await Promise.all(rows.filter((r) => hasReceipt(r) && r.attachReceipt !== false && !getReceipt(r)).map(ensureReceipt));
    expect(got.every(Boolean)).toBe(true);
    const settings = Object.assign(defaultSettings(), { rate: 50 });
    const built = buildInvoiceDoc({ rows, meta: { client: { name: 'Acme' }, month: '2026-10' }, settings, generatedAt: new Date(sim.ms).toISOString() });
    expect(built.invoiceDoc.receipts).toEqual([{ title: 'Paper x1', dataUrl: PNG, type: 'image/png', width: 1, height: 1 }]);
    const pdf = buildPdfDoc(built.invoiceDoc);
    expect(pdf.getNumberOfPages()).toBe(2);
    await recordInvoice(b.store, { invoiceDoc: built.invoiceDoc, entryIds: [], expenseIds: ['x1'], clientId: 'c1', clientName: 'Acme' });
    // the local invoice keeps its inline bytes; on the wire (and on A) the receipt is a ref
    expect((await b.store.collection('invoices').get()).docs[0].data().receipts[0].dataUrl).toBe(PNG);
    await b.engine.syncNow();
    await a.engine.syncNow();
    const inv = (await a.store.collection('invoices').get()).docs[0].data();
    expect(inv.receipts).toEqual([{ title: 'Paper x1', ref: await sha256Hex(PNG), type: 'image/png', width: 1, height: 1 }]);
    expect(JSON.stringify(sim.drive.list('ops-').map((f) => sim.drive.content(f.id)))).not.toContain('base64');
  });
});

describe('invoices: receipts[] go out as refs', () => {
  it('an invoice generated on A arrives on B with refs only; ensureInvoiceReceipts restores the bytes; offline resolves null', async () => {
    const { sim, a, b } = await connected(651);
    const sha1 = await sha256Hex(PNG);
    const sha2 = await sha256Hex(PNG2);
    await a.store.collection('invoices').doc('i1').set({
      number: 1, month: '2026-10', clientName: 'Acme', totalHours: 0, totalAmount: 20, grandTotal: 20, lineItems: [], taxLines: [],
      receipts: [{ title: 'One', dataUrl: PNG, type: 'image/png', width: 1, height: 1 }, { title: 'Two', dataUrl: PNG2, type: 'image/png', width: 1, height: 1 }, { title: 'Again', dataUrl: PNG, type: 'image/png', width: 1, height: 1 }]
    });
    await a.engine.syncNow();
    expect(blobFiles(sim).map((f) => f.name).sort()).toEqual([blobName(sha1), blobName(sha2)].sort());
    const op = batchOps(sim).find((o) => o.collection === 'invoices');
    expect(op.data.receipts.map((r) => r.ref)).toEqual([sha1, sha2, sha1]);
    expect(op.data.receipts.every((r) => !('dataUrl' in r))).toBe(true);
    expect((await docOf(a.store, 'invoices/i1')).receipts[0].dataUrl).toBe(PNG); // local copy unchanged

    await b.engine.syncNow();
    await b.engine.whenIdle();
    const inv = await docOf(b.store, 'invoices/i1');
    expect(inv.receipts.map((r) => r.ref)).toEqual([sha1, sha2, sha1]);
    expect(await cacheIds(b)).toEqual([]); // invoice receipts are fetched on demand only
    setReceiptSource(b.engine.receiptSource());
    expect(invoiceReceiptsMissing(inv)).toBe(true);

    b.transport.offline = true;
    expect(await ensureInvoiceReceipts(inv)).toBe(null);
    b.transport.offline = false;
    const full = await ensureInvoiceReceipts(inv);
    expect(full.receipts.map((r) => [r.title, r.dataUrl])).toEqual([['One', PNG], ['Two', PNG2], ['Again', PNG]]);
    expect(full.receipts.every((r) => !('ref' in r))).toBe(true);
    expect(buildPdfDoc(Object.assign({ from: {}, to: {}, currency: '$', rate: 0, notes: '' }, full)).getNumberOfPages()).toBe(4);
    expect(invoiceReceiptsMissing(inv)).toBe(false);
    expect((await docOf(b.store, 'invoices/i1')).receipts[0].dataUrl).toBeUndefined(); // the record is not rewritten
  });

  it('GC keeps a blob referenced only by an invoice, and collects it once the invoice is gone', async () => {
    const { sim, a, b } = await connected(652, { compactThreshold: 1000, compactCheckMs: 1e15, deviceFileMs: 1e15, batchGraceMs: 7 * DAY });
    const sha = await sha256Hex(PNG);
    await expense(a, 'x1', RC);
    await a.store.collection('invoices').doc('i1').set({ number: 1, receipts: [{ title: 'Paper', dataUrl: PNG, type: 'image/png', width: 1, height: 1 }] });
    await a.engine.syncNow();
    await b.engine.syncNow();
    // the expense loses its receipt on B, then is deleted; only the invoice still references the blob
    await b.store.collection('expenses').doc('x1').update(receiptUpdateFields(await docOf(b.store, 'expenses/x1'), null));
    await b.store.collection('expenses').doc('x1').remove();
    await b.engine.syncNow();
    await a.engine.syncNow();
    sim.ms += 8 * DAY;
    await b.engine.compactNow(); // B only has the invoice's ref (no inline bytes)
    await b.engine.compactNow();
    const snap = sim.drive.content(sim.drive.list('snapshot-')[0].id);
    expect(snap.ops.find((o) => o.collection === 'invoices').data.receipts[0].ref).toBe(sha);
    expect(blobFiles(sim).map((f) => f.name)).toEqual([blobName(sha)]);
    // the invoice is deleted -> after the grace the blob goes
    await b.store.collection('invoices').doc('i1').remove();
    await b.engine.syncNow();
    await a.engine.syncNow();
    sim.ms += 8 * DAY;
    await b.engine.compactNow();
    expect(blobFiles(sim).length).toBe(0);
  });
});

describe('size-aware batching', () => {
  const LIMIT = 2000;

  it('splits a push into batches under maxBatchBytes, in outbox order, and devices converge; an oversized snapshot is not written', async () => {
    const { sim, a, b } = await connected(661, { maxBatchBytes: LIMIT, compactThreshold: 1000, compactCheckMs: 1e15, deviceFileMs: 1e15 });
    for (let i = 0; i < 12; i++) await a.store.collection('clients').doc('c' + String(i).padStart(2, '0')).set({ name: 'Client ' + i, note: 'x'.repeat(300) });
    await a.store.collection('clients').doc('c03').update({ name: 'renamed' });
    await a.store.collection('clients').doc('c05').remove();
    const outbox = a.sync.drainOutbox().map((o) => o.opId);
    expect((await a.engine.syncNow()).state).toBe('idle');
    expect(a.sync.outboxSize()).toBe(0);
    const seqOf = (f) => Number(/-(\d+)\.json$/.exec(f.name)[1]);
    const files = sim.drive.list('ops-').sort((x, y) => seqOf(x) - seqOf(y));
    expect(files.length).toBeGreaterThan(2);
    files.forEach((f) => expect(Buffer.byteLength(sim.drive.files.get(f.id).body, 'utf8')).toBeLessThanOrEqual(LIMIT));
    expect(files.flatMap((f) => sim.drive.content(f.id).ops.map((o) => o.opId))).toEqual(outbox);
    await b.engine.syncNow();
    const sa = (await a.store.collection('clients').get()).docs.map((d) => [d.id, d.data()]).sort();
    const sb = (await b.store.collection('clients').get()).docs.map((d) => [d.id, d.data()]).sort();
    expect(sb).toEqual(sa);
    expect(sb.find(([id]) => id === 'c03')[1].name).toBe('renamed');
    expect(sb.find(([id]) => id === 'c05')).toBeUndefined();

    // a snapshot of this state would exceed the small limit: it is not written
    await a.engine.compactNow();
    expect(sim.drive.list('snapshot-').length).toBe(0);
  });

  it('a snapshot within the limit is written, stays under it and carries no receipt bytes', async () => {
    const { sim, a } = await connected(662, { maxBatchBytes: 64 * 1024, compactThreshold: 1000, compactCheckMs: 1e15, deviceFileMs: 1e15 });
    await expense(a, 'x1', RC);
    await a.store.collection('invoices').doc('i1').set({ number: 1, receipts: [{ title: 'P', dataUrl: PNG, type: 'image/png', width: 1, height: 1 }] });
    await a.engine.syncNow();
    await a.engine.compactNow();
    const f = sim.drive.list('snapshot-')[0];
    expect(Buffer.byteLength(sim.drive.files.get(f.id).body, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    expect(sim.drive.files.get(f.id).body).not.toContain('base64');
  });

  it('a single op larger than the limit is rejected as op_too_large without blocking the others; the next cycle is idle', async () => {
    const { sim, a, b } = await connected(663, { maxBatchBytes: LIMIT });
    await a.store.collection('clients').doc('small1').set({ name: 'A' });
    await a.store.collection('clients').doc('huge').set({ name: 'H', notes: 'y'.repeat(LIMIT * 2) });
    await a.store.collection('clients').doc('small2').set({ name: 'B' });
    const st = await a.engine.syncNow();
    expect(st.state).toBe('error');
    expect(st.lastError.code).toBe('op_too_large');
    expect(st.lastError.message).toContain('clients/huge');
    expect(st.lastError.ops.map((r) => r.id)).toEqual(['huge']);
    expect(st.pendingOps).toBe(0); // not left in the outbox to block it
    expect(batchOps(sim).map((o) => o.id)).toEqual(['small1', 'small2']);
    const rej = await a.engine.rejectedOps();
    expect(rej).toMatchObject([{ collection: 'clients', id: 'huge', reason: 'op_too_large' }]);
    expect(rej[0].bytes).toBeGreaterThan(LIMIT);
    expect((await docOf(a.store, 'clients/huge')).notes.length).toBe(LIMIT * 2); // kept locally

    await b.engine.syncNow();
    expect(await docOf(b.store, 'clients/small2')).toBeDefined();
    expect(await docOf(b.store, 'clients/huge')).toBeUndefined();
    await a.store.collection('clients').doc('small3').set({ name: 'C' });
    expect((await a.engine.syncNow()).state).toBe('idle');
    expect(batchOps(sim).map((o) => o.id)).toContain('small3');
  });

  it('op_too_large does not stop the polling loop (only auth errors do)', async () => {
    const sim = createSim(664, { intervals: { maxBatchBytes: LIMIT } });
    const a = await addDevice(sim, 'A');
    const timers = [];
    a.engine = createSyncEngine({ store: a.store, transport: a.transport, now: () => sim.ms, setTimer: (fn, ms) => { timers.push(ms); return timers.length; }, clearTimer: () => {}, intervals: sim.intervals });
    await a.engine.connect({ mode: 'merge' });
    a.engine.start();
    await a.engine.whenIdle();
    await a.store.collection('clients').doc('huge').set({ notes: 'z'.repeat(LIMIT * 2) });
    timers.length = 0;
    const st = await a.engine.syncNow();
    expect(st.lastError.code).toBe('op_too_large');
    expect(timers).toContain(5000); // the next poll is scheduled
    a.engine.stop();
    await a.engine.whenIdle();
  });
});

describe('size-aware batching: receipt blob larger than the limit', () => {
  it('the expense op is rejected (blob_too_large), no blob is uploaded, other ops go through', async () => {
    const { sim, a } = await connected(665, { maxBatchBytes: 2000 });
    await expense(a, 'big', { receiptData: 'data:image/png;base64,' + 'A'.repeat(4000), receiptType: 'image/png' });
    await expense(a, 'ok', RC);
    const st = await a.engine.syncNow();
    expect(st.state).toBe('error');
    expect(st.lastError.code).toBe('op_too_large');
    expect((await a.engine.rejectedOps()).map((r) => [r.id, r.reason])).toEqual([['big', 'blob_too_large']]);
    expect(batchOps(sim).map((o) => o.id)).toEqual(['ok']);
    expect(blobFiles(sim).map((f) => f.name)).toEqual([blobName(await sha256Hex(PNG))]);
    expect(a.sync.outboxSize()).toBe(0);
  });
});
