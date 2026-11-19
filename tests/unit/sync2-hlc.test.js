// Phase 7 step 2: hybrid logical clock (pure).
import { describe, it, expect } from 'vitest';
import { createHlc, compareHlc, encodeHlc, parseHlc, isHlc, maxHlc, MAX_FUTURE_MS } from '../../src/sync/hlc.js';

const T0 = 1763550000000;
function fakeClock(start = T0) {
  const c = { t: start, now: () => c.t };
  return c;
}

describe('hlc encoding', () => {
  it('is fixed width and round-trips', () => {
    const s = encodeHlc(T0, 3, 'abcd');
    expect(s).toBe('1763550000000-000003-abcd');
    expect(parseHlc(s)).toEqual({ wall: T0, counter: 3, deviceId: 'abcd' });
    expect(encodeHlc(5, 0, 'x')).toBe('0000000000005-000000-x');
  });

  it('rejects malformed strings', () => {
    for (const bad of [null, undefined, 1, '', 'abc', '1763550000000-3-abcd', '1763550000000-000003-', '176355000000-000003-a']) {
      expect(isHlc(bad)).toBe(false);
      expect(parseHlc(bad)).toBe(null);
    }
  });

  it('string order equals clock order (wall, counter, deviceId)', () => {
    const list = [
      encodeHlc(T0 + 1, 0, 'a'),
      encodeHlc(T0, 10, 'a'),
      encodeHlc(T0, 2, 'b'),
      encodeHlc(T0, 2, 'a'),
      encodeHlc(999, 999999, 'z')
    ];
    const sorted = list.slice().sort(compareHlc);
    expect(sorted).toEqual([list[4], list[3], list[2], list[1], list[0]]);
  });

  it('compareHlc and maxHlc treat a missing value as lowest', () => {
    const a = encodeHlc(T0, 0, 'a');
    expect(compareHlc(a, a)).toBe(0);
    expect(compareHlc(undefined, a)).toBe(-1);
    expect(compareHlc(a, '')).toBe(1);
    expect(compareHlc(null, undefined)).toBe(0);
    expect(maxHlc(a, undefined)).toBe(a);
    expect(maxHlc(undefined, a)).toBe(a);
    expect(maxHlc(undefined, undefined)).toBe('');
    expect(maxHlc(a, encodeHlc(T0, 1, 'a'))).toBe(encodeHlc(T0, 1, 'a'));
  });
});

describe('hlc tick', () => {
  it('requires a deviceId', () => {
    expect(() => createHlc({})).toThrow();
    expect(() => createHlc({ deviceId: 'a b' })).toThrow();
  });

  it('uses the wall clock, and the counter within one millisecond', () => {
    const c = fakeClock();
    const h = createHlc({ deviceId: 'dev1', now: c.now });
    expect(h.tick()).toBe(encodeHlc(T0, 0, 'dev1'));
    expect(h.tick()).toBe(encodeHlc(T0, 1, 'dev1'));
    c.t += 5;
    expect(h.tick()).toBe(encodeHlc(T0 + 5, 0, 'dev1'));
    expect(h.peek()).toBe(encodeHlc(T0 + 5, 0, 'dev1'));
  });

  it('is strictly monotonic even when the wall clock jumps back', () => {
    const c = fakeClock();
    const h = createHlc({ deviceId: 'd', now: c.now });
    const seen = [h.tick()];
    c.t -= 60 * 60 * 1000; // an hour back
    for (let i = 0; i < 5; i++) seen.push(h.tick());
    c.t = T0 + 10;
    seen.push(h.tick());
    for (let i = 1; i < seen.length; i++) expect(compareHlc(seen[i], seen[i - 1])).toBe(1);
    expect(parseHlc(seen[3])).toEqual({ wall: T0, counter: 3, deviceId: 'd' });
    expect(parseHlc(seen.at(-1))).toEqual({ wall: T0 + 10, counter: 0, deviceId: 'd' });
  });

  it('starts at or above `last` after a restart, even with a wall clock behind it', () => {
    const c = fakeClock(T0 - 1000);
    const last = encodeHlc(T0, 7, 'd');
    const h = createHlc({ deviceId: 'd', now: c.now, last });
    expect(h.tick()).toBe(encodeHlc(T0, 8, 'd'));
  });

  it('a counter overflow advances the wall part by 1 ms', () => {
    const c = fakeClock();
    const h = createHlc({ deviceId: 'd', now: c.now, last: encodeHlc(T0, 999999, 'd') });
    expect(h.tick()).toBe(encodeHlc(T0 + 1, 0, 'd'));
  });
});

