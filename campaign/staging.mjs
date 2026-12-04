import { checkBundle } from '../catalog/manifest.mjs';
import { protocolAt, protocolOf } from '../catalog/protocols.mjs';
import { releaseAvailable, releaseCoverage, releaseOf } from '../catalog/releases.mjs';
import { ensure, fields, int, own, phrase, stamp, time } from '../protocol/value.mjs';
import { installCandidate, stableSlot, stationKeyUsable, stationOf, stationRole } from '../stations/slots.mjs';
import { familyOf } from '../trust/scope.mjs';
import { planLive, planOf, planOpen, recordProgress, slotEntitlement } from './plan.mjs';

export function stageBundle(state, actor, raw, ctx) {
  fields(raw, ['kind', 'plan', 'station', 'files']);
  const plan = planOf(state, raw.plan);
  const station = stationOf(state, raw.station);
  stationRole(state, actor, station, 'operator');
  ensure(!station.reservation && !station.trial, 'station_busy', '台架已有预装包');
  stableSlot(state, station);
  slotEntitlement(state, plan, station, ctx.now);
  ensure(stationKeyUsable(state, station, ctx.now), 'station_key', '台架签名资格当前不可用');
  const release = releaseOf(state, plan.release);
  ensure(release.version > station.floor, 'rollback_floor', '版本号必须高于台架已确认的安全下限');
  const material = checkBundle(release, raw.files);
  const reservation = installCandidate(station, release, material, plan, ctx);
  recordProgress(plan, station, { status: 'staged', stage: ctx.request, staged: ctx.now,
    stagedBy: actor, slot: reservation.slot, manifest: material.digest, protocol: plan.protocol });
  return { station: station.id, slot: reservation.slot, boot: station.boot, checked: material, protocol: plan.protocol };
}

// A staged-but-never-started bench had no live evidence under the new procedure.
// Activation re-checks that this plan, its configuration and the independent
// certificate still cover the procedure in force at the moment of starting.
export function activateTrial(state, actor, raw, ctx) {
  fields(raw, ['kind', 'plan', 'station', 'stage']);
  const plan = planOf(state, raw.plan);
  const station = stationOf(state, raw.station);
  stationRole(state, actor, station, 'operator');
  const reservation = station.reservation;
  ensure(reservation && reservation.plan === plan.id && reservation.stage === raw.stage &&
    !station.trial, 'activation_stage', '未找到应启用的原预装材料');
  const previous = stableSlot(state, station);
  const family = familyOf(state, station.family);
  const active = protocolAt(state, family.id, ctx.now);
  ensure(active, 'protocol_period', '当前没有适用的规程，不能启动新活动');
  let protocol = protocolOf(state, plan.protocol);
  if (active.id !== protocol.id) {
    ensure(planOpen(plan, ctx.now), 'activation_window', '工作单已停止办理或不在窗口内');
    ensure(protocolOf(state, active.id).family === family.id, 'protocol_family', '规程与台架族不符');
    const recheck = reservation.recertification;
    ensure(recheck && recheck.protocol === active.id && recheck.stage === reservation.stage,
      'activation_recertification', '预装尚未在现行规程下重新确认，不能直接试启');
    protocol = protocolOf(state, active.id);
  } else {
    ensure(planLive(state, plan, ctx.now), 'activation_window', '当前不允许试启此工作单');
  }
  ensure(releaseAvailable(state, releaseOf(state, plan.release)), 'plan_release', '配置版本当前不可用');
  ensure(stationKeyUsable(state, station, ctx.now), 'station_key', '台架签名资格当前不可用');
  const slot = station.slots[reservation.slot];
  ensure(slot.release === plan.release && slot.manifest === plan.manifest && slot.version > station.floor,
    'activation_material', '预装材料已不符合批准范围');
  const release = releaseOf(state, plan.release);
  ensure(releaseCoverage(release, protocol) !== null, 'protocol_coverage',
    '预装配置的独立检验证不覆盖当前规程，须先补办该规程下的检验');
  const deadline = Math.min(plan.ends, ctx.now + family.sampleTimeout * 1000);
  const nonce = stamp({ station: station.id, plan: plan.id, stage: reservation.stage, trial: ctx.request,
    protocol: protocol.id, activated: ctx.now });
  station.trial = { id: ctx.request, plan: plan.id, station: station.id, release: plan.release,
    protocol: protocol.id, actor, slot: reservation.slot, previous, nonce, activated: ctx.now, deadline, samples: {} };
  station.boot = reservation.slot;
  recordProgress(plan, station, { status: 'trial', trial: ctx.request, protocol: protocol.id, previous,
    activated: ctx.now, deadline, nonce, observationKey: station.key });
  return { station: station.id, trial: ctx.request, protocol: protocol.id, nonce, slot: station.boot,
    previous, deadline };
}

