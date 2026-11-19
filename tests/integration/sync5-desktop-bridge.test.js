// Phase 7 feature 5: the desktop path end to end, minus Electron itself.
// Renderer: src/sync/desktopBridge.js -> createDriveRestTransport -> the real
// engine. "IPC": a fake window.billableDesktop.sync that structured-clones the
// descriptor and result (and, like Electron, passes only an error's message).
// Main: the real electron/syncIpc.js handlers + electron/driveProxy.js, with a
// fake auth, upstream = the fake Drive HTTP server (tests/helpers/fakeDriveHttp.js).
import { describe, it, expect } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { createSim, openDevice, syncedState, expectedState, quiesce } from '../helpers/syncSim.js';
import { createFakeDriveHttp } from '../helpers/fakeDriveHttp.js';
import { createDriveProxy } from '../../electron/driveProxy.js';
import { SYNC_CHANNELS, createSyncHandlers } from '../../electron/syncIpc.js';
import {
  createDesktopSyncTransport, createDesktopDriveFetch, createDesktopSyncAccount, getDesktopSync,
  ipcErrorCode, DESKTOP_TOKEN_PLACEHOLDER
} from '../../src/sync/desktopBridge.js';

/** Main-process auth stand-in: tokens rotate on refresh; refresh can be made to fail. */
function mainAuth(server) {
  const a = { refreshes: 0, revoked: false, offline: false, signedIn: true, current: server.validToken };
  a.getAccessToken = async ({ forceRefresh } = {}) => {
    if (a.offline) throw Object.assign(new Error('offline'), { code: 'offline' });
    if (!a.signedIn) throw Object.assign(new Error('Not signed in'), { code: 'auth' });
    if (forceRefresh) {
      a.refreshes++;
      if (a.revoked) { a.signedIn = false; throw Object.assign(new Error('invalid_grant'), { code: 'auth' }); }
      a.current = server.validToken; // Google issues the currently valid token
    }
    return a.current;
  };
  a.status = () => ({ signedIn: a.signedIn, email: a.signedIn ? 'me@example.test' : null, configured: true, persisted: true });
  a.signIn = async () => { a.signedIn = true; return { email: 'me@example.test', accessToken: 'never-crosses' }; };
  a.signOut = async () => { a.signedIn = false; return { signedIn: false }; };
  return a;
}

/** window.billableDesktop.sync as the preload builds it, over a simulated IPC hop. */
function fakeIpcBridge(handlers, log) {
  const invoke = async (channel, arg) => {
    const sent = arg === undefined ? undefined : structuredClone(arg);
    try {
      const out = await handlers[channel]({ /* trusted event */ }, sent);
      const received = structuredClone(out);
      log.push({ channel, sent, received });
      return received;
    } catch (e) {
      log.push({ channel, sent, error: e.message });
      throw new Error("Error invoking remote method '" + channel + "': Error: " + e.message);
    }
  };
  return {
    signIn: () => invoke(SYNC_CHANNELS.signIn),
    signOut: () => invoke(SYNC_CHANNELS.signOut),
    status: () => invoke(SYNC_CHANNELS.status),
    driveRequest: (d) => invoke(SYNC_CHANNELS.driveRequest, d)
  };
}

function desktopStack(server) {
  const auth = mainAuth(server);
  const proxy = createDriveProxy({ fetch: server.fetch, auth });
  const handlers = createSyncHandlers({ auth, proxy, isTrustedSender: () => true });
  const log = [];
  const sync = fakeIpcBridge(handlers, log);
  return { auth, proxy, sync, log };
}

async function desktopDevice(sim, stack, name) {
  const dev = { name, skew: 0, factory: new IDBFactory() };
  const inner = createDesktopSyncTransport({ sync: stack.sync });
  dev.transport = Object.assign(inner, { offline: false, crashAfterCreate: false, clearFailures() {} });
  await openDevice(sim, dev);
  sim.devices.push(dev);
  return dev;
}

