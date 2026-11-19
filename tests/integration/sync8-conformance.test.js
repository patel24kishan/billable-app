// Phase 7 feature 8: the JavaScript reference implementation runs every sync
// protocol v1 conformance vector in docs/sync/vectors/*.json against the real
// modules (hlc.js, the sync store on fake-indexeddb, blobs.js, layout.js, the
// engine over the in-memory fake Drive, duplicates.js). The vector format is
// described in docs/sync/README.md; native clients run the same files.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IDBFactory } from 'fake-indexeddb';
import { createStore, getSyncControl } from '../../src/lib/store/index.js';
import { createSyncEngine } from '../../src/sync/engine.js';
import { createHlc, encodeHlc, parseHlc, compareHlc } from '../../src/sync/hlc.js';
import {
  batchName, snapshotName, deviceFileName, blobName, parseFileName, parseBlobName, classifyFiles,
  minCovers, vectorCovers, backoffDelay, isBatch, isSnapshot, PROTOCOL_VERSION
} from '../../src/sync/layout.js';
import { sha256Hex, toWireOp, makeBlobFile, verifyBlobFile, opRefs, utf8Length } from '../../src/sync/blobs.js';
import { groupDuplicateInvoiceNumbers } from '../../src/sync/duplicates.js';
import { syncedCollections } from '../../src/lib/schema.js';
import { tombstoneKey } from '../../src/sync/syncStore.js';
import { createFakeDrive } from '../helpers/fakeDrive.js';

const VECTOR_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'sync', 'vectors');
const FILES = readdirSync(VECTOR_DIR).filter((n) => n.endsWith('.json')).sort();
const SUITES = FILES.map((name) => ({ name, data: JSON.parse(readFileSync(join(VECTOR_DIR, name), 'utf8')) }));

const iso = (ms) => new Date(ms).toISOString();

/** Replaces opId "*" in expected ops by the actual opId (after checking it is a non-empty string). */
function matchOps(actual, expected) {
  expect(actual.length).toBe(expected.length);
  return expected.map((e, i) => {
    if (e && e.opId === '*') {
      expect(typeof actual[i].opId).toBe('string');
      expect(actual[i].opId.length).toBeGreaterThan(0);
      return Object.assign({}, e, { opId: actual[i].opId });
    }
    return e;
  });
}

// ---------------------------------------------------------------------------
// Store harness: one device, persisted initial state, injected clocks.