// Re-confirm, before any start, that a staged-but-idle bench and its independent
// certificate cover the procedure now in force. The stage material is untouched;
// only the decision to start under the later procedure is recorded.
export function recertifyStation(state, actor, raw, ctx) {
  fields(raw, ['kind', 'plan', 'station', 'stage', 'protocol', 'note']);
  const plan = planOf(state, raw.plan);
  const station = stationOf(state, raw.station);
  stationRole(state, actor, station, 'controller');
  const reservation = station.reservation;
  ensure(reservation && reservation.plan === plan.id && reservation.stage === raw.stage && !station.trial,
    'activation_stage', '未找到应重新确认的原预装材料');
  ensure(actor !== own(plan.progress, station.id)?.stagedBy && actor !== plan.owner,
    'recertification_independent', '重新确认须独立于预装办理与工作单申请');
  ensure(planOpen(plan, ctx.now), 'activation_window', '工作单已停止办理或不在窗口内');
  const protocol = protocolOf(state, raw.protocol);
  const active = protocolAt(state, station.family, ctx.now);
  ensure(active?.id === protocol.id, 'protocol_period', '只能按当前适用的规程重新确认');
  const slot = station.slots[reservation.slot];
  ensure(slot.release === plan.release && slot.manifest === plan.manifest,
    'activation_material', '预装材料已不符合批准范围');
  ensure(releaseCoverage(releaseOf(state, plan.release), protocol) !== null, 'protocol_coverage',
    '原配置尚无可用于该规程的独立检验，请先补办复检');
  const note = phrase(raw.note);
  reservation.recertification = { protocol: protocol.id, stage: reservation.stage, actor, at: ctx.now, note };
  return { station: station.id, plan: plan.id, stage: reservation.stage, protocol: protocol.id,
    previous: plan.protocol, note };
}

// Field evidence collected under a later procedure for an expansion already based on
// an earlier pilot trial. It must target the same confirmed configuration and slot.
export function recordExpansionEvidence(state, actor, raw, ctx) {
  fields(raw, ['kind', 'plan', 'station', 'procedure', 'capturedAt', 'evidence']);
  const plan = planOf(state, raw.plan);
  ensure(plan.approval && planOpen(plan, ctx.now), 'expansion_evidence', '该工作单尚未获准或不在办理窗口内');
  const station = stationOf(state, raw.station);
  stationRole(state, actor, station, 'operator');
  ensure(!station.reservation && !station.trial && !station.isolation && station.boot,
    'station_unavailable', '台架须处于稳定的已确认状态，且已有已确认的配置位置');
  const slot = station.slots[station.boot];
  ensure(slot.release === plan.release && slot.version >= station.floor && slot.confirmedAt !== null,
    'evidence_configuration', '补测须针对原已确认的配置位置');
  const procedure = protocolOf(state, raw.procedure);
  const applicable = protocolAt(state, station.family, ctx.now);
  ensure(applicable?.id === procedure.id, 'protocol_period', '补测须按当前适用规程办理');
  const coverage = releaseCoverage(releaseOf(state, plan.release), procedure);
  ensure(coverage, 'protocol_coverage', '该配置尚无可用于当前规程的独立检验');
  const captured = time(raw.capturedAt);
  ensure(captured <= ctx.now && captured >= slot.installedAt, 'evidence_time', '补测时间不在原配置启用之后');
  const evidence = raw.evidence;
  fields(evidence, ['latency', 'loss']);
  const readings = { latency: int(evidence.latency, 1, 120000), loss: int(evidence.loss, 0, 10000) };
  const passed = readings.latency <= procedure.measures.latency.threshold &&
    readings.loss <= procedure.measures.loss.threshold;
  const digest = stamp({ plan: plan.id, station: station.id, release: slot.release, manifest: slot.manifest,
    procedure: procedure.id, captured, readings, actor });
  ensure(!own(plan.supplements, digest), 'evidence_duplicate', '同一补测凭据已经登记');
  const record = { station: station.id, actor, at: ctx.now, captured, procedure: procedure.id, coverage,
    release: slot.release, manifest: slot.manifest, readings, passed, digest };
  plan.supplements[digest] = record;
  return { plan: plan.id, station: station.id, procedure: procedure.id, release: slot.release,
    readings, passed, digest };
}
