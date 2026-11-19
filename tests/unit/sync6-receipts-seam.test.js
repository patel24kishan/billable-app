// Sync feature 6: the receipts seam resolves receiptRef-only expenses.
import { describe, it, expect, afterEach } from 'vitest';
import {
  hasReceipt, getReceipt, ensureReceipt, receiptState, setReceiptSource, receiptRefOf,
  receiptUpdateFields, receiptFields, clearedReceiptFields
} from '../../src/lib/receipts.js';

const SHA = 'ab'.repeat(32);
const URL = 'data:image/png;base64,QQ';
const refOnly = { id: 'x', title: 'Taxi', receiptRef: SHA, receiptType: 'image/png', receiptW: 3, receiptH: 4 };

afterEach(() => setReceiptSource(null));

describe('receipt seam with receiptRef', () => {
  it('hasReceipt is true for a ref-only expense; malformed / null refs are not receipts', () => {
    expect(hasReceipt(refOnly)).toBe(true);
    expect(hasReceipt({ receiptRef: null })).toBe(false);
    expect(hasReceipt({ receiptRef: 'nope' })).toBe(false);
    expect(receiptRefOf(refOnly)).toBe(SHA);
    expect(receiptRefOf({})).toBe(null);
  });

  it('getReceipt: inline bytes win; a ref resolves from the source cache, else null', () => {
    expect(getReceipt(refOnly)).toBe(null); // no source installed
    const cache = {};
    setReceiptSource({ get: (s) => cache[s] || null, fetch: null });
    expect(getReceipt(refOnly)).toBe(null);
    cache[SHA] = { dataUrl: URL, type: 'image/png' };
    expect(getReceipt(refOnly)).toEqual({ dataUrl: URL, type: 'image/png', width: 3, height: 4 });
    expect(getReceipt(Object.assign({ receiptData: 'data:x' }, refOnly)).dataUrl).toBe('data:x');
  });

  it('ensureReceipt downloads once per ref, reports loading/unavailable/ready, never rejects', async () => {
    const cache = {};
    let calls = 0;
    let online = false;
    setReceiptSource({
      get: (s) => cache[s] || null,
      fetch: async (s) => { calls += 1; if (!online) throw Object.assign(new Error('offline'), { code: 'offline' }); cache[s] = { dataUrl: URL, type: 'image/png' }; return cache[s]; }
    });
    expect(receiptState(refOnly)).toBe('loading');
    const p1 = ensureReceipt(refOnly);
    const p2 = ensureReceipt(refOnly);
    expect(await p1).toBe(null);
    expect(await p2).toBe(null);
    expect(calls).toBe(1);
    expect(receiptState(refOnly)).toBe('unavailable');
    online = true;
    expect(await ensureReceipt(refOnly)).toEqual({ dataUrl: URL, type: 'image/png', width: 3, height: 4 });
    expect(receiptState(refOnly)).toBe('ready');
    expect(await ensureReceipt(refOnly)).toMatchObject({ dataUrl: URL });
    expect(calls).toBe(2);
    expect(await ensureReceipt({ title: 'none' })).toBe(null);
    expect(receiptState({})).toBe('none');
  });

  it('without a fetching source a ref-only receipt is unavailable', async () => {
    setReceiptSource({ get: () => null, fetch: null });
    expect(await ensureReceipt(refOnly)).toBe(null);
    expect(receiptState(refOnly)).toBe('unavailable');
  });

  it('receiptUpdateFields equals the plain helpers for legacy records and clears a ref otherwise', () => {
    const r = { dataUrl: URL, type: 'image/png', width: 1, height: 2 };
    expect(receiptUpdateFields({ title: 'x' }, r)).toEqual(receiptFields(r));
    expect(receiptUpdateFields({ title: 'x' }, null)).toEqual(clearedReceiptFields());
    expect(receiptUpdateFields(null, null)).toEqual(clearedReceiptFields());
    expect(receiptUpdateFields(refOnly, r)).toEqual(Object.assign(receiptFields(r), { receiptRef: null }));
    expect(receiptUpdateFields(refOnly, null)).toEqual(Object.assign(clearedReceiptFields(), { receiptRef: null }));
  });
});

describe('invoice receipts seam (review fix)', () => {
  it('ensureInvoiceReceipts fills ref-only entries, keeps inline ones, and resolves null when any is unavailable', async () => {
    const { ensureInvoiceReceipts, invoiceReceiptsMissing } = await import('../../src/lib/receipts.js');
    const cache = {};
    let online = false;
    setReceiptSource({ get: (s) => cache[s] || null, fetch: async (s) => { if (!online) throw new Error('offline'); cache[s] = { dataUrl: URL, type: 'image/png' }; return cache[s]; } });
    const inv = { number: 1, receipts: [{ title: 'inline', dataUrl: 'data:image/png;base64,ZZ', type: 'image/png' }, { title: 'ref', ref: SHA, type: 'image/png', width: 1, height: 1 }] };
    expect(invoiceReceiptsMissing(inv)).toBe(true);
    expect(await ensureInvoiceReceipts(inv)).toBe(null);
    online = true;
    const full = await ensureInvoiceReceipts(inv);
    expect(full.receipts).toEqual([inv.receipts[0], { title: 'ref', dataUrl: URL, type: 'image/png', width: 1, height: 1 }]);
    expect(inv.receipts[1].dataUrl).toBeUndefined();
    expect(invoiceReceiptsMissing(inv)).toBe(false);
    expect(invoiceReceiptsMissing({ receipts: [{ title: 'x', dataUrl: 'data:,' }] })).toBe(false);
    expect(await ensureInvoiceReceipts({ number: 2 })).toEqual({ number: 2, receipts: [] });
  });
});
