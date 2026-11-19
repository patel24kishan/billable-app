// Sync feature 6: pure receipt-blob helpers (hashing, naming, wire form).
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import {
  sha256Hex, isSha256, blobName, parseBlobName, makeBlobFile, isBlobFile, verifyBlobFile,
  toWireOp, toWireOps, opReceiptRefs, receiptRefOf
} from '../../src/sync/blobs.js';
import { parseFileName, classifyFiles } from '../../src/sync/layout.js';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const SHA_ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

function expensePut(data, extra = {}) {
  return Object.assign({ v: 1, opId: 'o1', deviceId: 'dev', hlc: '0000000000001-0000-dev', collection: 'expenses', id: 'e1', kind: 'put', data }, extra);
}

describe('sha256Hex', () => {
  it('matches the known SHA-256 test vector and is deterministic', async () => {
    expect(await sha256Hex('abc')).toBe(SHA_ABC);
    const a = await sha256Hex(PNG);
    expect(a).toBe(await sha256Hex(PNG));
    expect(isSha256(a)).toBe(true);
    expect(await sha256Hex(PNG + 'x')).not.toBe(a);
  });
  it('hashes non-ASCII text as UTF-8', async () => {
    for (const s of ['é', 'Reçu € 😀', PNG]) {
      expect(await sha256Hex(s)).toBe(createHash('sha256').update(s, 'utf8').digest('hex'));
    }
  });
});

describe('blob file naming', () => {
  it('round-trips names and rejects anything else', () => {
    expect(blobName(SHA_ABC)).toBe('blob-' + SHA_ABC + '.json');
    expect(parseBlobName(blobName(SHA_ABC))).toBe(SHA_ABC);
    expect(parseBlobName('blob-' + SHA_ABC)).toBe(null);
    expect(parseBlobName('blob-XYZ.json')).toBe(null);
    expect(parseBlobName('blob-' + SHA_ABC.toUpperCase() + '.json')).toBe(null);
    expect(parseBlobName(null)).toBe(null);
  });
  it('the engine layout still classifies blob files as non-op files', () => {
    expect(parseFileName(blobName(SHA_ABC))).toEqual({ type: 'blob' });
    const c = classifyFiles([{ id: '1', name: blobName(SHA_ABC), modifiedTime: '2026-01-01T00:00:00Z' }]);
    expect(c.batches.length + c.snapshots.length + c.devices.length).toBe(0);
  });
  it('blob file shape and hash verification', async () => {
    const sha = await sha256Hex(PNG);
    const b = makeBlobFile(sha, 'image/png', PNG);
    expect(b).toEqual({ v: 1, sha256: sha, type: 'image/png', dataUrl: PNG });
    expect(isBlobFile(b)).toBe(true);
    expect(await verifyBlobFile(b, sha)).toBe(true);
    expect(await verifyBlobFile(Object.assign({}, b, { dataUrl: PNG + 'A' }), sha)).toBe(false);
    expect(isBlobFile({ v: 1, sha256: sha, dataUrl: 'nope' })).toBe(false);
    expect(isBlobFile(null)).toBe(false);
  });
});

