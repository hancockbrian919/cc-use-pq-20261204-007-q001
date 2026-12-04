import assert from 'node:assert/strict';
import { test } from 'node:test';
import { at, evidence, observation, plan, protocol } from '../examples/fixture.mjs';
import { inspectState } from '../inspection/invariants.mjs';
import { stamp } from '../protocol/value.mjs';
import { setup } from './support.mjs';

// proc-2 changes the unit, measurement conditions and validity while keeping the
// loss threshold numerically identical. Equal-looking readings must not be reused.
const proc2 = {
  version: 2, starts: at(45), ends: at(900),
  measures: {
    latency: { unit: 'us', method: '往返时延，单次取样', conditions: '满负载，高温', threshold: 25000 },
    loss: { unit: 'per-10000', method: '帧丢失率，按万分比计', conditions: '持续五分钟', threshold: 10 },
  },
};

const recertification = (f, pkg, id = 'recert', seconds = 46) => ({
  kind: 'recertify-release', release: pkg.id, note: '新版规程复检',
  inspection: evidence(f.known.inspector, 'inspector', {
    release: pkg.id, manifest: pkg.manifest, signedAt: at(seconds - 1),
    baseline: stamp({ local: 'reference' }), measurements: { latency: 19000, loss: 3 },
    checks: ['isolation', 'format', 'startup'].map((check) => ({ check, passed: true })),
    protocol: 'proc-2', note: '按新版规程复测',
  }),
});

test('protocols carry unit, conditions and validity; overlapping or backdated windows are refused', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const before = f.checkpoint();
  assert.throws(() => f.put('proc-overlap', 'admin', 2, protocol({ starts: at(5), ends: at(300) })), { code: 'protocol_overlap' });
  assert.throws(() => f.put('proc-past', 'admin', 2, protocol({ version: 2, starts: at(1), ends: at(300) })), { code: 'protocol_window' });
  const draft = protocol({ version: 2, starts: at(5), ends: at(300) });
  draft.measures.loss = { ...draft.measures.loss, unit: 'ms' };
  assert.throws(() => f.put('proc-unit', 'admin', 2, draft), { code: 'choice' });
  delete draft.measures.latency.conditions;
  assert.throws(() => f.put('proc-cond', 'admin', 2, draft), { code: 'field_required' });
  assert.deepEqual(f.checkpoint(), before);
  const view = f.view('protocol', { protocol: 'proc-1' }, 10);
  assert.equal(view.applicable, true);
  assert.deepEqual(view.calibers.map((row) => [row.channel, row.unit, row.threshold]),
    [['latency', 'ms', 25], ['loss', 'per-10000', 10]]);
  assert.equal(f.view('protocol', { protocol: 'proc-1' }, 2000).applicable, false);
});

test('a release certificate only covers the procedure it was signed under', (t) => {
  const f = setup(':memory:', { protocolChange: { ends: at(40) } });
  t.after(() => f.db.close());
  const pkg = f.accept('rel-a', 1);
  const work = f.propose('work', pkg.id, 10);
  f.approve(work);
  f.put('proc-2', 'admin', 44, protocol(proc2));
  assert.throws(() => f.stage(work, 'bench-a', pkg, 45), { code: 'plan_scope' });
  const current = f.view('release-evidence', { release: pkg.id }, 47);
  assert.equal(current.coverage, null);
  assert.equal(current.activeProtocol, 'proc-2');
  assert.equal(current.protocol, 'proc-1');
  assert.equal(current.verified, true);
});

test('a staged bench that never started needs a fresh re-confirmation before any start', (t) => {
  const f = setup(':memory:', { protocolChange: { ends: at(40) } });
  t.after(() => f.db.close());
  const pkg = f.accept('rel-a', 1);
  const work = f.propose('work', pkg.id, 10, { ends: at(300) });
  f.approve(work);
  f.stage(work, 'bench-a', pkg, 20, 'dual');
  f.put('proc-2', 'admin', 44, protocol(proc2));
  f.put('recert', 'admin', 46, recertification(f, pkg));
  const recheck = { kind: 'recertify-station', plan: work.id, station: 'bench-a',
    stage: 'stage-work-bench-a', protocol: 'proc-2', note: '独立确认预装可沿用' };
  assert.throws(() => f.put('self-recheck', 'operator', 47, { ...recheck, kind: 'recertify-station' }), { code: 'scope' });
  assert.throws(() => f.put('owner-recheck', 'planner', 47, recheck), { code: 'scope' });
  assert.throws(() => f.activate(work, 'bench-a', 47), { code: 'activation_recertification' });
  f.put('recheck', 'controller', 47, recheck);
  const started = f.activate(work, 'bench-a', 48);
  assert.equal(started.protocol, 'proc-2');
  assert.equal(f.view('station', { station: 'bench-a' }, 48).trial.protocol, 'proc-2');
  assert.equal(f.view('station', { station: 'bench-a' }, 48).slots.b.release, pkg.id);
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
});

