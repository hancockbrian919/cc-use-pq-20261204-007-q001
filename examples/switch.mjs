import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { at, directory, evidence, keyPair, keyReceipt, observation, packageDocuments, plan, protocol, roster } from './fixture.mjs';
import { stamp } from '../protocol/value.mjs';

// Same numeric thresholds as proc-1 for loss, but a different unit and measurement
// condition for latency. Equal-looking readings are therefore not equal quality.
const proc2 = {
  version: 2, starts: at(45), ends: at(900),
  measures: {
    latency: { unit: 'us', method: '往返时延，单次取样', conditions: '满负载，高温', threshold: 25000 },
    loss: { unit: 'per-10000', method: '帧丢失率，按万分比计', conditions: '持续五分钟', threshold: 10 },
  },
};

const entry = fileURLToPath(new URL('../cli/bench.mjs', import.meta.url));

directory((location) => {
  const file = join(location, 'bench.sqlite');
  const run = (action, actor, args, data, exit = 0) => {
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', entry, file, action, actor, ...args], {
      input: data === undefined ? '' : JSON.stringify(data), encoding: 'utf8',
    });
    assert.equal(result.status, exit, result.stderr);
    return JSON.parse(exit === 0 ? result.stdout : result.stderr);
  };
  const put = (id, actor, seconds, action) => run('submit', actor, [at(seconds), id, '-'], action).answer;
  const view = (actor, seconds, name, args) => run('query', actor, [at(seconds), '-'], { view: name, args });

  run('init', 'admin', [at(0), 'init', '-'], roster());
  put('proc-1', 'admin', 1, protocol({ ends: at(40) }));
  const keys = Object.fromEntries(['supplier', 'inspector', 'bench-a', 'bench-b', 'bench-c'].map((id) => [id, keyPair(id + '-key')]));
  for (const [id, key] of Object.entries(keys)) put(key.id, 'admin', 1, keyReceipt(id.startsWith('bench-') ? 'station' : id, key));
  for (const id of ['bench-a', 'bench-b', 'bench-c']) {
    put(id, 'planner', 2, { kind: 'enroll-station', pool: 'east', label: '合成台架 ' + id, key: keys[id].id });
  }

  // First activity under proc-1 finishes a pilot trial and confirms its slot.
  const material = packageDocuments('rel-a', 3, keys.supplier, keys.inspector);
  const accepted = put('rel-a', 'admin', 8, material.action);
  const pilot = put('pilot', 'planner', 10, plan(accepted.id, { protocol: 'proc-1', starts: at(20), ends: at(35) }));
  put('pilot-approval', 'controller', 11, { kind: 'approve-plan', plan: pilot.id,
    fingerprint: pilot.fingerprint, note: '逐项核准' });
  put('stage-a', 'operator', 20, { kind: 'stage', plan: 'pilot', station: 'bench-a', files: material.files });
  const started = put('trial-a', 'operator', 21, { kind: 'activate', plan: 'pilot', station: 'bench-a', stage: 'stage-a' });
  assert.equal(started.protocol, 'proc-1');
  put('obs-latency', 'operator', 23, observation(keys['bench-a'], started, 'rel-a', 'latency', 23, { value: 21 }));
  put('obs-profile', 'operator', 24, observation(keys['bench-a'], started, 'rel-a', 'profile', 22, { manifest: accepted.manifest, isolated: true }));
  put('obs-loss', 'operator', 24, observation(keys['bench-a'], started, 'rel-a', 'loss', 24, { value: 1 }));
  const confirmed = put('confirm-a', 'controller', 26, { kind: 'confirm', station: 'bench-a',
    trial: started.trial, nonce: started.nonce, note: '独立确认旧规程试启' });
  assert.equal(confirmed.floor, 3);
  assert.equal(confirmed.protocol, 'proc-1');
  const checkpoint = run('audit', 'audit', []);

  // The switch is approved with an explicit start; it does not retroactively change
  // the completed confirmation.
  put('proc-2', 'admin', 44, protocol(proc2));
  put('recert', 'admin', 47, { kind: 'recertify-release', release: 'rel-a', note: '新版规程复检',
    inspection: evidence(keys.inspector, 'inspector', {
      release: 'rel-a', manifest: accepted.manifest, signedAt: at(46), baseline: stamp({ local: 'reference' }),
      measurements: { latency: 19000, loss: 3 },
      checks: ['isolation', 'format', 'startup'].map((check) => ({ check, passed: true })),
      protocol: 'proc-2', note: '按新版规程复测',
    }) });
  const current = view('audit', 47, 'release-evidence', { release: 'rel-a' });
  assert.equal(current.verified, true);
  assert.equal(current.coverage.basis, 'recertification');
  assert.equal(current.activeProtocol, 'proc-2');

  // Expansion under proc-2 uses the same confirmed configuration but requires
  // fresh field evidence for the new procedure; the old trial stays intact.
  const next = put('next', 'planner', 48, plan(accepted.id, { protocol: 'proc-2', starts: at(48), ends: at(300),
    stations: ['bench-a', 'bench-b', 'bench-c'], pilots: ['bench-a'] }));
  put('next-approval', 'controller', 48, { kind: 'approve-plan', plan: next.id,
    fingerprint: next.fingerprint, note: '新规程工作单' });
  const refused = run('submit', 'controller', [at(50), 'expand-early', '-'], { kind: 'expand-plan', plan: next.id, note: '无补测' }, 1);
  assert.equal(refused.code, 'expansion_evidence');
  const supplement = put('suppl-a', 'operator', 51, { kind: 'supplement', plan: next.id, station: 'bench-a',
    procedure: 'proc-2', capturedAt: at(50), evidence: { latency: 24000, loss: 4 } });
  assert.equal(supplement.passed, true);
  const expanded = put('expand', 'controller', 52, { kind: 'expand-plan', plan: next.id, note: '已核对补测' });
  assert.equal(expanded.protocol, 'proc-2');
  assert.equal(expanded.evidence[0].basis, 'field-supplement');
  assert.equal(expanded.evidence[0].confirmedProtocol, 'proc-1');

  put('stage-b', 'operator', 53, { kind: 'stage', plan: 'next', station: 'bench-b', files: material.files });
  const trialB = put('trial-b', 'operator', 54, { kind: 'activate', plan: 'next', station: 'bench-b', stage: 'stage-b' });
  assert.equal(trialB.protocol, 'proc-2');
  put('obs2-latency', 'operator', 55, observation(keys['bench-b'], trialB, 'rel-a', 'latency', 55, { value: 24000 }));
  put('obs2-profile', 'operator', 56, observation(keys['bench-b'], trialB, 'rel-a', 'profile', 55, { manifest: accepted.manifest, isolated: true }));
  put('obs2-loss', 'operator', 56, observation(keys['bench-b'], trialB, 'rel-a', 'loss', 56, { value: 2 }));
  const confirmedB = put('confirm-b', 'controller', 58, { kind: 'confirm', station: 'bench-b',
    trial: trialB.trial, nonce: trialB.nonce, note: '独立确认新规程试启' });
  assert.equal(confirmedB.protocol, 'proc-2');

  // History checks explain the substance of each decision: the old pilot verdict,
  // the switch time, and the field supplement that supported expansion.
  const old = run('as-of', 'audit', [String(checkpoint.seq), at(30), '-'],
    { view: 'trial-proof', args: { plan: 'pilot', station: 'bench-a' } });
  assert.equal(old.data.protocol, 'proc-1');
  assert.equal(old.data.status, 'confirmed');
  assert.equal(old.data.observed.length, 3);
  const atSwitch = run('as-of', 'audit', [String(checkpoint.seq), at(39), '-'],
    { view: 'protocols', args: { family: 'link-bench' } });
  assert.deepEqual(atSwitch.data.items.map((row) => [row.id, row.applicable]), [['proc-1', true]]);
  const beforeSwitch = run('as-of', 'audit', [String(checkpoint.seq), at(35), '-'],
    { view: 'release-evidence', args: { release: 'rel-a' } });
  assert.equal(beforeSwitch.data.coverage.basis, 'inspection');
  assert.equal(beforeSwitch.data.activeProtocol, 'proc-1');
  const now = view('audit', 58, 'plan', { plan: 'next' });
  assert.deepEqual(now.calibers.map((row) => [row.channel, row.unit]), [['latency', 'us'], ['loss', 'per-10000']]);
  assert.equal(now.protocolApplicable, true);
  assert.equal(view('audit', 58, 'station', { station: 'bench-a' }).floor, 3);
  assert.equal(run('inspect', 'audit', []).status, 'consistent');
  const audit = run('audit', 'audit', []);
  assert.equal(audit.status, 'verified');
  console.log(JSON.stringify({ switchedAt: 'proc-2', pilotProtocol: confirmed.protocol,
    supplement: supplement.passed, expansionBasis: expanded.evidence[0].basis,
    expansionProtocol: expanded.protocol, newTrialProtocol: confirmedB.protocol,
    history: old.data.protocol, verified: audit.seq }));
});
