import { activityOpen, pilotEvidence, pilotTally, planLive, planOf, slotEntitlement } from '../campaign/plan.mjs';
import { protocolAt, protocolView, protocolOf, protocolCalibers } from '../catalog/protocols.mjs';
import { releaseAvailable, releaseCoverage, releaseOf } from '../catalog/releases.mjs';
import { observationStatus } from '../observations/receipt.mjs';
import { ensure, fields, named, option, own, page, stamp, time } from '../protocol/value.mjs';
import { authenticate } from '../protocol/signature.mjs';
import { availableSlot, stableSlot, stationKeyUsable, stationOf } from '../stations/slots.mjs';
import { keyOf, keyValid } from '../trust/keys.mjs';
import { actorOf, mayInspect, permit, poolOf } from '../trust/scope.mjs';
import { slotCustody } from './custody.mjs';
import { previewImpact } from './impact.mjs';
import { proofView } from './trial-proof.mjs';

function scope(state, actor, pool) {
  ensure(mayInspect(state, actor, pool), 'scope', '不能查看此班组的办理记录');
}

function stationView(state, actor, raw, at) {
  fields(raw, ['station']);
  const station = stationOf(state, raw.station);
  scope(state, actor, station.pool);
  const trial = station.trial ? {
    id: station.trial.id, protocol: station.trial.protocol, activated: station.trial.activated,
    deadline: station.trial.deadline, overdue: at >= station.trial.deadline, ...observationStatus(station.trial),
  } : null;
  const slots = Object.fromEntries(Object.entries(station.slots).map(([slot, entry]) => [
    slot, entry ? { ...entry, available: availableSlot(state, entry) } : null,
  ]));
  return {
    id: station.id, pool: station.pool, label: station.label, key: station.key, keyUsable: stationKeyUsable(state, station, at),
    slots, trial, boot: station.boot, floor: station.floor, reservation: station.reservation,
    blocked: station.blocked,
    isolation: station.isolation ? own(state.isolations, station.isolation)?.reason : null, lastMaintenance: station.lastMaintenance,
  };
}

function status(state, plan, at) {
  if (plan.freeze) return 'frozen';
  if (at >= plan.ends) return 'elapsed';
  if (!plan.approval) return 'proposed';
  if (!planLive(state, plan, at)) return at < plan.starts ? 'scheduled' : 'unavailable';
  return plan.expansion ? 'expanded' : 'pilot';
}

function stationProgress(progress) {
  if (!progress) return null;
  const { samples, ...detail } = progress;
  return { ...detail, observations: Object.values(samples ?? {}).map((sample) => ({
    channel: sample.channel, passed: sample.passed, observed: sample.observed, received: sample.received, key: sample.key,
  })) };
}

function planView(state, actor, raw, at) {
  fields(raw, ['plan'], ['limit', 'after']);
  const plan = planOf(state, raw.plan);
  scope(state, actor, plan.pool);
  const rows = plan.cohort.map((id) => ({
    id, pilot: plan.pilots.includes(id), progress: stationProgress(own(plan.progress, id)),
  }));
  const protocol = own(state.protocols, plan.protocol);
  return { id: plan.id, pool: plan.pool, release: plan.release, protocol: plan.protocol,
    protocolApplicable: Boolean(protocol && protocol.starts <= at && at < protocol.ends),
    calibers: protocol ? protocolCalibers(protocol) : null,
    status: status(state, plan, at), starts: plan.starts, ends: plan.ends, approval: plan.approval,
    expansion: plan.expansion, freeze: plan.freeze, pilots: pilotTally(plan),
    evidence: pilotEvidence(state, plan), supplements: Object.values(plan.supplements ?? {}),
    ...page(rows, raw) };
}

function loadView(state, actor, raw, at) {
  fields(raw, ['pool'], ['limit', 'after']);
  const pool = poolOf(state, raw.pool);
  scope(state, actor, pool.id);
  const selected = Object.values(state.stations).filter((row) => row.pool === pool.id);
  const occupied = selected.filter((row) => row.reservation);
  const rows = occupied.map((row) => {
    const plan = planOf(state, row.reservation.plan);
    const live = row.trial ? activityOpen(state, plan, protocolOf(state, row.trial.protocol), at) :
      planLive(state, plan, at);
    const overdue = (row.trial && row.trial.deadline <= at) || !live || !stationKeyUsable(state, row, at);
    return { id: row.id, plan: plan.id, status: row.trial ? 'trial' : 'staged', overdue: Boolean(overdue) };
  });
  return { pool: pool.id, capacity: pool.trialLimit, occupied: rows.length,
    awaitingReconciliation: rows.filter((row) => row.overdue).length,
    blocked: selected.filter((row) => row.blocked).length, ...page(rows, raw) };
}