test('readings from an earlier procedure cannot be submitted under a later one', (t) => {
  const f = setup(':memory:', { protocolChange: { ends: at(40) } });
  t.after(() => f.db.close());
  const pkg = f.accept('rel-a', 1);
  f.put('proc-2', 'admin', 44, protocol(proc2));
  f.put('recert', 'admin', 46, recertification(f, pkg));
  const work = f.propose('wide', pkg.id, 47, { protocol: 'proc-2', starts: at(48), ends: at(300) });
  f.approve(work, 47);
  f.stage(work, 'bench-a', pkg, 48);
  const trial = f.activate(work, 'bench-a', 48);
  assert.equal(trial.protocol, 'proc-2');
  assert.throws(() => f.put('old-reading', 'operator', 49,
    observation(f.known['bench-a'], { ...trial, protocol: 'proc-1' }, pkg.id, 'latency', 49, { value: 24 }))
    , { code: 'protocol_mismatch' });
  f.observe(trial, pkg.id, 'latency', 49, { value: 24000 }, 49);
  f.observe(trial, pkg.id, 'loss', 49, { value: 9 }, 49);
  f.observe(trial, pkg.id, 'profile', 49, { manifest: pkg.manifest, isolated: true }, 49);
  assert.equal(f.confirm(trial, 50).protocol, 'proc-2');
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
});

test('a pilot confirmed under the old procedure keeps its slot but expansion needs current field evidence', (t) => {
  const f = setup(':memory:', { protocolChange: { ends: at(40) } });
  t.after(() => f.db.close());
  const pkg = f.accept('rel-a', 1);
  const work = f.propose('wide', pkg.id, 10, { ends: at(30) });
  f.approve(work);
  f.stage(work, 'bench-a', pkg, 20);
  const old = f.activate(work, 'bench-a', 21);
  f.sample(old, pkg, 22);
  assert.equal(f.confirm(old, 25).protocol, 'proc-1');
  const confirmedSlot = f.view('slot-custody', { station: 'bench-a', slot: 'b' }, 26);
  assert.equal(confirmedSlot.proof.protocol, 'proc-1');

  f.put('proc-2', 'admin', 44, protocol(proc2));
  f.put('recert', 'admin', 46, recertification(f, pkg));
  const later = f.propose('later', pkg.id, 47, { protocol: 'proc-2', starts: at(48), ends: at(600) });
  f.approve(later, 47);
  assert.throws(() => f.expand(later, 49), { code: 'expansion_evidence' });
  assert.throws(() => f.supplement(later, 'bench-a', 'proc-1', 49, { latency: 20, loss: 2 }, 48),
    { code: 'protocol_period' });
  assert.throws(() => f.supplement(later, 'bench-b', 'proc-2', 49, { latency: 24000, loss: 4 }, 48),
    { code: 'evidence_configuration' });
  assert.throws(() => f.supplement(later, 'bench-a', 'proc-2', 49, { latency: 24000, loss: 4 }, 12),
    { code: 'evidence_time' });
  const kept = f.supplement(later, 'bench-a', 'proc-2', 50, { latency: 24000, loss: 4 }, 49);
  assert.equal(kept.passed, true);
  const expanded = f.expand(later, 51);
  assert.equal(expanded.protocol, 'proc-2');
  assert.equal(expanded.evidence[0].basis, 'field-supplement');
  assert.equal(expanded.evidence[0].confirmedProtocol, 'proc-1');
  assert.equal(expanded.evidence[0].supplement, kept.digest);
  assert.equal(f.view('plan', { plan: later.id }, 51).status, 'expanded');
  assert.equal(f.view('trial-proof', { plan: work.id, station: 'bench-a' }, 51).protocol, 'proc-1');
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
});

test('a completed trial keeps its original procedure after the family window closes', (t) => {
  const f = setup(':memory:', { protocolChange: { ends: at(40) } });
  t.after(() => f.db.close());
  const pkg = f.accept('rel-a', 1);
  const work = f.propose('work', pkg.id, 10, { ends: at(35) });
  f.approve(work);
  f.stage(work, 'bench-a', pkg, 20);
  const trial = f.activate(work, 'bench-a', 21);
  f.sample(trial, pkg, 22);
  assert.equal(f.confirm(trial, 25).protocol, 'proc-1');
  f.put('proc-2', 'admin', 44, protocol(proc2));
  assert.equal(f.view('trial-proof', { plan: work.id, station: 'bench-a' }, 47).protocol, 'proc-1');
  assert.equal(f.view('protocol', { protocol: 'proc-1' }, 47).applicable, false);
  assert.equal(f.view('protocol', { protocol: 'proc-2' }, 47).applicable, true);
  const prior = f.db.asOf('audit', 3);
  assert.equal(inspectState(prior.state, 'audit').status, 'consistent');
});

test('insufficient supplementary evidence neither passes nor erases the earlier confirmation', (t) => {
  const f = setup(':memory:', { protocolChange: { ends: at(40) } });
  t.after(() => f.db.close());
  const pkg = f.accept('rel-a', 1);
  const work = f.propose('wide', pkg.id, 10, { ends: at(30) });
  f.approve(work);
  f.stage(work, 'bench-a', pkg, 20);
  const old = f.activate(work, 'bench-a', 21);
  f.sample(old, pkg, 22);
  f.confirm(old, 25);
  f.put('proc-2', 'admin', 44, protocol(proc2));
  f.put('recert', 'admin', 46, recertification(f, pkg));
  const later = f.propose('later', pkg.id, 47, { protocol: 'proc-2', starts: at(48), ends: at(600) });
  f.approve(later, 47);
  assert.equal(f.supplement(later, 'bench-a', 'proc-2', 50, { latency: 26000, loss: 4 }, 49).passed, false);
  assert.throws(() => f.expand(later, 51), { code: 'expansion_evidence' });
  assert.equal(f.view('station', { station: 'bench-a' }, 51).floor, 1);
  const proof = f.view('trial-proof', { plan: work.id, station: 'bench-a' }, 51);
  assert.equal(proof.status, 'confirmed');
  assert.equal(proof.verified, true);
});
