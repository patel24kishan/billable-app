// `npm run smoke`: launches the real Electron app with BILLABLE_SMOKE=1 and a
// temporary userData folder, waits for "SMOKE OK", and cleans up.
// It also starts a LOCAL fake Google Drive (scripts/fakeDriveServer.mjs) on
// 127.0.0.1 and passes its URL and a random fake token to the app
// (BILLABLE_SMOKE_DRIVE_URL / BILLABLE_SMOKE_DRIVE_TOKEN; the app honours them
// only in a guarded smoke run). No request ever goes to Google. After the app
// exits, the launcher checks that a sync batch with the smoke client landed on the fake Drive.
// Usage: node scripts/smoke.mjs [path-to-app-executable]
//   default: the electron binary from node_modules running this project ("electron .").
//   Exit codes: 0 ok, 1 a check failed, 2 hard timeout, 3 load failure / crash,
//   4 userData folder refused by the app (BILLABLE_USER_DATA_DIR not inside the temp folder), 5 launcher error.
// EXPECTED stderr noise: the smoke deliberately sends bad save and Drive requests, so Electron prints
// "Error occurred in handler for 'billable:save-file' / 'billable:sync:driveRequest' ..." stack traces.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { startFakeDriveServer } from './fakeDriveServer.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HARD_TIMEOUT_MS = 60_000;
const exe = process.argv[2];

let command, args;
if (exe) {
  command = path.resolve(exe);
  args = [];
} else {
  command = createRequire(import.meta.url)('electron'); // path to the electron binary
  args = [root];
}
if (!exe && !fs.existsSync(path.join(root, 'dist', 'index.html'))) {
  console.error('SMOKE FAIL: dist/index.html missing (run the build first)');
  process.exit(5);
}

const driveToken = 'smoke-' + crypto.randomBytes(16).toString('hex');
const fakeDrive = await startFakeDriveServer({ token: driveToken });

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'billable-smoke-'));
const env = { ...process.env, BILLABLE_SMOKE: '1', BILLABLE_USER_DATA_DIR: userData, BILLABLE_SMOKE_DRIVE_URL: fakeDrive.url, BILLABLE_SMOKE_DRIVE_TOKEN: driveToken };
delete env.ELECTRON_RUN_AS_NODE;
delete env.BILLABLE_DEV_URL;

console.log('smoke: ' + command + ' ' + args.join(' '));
console.log('smoke: temporary userData ' + userData);
console.log('smoke: fake Drive at ' + fakeDrive.url);
console.log('smoke: note - "Error occurred in handler for \'billable:save-file\' ... Invalid save request" and "\'billable:sync:driveRequest\' ... invalid_request" stack traces on stderr are EXPECTED (deliberate bad requests).');
const child = spawn(command, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false });
let out = '';
child.stdout.on('data', (d) => { out += d; process.stdout.write(d); });
child.stderr.on('data', (d) => { out += d; process.stderr.write(d); });

let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  console.error('SMOKE FAIL: launcher hard timeout after ' + HARD_TIMEOUT_MS / 1000 + ' s');
  child.kill();
}, HARD_TIMEOUT_MS + 5_000); // main has its own 60 s timeout; this is the backstop

function cleanup() {
  try { fs.rmSync(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
  catch (err) { console.error('smoke: could not remove ' + userData + ': ' + err.message); }
}

/** The fake Drive must hold at least one ops batch with a client put, plus a device file. */
function checkFakeDrive() {
  const batches = fakeDrive.drive.list('ops-');
  const ops = batches.flatMap((f) => (fakeDrive.drive.content(f.id).ops || []));
  const clientPut = ops.find((op) => op.collection === 'clients' && op.kind === 'put' && op.data && /^Smoke Client /.test(op.data.name));
  const devices = fakeDrive.drive.list('device-');
  console.log('smoke: fake Drive holds ' + fakeDrive.drive.list().length + ' files (' + batches.length + ' batch, ' + ops.length + ' ops, ' + devices.length + ' device) after ' + fakeDrive.requests.length + ' requests');
  if (!batches.length) return 'no ops batch on the fake Drive';
  if (!clientPut) return 'no batch carries the smoke client';
  if (!devices.length) return 'no device file on the fake Drive';
  return null;
}

child.on('error', async (err) => {
  clearTimeout(timer);
  console.error('SMOKE FAIL: could not start ' + command + ': ' + err.message);
  await fakeDrive.close();
  cleanup();
  process.exit(5);
});
child.on('exit', (code, signal) => {
  clearTimeout(timer);
  // Give Chromium a moment to release files in the profile before deleting it.
  setTimeout(async () => {
    const driveProblem = code === 0 ? checkFakeDrive() : null;
    await fakeDrive.close();
    cleanup();
    const ok = code === 0 && /^SMOKE OK$/m.test(out) && !driveProblem;
    if (ok) { console.log('smoke: fake Drive check passed'); process.exit(0); }
    if (driveProblem) { console.error('SMOKE FAIL: ' + driveProblem); process.exit(1); }
    if (timedOut) process.exit(2);
    if (code === 4) console.error('SMOKE FAIL: the app refused the userData folder (exit 4): BILLABLE_USER_DATA_DIR must be inside the temp folder');
    console.error('smoke: app exited with ' + (code !== null ? 'code ' + code : 'signal ' + signal));
    process.exit(code && code > 0 ? code : 1);
  }, 500);
});
