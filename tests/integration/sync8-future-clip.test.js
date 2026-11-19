// Phase 7 feature 8 fix (protocol-v1.md 6.1, former open issue 17.1): the
// local-write clock rule. A local write MUST get an hlc strictly greater than
// the doc's current clock, even when that clock is more than 24 h in the
// future (future clip): the write then takes the successor of the current
// clock (same wall, counter + 1, this deviceId). The device clock itself is
// never moved to the far-future wall.
//
// Multi-device simulation: one device's wall clock is 3 days ahead. Devices
// must converge to LWW over every pushed op, later local edits on the other
// devices must win, and their clocks must stay near their own wall time.
import { describe, it, expect } from 'vitest';
import { successorHlc, encodeHlc, parseHlc, compareHlc, MAX_FUTURE_MS } from '../../src/sync/hlc.js';
import { createSim, addDevice, reopenDevice, syncedState, expectedState, quiesce, SYNCED } from '../helpers/syncSim.js';

const DAY = 24 * 60 * 60 * 1000;

describe('successorHlc', () => {
  it('same wall, counter + 1, the given deviceId; always greater', () => {
    const h = encodeHlc(1763722800000, 7, 'ffffffffffffffff');
    const s = successorHlc(h, '0000000000000000');
    expect(s).toBe(encodeHlc(1763722800000, 8, '0000000000000000'));
    expect(compareHlc(s, h)).toBe(1); // even though the deviceId sorts lower
  });

  it('counter 999999 rolls the wall over by 1 ms', () => {
    expect(successorHlc(encodeHlc(1763722800000, 999999, 'b'), 'a')).toBe(encodeHlc(1763722800001, 0, 'a'));
  });

  it('throws on a value that is not a clock', () => {
    expect(() => successorHlc('nope', 'a')).toThrow();
    expect(() => successorHlc('', 'a')).toThrow();
  });
});

const SIM_INTERVALS = {
  deviceFileMs: 0,
  compactThreshold: 6,
  compactCheckMs: 0,
  batchGraceMs: DAY,
  tombstoneGraceMs: DAY,
  deviceExpiryMs: 365 * DAY
};

async function randomWrite(sim, dev) {
  const coll = sim.pick(['clients', 'entries', 'expenses', 'invoices', 'clients', 'settings']);
  if (coll === 'settings') {
    await dev.store.doc('settings/main').set({ rate: sim.int(200), by: dev.name });
    return;
  }
  const existing = (await dev.store.collection(coll).get()).docs.map((d) => d.id).sort();
  const r = sim.rand();
  if (!existing.length || r < 0.3) {
    const id = r < 0.1 && sim.allIds[coll].length ? sim.pick(sim.allIds[coll]) : coll[0] + '_' + (sim.idN++);
    if (sim.allIds[coll].indexOf(id) === -1) sim.allIds[coll].push(id);
    await dev.store.collection(coll).doc(id).set({ label: dev.name + '-' + sim.int(1000) });
  } else if (r < 0.8) {
    await dev.store.collection(coll).doc(sim.pick(existing)).update({ label: dev.name + '-u' + sim.int(1000) });
  } else {
    await dev.store.collection(coll).doc(sim.pick(existing)).remove();
  }
}

async function assertConverged(sim) {
  const states = [];
  for (const d of sim.devices) {
    expect(d.sync.outboxSize(), d.name + ' outbox').toBe(0);
    expect(d.engine.status().state, d.name + ' state').toBe('idle');
    states.push(await syncedState(d));
  }
  for (let i = 1; i < states.length; i++) expect(states[i], sim.devices[i].name + ' vs ' + sim.devices[0].name).toEqual(states[0]);
  expect(states[0]).toEqual(expectedState(sim.pushed));
  return states[0];
}

/** Every synced doc whose _hlc wall is more than 24 h ahead of the true time. */
function farFutureDocs(state, ms) {
  const out = [];
  SYNCED.forEach((c) => Object.keys(state[c]).forEach((id) => {
    if (parseHlc(state[c][id]._hlc).wall > ms + MAX_FUTURE_MS) out.push({ c, id, hlc: state[c][id]._hlc });
  }));
  return out.sort((a, b) => (a.c + a.id < b.c + b.id ? -1 : 1));
}