function seedIdb(factory, records) {
  return new Promise((resolve, reject) => {
    const req = factory.open('billable', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('documents', { keyPath: 'path' });
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('documents', 'readwrite');
      records.forEach((r) => tx.objectStore('documents').put(r));
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
  });
}

async function openDevice(initial) {
  const factory = new IDBFactory();
  const records = [
    { path: 'local/device', data: { deviceId: initial.deviceId, name: 'Vector device', createdAt: '2025-01-01T00:00:00.000Z' } },
    { path: 'local/sync', data: { enabled: initial.syncEnabled !== false } }
  ];
  Object.keys(initial.docs || {}).forEach((p) => records.push({ path: p, data: initial.docs[p] }));
  Object.keys(initial.localDocs || {}).forEach((p) => records.push({ path: p, data: initial.localDocs[p] }));
  (initial.tombstones || []).forEach((t) => records.push({ path: 'sync_tombstones/' + tombstoneKey(t.collection, t.id), data: Object.assign({}, t) }));
  await seedIdb(factory, records);
  globalThis.indexedDB = factory;
  const dev = { ms: 0, isoNow: iso(0), hex: 0 };
  dev.store = await createStore({
    now: () => dev.isoNow,
    nowMs: () => dev.ms,
    randomHex: (n) => (++dev.hex).toString(16).padStart(n * 2, '0')
  });
  dev.sync = getSyncControl(dev.store);
  return dev;
}

function at(dev, step) {
  if (step.at !== undefined) {
    dev.ms = step.at;
    dev.isoNow = iso(Math.floor(step.at));
  }
}

async function readDoc(store, path) {
  const s = await store.doc(path).get();
  return s.exists ? s.data() : null;
}

async function syncedDocs(store) {
  const out = {};
  for (const c of syncedCollections()) {
    const snap = await store.collection(c).get();
    snap.docs.forEach((d) => { out[c + '/' + d.id] = d.data(); });
  }
  const s = await readDoc(store, 'settings/main');
  if (s) out['settings/main'] = s;
  return out;
}

async function runStoreStep(dev, step, ctx) {
  at(dev, step);
  switch (step.do) {
    case 'localSet': {
      if (!step.data || typeof step.data.updatedAt !== 'string') throw new Error('vector error: localSet.data must include updatedAt');
      dev.isoNow = step.data.updatedAt; // the store stamps updatedAt; make the stamp equal the vector's value
      await dev.store.doc(step.path).set(step.data);
      return;
    }
    case 'localDelete':
      await dev.store.doc(step.path).remove();
      return;
    case 'applyRemote':
      expect(await dev.sync.applyRemote(step.op)).toBe(step.expect);
      return;
    case 'bootstrap':
      expect(await dev.sync.bootstrapOutbox()).toBe(step.expect);
      return;
    case 'checkDoc':
      expect(await readDoc(dev.store, step.path)).toEqual(step.expect);
      return;
    case 'checkClock':
      expect(dev.sync.currentHlc()).toBe(step.expect);
      return;
    case 'push':
      ctx.push = await runPush(dev, step);
      return;
    default:
      throw new Error('unknown store step ' + step.do);
  }
}

async function runPush(dev, step) {
  const drive = createFakeDrive({ now: () => dev.ms });
  const transport = drive.client({});
  const engine = createSyncEngine({
    store: dev.store,
    transport,
    now: () => dev.ms,
    setTimer: () => 0,
    clearTimer: () => {},
    random: () => 0,
    platform: 'test',
    intervals: { maxBatchBytes: step.maxBatchBytes, deviceFileMs: 1e15, compactCheckMs: 1e15 }
  });
  const status = await engine.syncNow();
  const order = Array.from(drive.files.keys());
  const files = Array.from(drive.files.values()).map((f) => ({ id: f.id, name: f.name, content: JSON.parse(f.body), index: order.indexOf(f.id) }));
  return { status, files, rejected: await engine.rejectedOps(), deviceId: (await dev.sync.getDevice()).deviceId };
}

async function checkStoreExpect(dev, exp, ctx) {
  if (exp.docs !== undefined) expect(await syncedDocs(dev.store)).toEqual(exp.docs);
  if (exp.docsInclude !== undefined) {
    for (const p of Object.keys(exp.docsInclude)) expect(await readDoc(dev.store, p)).toEqual(exp.docsInclude[p]);
  }
  if (exp.tombstones !== undefined) expect(dev.sync.listTombstones()).toEqual(exp.tombstones);
  if (exp.outbox !== undefined) {
    const actual = dev.sync.drainOutbox();
    expect(actual).toEqual(matchOps(actual, exp.outbox));
  }
  if (exp.clock !== undefined) expect(dev.sync.currentHlc()).toBe(exp.clock);
  if (exp.localDocs !== undefined) {
    for (const p of Object.keys(exp.localDocs)) expect(await readDoc(dev.store, p)).toEqual(exp.localDocs[p]);
  }
  if (ctx.push) checkPushExpect(ctx.push, exp);
}

function checkPushExpect(push, exp) {
  const batches = push.files.filter((f) => parseFileName(f.name) && parseFileName(f.name).type === 'batch')
    .map((f) => Object.assign({ seq: parseFileName(f.name).seq }, f))
    .sort((a, b) => a.seq - b.seq);
  batches.forEach((b) => {
    expect(b.name).toBe(batchName(push.deviceId, b.seq));
    expect(b.content).toMatchObject({ v: PROTOCOL_VERSION, deviceId: push.deviceId, seq: b.seq });
    expect(typeof b.content.createdAt).toBe('string');
  });
  if (exp.batches !== undefined) {
    expect(batches.map((b) => ({ seq: b.seq, paths: b.content.ops.map((o) => o.collection + '/' + o.id) })))
      .toEqual(exp.batches.map((b) => ({ seq: b.seq, paths: b.paths })));
    exp.batches.forEach((eb) => {
      if (!eb.ops) return;
      const actual = batches.find((b) => b.seq === eb.seq).content.ops;
      expect(actual).toEqual(matchOps(actual, eb.ops));
    });
  }
  if (exp.limit !== undefined || exp.batches) {
    // every batch file is within the limit as uploaded
    batches.forEach((b) => expect(utf8Length(JSON.stringify(b.content))).toBeLessThanOrEqual(push.limit || Infinity));
  }
  if (exp.envelopeBytes !== undefined) {
    const env = { v: PROTOCOL_VERSION, deviceId: push.deviceId, seq: Number.MAX_SAFE_INTEGER, createdAt: batches.length ? batches[0].content.createdAt : iso(0), ops: [] };
    expect(utf8Length(JSON.stringify(env))).toBe(exp.envelopeBytes);
  }
  if (exp.opBytes !== undefined) {
    const sizes = {};
    batches.forEach((b) => b.content.ops.forEach((o) => { sizes[o.collection + '/' + o.id] = utf8Length(JSON.stringify(o)) + 1; }));
    push.rejected.forEach((r) => { sizes[r.collection + '/' + r.id] = r.bytes; });
    expect(sizes).toEqual(exp.opBytes);
  }
  if (exp.rejected !== undefined) {
    const actual = push.rejected.map((r) => ({ path: r.collection + '/' + r.id, reason: r.reason, bytes: r.bytes }));
    expect(actual.length).toBe(exp.rejected.length);
    exp.rejected.forEach((e, i) => {
      const want = { path: e.path, reason: e.reason };
      if (e.bytes !== undefined) want.bytes = e.bytes;
      expect(actual[i]).toMatchObject(want);
    });
  }
  if (exp.blobFiles !== undefined) {
    const blobs = push.files.filter((f) => f.name.indexOf('blob-') === 0);
    expect(blobs.map((f) => ({ name: f.name, content: f.content }))).toEqual(exp.blobFiles.map((b) => ({ name: b.name, content: b.content })));
    exp.blobFiles.forEach((b) => {
      if (b.createdBeforeBatch === undefined) return;
      const blob = blobs.find((f) => f.name === b.name);
      const batch = batches.find((x) => x.seq === b.createdBeforeBatch);
      expect(blob.index).toBeLessThan(batch.index);
    });
  }
  if (exp.status !== undefined) {
    expect(push.status.state).toBe(exp.status.state);
    if (exp.status.code !== undefined) expect(push.status.lastError && push.status.lastError.code).toBe(exp.status.code);
  }
}

async function runStoreVector(v) {
  const dev = await openDevice(v.initial);
  const ctx = {};
  for (const step of v.steps) {
    if (step.do === 'push') ctx.limit = step.maxBatchBytes;
    await runStoreStep(dev, step, ctx);
  }
  if (ctx.push) ctx.push.limit = ctx.limit;
  await checkStoreExpect(dev, v.expect || {}, ctx);
}

// ---------------------------------------------------------------------------
// Pure suites.

function runHlcVector(v) {
  let ms = 0;
  const clock = v.initial ? createHlc({ deviceId: v.initial.deviceId, now: () => ms, last: v.initial.last }) : null;
  v.steps.forEach((s) => {
    if (s.at !== undefined) ms = s.at;
    switch (s.do) {
      case 'encode': expect(encodeHlc(s.wall, s.counter, s.deviceId)).toBe(s.expect); break;
      case 'parse': expect(parseHlc(s.input)).toEqual(s.expect); break;
      case 'compare': expect(compareHlc(s.a, s.b)).toBe(s.expect); break;
      case 'tick': expect(clock.tick()).toBe(s.expect); break;
      case 'receive': expect(clock.receive(s.remote)).toBe(s.expect); break;
      case 'peek': expect(clock.peek()).toBe(s.expect); break;
      case 'create': {
        let threw = false;
        try { createHlc({ deviceId: s.deviceId, now: () => ms }); } catch (e) { threw = true; }
        expect(threw).toBe(s.expectError);
        break;
      }
      default: throw new Error('unknown hlc step ' + s.do);
    }
  });
}

async function runWireVector(v) {
  for (const s of v.steps) {
    switch (s.do) {
      case 'sha256': expect(await sha256Hex(s.input)).toBe(s.expect); break;
      case 'toWireOp': {
        const input = JSON.parse(JSON.stringify(s.input));
        const r = await toWireOp(input);
        expect(r.op).toEqual(s.expect.op);
        expect(r.blobs).toEqual(s.expect.blobs);
        expect(input).toEqual(s.input); // never mutated
        break;
      }
      case 'opRefs': expect(opRefs(s.input)).toEqual(s.expect); break;
      case 'makeBlobFile': expect(makeBlobFile(s.sha256, s.type, s.dataUrl)).toEqual(s.expect); break;
      case 'verifyBlobFile': expect(await verifyBlobFile(s.file, s.sha256)).toBe(s.expect); break;
      default: throw new Error('unknown wire step ' + s.do);
    }
  }
}

function runLayoutVector(v) {
  v.steps.forEach((s) => {
    switch (s.do) {
      case 'batchName': expect(batchName(s.deviceId, s.seq)).toBe(s.expect); break;
      case 'snapshotName': expect(snapshotName(s.n)).toBe(s.expect); break;
      case 'deviceFileName': expect(deviceFileName(s.deviceId)).toBe(s.expect); break;
      case 'blobName': expect(blobName(s.sha256)).toBe(s.expect); break;
      case 'parseFileName': expect(parseFileName(s.input)).toEqual(s.expect); break;
      case 'parseBlobName': expect(parseBlobName(s.input)).toBe(s.expect); break;
      case 'classifyFiles': {
        const r = classifyFiles(s.input);
        expect({
          batches: r.batches.map((b) => ({ id: b.file.id, deviceId: b.deviceId, seq: b.seq })),
          snapshots: r.snapshots.map((x) => ({ id: x.file.id, n: x.n })),
          devices: r.devices.map((d) => ({ id: d.file.id, deviceId: d.deviceId }))
        }).toEqual(s.expect);
        break;
      }
      case 'minCovers': expect(minCovers(s.input)).toEqual(s.expect); break;
      case 'vectorCovers': expect(vectorCovers(s.have, s.need)).toBe(s.expect); break;
      case 'backoffDelay': expect(backoffDelay(s.attempt, { random: () => s.random })).toBe(s.expect); break;
      case 'isBatch': expect(isBatch(s.input)).toBe(s.expect); break;
      case 'isSnapshot': expect(isSnapshot(s.input)).toBe(s.expect); break;
      default: throw new Error('unknown layout step ' + s.do);
    }
  });
}

function runDuplicatesVector(v) {
  v.steps.forEach((s) => {
    if (s.do !== 'groupDuplicateInvoiceNumbers') throw new Error('unknown duplicates step ' + s.do);
    const groups = groupDuplicateInvoiceNumbers(JSON.parse(JSON.stringify(s.input)));
    expect(groups.map((g) => ({ number: g.number, ids: g.invoices.map((i) => i.id) }))).toEqual(s.expect);
  });
}

const RUNNERS = {
  hlc: runHlcVector,
  merge: runStoreVector,
  batches: runStoreVector,
  wire: runWireVector,
  layout: runLayoutVector,
  duplicates: runDuplicatesVector
};

describe('sync protocol v1 conformance vectors', () => {
  it('every vector file is a known suite of protocol 1 with uniquely named, described vectors', () => {
    expect(FILES).toEqual(['batches.json', 'duplicates.json', 'hlc.json', 'layout.json', 'merge.json', 'wire.json']);
    const names = new Set();
    SUITES.forEach(({ data }) => {
      expect(Object.keys(RUNNERS)).toContain(data.suite);
      expect(data.protocol).toBe(1);
      expect(Array.isArray(data.vectors) && data.vectors.length > 0).toBe(true);
      data.vectors.forEach((v) => {
        expect(typeof v.name).toBe('string');
        expect(names.has(v.name)).toBe(false);
        names.add(v.name);
        expect(typeof v.description).toBe('string');
        expect(Array.isArray(v.steps) && v.steps.length > 0).toBe(true);
      });
    });
    expect(names.size).toBeGreaterThanOrEqual(40);
  });

  SUITES.forEach(({ name, data }) => {
    describe(name, () => {
      data.vectors.forEach((v) => {
        it(v.name, async () => {
          await RUNNERS[data.suite](v);
        });
      });
    });
  });
});
