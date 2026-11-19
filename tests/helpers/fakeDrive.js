// In-memory fake of the DriveTransport interface (src/sync/transport.js),
// shared by many simulated devices. One FakeDrive = one Google account's
// appDataFolder; drive.client(opts) gives each device its own transport with
// its own fault injection.
//
//   const drive = createFakeDrive({ now: () => ms });
//   const t = drive.client({ rand, duplicateChanges: 0.3, shuffleChanges: true, pageSize: 3 });
//   t.offline = true;                  // every call throws code 'offline'
//   t.failNext({ status: 429 })        // the next call throws a rate-limit error
//   t.crashAfterCreate = true          // the next createFile creates the file, then throws
//   drive.invalidateTokens()           // every saved page token is rejected
//
// Change feed: a monotonic log of { fileId, removed, file } events; a page
// token is the log index as a string. With collapse (default true) a page
// reports only the latest event per file in the requested range (like Drive).
import { createDriveError } from '../../src/sync/transport.js';

export function createFakeDrive({ now = () => Date.now(), collapse = true } = {}) {
  const files = new Map(); // id -> { id, name, body (JSON string), modifiedTime }
  const log = []; // { fileId, removed, file? }
  let nextId = 1;
  let minToken = 0;
  const stats = { calls: 0, creates: 0, reads: 0, deletes: 0, lists: 0, changes: 0 };

  function meta(f) {
    return { id: f.id, name: f.name, modifiedTime: f.modifiedTime, size: f.body.length };
  }
  function record(fileId, removed) {
    const f = files.get(fileId);
    log.push(removed || !f ? { fileId, removed: true } : { fileId, removed: false, file: meta(f) });
  }
  function stamp() {
    return new Date(now()).toISOString();
  }

  const drive = {
    files,
    log,
    stats,
    /** Optional hook (name, json) called for every created file (tests record every pushed op). */
    onCreate: null,
    /** All files' metadata (test inspection). */
    list(prefix = '') {
      return Array.from(files.values()).filter((f) => f.name.startsWith(prefix)).map(meta);
    },
    content(id) {
      const f = files.get(id);
      return f ? JSON.parse(f.body) : undefined;
    },
    /** Every page token issued so far becomes invalid. */
    invalidateTokens() {
      minToken = log.length;
    },
    /** Sets a file's modifiedTime (age files for grace-period tests). */
    touch(id, iso) {
      const f = files.get(id);
      if (f) f.modifiedTime = iso;
    },

    client(opts = {}) {
      const rand = opts.rand || Math.random;
      const pageSize = opts.pageSize || 50;
      const pending = [];
      const t = {
        offline: false,
        crashAfterCreate: false,
        duplicateChanges: opts.duplicateChanges || 0,
        shuffleChanges: !!opts.shuffleChanges,
        sleep: opts.sleep || null,
        calls: [],
        failNext(err) {
          pending.push(err);
        },
        clearFailures() {
          pending.length = 0;
        }
      };

      async function gate(name) {
        stats.calls += 1;
        t.calls.push(name);
        if (t.sleep) await t.sleep(name);
        else await Promise.resolve();
        if (t.offline) throw createDriveError('offline', 'network unreachable', 0);
        if (pending.length) {
          const e = pending.shift();
          if (e instanceof Error) throw e;
          const code = e.code || (e.status === 429 ? 'rate_limit' : e.status === 401 ? 'auth' : e.status >= 500 ? 'server' : e.status === 403 ? 'forbidden' : 'unknown');
          throw createDriveError(code, e.message || 'injected ' + code, e.status);
        }
      }
      function found(id) {
        const f = files.get(id);
        if (!f) throw createDriveError('not_found', 'File not found: ' + id, 404);
        return f;
      }

      t.listFiles = async ({ namePrefix } = {}) => {
        await gate('listFiles');
        stats.lists += 1;
        return drive.list(namePrefix || '');
      };
      t.readFile = async (id) => {
        await gate('readFile');
        stats.reads += 1;
        return JSON.parse(found(id).body);
      };
      t.createFile = async (name, json) => {
        await gate('createFile');
        stats.creates += 1;
        const id = 'f' + (nextId++);
        files.set(id, { id, name, body: JSON.stringify(json), modifiedTime: stamp() });
        record(id, false);
        if (drive.onCreate) drive.onCreate(name, JSON.parse(JSON.stringify(json)));
        if (t.crashAfterCreate) {
          t.crashAfterCreate = false;
          throw new Error('simulated crash after createFile');
        }
        return { id, name };
      };
      t.updateFile = async (id, json) => {
        await gate('updateFile');
        const f = found(id);
        f.body = JSON.stringify(json);
        f.modifiedTime = stamp();
        record(id, false);
        return { id };
      };
      t.deleteFile = async (id) => {
        await gate('deleteFile');
        found(id);
        files.delete(id);
        stats.deletes += 1;
        record(id, true);
      };
      t.getStartPageToken = async () => {
        await gate('getStartPageToken');
        return String(log.length);
      };
      t.listChanges = async (token) => {
        await gate('listChanges');
        stats.changes += 1;
        const start = /^\d+$/.test(String(token)) ? Number(token) : -1;
        if (start < minToken || start > log.length) throw createDriveError('invalid_token', 'Invalid page token', 400);
        const end = Math.min(log.length, start + pageSize);
        let slice = log.slice(start, end);
        if (collapse) {
          // only the latest event per file in this range (Drive-like)
          const last = new Map();
          slice.forEach((c) => last.set(c.fileId, c));
          slice = Array.from(last.values());
        }
        let changes = slice.map((c) => JSON.parse(JSON.stringify(c)));
        if (t.duplicateChanges) {
          const dups = changes.filter(() => rand() < t.duplicateChanges);
          changes = changes.concat(dups.map((c) => JSON.parse(JSON.stringify(c))));
        }
        if (t.shuffleChanges) {
          for (let i = changes.length - 1; i > 0; i--) {
            const j = Math.floor(rand() * (i + 1));
            [changes[i], changes[j]] = [changes[j], changes[i]];
          }
        }
        const page = { changes };
        if (end < log.length) {
          // occasionally re-deliver part of this page on the next one
          const redeliver = t.duplicateChanges && rand() < t.duplicateChanges && end - start > 1 ? 1 : 0;
          page.nextPageToken = String(end - redeliver);
        } else {
          page.newStartPageToken = String(log.length);
        }
        return page;
      };
      return t;
    }
  };
  return drive;
}

/** Seeded PRNG (mulberry32): () => [0,1). */
export function seededRandom(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