describe('feature 5: desktop bridge + REST transport + engine over the IPC proxy', () => {
  it('two desktop devices converge; the renderer never sees the bearer token', async () => {
    const sim = createSim(5150);
    const server = createFakeDriveHttp(sim.drive, { token: 'real-google-token-A', filesPageSize: 2, changesPageSize: 2 });
    const s1 = desktopStack(server);
    const s2 = desktopStack(server);
    const a = await desktopDevice(sim, s1, 'A');
    const b = await desktopDevice(sim, s2, 'B');

    await a.sync.enableSync();
    await a.store.collection('clients').doc('c1').set({ name: 'Acme' });
    await a.store.doc('settings/main').set({ rate: 95 });
    await quiesce(sim);
    await b.sync.enableSync();
    for (let i = 0; i < 4; i++) {
      sim.ms += 1000;
      await a.store.collection('entries').doc('a' + i).set({ clientId: 'c1', minutes: i });
      await b.store.collection('entries').doc('b' + i).set({ clientId: 'c1', minutes: 10 + i });
    }
    await b.store.collection('clients').doc('c1').set({ name: 'Acme Ltd' });
    await a.store.collection('entries').doc('a0').remove();
    await quiesce(sim);

    const sa = await syncedState(a);
    expect(await syncedState(b)).toEqual(sa);
    expect(sa).toEqual(expectedState(sim.pushed));
    expect(Object.keys(sa.entries).sort()).toEqual(['a1', 'a2', 'a3', 'b0', 'b1', 'b2', 'b3']);
    expect(sa.clients.c1.name).toBe('Acme Ltd');
    expect(sim.drive.list('ops-').length).toBeGreaterThan(0);

    // upstream: every request carried the real token, added by main
    expect(server.calls.length).toBeGreaterThan(10);
    expect(server.calls.every((c) => c.headers.Authorization === 'Bearer real-google-token-A')).toBe(true);
    expect(server.calls.some((c) => c.headers.Authorization && c.headers.Authorization.includes(DESKTOP_TOKEN_PLACEHOLDER))).toBe(false);
    // IPC: nothing the renderer sent or received mentions the token; no Authorization header was sent
    const ipcText = JSON.stringify([s1.log, s2.log]);
    expect(ipcText).not.toContain('real-google-token-A');
    expect(ipcText).not.toMatch(/authorization/i);
    expect(s1.log.every((l) => l.channel === SYNC_CHANNELS.driveRequest && Object.keys(l.received).sort().join() === 'body,status')).toBe(true);
    expect(s1.log.some((l) => l.sent.method === 'POST' && /^multipart\/related; boundary=/.test(l.sent.headers['Content-Type']))).toBe(true);
  });

  it('an expired access token is refreshed in main (once) and the sync carries on', async () => {
    const sim = createSim(77);
    const server = createFakeDriveHttp(sim.drive, { token: 'token-1' });
    const stack = desktopStack(server);
    const a = await desktopDevice(sim, stack, 'A');
    await a.sync.enableSync();
    await a.store.collection('clients').doc('c1').set({ name: 'One' });
    await quiesce(sim);
    server.validToken = 'token-2'; // the access token expired at Google
    sim.ms += 1000;
    await a.store.collection('clients').doc('c2').set({ name: 'Two' });
    const st = await a.engine.syncNow();
    expect(st.state).toBe('idle');
    expect(stack.auth.refreshes).toBe(1);
    expect(a.sync.outboxSize()).toBe(0);
    const ops = sim.pushed.filter((op) => op.id === 'c2');
    expect(ops).toHaveLength(1);
  });

  it('a revoked refresh token ends in engine status error/auth after one IPC call (no double refresh)', async () => {
    const sim = createSim(3);
    const server = createFakeDriveHttp(sim.drive, { token: 'token-1' });
    const stack = desktopStack(server);
    const a = await desktopDevice(sim, stack, 'A');
    await a.sync.enableSync();
    await a.store.collection('clients').doc('c1').set({ name: 'One' });
    await quiesce(sim);
    server.validToken = 'token-2';
    stack.auth.revoked = true;
    const before = stack.log.length;
    const st = await a.engine.syncNow();
    expect(st.state).toBe('error');
    expect(st.lastError.code).toBe('auth');
    expect(stack.auth.refreshes).toBe(1);
    expect(stack.log.length - before).toBe(1);
    expect(stack.log[stack.log.length - 1].received.status).toBe(401);
  });

  it('Google unreachable -> status 0 -> engine offline; recovers when back', async () => {
    const sim = createSim(11);
    const server = createFakeDriveHttp(sim.drive, { token: 't' });
    const stack = desktopStack(server);
    const a = await desktopDevice(sim, stack, 'A');
    await a.sync.enableSync();
    await a.store.collection('clients').doc('c1').set({ name: 'One' });
    server.offline = true;
    expect((await a.engine.syncNow()).state).toBe('offline');
    server.offline = false;
    expect((await a.engine.syncNow()).state).toBe('idle');
    expect(a.sync.outboxSize()).toBe(0);
  });
});

