// Hybrid logical clock (HLC) for sync protocol v1. Pure: no DOM, no storage,
// no Electron; the Kotlin/Swift ports follow this file line for line.
//
// Encoding (fixed width, so plain string comparison is the clock order):
//
//   <wallMs: 13 digits, zero-padded>-<counter: 6 digits, zero-padded>-<deviceId>
//   e.g. "1763550000000-000003-9f2c4a1b7e0d3c55"
//
// 13 digits of milliseconds cover dates up to the year 2286. Two clocks are
// ordered by wall, then counter, then deviceId (string order). Two different
// devices can never produce the same string, so every tie is broken.
//
// Rules (Kulkarni et al. HLC):
//   tick():  l' = max(l, pt); c' = (l' == l) ? c + 1 : 0
//   receive(r):  l' = max(l, r.l, pt);
//                c' = l' == l == r.l ? max(c, r.c) + 1
//                   : l' == l        ? c + 1
//                   : l' == r.l      ? r.c + 1
//                   :                  0
//   where pt = now() and (l, c) is this clock's last value. The clock never
//   goes backwards, even if the wall clock jumps back: l only ever grows, and
//   while pt < l the counter carries the order.
//
// Future clip: a remote clock whose wall part is more than MAX_FUTURE_MS
// (24 h) ahead of this device's wall clock is NOT adopted: receive() then
// behaves like tick() (the remote op is still compared and applied by its full
// string; only this clock refuses to jump a day or more ahead). This keeps one
// device with a badly wrong clock from dragging every other device's clock
// into the far future.
//
// Counter overflow: if the counter would exceed 999999 within one
// millisecond, the wall part is advanced by 1 ms and the counter resets to 0.
//
// Successor (local writes only, see syncStore.js / protocol-v1.md 6.1): the
// smallest clock of a given device that is strictly greater than a given
// clock `h` with the same wall: (h.wall, h.counter + 1, deviceId), with the
// same counter overflow (counter 999999 -> wall + 1, counter 0). Because the
// deviceId may sort lower than h's, "same counter" would not be enough; the
// counter + 1 makes it greater whatever the deviceIds are.

export const MAX_FUTURE_MS = 24 * 60 * 60 * 1000;
const MAX_COUNTER = 999999;
const MAX_WALL = 9999999999999;
const HLC_RE = /^(\d{13})-(\d{6})-(.+)$/;

/** "<13-digit wall>-<6-digit counter>-<deviceId>". */
export function encodeHlc(wall, counter, deviceId) {
  return String(wall).padStart(13, '0') + '-' + String(counter).padStart(6, '0') + '-' + deviceId;
}

/** { wall, counter, deviceId } or null when `s` is not a valid HLC string. */
export function parseHlc(s) {
  if (typeof s !== 'string') return null;
  const m = HLC_RE.exec(s);
  if (!m) return null;
  return { wall: Number(m[1]), counter: Number(m[2]), deviceId: m[3] };
}

export function isHlc(s) {
  return parseHlc(s) !== null;
}

/**
 * Total order of HLC strings: -1, 0 or 1. Fixed width makes this a plain
 * string comparison. A missing value (undefined, null, '') sorts before any clock.
 */
export function compareHlc(a, b) {
  const x = a || '';
  const y = b || '';
  return x < y ? -1 : x > y ? 1 : 0;
}

/** The larger of two HLC strings (missing values lose). */
export function maxHlc(a, b) {
  return compareHlc(a, b) >= 0 ? (a || b || '') : b;
}

/**
 * The successor of clock `h` for device `deviceId`: same wall, counter + 1
 * (counter 999999 rolls over to wall + 1, counter 0). Always > h. Pure: it
 * does not touch any clock state. Throws when `h` is not a clock.
 */
export function successorHlc(h, deviceId) {
  const p = parseHlc(h);
  if (!p) throw new Error('successorHlc: not a clock: ' + h);
  let wall = p.wall;
  let counter = p.counter + 1;
  if (counter > MAX_COUNTER) { wall += 1; counter = 0; }
  return encodeHlc(wall, counter, deviceId);
}

/**
 * A clock for one device.
 * deviceId: non-empty string without whitespace. now: () => wall ms (default Date.now).
 * last: an HLC string this device issued before (e.g. after a restart); the
 *       clock starts at or above it, so it never repeats or goes back.
 */
export function createHlc({ deviceId, now, last } = {}) {
  if (typeof deviceId !== 'string' || !deviceId || /\s/.test(deviceId)) throw new Error('createHlc: deviceId is required');
  const clock = now || (() => Date.now());
  let l = 0;
  let c = 0;
  const seed = parseHlc(last);
  if (seed) { l = seed.wall; c = seed.counter; }

  function physical() {
    const pt = Math.floor(Number(clock()));
    return Number.isFinite(pt) && pt > 0 ? Math.min(pt, MAX_WALL) : 0;
  }
  function bump() {
    if (c > MAX_COUNTER) { l += 1; c = 0; }
  }
  function current() {
    return encodeHlc(l, c, deviceId);
  }

  function tick() {
    const pt = physical();
    if (pt > l) { l = pt; c = 0; } else { c += 1; }
    bump();
    return current();
  }

  function receive(remote) {
    const r = parseHlc(remote);
    const pt = physical();
    if (!r || r.wall > pt + MAX_FUTURE_MS) return tick();
    const nl = Math.max(l, r.wall, pt);
    if (nl === l && nl === r.wall) c = Math.max(c, r.counter) + 1;
    else if (nl === l) c += 1;
    else if (nl === r.wall) c = r.counter + 1;
    else c = 0;
    l = nl;
    bump();
    return current();
  }

  return {
    deviceId,
    tick,
    receive,
    /** The last issued value (no tick). */
    peek: current
  };
}
