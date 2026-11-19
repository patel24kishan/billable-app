// Phase 7 feature 3: pure helpers of the sync engine (file layout, formats,
// backoff, error classification, duplicate invoice numbers).
import { describe, it, expect } from 'vitest';
import {
  batchName, snapshotName, deviceFileName, parseFileName, classifyFiles, isBatch, isSnapshot,
  minCovers, vectorCovers, backoffDelay
} from '../../src/sync/layout.js';
import { classifyError, createDriveError, assertTransport, DRIVE_ERROR_CODES } from '../../src/sync/transport.js';
import { groupDuplicateInvoiceNumbers } from '../../src/sync/duplicates.js';
import { seededRandom } from '../helpers/fakeDrive.js';

describe('file names', () => {
  it('formats and parses batch, snapshot and device names', () => {
    expect(batchName('9f2c4a1b7e0d3c55', 12)).toBe('ops-9f2c4a1b7e0d3c55-12.json');
    expect(snapshotName(3)).toBe('snapshot-3.json');
    expect(deviceFileName('abc')).toBe('device-abc.json');
    expect(parseFileName('ops-9f2c4a1b7e0d3c55-12.json')).toEqual({ type: 'batch', deviceId: '9f2c4a1b7e0d3c55', seq: 12 });
    expect(parseFileName('ops-dev-with-dash-7.json')).toEqual({ type: 'batch', deviceId: 'dev-with-dash', seq: 7 });
    expect(parseFileName('snapshot-41.json')).toEqual({ type: 'snapshot', n: 41 });
    expect(parseFileName('device-abc.json')).toEqual({ type: 'device', deviceId: 'abc' });
    expect(parseFileName('blob-' + 'a'.repeat(64))).toEqual({ type: 'blob' });
  });
  it('rejects anything else', () => {
    ['ops-abc-0.json', 'ops-abc-x.json', 'ops--1.json', 'snapshot-0.json', 'snapshot-a.json', 'notes.txt', '', null, 5].forEach((n) => {
      expect(parseFileName(n)).toBe(null);
    });
  });
  it('round-trips', () => {
    expect(parseFileName(batchName('d1', 5))).toEqual({ type: 'batch', deviceId: 'd1', seq: 5 });
    expect(parseFileName(snapshotName(9)).n).toBe(9);
  });
});

describe('classifyFiles', () => {
  const f = (id, name, t = '2026-01-01T00:00:00.000Z') => ({ id, name, modifiedTime: t });
  it('splits and orders batches by device then seq, snapshots newest first', () => {
    const out = classifyFiles([
      f('1', 'ops-b-2.json'), f('2', 'ops-a-10.json'), f('3', 'ops-a-9.json'), f('4', 'snapshot-2.json'),
      f('5', 'snapshot-3.json', '2026-01-01T00:00:00.000Z'), f('6', 'snapshot-3.json', '2026-01-02T00:00:00.000Z'),
      f('7', 'device-a.json'), f('8', 'blob-x'), f('9', 'junk')
    ]);
    expect(out.batches.map((b) => b.file.id)).toEqual(['3', '2', '1']);
    expect(out.snapshots.map((s) => s.file.id)).toEqual(['6', '5', '4']);
    expect(out.devices.map((d) => d.deviceId)).toEqual(['a']);
  });
  it('handles an empty or missing listing', () => {
    expect(classifyFiles(undefined)).toEqual({ batches: [], snapshots: [], devices: [] });
  });
});

describe('formats', () => {
  it('isBatch / isSnapshot check the envelope', () => {
    expect(isBatch({ v: 1, deviceId: 'a', seq: 1, ops: [] })).toBe(true);
    expect(isBatch({ v: 2, ops: [] })).toBe(false);
    expect(isBatch({ v: 1 })).toBe(false);
    expect(isBatch(null)).toBe(false);
    expect(isSnapshot({ v: 1, n: 1, covers: { a: 3 }, ops: [] })).toBe(true);
    expect(isSnapshot({ v: 1, n: 1, covers: { a: -1 }, ops: [] })).toBe(false);
    expect(isSnapshot({ v: 1, n: 1, covers: { a: 1.5 }, ops: [] })).toBe(false);
    expect(isSnapshot({ v: 1, n: 1, covers: [], ops: [] })).toBe(false);
    expect(isSnapshot({ v: 1, n: 1, ops: [] })).toBe(false);
    expect(isSnapshot({ v: 1, n: 1, covers: {} })).toBe(false);
  });
});

