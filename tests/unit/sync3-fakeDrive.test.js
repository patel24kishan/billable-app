// Phase 7 feature 3: the in-memory fake Drive used by the engine tests behaves
// like the DriveTransport contract (src/sync/transport.js).
import { describe, it, expect } from 'vitest';
import { createFakeDrive, seededRandom } from '../helpers/fakeDrive.js';

describe('fake Drive', () => {
  it('create / list / read / update / delete with ids, not names', async () => {
    let ms = 1000;
    const drive = createFakeDrive({ now: () => ms });
    const t = drive.client();
    const a = await t.createFile('ops-x-1.json', { v: 1 });
    const b = await t.createFile('ops-x-1.json', { v: 1, dup: true });
    expect(a.id).not.toBe(b.id);
    expect((await t.listFiles()).length).toBe(2);
    expect((await t.listFiles({ namePrefix: 'snapshot-' })).length).toBe(0);
    ms = 5000;
    await t.updateFile(a.id, { v: 1, changed: true });
    expect(await t.readFile(a.id)).toEqual({ v: 1, changed: true });
    expect((await t.listFiles()).find((f) => f.id === a.id).modifiedTime).toBe(new Date(5000).toISOString());
    await t.deleteFile(a.id);
    await expect(t.readFile(a.id)).rejects.toMatchObject({ code: 'not_found', status: 404 });
    await expect(t.deleteFile(a.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(t.updateFile(a.id, {})).rejects.toMatchObject({ code: 'not_found' });
  });

  it('change feed: monotonic tokens, pages, collapse, removals, rejected tokens', async () => {
    const drive = createFakeDrive();
    const t = drive.client({ pageSize: 2 });
    const t0 = await t.getStartPageToken();
    const f1 = await t.createFile('a', {});
    const f2 = await t.createFile('b', {});
    await t.updateFile(f1.id, { x: 1 });
    await t.deleteFile(f2.id);
    const p1 = await t.listChanges(t0);
    expect(p1.changes.map((c) => c.fileId)).toEqual([f1.id, f2.id]);
    expect(p1.nextPageToken).toBeDefined();
    const p2 = await t.listChanges(p1.nextPageToken);
    expect(p2.newStartPageToken).toBe(await t.getStartPageToken());
    expect(p2.changes.find((c) => c.fileId === f2.id)).toEqual({ fileId: f2.id, removed: true });
    // collapse: one page covering everything reports one change per file
    const all = await drive.client({ pageSize: 100 }).listChanges(t0);
    expect(all.changes.length).toBe(2);
    drive.invalidateTokens();
    await expect(t.listChanges(t0)).rejects.toMatchObject({ code: 'invalid_token' });
    await expect(t.listChanges('garbage')).rejects.toMatchObject({ code: 'invalid_token' });
    await expect(t.listChanges(await t.getStartPageToken())).resolves.toMatchObject({ changes: [] });
  });

  it('duplicate and shuffled delivery never loses a change', async () => {
    const drive = createFakeDrive();
    const t = drive.client({ pageSize: 3, duplicateChanges: 0.5, shuffleChanges: true, rand: seededRandom(9) });
    const t0 = await t.getStartPageToken();
    const ids = [];
    for (let i = 0; i < 20; i++) ids.push((await t.createFile('f' + i, {})).id);
    const seen = [];
    let token = t0;
    for (;;) {
      const p = await t.listChanges(token);
      p.changes.forEach((c) => seen.push(c.fileId));
      if (p.newStartPageToken) break;
      token = p.nextPageToken;
    }
    expect(new Set(seen)).toEqual(new Set(ids));
    expect(seen.length).toBeGreaterThan(ids.length);
  });

  it('fault injection: offline, failNext, crashAfterCreate', async () => {
    const drive = createFakeDrive();
    const t = drive.client();
    t.offline = true;
    await expect(t.listFiles()).rejects.toMatchObject({ code: 'offline', status: 0 });
    t.offline = false;
    t.failNext({ status: 429 });
    t.failNext({ status: 503 });
    t.failNext({ status: 401 });
    await expect(t.listFiles()).rejects.toMatchObject({ code: 'rate_limit', status: 429 });
    await expect(t.listFiles()).rejects.toMatchObject({ code: 'server' });
    await expect(t.listFiles()).rejects.toMatchObject({ code: 'auth' });
    await expect(t.listFiles()).resolves.toEqual([]);
    t.crashAfterCreate = true;
    await expect(t.createFile('x', {})).rejects.toThrow(/crash/);
    expect(drive.list().map((f) => f.name)).toEqual(['x']);
    expect(t.crashAfterCreate).toBe(false);
  });
});
