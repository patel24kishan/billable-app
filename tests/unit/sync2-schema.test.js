// Phase 7 step 2: synced vs local-only classification and device identity helpers.
import { describe, it, expect } from 'vitest';
import { isSyncedPath, isSyncedDocPath, syncedCollections, DOCS, SYNC_COLLECTIONS, COLLECTIONS } from '../../src/lib/schema.js';
import { newDeviceId, randomHex, normalizeDeviceName, DEFAULT_DEVICE_NAME } from '../../src/sync/device.js';

describe('isSyncedPath', () => {
  it('syncs every doc of clients, entries, expenses, invoices', () => {
    for (const c of Object.values(COLLECTIONS)) {
      expect(isSyncedPath(c, 'id_abc')).toBe(true);
      expect(isSyncedDocPath(c + '/id_abc')).toBe(true);
    }
    expect(syncedCollections()).toEqual(['clients', 'entries', 'expenses', 'invoices']);
  });

  it('syncs settings/main and no other settings doc', () => {
    expect(isSyncedPath('settings', 'main')).toBe(true);
    expect(isSyncedDocPath(DOCS.settings)).toBe(true);
    expect(isSyncedPath('settings', 'other')).toBe(false);
  });

  it('keeps the timer, local/*, and sync bookkeeping on the device', () => {
    expect(isSyncedDocPath(DOCS.timer)).toBe(false);
    expect(isSyncedDocPath(DOCS.device)).toBe(false);
    expect(isSyncedDocPath(DOCS.sync)).toBe(false);
    expect(isSyncedPath(SYNC_COLLECTIONS.outbox, '000000000001')).toBe(false);
    expect(isSyncedPath(SYNC_COLLECTIONS.tombstones, 'clients|id_x')).toBe(false);
    expect(isSyncedPath('state', 'timer')).toBe(false);
  });

  it('rejects malformed and nested paths', () => {
    expect(isSyncedPath('clients', '')).toBe(false);
    expect(isSyncedPath('clients', 'a/b')).toBe(false);
    expect(isSyncedPath('users/u1/clients', 'id_x')).toBe(false);
    expect(isSyncedPath(undefined, 'x')).toBe(false);
    expect(isSyncedDocPath('clients')).toBe(false);
    expect(isSyncedDocPath(null)).toBe(false);
    expect(isSyncedDocPath('/id_x')).toBe(false);
  });

  it('syncedCollections returns a fresh copy', () => {
    const a = syncedCollections();
    a.push('x');
    expect(syncedCollections()).toHaveLength(4);
  });
});

describe('device identity', () => {
  it('newDeviceId is 16 lowercase hex chars and random', () => {
    const a = newDeviceId();
    const b = newDeviceId();
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(a).not.toBe(b);
    expect(randomHex(3)).toMatch(/^[0-9a-f]{6}$/);
  });

  it('accepts an injected random source', () => {
    expect(newDeviceId((n) => 'f'.repeat(n * 2))).toBe('ffffffffffffffff');
  });

  it('normalizes the device name', () => {
    expect(normalizeDeviceName('  Laptop ')).toBe('Laptop');
    expect(normalizeDeviceName('')).toBe(DEFAULT_DEVICE_NAME);
    expect(normalizeDeviceName(undefined)).toBe(DEFAULT_DEVICE_NAME);
    expect(normalizeDeviceName('x'.repeat(100))).toHaveLength(60);
  });
});