describe('feature 5: desktopBridge details', () => {
  it('getDesktopSync detects the bridge only when the sync API is present', () => {
    expect(getDesktopSync({})).toBeNull();
    expect(getDesktopSync({ billableDesktop: { saveFile() {} } })).toBeNull();
    const sync = { signIn() {}, signOut() {}, status() {}, driveRequest() {} };
    expect(getDesktopSync({ billableDesktop: { saveFile() {}, sync } })).toBe(sync);
  });

  it('fetch sends path + query object + Content-Type only, refuses other origins and duplicate keys', async () => {
    const sent = [];
    const f = createDesktopDriveFetch({ driveRequest: async (d) => { sent.push(d); return { status: 204, body: '' }; } });
    const r = await f('https://www.googleapis.com/upload/drive/v3/files/f1?uploadType=media&fields=id', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json; charset=UTF-8', Authorization: 'Bearer ' + DESKTOP_TOKEN_PLACEHOLDER }, body: '{"a":1}'
    });
    expect(r.status).toBe(204);
    expect(r.ok).toBe(true);
    expect(await r.text()).toBe('');
    expect(sent[0]).toEqual({ method: 'PATCH', path: '/upload/drive/v3/files/f1', query: { uploadType: 'media', fields: 'id' }, headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: '{"a":1}' });
    await expect(f('https://evil.example/drive/v3/files', {})).rejects.toThrow(/unexpected origin/);
    await expect(f('https://www.googleapis.com/drive/v3/files?spaces=a&spaces=b', {})).rejects.toThrow(/duplicate/);
  });

  it('an invalid_request rejection becomes a 400 response; other IPC failures throw (offline)', async () => {
    const f = createDesktopDriveFetch({ driveRequest: async () => { throw new Error("Error invoking remote method 'billable:sync:driveRequest': Error: sync:invalid_request: Invalid Drive request: path not allowed"); } });
    const r = await f('https://www.googleapis.com/drive/v3/files?spaces=appDataFolder', {});
    expect(r.status).toBe(400);
    const g = createDesktopDriveFetch({ driveRequest: async () => { throw new Error('IPC channel closed'); } });
    await expect(g('https://www.googleapis.com/drive/v3/files?spaces=appDataFolder', {})).rejects.toThrow('IPC channel closed');
  });

  it('account actions map IPC errors back to err.code and pass results through', async () => {
    const server = createFakeDriveHttp(undefined, { token: 't' });
    const stack = desktopStack(server);
    const account = createDesktopSyncAccount(stack.sync);
    await expect(account.signIn()).resolves.toEqual({ email: 'me@example.test' });
    await expect(account.status()).resolves.toEqual({ signedIn: true, email: 'me@example.test', configured: true, persisted: true });
    const failing = createDesktopSyncAccount({
      signIn: async () => { throw new Error("Error invoking remote method 'billable:sync:signIn': Error: sync:not_configured: Google sign-in is not configured for this app"); },
      signOut: async () => ({ signedIn: false }), status: async () => ({}), driveRequest: async () => ({})
    });
    await expect(failing.signIn()).rejects.toMatchObject({ code: 'not_configured', message: 'Google sign-in is not configured for this app' });
    expect(ipcErrorCode(new Error('boom'))).toBe('failed');
  });
});