function eligible(state, actor, raw, at) {
  fields(raw, ['plan', 'station']);
  const plan = planOf(state, raw.plan);
  const station = stationOf(state, raw.station);
  scope(state, actor, plan.pool);
  scope(state, actor, station.pool);
  try {
    ensure(!station.reservation && !station.trial, 'station_busy', '已有待办工作');
    stableSlot(state, station);
    slotEntitlement(state, plan, station, at);
    ensure(stationKeyUsable(state, station, at), 'station_key', '台架签名资格当前不可用');
    ensure(releaseOf(state, plan.release).version > station.floor, 'rollback_floor', '版本未高于安全下限');
    return { eligible: true, plan: plan.id, station: station.id, floor: station.floor };
  } catch (error) {
    if (!error.code) throw error;
    return { eligible: false, plan: plan.id, station: station.id, reason: error.code, floor: station.floor };
  }
}

function releaseEvidence(state, actor, raw, at) {
  fields(raw, ['release']);
  permit(state, actor, 'auditor');
  const release = releaseOf(state, raw.release);
  const supplier = keyOf(state, release.supplier);
  const inspector = keyOf(state, release.inspector);
  authenticate(release.artifact, supplier.publicKey, 'supplier');
  authenticate(release.inspection, inspector.publicKey, 'inspector');
  ensure(stamp(release.artifact.body) === release.digest && release.report.manifest === release.digest,
    'attestation_binding', '检验凭据未指向原清单');
  const active = protocolAt(state, release.family, at);
  return { id: release.id, version: release.version, manifest: release.digest, verified: true,
    eligible: releaseAvailable(state, release), received: release.received, quarantine: release.quarantine,
    protocol: release.protocol, activeProtocol: active?.id ?? null,
    coverage: active ? releaseCoverage(release, active) : null,
    recertifications: (release.recertifications ?? []).map((row) => ({ protocol: row.protocol,
      inspector: row.inspector, signedAt: row.report.signedAt, received: row.received, note: row.note })),
    signers: [supplier, inspector].map((key) => ({
      id: key.id, purpose: key.purpose, fingerprint: key.fingerprint, current: keyValid(key, at),
      withdrawal: key.withdrawal,
    })), baseline: release.report.baseline, checks: release.report.checks,
    measurements: release.report.measurements };
}

function plansView(state, actor, raw, at) {
  fields(raw, ['pool'], ['after', 'limit', 'status']);
  const pool = poolOf(state, raw.pool);
  scope(state, actor, pool.id);
  const wanted = raw.status === undefined ? null :
    option(raw.status, ['proposed', 'scheduled', 'unavailable', 'pilot', 'expanded', 'elapsed', 'frozen']);
  const rows = Object.values(state.plans).filter((row) => row.pool === pool.id).map((row) => ({
    id: row.id, release: row.release, starts: row.starts, ends: row.ends, owner: row.owner,
    state: status(state, row, at), totals: pilotTally(row),
  }));
  return { pool: pool.id, ...page(rows.filter((row) => !wanted || row.state === wanted), raw) };
}

function isolationView(state, actor, raw) {
  fields(raw, ['station'], ['after', 'limit']);
  const station = stationOf(state, raw.station);
  scope(state, actor, station.pool);
  const entries = Object.values(state.isolations).filter((row) => row.station === station.id).map((row) => {
    const { cleared, ...item } = row;
    if (!cleared) return { ...item, cleared: null };
    const { evidence, ...summary } = cleared;
    return { ...item, cleared: summary };
  });
  return { station: station.id, current: station.isolation, ...page(entries, raw) };
}

function protocolViewOf(state, actor, raw, at) {
  fields(raw, ['protocol']);
  permit(state, actor, 'auditor');
  const protocol = protocolOf(state, raw.protocol);
  return { ...protocolView(protocol), applicable: protocolAt(state, protocol.family, at)?.id === protocol.id };
}

function protocolsView(state, actor, raw, at) {
  fields(raw, [], ['family']);
  permit(state, actor, 'auditor');
  const rows = Object.values(state.protocols)
    .filter((row) => raw.family === undefined || row.family === raw.family)
    .map((row) => ({ ...protocolView(row), applicable: protocolAt(state, row.family, at)?.id === row.id }));
  return { items: rows };
}

const views = {
  station: stationView, plan: planView, plans: plansView, 'pool-load': loadView,
  'slot-custody': slotCustody, 'station-isolations': isolationView, 'trial-proof': proofView, 'preview-impact': previewImpact,
  eligibility: eligible, 'release-evidence': releaseEvidence, protocol: protocolViewOf, protocols: protocolsView,
};

export function query(state, actor, document, current) {
  ensure(state, 'initialization', '台账尚未初始化');
  actorOf(state, actor);
  fields(document, ['view', 'args']);
  const view = own(views, named(document.view));
  ensure(view, 'view', '无此查询');
  const at = time(current);
  ensure(at >= state.now, 'as_of', '较早时点请指定历史流水位置');
  return view(state, actor, document.args, at);
}
