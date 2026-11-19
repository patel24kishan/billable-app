// Phase 7 feature 4: contract test. The REAL sync engine, two devices, each with
// its own driveRest transport talking to a fake Drive HTTP server (fake fetch)
// that stores into the shared fake Drive. Proves driveRest honours the contract.
import { describe, it, expect } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { createSim, openDevice, syncedState, expectedState, quiesce } from '../helpers/syncSim.js';
import { createFakeDriveHttp } from '../helpers/fakeDriveHttp.js';
import { createDriveRestTransport } from '../../src/sync/driveRest.js';

async function restDevice(sim, server, name) {
  const dev = { name, skew: 0, factory: new IDBFactory() };
  const inner = createDriveRestTransport({ fetch: server.fetch, getAccessToken: async () => server.validToken });
  // quiesce() pokes these fault-injection knobs; the REST transport has none
  dev.transport = Object.assign(inner, { offline: false, crashAfterCreate: false, clearFailures() {} });
  await openDevice(sim, dev);
  sim.devices.push(dev);
  return dev;
}

describe('driveRest honours the engine contract (two devices, fake HTTP Drive)', () => {
  it('converges with paginated listings and changes', async () => {
    const sim = createSim(4242);
    const server = createFakeDriveHttp(sim.drive, { filesPageSize: 2, changesPageSize: 2 });
    const a = await restDevice(sim, server, 'A');
    const b = await restDevice(sim, server, 'B');
    await a.sync.enableSync();
    await a.store.collection('clients').doc('c1').set({ name: 'Acme' });
    await a.store.collection('entries').doc('e1').set({ clientId: 'c1', minutes: 30 });
    await a.store.doc('settings/main').set({ rate: 90 });
    await quiesce(sim);
    for (let i = 0; i < 4; i++) {
      sim.ms += 1000;
      await a.store.collection('entries').doc('pre' + i).set({ clientId: 'c1', minutes: i });
      await a.engine.syncNow();
    }
    expect(sim.drive.list().length).toBeGreaterThan(2);
    await b.sync.enableSync();
    await quiesce(sim);

    for (let i = 0; i < 6; i++) {
      sim.ms += 1000;
      await a.store.collection('entries').doc('a' + i).set({ clientId: 'c1', minutes: i });
      await b.store.collection('entries').doc('b' + i).set({ clientId: 'c1', minutes: 100 + i });
      if (i % 2) await b.store.collection('clients').doc('c1').set({ name: 'Acme ' + i });
    }
    await a.store.collection('entries').doc('e1').remove();
    await quiesce(sim);

    const sa = await syncedState(a);
    const sb = await syncedState(b);
    expect(sb).toEqual(sa);
    expect(sa).toEqual(expectedState(sim.pushed));
    expect(Object.keys(sa.entries).length).toBe(16);
    expect(sa.entries.e1).toBeUndefined();

    const paths = new Set(server.calls.map((c) => c.method + ' ' + c.path.replace(/\/[^/]+$/, (m) => (m.length > 12 ? '/:id' : m))));
    expect(server.calls.some((c) => c.path === '/upload/drive/v3/files' && c.method === 'POST')).toBe(true);
    expect(server.calls.some((c) => c.path === '/drive/v3/changes')).toBe(true);
    expect(server.calls.some((c) => c.path === '/drive/v3/files' && c.query.pageToken)).toBe(true);
    expect(paths.size).toBeGreaterThan(3);
    expect(server.calls.every((c) => c.headers.Authorization === 'Bearer tok')).toBe(true);
  });

  it('recovers when the server rejects the saved page token (invalid_token -> full listing)', async () => {
    const sim = createSim(77);
    const server = createFakeDriveHttp(sim.drive);
    const a = await restDevice(sim, server, 'A');
    const b = await restDevice(sim, server, 'B');
    await a.sync.enableSync();
    await a.store.collection('clients').doc('c1').set({ name: 'One' });
    await quiesce(sim);
    await b.sync.enableSync();
    await quiesce(sim);
    sim.drive.invalidateTokens();
    sim.ms += 1000;
    await a.store.collection('clients').doc('c2').set({ name: 'Two' });
    await quiesce(sim);
    const sb = await syncedState(b);
    expect(Object.keys(sb.clients).sort()).toEqual(['c1', 'c2']);
    expect(await syncedState(a)).toEqual(sb);
  });

  it('retries after a 429 and an expired access token (401 -> refresh) without losing data', async () => {
    const sim = createSim(9);
    const server = createFakeDriveHttp(sim.drive);
    const a = await restDevice(sim, server, 'A');
    const b = await restDevice(sim, server, 'B');
    await a.sync.enableSync();
    await a.store.collection('clients').doc('c1').set({ name: 'One' });
    server.failNext({ status: 429 });
    await a.engine.syncNow();
    server.failNext({ status: 401 });
    await quiesce(sim);
    await b.sync.enableSync();
    await quiesce(sim);
    expect(await syncedState(b)).toEqual(await syncedState(a));
    expect(Object.keys((await syncedState(b)).clients)).toEqual(['c1']);
  });
});
