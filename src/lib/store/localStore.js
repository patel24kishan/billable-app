// A tiny, self-contained document-store client backed by IndexedDB, shaped
// like a minimal Firestore-style API (collection/doc, where/orderBy/limit,
// onSnapshot, get/set/update/delete). The app's own logic (src/main.js) was
// originally written against that shape, so this module is a drop-in local
// replacement that persists real data in the browser — no server, no account.
//
// Every write is stamped with `updatedAt` (ISO UTC) on the stored copy, never
// on the caller's object; `add` also fills `createdAt` when the caller did not.

import { stampAdd, stampWrite } from '../schema.js';
import { compareValues } from '../../domain/order.js';

const DB_NAME = 'billable';
const DB_VERSION = 1;
const STORE = 'documents'; // keyPath: 'path', e.g. "clients/id_abc123" or "settings/main"

function openIdb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const idb = req.result;
      if (!idb.objectStoreNames.contains(STORE)) {
        idb.createObjectStore(STORE, { keyPath: 'path' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbGet(idb, path) {
  return new Promise((resolve, reject) => {
    const tx = idb.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get(path);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbGetAll(idb) {
  return new Promise((resolve, reject) => {
    const tx = idb.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// One readwrite transaction for a group of writes, so a doc write and its
// sync bookkeeping (outbox op, tombstone) land together or not at all.
// writes: [{ path, data }] where data === null means delete.
function idbCommit(idb, writes) {
  return new Promise((resolve, reject) => {
    const tx = idb.transaction(STORE, 'readwrite');
    const os = tx.objectStore(STORE);
    writes.forEach((w) => {
      if (w.data === null) os.delete(w.path);
      else os.put({ path: w.path, data: w.data });
    });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Symbol key of the store's internal seam ({ setWriteHook, peek, list, commit, readPersisted, reloadAll }); used only by src/sync. */
export const STORE_INTERNALS = Symbol('billable.store.internals');

function uid() {
  return 'id_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function applyWhere(docs, wheres) {
  wheres.forEach(([field, op, val]) => {
    docs = docs.filter((d) => {
      const v = d.data[field];
      if (op === '==') return v === val;
      if (op === '>=') return v >= val;
      if (op === '<=') return v <= val;
      return true;
    });
  });
  return docs;
}

// orders: [[field, dir], ...] applied in call order; a missing field sorts as
// the empty string (see compareValues). Like Firestore, the doc id is the final
// tiebreak (in the direction of the last orderBy), so the result never depends
// on IndexedDB key order or insertion order.
function applyOrder(docs, orders) {
  if (!orders || !orders.length) return docs;
  const lastDir = orders[orders.length - 1][1];
  return docs.slice().sort((a, b) => {
    for (const [field, dir] of orders) {
      const cmp = compareValues(a.data[field], b.data[field]);
      if (cmp) return dir === 'desc' ? -cmp : cmp;
    }
    const cmp = a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    return lastDir === 'desc' ? -cmp : cmp;
  });
}

/**
 * Resolves once the store's persisted contents are loaded and ready to use.
 * options.now: () => ISO string, the clock used for createdAt/updatedAt stamps.
 */
export async function createLocalStore(options = {}) {
  const now = options.now || (() => new Date().toISOString());
  const idb = await openIdb();
  const records = await idbGetAll(idb);

  // In-memory mirror: { [collectionPath]: { [id]: data } } — kept in sync with
  // IndexedDB on every write so reads and onSnapshot listeners stay instant.
  const store = {};
  function splitPath(path) {
    const i = path.lastIndexOf('/');
    return [path.slice(0, i), path.slice(i + 1)];
  }
  function fill(target, recs) {
    recs.forEach((rec) => {
      const [cpath, id] = splitPath(rec.path);
      target[cpath] = target[cpath] || {};
      target[cpath][id] = rec.data;
    });
  }
  fill(store, records);

  const listeners = {};
  function notify(path) {
    (listeners[path] || []).forEach((fn) => fn());
  }

  /**
   * Raw atomic write, no stamping and no write hook. writes: [{ collection, id, data }]
   * with data === null meaning delete. The mirror changes synchronously (call
   * order), IndexedDB in one transaction, then each touched collection is
   * notified once, in first-touched order.
   */
  let reloadLog = null; // writes committed while reloadAll() reads IndexedDB
  function commit(writes) {
    const paths = [];
    if (reloadLog) reloadLog.push(...writes);
    writes.forEach((w) => {
      store[w.collection] = store[w.collection] || {};
      if (w.data === null) delete store[w.collection][w.id];
      else store[w.collection][w.id] = w.data;
      if (paths.indexOf(w.collection) === -1) paths.push(w.collection);
    });
    const rows = writes.map((w) => ({ path: w.collection + '/' + w.id, data: w.data }));
    return idbCommit(idb, rows).then(() => paths.forEach(notify));
  }

  // Optional internal hook (installed by src/sync/syncStore.js). Called
  // synchronously for every public write with { collection, id, data, prev }
  // (data === null for a delete); returns { data, extra } where `data`
  // replaces what is stored and `extra` are more raw writes for the same
  // transaction. No hook = the plain behavior.
  let writeHook = null;
  function writeDoc(path, id, data) {
    let writes = [{ collection: path, id, data }];
    if (writeHook) {
      const prev = store[path] ? store[path][id] : undefined;
      const r = writeHook({ collection: path, id, data, prev });
      writes = [{ collection: path, id, data: r.data }].concat(r.extra || []);
    }
    return commit(writes);
  }

  function docRef(path, id) {
    store[path] = store[path] || {};
    function del() {
      return writeDoc(path, id, null);
    }
    return {
      set(data) {
        return writeDoc(path, id, stampWrite(data, now()));
      },
      update(patch) {
        return writeDoc(path, id, Object.assign({}, store[path][id] || {}, patch, { updatedAt: now() }));
      },
      delete: del,
      // Alias of delete(); call sites use remove() so a later soft delete stays inside the data layer.
      remove: del,
      get() {
        return Promise.resolve({ exists: !!store[path][id], data: () => store[path][id] });
      },
      onSnapshot(cb) {
        function fire() {
          cb({ exists: !!store[path][id], data: () => store[path][id] });
        }
        listeners[path] = listeners[path] || [];
        listeners[path].push(fire);
        fire();
        return () => {
          listeners[path] = (listeners[path] || []).filter((f) => f !== fire);
        };
      }
    };
  }

  function queryRef(path, wheres, order, lim) {
    return {
      where(field, op, val) {
        return queryRef(path, wheres.concat([[field, op, val]]), order, lim);
      },
      orderBy(field, dir) {
        // Chained orderBy calls add sort keys (multi-key sort, in call order).
        return queryRef(path, wheres, order.concat([[field, dir || 'asc']]), lim);
      },
      limit(n) {
        return queryRef(path, wheres, order, n);
      },
      get() {
        let docs = Object.keys(store[path] || {}).map((id) => ({ id, data: store[path][id] }));
        docs = applyOrder(applyWhere(docs, wheres), order);
        if (lim) docs = docs.slice(0, lim);
        return Promise.resolve({ docs: docs.map((d) => ({ id: d.id, data: () => d.data })) });
      },
      onSnapshot(cb) {
        function fire() {
          let docs = Object.keys(store[path] || {}).map((id) => ({ id, data: store[path][id] }));
          docs = applyOrder(applyWhere(docs, wheres), order);
          if (lim) docs = docs.slice(0, lim);
          cb({ docs: docs.map((d) => ({ id: d.id, data: () => d.data })) });
        }
        listeners[path] = listeners[path] || [];
        listeners[path].push(fire);
        fire();
        return () => {
          listeners[path] = (listeners[path] || []).filter((f) => f !== fire);
        };
      }
    };
  }

  function collectionRef(path) {
    store[path] = store[path] || {};
    return {
      add(data) {
        const id = uid();
        return writeDoc(path, id, stampAdd(data, now())).then(() => ({ id }));
      },
      doc(id) {
        return docRef(path, id);
      },
      orderBy(field, dir) {
        return queryRef(path, [], [[field, dir || 'asc']]);
      },
      where(field, op, val) {
        return queryRef(path, [[field, op, val]], []);
      },
      limit(n) {
        return queryRef(path, [], [], n);
      },
      get() {
        const docs = Object.keys(store[path]).map((id) => ({ id, data: () => store[path][id] }));
        return Promise.resolve({ docs });
      },
      onSnapshot(cb) {
        function fire() {
          const docs = Object.keys(store[path]).map((id) => ({ id, data: () => store[path][id] }));
          cb({ docs });
        }
        listeners[path] = listeners[path] || [];
        listeners[path].push(fire);
        fire();
        return () => {
          listeners[path] = (listeners[path] || []).filter((f) => f !== fire);
        };
      }
    };
  }

  const api = {
    collection: collectionRef,
    doc(fullPath) {
      const parts = fullPath.split('/');
      const id = parts.pop();
      const cpath = parts.join('/');
      return docRef(cpath, id);
    }
  };
  // Internal seam for the sync wrapper; a symbol key, so it is not part of the
  // Firestore-shaped API and screens never see it.
  Object.defineProperty(api, STORE_INTERNALS, {
    value: {
      setWriteHook(fn) { writeHook = fn || null; },
      peek(collection, id) { return store[collection] ? store[collection][id] : undefined; },
      /** The record as persisted in IndexedDB right now (another tab may have written it); the mirror is not changed. */
      readPersisted(collection, id) {
        return idbGet(idb, collection + '/' + id).then((rec) => (rec ? rec.data : undefined));
      },
      /**
       * Replaces the whole in-memory mirror with what IndexedDB holds now
       * (other tabs of the web app write the same database), keeping writes
       * this store committed while the read was running. Every collection
       * whose contents changed is notified. Resolves the list of changed
       * collections. (Additive, sync feature 8 fix: one engine per store.)
       */
      reloadAll() {
        const log = [];
        reloadLog = log;
        return idbGetAll(idb).then((recs) => {
          if (reloadLog === log) reloadLog = null;
          const fresh = {};
          fill(fresh, recs);
          log.forEach((w) => {
            fresh[w.collection] = fresh[w.collection] || {};
            if (w.data === null) delete fresh[w.collection][w.id];
            else fresh[w.collection][w.id] = w.data;
          });
          const changed = [];
          new Set(Object.keys(store).concat(Object.keys(fresh))).forEach((c) => {
            const next = fresh[c] || {};
            if (JSON.stringify(store[c] || {}) !== JSON.stringify(next)) changed.push(c);
            store[c] = next;
          });
          changed.forEach(notify);
          return changed;
        }, (e) => {
          if (reloadLog === log) reloadLog = null;
          throw e;
        });
      },
      list(collection) {
        const c = store[collection] || {};
        return Object.keys(c).map((id) => ({ id, data: c[id] }));
      },
      commit
    }
  });
  return api;
}