function expectClockNearWall(dev, ms) {
  // the device clock was never dragged to the skewed device's wall
  expect(parseHlc(dev.sync.currentHlc()).wall, dev.name + ' clock').toBeLessThanOrEqual(ms + dev.skew + MAX_FUTURE_MS);
}

async function runSkewSimulation(seed, steps) {
  const sim = createSim(seed, { intervals: SIM_INTERVALS });
  sim.idN = 1;
  sim.allIds = { clients: [], entries: [], expenses: [], invoices: [] };
  const faults = { duplicateChanges: 0.3, shuffleChanges: true, pageSize: 3 };
  const a = await addDevice(sim, 'A', { skew: 0, transport: faults });
  const b = await addDevice(sim, 'B', { skew: 1500, transport: faults });
  const s = await addDevice(sim, 'S', { skew: 3 * DAY, transport: faults }); // wall clock 3 days ahead
  for (let i = 0; i < 3; i++) await randomWrite(sim, a);
  for (let i = 0; i < 3; i++) await randomWrite(sim, s);
  await a.engine.connect({ mode: 'merge' });
  await s.engine.connect({ mode: 'merge' });
  await b.engine.connect({ mode: 'merge' });

  for (let step = 0; step < steps; step++) {
    sim.ms += sim.int(20000);
    const dev = sim.pick(sim.devices);
    const r = sim.rand();
    if (r < 0.5) await randomWrite(sim, dev);
    else if (r < 0.85) await dev.engine.syncNow();
    else if (r < 0.9) dev.transport.offline = !dev.transport.offline;
    else if (r < 0.93) dev.transport.failNext({ status: sim.pick([429, 500, 503]) });
    else if (r < 0.95) await reopenDevice(sim, dev); // restart: the clock is rebuilt from stored clocks
    else await dev.engine.syncNow();
  }
  await quiesce(sim);
  return { sim, a, b, s };
}

describe('clock skew > 24 h: convergence and later local edits win', () => {
  for (const seed of [3, 17, 404, 2027]) {
    it('seed ' + seed + ': converges; edits/deletes by the non-skewed devices beat the far-future versions', async () => {
      const { sim, a, b, s } = await runSkewSimulation(seed, 160);
      let state = await assertConverged(sim);
      const far = farFutureDocs(state, sim.ms);
      expect(far.length).toBeGreaterThan(0); // the skewed device really wrote far-future docs
      expectClockNearWall(a, sim.ms);
      expectClockNearWall(b, sim.ms);

      // Later local edits on A and B (wall clocks 3 days behind S) to S's docs.
      const edits = far.filter((x, i) => i % 2 === 0);
      const deletes = far.filter((x, i) => i % 2 === 1);
      for (const x of edits) await a.store.collection(x.c).doc(x.id).update({ label: 'A wins ' + x.id });
      for (const x of deletes) await b.store.collection(x.c).doc(x.id).remove();
      // and a re-edit on A of one of them, twice (successor of a successor)
      if (edits.length) {
        await a.store.collection(edits[0].c).doc(edits[0].id).update({ label: 'A wins again' });
        await a.store.collection(edits[0].c).doc(edits[0].id).update({ label: 'A wins last' });
      }
      [...a.sync.drainOutbox(), ...b.sync.drainOutbox()].forEach((op) => {
        const before = far.find((x) => x.c === op.collection && x.id === op.id);
        if (before) expect(compareHlc(op.hlc, before.hlc), op.collection + '/' + op.id).toBe(1);
      });
      sim.ms += 60000;
      await quiesce(sim);
      state = await assertConverged(sim);
      edits.forEach((x, i) => {
        const doc = state[x.c][x.id];
        expect(doc, x.c + '/' + x.id).toBeDefined();
        expect(doc.label).toBe(i === 0 ? 'A wins last' : 'A wins ' + x.id);
        expect(parseHlc(doc._hlc).deviceId).toBe(parseHlc(a.sync.currentHlc()).deviceId);
      });
      deletes.forEach((x) => expect(state[x.c][x.id], x.c + '/' + x.id).toBeUndefined());
      // the protection is kept: A's and B's clocks never adopted S's wall
      expectClockNearWall(a, sim.ms);
      expectClockNearWall(b, sim.ms);
      // and after a restart either
      await reopenDevice(sim, a);
      expectClockNearWall(a, sim.ms);
    }, 60000);
  }
});