describe('covers vectors', () => {
  it('minCovers is componentwise, a missing device counts as 0', () => {
    expect(minCovers([{ a: 5, b: 3 }, { a: 2, b: 7, c: 1 }])).toEqual({ a: 2, b: 3, c: 0 });
    expect(minCovers([{ a: 5 }])).toEqual({ a: 5 });
    expect(minCovers([])).toEqual({});
  });
  it('vectorCovers', () => {
    expect(vectorCovers({ a: 5, b: 3 }, { a: 5, b: 2 })).toBe(true);
    expect(vectorCovers({ a: 5 }, { a: 5, b: 1 })).toBe(false);
    expect(vectorCovers({}, {})).toBe(true);
    expect(vectorCovers(undefined, { a: 1 })).toBe(false);
  });
});

describe('backoffDelay', () => {
  it('doubles from the base, is capped, and jitters within [cap/2, cap]', () => {
    expect(backoffDelay(1, { random: () => 0 })).toBe(2500);
    expect(backoffDelay(1, { random: () => 1 })).toBe(5000);
    expect(backoffDelay(2, { random: () => 1 })).toBe(10000);
    expect(backoffDelay(7, { random: () => 1 })).toBe(300000);
    expect(backoffDelay(50, { random: () => 1 })).toBe(300000);
    expect(backoffDelay(0, { random: () => 1 })).toBe(5000);
    const r = seededRandom(3);
    for (let k = 1; k < 12; k++) {
      const d = backoffDelay(k, { random: r });
      const cap = Math.min(300000, 5000 * 2 ** (k - 1));
      expect(d).toBeGreaterThanOrEqual(cap / 2);
      expect(d).toBeLessThanOrEqual(cap);
    }
  });
});

describe('transport errors', () => {
  it('createDriveError carries code and status', () => {
    const e = createDriveError('rate_limit', 'slow down', 429);
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe('rate_limit');
    expect(e.status).toBe(429);
    expect(DRIVE_ERROR_CODES).toContain('invalid_token');
  });
  it('classifyError', () => {
    expect(classifyError(createDriveError('auth'))).toBe('auth');
    expect(classifyError({ status: 401 })).toBe('auth');
    expect(classifyError(createDriveError('offline', '', 0))).toBe('offline');
    expect(classifyError({ status: 0 })).toBe('offline');
    expect(classifyError(createDriveError('not_found', '', 404))).toBe('not_found');
    expect(classifyError({ status: 404 })).toBe('not_found');
    expect(classifyError(createDriveError('invalid_token', '', 410))).toBe('invalid_token');
    expect(classifyError({ status: 429 })).toBe('retry');
    expect(classifyError({ status: 503 })).toBe('retry');
    expect(classifyError(createDriveError('forbidden', '', 403))).toBe('retry');
    expect(classifyError(new Error('boom'))).toBe('retry');
    expect(classifyError(undefined)).toBe('retry');
  });
  it('assertTransport names missing methods', () => {
    expect(() => assertTransport({ listFiles() {} })).toThrow(/readFile.*listChanges/);
    expect(() => assertTransport(null)).toThrow(/DriveTransport/);
  });
});

describe('groupDuplicateInvoiceNumbers', () => {
  it('groups invoices sharing a number, ordered by number then generatedAt/id', () => {
    const out = groupDuplicateInvoiceNumbers([
      { id: 'b', number: 7, generatedAt: '2026-02-01' },
      { id: 'a', number: 7, generatedAt: '2026-01-01' },
      { id: 'c', number: '7', generatedAt: '2026-01-01' },
      { id: 'd', number: 3 },
      { id: 'e', number: 12 }, { id: 'f', number: 12 },
      { id: 'g' }, { id: 'h', number: '' }, { id: 'i', number: null }, null
    ]);
    expect(out.map((g) => g.number)).toEqual([7, 12]);
    expect(out[0].invoices.map((i) => i.id)).toEqual(['a', 'c', 'b']);
    expect(out[1].invoices.map((i) => i.id)).toEqual(['e', 'f']);
  });
  it('no duplicates -> empty', () => {
    expect(groupDuplicateInvoiceNumbers([{ id: 'a', number: 1 }, { id: 'b', number: 2 }])).toEqual([]);
    expect(groupDuplicateInvoiceNumbers(undefined)).toEqual([]);
  });
});
