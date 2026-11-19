// Device identity for sync. Pure apart from the random source (injectable).
// The identity lives in the local-only doc `local/device`
// ({ deviceId, name, createdAt }) and is never synced.

export const DEFAULT_DEVICE_NAME = 'This device';

/** `bytes` random bytes as lowercase hex, from crypto.getRandomValues. */
export function randomHex(bytes) {
  const c = globalThis.crypto;
  if (!c || typeof c.getRandomValues !== 'function') throw new Error('crypto.getRandomValues is not available');
  const buf = new Uint8Array(bytes);
  c.getRandomValues(buf);
  let s = '';
  for (let i = 0; i < buf.length; i++) s += buf[i].toString(16).padStart(2, '0');
  return s;
}

/** A new device id: 16 lowercase hex chars (64 random bits). */
export function newDeviceId(rand = randomHex) {
  return rand(8);
}

/** A device name trimmed to 60 chars; blank falls back to the default. */
export function normalizeDeviceName(name) {
  const s = typeof name === 'string' ? name.trim().slice(0, 60) : '';
  return s || DEFAULT_DEVICE_NAME;
}
