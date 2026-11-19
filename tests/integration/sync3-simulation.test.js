// Phase 7 feature 3: multi-device convergence simulation over the fake Drive.
// 3 devices (+1 joining after compaction) do random interleaved adds, updates
// and deletes across every synced collection, with syncs at random times,
// offline periods, duplicate and out-of-order change delivery, 429s, a crash
// between createFile and ack, a rejected page token, compaction mid-way and
// clock jumps past the grace periods. After everyone syncs to quiescence all
// devices must hold IDENTICAL synced state, equal to last-writer-wins over
// every op ever pushed. Seeded, so a failure is reproducible by its seed.
import { describe, it, expect } from 'vitest';
import { createSim, addDevice, reopenDevice, syncedState, expectedState, quiesce, SYNCED } from '../helpers/syncSim.js';

const DAY = 24 * 60 * 60 * 1000;
const SIM_INTERVALS = {
  deviceFileMs: 0,
  compactThreshold: 6,
  compactCheckMs: 0,
  batchGraceMs: DAY,
  tombstoneGraceMs: DAY,
  deviceExpiryMs: 365 * DAY
};

async function randomWrite(sim, dev) {
  const coll = sim.pick(['clients', 'entries', 'expenses', 'invoices', 'clients', 'entries', 'settings']);
  if (coll === 'settings') {
    await dev.store.doc('settings/main').set({ rate: sim.int(200), currency: '$', nextInvoiceNumber: 1 + sim.int(50), by: dev.name });
    return;
  }
  const existing = (await dev.store.collection(coll).get()).docs.map((d) => d.id).sort();
  const r = sim.rand();
  if (!existing.length || r < 0.35) {
    // new id, or (sometimes) an id that exists or existed somewhere: a conflict / re-create
    const id = r < 0.08 && sim.allIds[coll].length ? sim.pick(sim.allIds[coll]) : coll[0] + '_' + (sim.idN++);
    if (sim.allIds[coll].indexOf(id) === -1) sim.allIds[coll].push(id);
    await dev.store.collection(coll).doc(id).set({ label: dev.name + '-' + sim.int(1000), amount: sim.int(10000) });
  } else if (r < 0.75) {
    await dev.store.collection(coll).doc(sim.pick(existing)).update({ label: dev.name + '-u' + sim.int(1000) });
  } else {
    await dev.store.collection(coll).doc(sim.pick(existing)).remove();
  }
}