describe('hlc receive', () => {
  it('adopts a remote clock ahead of it and stays above it', () => {
    const c = fakeClock();
    const h = createHlc({ deviceId: 'a', now: c.now });
    h.tick();
    const remote = encodeHlc(T0 + 5000, 4, 'b');
    const got = h.receive(remote);
    expect(got).toBe(encodeHlc(T0 + 5000, 5, 'a'));
    expect(compareHlc(h.tick(), remote)).toBe(1);
  });

  it('equal walls: counter = max(local, remote) + 1', () => {
    const c = fakeClock();
    const h = createHlc({ deviceId: 'a', now: c.now, last: encodeHlc(T0 + 100, 2, 'a') });
    expect(h.receive(encodeHlc(T0 + 100, 9, 'b'))).toBe(encodeHlc(T0 + 100, 10, 'a'));
    expect(h.receive(encodeHlc(T0 + 100, 1, 'b'))).toBe(encodeHlc(T0 + 100, 11, 'a'));
  });

  it('a remote clock behind it only bumps the counter (or follows the wall clock)', () => {
    const c = fakeClock();
    const h = createHlc({ deviceId: 'a', now: c.now });
    h.tick();
    expect(h.receive(encodeHlc(T0 - 5000, 50, 'b'))).toBe(encodeHlc(T0, 1, 'a'));
    c.t += 3;
    expect(h.receive(encodeHlc(T0 - 5000, 50, 'b'))).toBe(encodeHlc(T0 + 3, 0, 'a'));
  });

  it('tolerates skew: a device behind by an hour still orders after what it received', () => {
    const fast = fakeClock(T0 + 60 * 60 * 1000);
    const slow = fakeClock(T0);
    const A = createHlc({ deviceId: 'fast', now: fast.now });
    const B = createHlc({ deviceId: 'slow', now: slow.now });
    const a1 = A.tick();
    B.receive(a1);
    const b1 = B.tick();
    expect(compareHlc(b1, a1)).toBe(1);
    A.receive(b1);
    expect(compareHlc(A.tick(), b1)).toBe(1);
  });

  it('never goes backwards on receive', () => {
    const c = fakeClock();
    const h = createHlc({ deviceId: 'a', now: c.now });
    let prev = h.tick();
    for (const r of [encodeHlc(T0 + 9, 0, 'b'), encodeHlc(T0 - 9, 0, 'b'), 'garbage', encodeHlc(T0 + 9, 0, 'b')]) {
      const v = h.receive(r);
      expect(compareHlc(v, prev)).toBe(1);
      prev = v;
    }
  });

  it('future clip: a remote wall more than 24 h ahead is not adopted', () => {
    const c = fakeClock();
    const h = createHlc({ deviceId: 'a', now: c.now });
    const far = encodeHlc(T0 + MAX_FUTURE_MS + 1, 0, 'b');
    expect(h.receive(far)).toBe(encodeHlc(T0, 0, 'a'));
    expect(parseHlc(h.tick()).wall).toBe(T0);
    const nearEdge = encodeHlc(T0 + MAX_FUTURE_MS, 0, 'b');
    expect(parseHlc(h.receive(nearEdge)).wall).toBe(T0 + MAX_FUTURE_MS);
  });
});