describe('toWireOp (ref substitution)', () => {
  it('replaces receiptData by receiptRef and returns the blob; the input op is not mutated', async () => {
    const op = expensePut({ title: 'Taxi', amount: 12, receiptData: PNG, receiptType: 'image/png', receiptW: 1, receiptH: 1 });
    const before = JSON.stringify(op);
    const { op: w, blob } = await toWireOp(op);
    const sha = await sha256Hex(PNG);
    expect(JSON.stringify(op)).toBe(before);
    expect(w.data).toEqual({ title: 'Taxi', amount: 12, receiptRef: sha, receiptType: 'image/png', receiptW: 1, receiptH: 1 });
    expect('receiptData' in w.data).toBe(false);
    expect(w.opId).toBe('o1');
    expect(w.hlc).toBe(op.hlc);
    expect(blob).toEqual({ v: 1, sha256: sha, type: 'image/png', dataUrl: PNG });
    expect(JSON.stringify(w)).not.toContain('base64');
  });
  it('a cleared receipt (clearedReceiptFields) goes out as receiptRef null, a replaced one with the new ref', async () => {
    const { op: cleared, blob } = await toWireOp(expensePut({ receiptData: null, receiptType: null, receiptW: null, receiptH: null, receiptRef: SHA_ABC }));
    expect(blob).toBe(null);
    expect(cleared.data).toEqual({ receiptRef: null, receiptType: null, receiptW: null, receiptH: null });
    const { op: replaced } = await toWireOp(expensePut({ receiptData: PNG, receiptType: 'image/png', receiptRef: SHA_ABC }));
    expect(replaced.data.receiptRef).toBe(await sha256Hex(PNG));
  });
  it('leaves ops without receiptData untouched (same object)', async () => {
    const plain = expensePut({ title: 'x' });
    expect((await toWireOp(plain)).op).toBe(plain);
    const refOnly = expensePut({ receiptRef: SHA_ABC, receiptType: 'image/jpeg' });
    expect((await toWireOp(refOnly)).op).toBe(refOnly);
    const del = { v: 1, opId: 'd', deviceId: 'x', hlc: 'h', collection: 'expenses', id: 'e', kind: 'delete' };
    expect((await toWireOp(del)).op).toBe(del);
    const inv = { v: 1, opId: 'i', deviceId: 'x', hlc: 'h', collection: 'invoices', id: 'i', kind: 'put', data: { receiptData: PNG } };
    expect((await toWireOp(inv)).op).toBe(inv);
  });
  it('toWireOps dedupes blobs by hash and lists every referenced ref', async () => {
    const a = expensePut({ receiptData: PNG, receiptType: 'image/png' }, { id: 'a', opId: 'a' });
    const b = expensePut({ receiptData: PNG, receiptType: 'image/png' }, { id: 'b', opId: 'b' });
    const c = expensePut({ receiptRef: SHA_ABC }, { id: 'c', opId: 'c' });
    const r = await toWireOps([a, b, c]);
    const sha = await sha256Hex(PNG);
    expect(r.ops.map((o) => o.data.receiptRef)).toEqual([sha, sha, SHA_ABC]);
    expect([...r.blobs.keys()]).toEqual([sha]);
    expect([...r.refs].sort()).toEqual([sha, SHA_ABC].sort());
    expect([...opReceiptRefs(r.ops)].sort()).toEqual([sha, SHA_ABC].sort());
    expect(receiptRefOf({ receiptRef: 'short' })).toBe(null);
  });
});

describe('toWireOp: invoice receipts[] (review fix)', () => {
  const inv = (receipts) => ({ v: 1, opId: 'i1', deviceId: 'dev', hlc: 'h', collection: 'invoices', id: 'i1', kind: 'put', data: { number: 7, total: 20, receipts } });

  it('each receipt dataUrl becomes ref (title/type/width/height kept); blobs deduped; input not mutated', async () => {
    const op = inv([
      { title: 'A', dataUrl: PNG, type: 'image/png', width: 1, height: 1 },
      { title: 'B', dataUrl: PNG + 'X', type: 'image/jpeg', width: 2, height: 3 },
      { title: 'A again', dataUrl: PNG, type: 'image/png', width: 1, height: 1 }
    ]);
    const before = JSON.stringify(op);
    const w = await toWireOp(op);
    const s1 = await sha256Hex(PNG);
    const s2 = await sha256Hex(PNG + 'X');
    expect(JSON.stringify(op)).toBe(before);
    expect(w.op.data).toEqual({ number: 7, total: 20, receipts: [
      { title: 'A', ref: s1, type: 'image/png', width: 1, height: 1 },
      { title: 'B', ref: s2, type: 'image/jpeg', width: 2, height: 3 },
      { title: 'A again', ref: s1, type: 'image/png', width: 1, height: 1 }
    ] });
    expect(w.blobs.map((b) => b.sha256)).toEqual([s1, s2]);
    expect(w.blobs[1]).toEqual({ v: 1, sha256: s2, type: 'image/jpeg', dataUrl: PNG + 'X' });
    expect(JSON.stringify(w.op)).not.toContain('base64');
    expect([...opReceiptRefs([w.op])].sort()).toEqual([s1, s2].sort());
    const many = await toWireOps([op, expensePut({ receiptData: PNG, receiptType: 'image/png' })]);
    expect([...many.blobs.keys()].sort()).toEqual([s1, s2].sort());
  });

  it('ref-only or empty receipts lists pass through unchanged (same op)', async () => {
    const refOnly = inv([{ title: 'A', ref: SHA_ABC, type: 'image/png' }]);
    expect((await toWireOp(refOnly)).op).toBe(refOnly);
    expect([...opReceiptRefs([refOnly])]).toEqual([SHA_ABC]);
    const empty = inv([]);
    expect((await toWireOp(empty)).op).toBe(empty);
  });
});
