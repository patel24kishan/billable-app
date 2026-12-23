// Record shapes shared by the store and the screens: collection names, doc
// paths, default settings, and the createdAt/updatedAt stamping rules.

/**
 * Record schema version. Stamped as `schemaVersion` on synced records only
 * while Drive sync is enabled (see src/sync/syncStore.js); with sync off,
 * records are stored exactly as before.
 */
export const SCHEMA_VERSION = 1;

export const COLLECTIONS = { clients: 'clients', entries: 'entries', expenses: 'expenses', invoices: 'invoices' };

/**
 * Single documents. `settings/main` is synced; `state/timer` (the running
 * timer, per device) and everything under `local/` stay on this device.
 *   local/device: { deviceId, name, createdAt }    local/sync: { enabled }
 *   local/onboarding: { welcomeSeen, tourStep|null, tourDone, checklistDismissed, completedAt }
 */
export const DOCS = { settings: 'settings/main', timer: 'state/timer', device: 'local/device', sync: 'local/sync', onboarding: 'local/onboarding' };

/** Local-only bookkeeping collections of the sync layer (never synced, never read by screens). */
export const SYNC_COLLECTIONS = { outbox: 'sync_outbox', tombstones: 'sync_tombstones' };

const SYNCED_COLLECTIONS = Object.freeze([COLLECTIONS.clients, COLLECTIONS.entries, COLLECTIONS.expenses, COLLECTIONS.invoices]);

/**
 * Synced vs local-only: the one place that decides what may leave the device.
 * Synced: every doc in clients, entries, expenses, invoices, plus the single
 * doc settings/main. Local-only: everything else (state/timer, local/*,
 * sync_outbox/*, sync_tombstones/*, local_blobs/* (downloaded receipt
 * blobs, src/sync/blobs.js), any other settings doc, nested paths).
 * Pure; the Kotlin/Swift ports use the same list.
 */
export function isSyncedPath(collection, id) {
  if (typeof collection !== 'string' || typeof id !== 'string' || !id || id.indexOf('/') !== -1) return false;
  if (SYNCED_COLLECTIONS.indexOf(collection) !== -1) return true;
  return collection === 'settings' && id === 'main';
}

/** isSyncedPath for a full doc path such as "clients/id_x" or "settings/main". */
export function isSyncedDocPath(fullPath) {
  if (typeof fullPath !== 'string') return false;
  const i = fullPath.lastIndexOf('/');
  if (i <= 0) return false;
  return isSyncedPath(fullPath.slice(0, i), fullPath.slice(i + 1));
}

/** Collections whose every doc is synced, in a fixed order (settings/main is the one extra synced doc). */
export function syncedCollections() {
  return SYNCED_COLLECTIONS.slice();
}

/** A fresh default settings object (never shared, safe to mutate). */
export function defaultSettings() {
  return { rate:0, currency:'$', businessName:'', businessEmail:'', businessAddress:'', notes:'', nextInvoiceNumber:1,
    taxCountry:'', taxRegion:'', taxCustomLabel1:'', taxCustomRate1:0, taxCustomLabel2:'', taxCustomRate2:0 };
}

/** Copy for a new record: keeps a caller-supplied createdAt, always sets updatedAt. Never mutates `data`. */
export function stampAdd(data, nowIso) {
  const rec = Object.assign({}, data);
  if (rec.createdAt == null) rec.createdAt = nowIso;
  rec.updatedAt = nowIso;
  return rec;
}

/** Copy for a full replace (set): always sets updatedAt, adds no createdAt. Never mutates `data`. */
export function stampWrite(data, nowIso) {
  return Object.assign({}, data, { updatedAt: nowIso });
}