async function runSimulation(seed, { steps = 220, joinMode = 'merge' } = {}) {
  const sim = createSim(seed, { intervals: SIM_INTERVALS });
  sim.idN = 1;
  sim.allIds = { clients: [], entries: [], expenses: [], invoices: [] };
  const faults = { duplicateChanges: 0.3, shuffleChanges: true, pageSize: 3 };
  const a = await addDevice(sim, 'A', { skew: 0, transport: faults });
  const b = await addDevice(sim, 'B', { skew: 1500, transport: faults });
  const c = await addDevice(sim, 'C', { skew: -2500, transport: faults });

  // A has data before sync; B is empty; C has data but chooses Replace.
  for (let i = 0; i < 4; i++) await randomWrite(sim, a);
  await c.store.collection('clients').doc('c_local_only').set({ label: 'dropped by replace' });
  await c.store.doc('state/timer').set({ status: 'running', startedAt: 'C' });
  await a.engine.connect({ mode: 'merge' });
  await b.engine.connect({ mode: 'merge' });
  await c.engine.connect({ mode: 'replace' });
  expect((await syncedState(c)).clients.c_local_only).toBeUndefined();
  expect((await c.store.doc('state/timer').get()).data().status).toBe('running');

  let crashed = false;
  let tokenRejected = false;
  let compacted = false;
  let joiner = null;
  for (let step = 0; step < steps; step++) {
    sim.ms += sim.int(20000);
    const active = sim.devices;
    const dev = sim.pick(active);
    const r = sim.rand();
    if (r < 0.42) await randomWrite(sim, dev);
    else if (r < 0.72) await dev.engine.syncNow();
    else if (r < 0.77) dev.transport.offline = !dev.transport.offline;
    else if (r < 0.80) dev.transport.failNext({ status: sim.pick([429, 500, 503, 403]) });
    else if (r < 0.84) await dev.store.doc('state/timer').set({ status: 'running', startedAt: String(sim.ms) });
    else if (r < 0.86) sim.ms += 2 * DAY; // past batch and tombstone grace
    else if (r < 0.88 && !dev.transport.offline) {
      // crash between createFile and ackOutbox
      await randomWrite(sim, dev);
      dev.transport.crashAfterCreate = true;
      await dev.engine.syncNow();
      if (!dev.transport.crashAfterCreate) crashed = true;
      dev.transport.crashAfterCreate = false;
      await reopenDevice(sim, dev);
    } else if (r < 0.9) {
      sim.drive.invalidateTokens();
      tokenRejected = true;
    } else {
      await dev.engine.syncNow();
    }

    if (step === Math.floor(steps / 2)) {
      const online = sim.devices.find((d) => !d.transport.offline) || a;
      online.transport.offline = false;
      await online.engine.syncNow();
      compacted = (await online.engine.compactNow()) || compacted;
      sim.ms += 2 * DAY;
    }
    if (step === Math.floor((steps * 2) / 3)) {
      // a brand-new device joins after compaction, with some local data of its own
      joiner = await addDevice(sim, 'D', { skew: 700, transport: faults });
      await joiner.store.collection('entries').doc('e_joiner').set({ label: 'joiner entry', amount: 1 });
      await joiner.store.doc('state/timer').set({ status: 'stopped' });
      await joiner.engine.connect({ mode: joinMode });
    }
  }

  // Make sure the rare events happened at least once in every run.
  if (!crashed) {
    const d = sim.devices[0];
    d.transport.offline = false;
    d.transport.clearFailures();
    await randomWrite(sim, d);
    d.transport.crashAfterCreate = true;
    await d.engine.syncNow();
    crashed = !d.transport.crashAfterCreate;
    await reopenDevice(sim, d);
  }
  if (!tokenRejected) sim.drive.invalidateTokens();

  await quiesce(sim);
  return { sim, crashed, compacted, joiner };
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

describe('multi-device convergence (seeded random interleavings)', () => {
  for (const seed of [1, 7, 42, 1234, 99991, 31337, 8, 2026]) {
    it('seed ' + seed + ': all devices end with identical synced state = LWW over every pushed op', async () => {
      const { sim, crashed, compacted, joiner } = await runSimulation(seed, { steps: 400, joinMode: seed % 2 ? 'merge' : 'replace' });
      expect(crashed).toBe(true);
      expect(compacted).toBe(true);
      expect(joiner).not.toBe(null);
      const state = await assertConverged(sim);
      const total = SYNCED.reduce((n, c) => n + Object.keys(state[c]).length, 0);
      expect(total).toBeGreaterThan(0);
      // local-only docs differ freely
      const timers = await Promise.all(sim.devices.map(async (d) => JSON.stringify((await d.store.doc('state/timer').get()).data() || null)));
      expect(new Set(timers).size).toBeGreaterThan(1);
      // the joiner's own local entry is published by merge, never by replace
      expect(sim.pushed.some((op) => op.id === 'e_joiner')).toBe(seed % 2 === 1);
      // compaction happened and old batches were cleaned up
      expect(sim.drive.list('snapshot-').length).toBeGreaterThanOrEqual(1);
      expect(sim.drive.stats.deletes).toBeGreaterThan(0);
    }, 60000);
  }

  it('a second brand-new device joining after everything converged gets the same state from snapshot + batches', async () => {
    const { sim } = await runSimulation(5150, { steps: 150 });
    const late = await addDevice(sim, 'Late', { transport: { duplicateChanges: 0.5, shuffleChanges: true, pageSize: 2 } });
    await late.engine.connect({ mode: 'replace' });
    await quiesce(sim);
    await assertConverged(sim);
  }, 60000);
});
