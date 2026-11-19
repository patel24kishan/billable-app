// A local fake Google Drive HTTP server for the desktop smoke run (and node tests).
// It wraps the fake Drive used by the unit tests (tests/helpers/fakeDrive.js +
// fakeDriveHttp.js) in a real HTTP server bound to 127.0.0.1 on a random port.
// Requests must carry "Authorization: Bearer <token>"; anything else gets 401.
//
//   const fake = await startFakeDriveServer({ token });
//   fake.url      // http://127.0.0.1:<port>
//   fake.drive    // the in-memory drive: fake.drive.list('ops-'), fake.drive.content(id)
//   fake.requests // [{ method, path }]
//   await fake.close();
import http from 'node:http';
import { createFakeDrive } from '../tests/helpers/fakeDrive.js';
import { createFakeDriveHttp } from '../tests/helpers/fakeDriveHttp.js';

const MAX_BODY = 12 * 1024 * 1024;

export function startFakeDriveServer({ token, drive = createFakeDrive() } = {}) {
  if (typeof token !== 'string' || !token) throw new Error('startFakeDriveServer: token is required');
  const fakeHttp = createFakeDriveHttp(drive, { token });
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { res.writeHead(413); res.end(); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', async () => {
      const url = 'http://127.0.0.1' + req.url;
      requests.push({ method: req.method, path: new URL(url).pathname });
      const headers = {};
      if (req.headers.authorization !== undefined) headers.Authorization = req.headers.authorization;
      if (req.headers['content-type'] !== undefined) headers['Content-Type'] = req.headers['content-type'];
      const body = chunks.length ? Buffer.concat(chunks).toString('utf8') : undefined;
      try {
        const r = await fakeHttp.fetch(url, { method: req.method, headers, body });
        const text = await r.text();
        res.writeHead(r.status, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(text);
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify({ error: { code: 500, message: String((e && e.message) || e) } }));
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: 'http://127.0.0.1:' + port,
        drive,
        requests,
        close: () => new Promise((r) => {
          server.close(() => r());
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        })
      });
    });
  });
}
