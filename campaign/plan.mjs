import { protocolAt, protocolOf } from '../catalog/protocols.mjs';
import { releaseAvailable, releaseOf } from '../catalog/releases.mjs';
import { digest, ensure, fields, indexed, int, names, own, phrase, stamp, time } from '../protocol/value.mjs';
import { availableSlot, stationOf } from '../stations/slots.mjs';
import { permit, poolOf } from '../trust/scope.mjs';

const maxWindow = 24 * 3600000;

export function planOf(state, id) {
  return indexed(state.plans, id, 'plan', '工作单');
}

function proposal(state, raw, now) {
  const pool = poolOf(state, raw.pool);
  const release = releaseOf(state, raw.release);
  ensure(pool.family === release.family && releaseAvailable(state, release), 'plan_release', '工作单版本不适用于此班组');
  const protocol = protocolOf(state, raw.protocol);
  ensure(protocol.family === pool.family, 'protocol_family', '工作单所引规程不属于此台架族');
  const cohort = names(raw.stations, 2, 30);
  const pilots = names(raw.pilots, 1, cohort.length - 1);
  ensure(pilots.every((key) => cohort.includes(key)) &&
    cohort.every((key) => stationOf(state, key).pool === pool.id),
  'plan_cohort', '工作单和试点台架须属于同一班组');
  const starts = time(raw.starts);
  const ends = time(raw.ends);
  ensure(starts >= now && ends > starts && ends - starts <= maxWindow && starts <= now + 7 * maxWindow,
    'plan_window', '工作单窗口无效');
  ensure(starts >= protocol.starts && starts < protocol.ends, 'protocol_period',
    '工作单须在所引规程的适用期限内启动');
  return { pool: pool.id, release: release.id, manifest: release.digest, protocol: protocol.id,
    cohort, pilots, minimum: minimum(raw, pilots), concurrent: concurrent(raw, pool, cohort), starts, ends };
}

function minimum(raw, pilots) {
  return int(raw.minimum, 1, pilots.length);
}

function concurrent(raw, pool, cohort) {
  return int(raw.concurrent, 1, Math.min(pool.trialLimit, cohort.length));
}

export function submitPlan(state, actor, raw, ctx) {
  fields(raw, ['kind', 'pool', 'release', 'protocol', 'stations', 'pilots', 'minimum', 'concurrent',
    'starts', 'ends', 'note']);
  permit(state, actor, 'maintainer', raw.pool);
  const target = proposal(state, raw, ctx.now);
  const fingerprint = stamp(target);
  const plan = { id: ctx.request, ...target, fingerprint, owner: actor, created: ctx.now,
    note: phrase(raw.note), approval: null, expansion: null, freeze: null, progress: {}, supplements: {} };
  state.plans[plan.id] = plan;
  return { id: plan.id, fingerprint, protocol: plan.protocol, pilots: plan.pilots,
    starts: plan.starts, ends: plan.ends };
}

export function approvePlan(state, actor, raw, ctx) {
  fields(raw, ['kind', 'plan', 'fingerprint', 'note']);
  const plan = planOf(state, raw.plan);
  permit(state, actor, 'controller', plan.pool);
  ensure(actor !== plan.owner && !plan.approval && !plan.freeze, 'plan_independent', '须独立批准且工作单可办理');
  ensure(ctx.now < plan.ends && releaseAvailable(state, releaseOf(state, plan.release)),
    'plan_release', '原计划窗口或版本已不可用');
  const protocol = protocolOf(state, plan.protocol);
  ensure(protocolAt(state, protocol.family, ctx.now)?.id === protocol.id,
    'protocol_period', '所引规程当前未适用');
  ensure(digest(raw.fingerprint) === plan.fingerprint, 'plan_fingerprint', '批准范围与工作单不符');
  plan.approval = { actor, at: ctx.now, note: phrase(raw.note) };
  return { id: plan.id, state: 'approved', fingerprint: plan.fingerprint, protocol: plan.protocol };
}

export function planLive(state, plan, now) {
  const protocol = plan.protocol && own(state.protocols, plan.protocol);
  return Boolean(plan.approval && !plan.freeze && plan.starts <= now && now < plan.ends &&
    protocol && protocol.starts <= now && now < protocol.ends &&
    releaseAvailable(state, releaseOf(state, plan.release)));
}

// A trial already under way is governed by the procedure it was started under.
// The receipt window closes with the work order and the trial deadline, not when
// the old procedure's window closes for new activities.
export function activityOpen(state, plan, protocol, now) {
  return Boolean(plan.approval && !plan.freeze && plan.starts <= now && now < plan.ends &&
    own(state.protocols, protocol.id) &&
    releaseAvailable(state, releaseOf(state, plan.release)));
}

// Re-confirmation may only occur while the approved work order is still open.
export function planOpen(plan, now) {
  return Boolean(plan.approval && !plan.freeze && plan.starts <= now && now < plan.ends);
}

export function pilotTally(plan) {
  const results = { passed: 0, failed: 0, unfinished: 0 };
  for (const id of plan.pilots) {
    const progress = own(plan.progress, id);
    if (progress?.status === 'confirmed') results.passed += 1;
    else if (['rolled-back', 'blocked', 'cancelled'].includes(progress?.status)) results.failed += 1;
    else results.unfinished += 1;
  }
  return results;
}

// A confirmed configuration may be carried into an expansion under a later
// procedure only with fresh field evidence for that procedure, against the exact
// confirmed slot. The original confirmation is never rewritten.
function confirmedSlot(state, plan, stationId) {
  const station = own(state.stations, stationId);
  const slot = station && station.boot ? own(station.slots, station.boot) : null;
  if (!slot || slot.confirmedAt === null || slot.release !== plan.release || slot.manifest !== plan.manifest) return null;
  return { slot: station.boot, confirmedAt: slot.confirmedAt, protocol: slot.confirmation?.protocol ?? null };
}

function supplementFor(plan, stationId, confirmedAt) {
  return Object.values(plan.supplements).find((row) =>
    row.station === stationId && row.procedure === plan.protocol &&
    row.release === plan.release && row.manifest === plan.manifest &&
    row.captured >= confirmedAt) ?? null;
}

function supplementRow(stationId, plan, kept) {
  const supporting = kept ? supplementFor(plan, stationId, kept.confirmedAt) : null;
  return { station: stationId, basis: kept ? 'field-supplement' : 'none', protocol: plan.protocol,
    pass: supporting?.passed ?? false, confirmedProtocol: kept?.protocol ?? null,
    supplement: supporting?.digest ?? null,
    pending: supporting ? null : kept ? 'supplement-missing' : 'unconfirmed' };
}

export function pilotEvidence(state, plan) {
  const rows = [];
  for (const id of plan.pilots) {
    const progress = own(plan.progress, id);
    if (progress?.status === 'confirmed') {
      if (progress.protocol === plan.protocol) {
        rows.push({ station: id, basis: 'trial', protocol: progress.protocol, pass: true });
        continue;
      }
      const kept = confirmedSlot(state, plan, id);
      rows.push(kept ? supplementRow(id, plan, kept) :
        { station: id, basis: 'trial', protocol: progress.protocol ?? null, pass: false,
          confirmedProtocol: progress.protocol ?? null, pending: 'configuration-changed' });
      continue;
    }
    if (progress) {
      const done = ['rolled-back', 'blocked', 'cancelled'].includes(progress.status);
      rows.push({ station: id, basis: 'trial', protocol: progress.protocol ?? plan.protocol,
        pass: false, ...(done ? {} : { pending: progress.status }) });
      continue;
    }
    const kept = confirmedSlot(state, plan, id);
    if (kept && kept.protocol === plan.protocol) {
      rows.push({ station: id, basis: 'confirmed-slot', protocol: plan.protocol, pass: true,
        confirmedProtocol: kept.protocol });
      continue;
    }
    rows.push(supplementRow(id, plan, kept));
  }
  return rows;
}

export function expandPlan(state, actor, raw, ctx) {
  fields(raw, ['kind', 'plan', 'note']);
  const plan = planOf(state, raw.plan);
  permit(state, actor, 'controller', plan.pool);
  ensure(actor !== plan.owner && !plan.expansion && planLive(state, plan, ctx.now),
    'expansion_state', '须在窗口内独立办理工作单扩面');
  const protocol = protocolOf(state, plan.protocol);
  ensure(protocolAt(state, protocol.family, ctx.now)?.id === protocol.id,
    'protocol_period', '扩面须使用当前适用的规程');
  const evidence = pilotEvidence(state, plan);
  const qualifying = evidence.filter((row) => row.pass).length;
  ensure(qualifying >= plan.minimum && !evidence.some((row) => !row.pass),
    'expansion_evidence', '试点未达到门槛、存在失败或尚未取得适用的现场证据');
  plan.expansion = { actor, at: ctx.now, protocol: protocol.id, evidence, note: phrase(raw.note) };
  return { id: plan.id, state: 'expanded', protocol: protocol.id, evidence,
    totals: pilotTally(plan) };
}

export function slotEntitlement(state, plan, station, now) {
  ensure(planLive(state, plan, now) && station.pool === plan.pool && station.family === releaseOf(state, plan.release).family &&
    plan.cohort.includes(station.id), 'plan_scope', '此台架当前不在批准范围内');
  ensure(plan.pilots.includes(station.id) || plan.expansion, 'pilot_only', '非试点台架应等待独立扩面');
  ensure(!own(plan.progress, station.id), 'plan_station_used', '此工作单的台架已有办理事实');
  const occupied = Object.values(state.stations).filter((item) => item.pool === plan.pool && item.reservation);
  ensure(occupied.length < poolOf(state, plan.pool).trialLimit &&
    occupied.filter((item) => item.reservation.plan === plan.id).length < plan.concurrent,
  'trial_capacity', '班组或工作单的试点位置已满');
}

export function recordProgress(plan, station, changes) {
  const previous = own(plan.progress, station.id);
  plan.progress[station.id] = { ...previous, ...changes };
  return plan.progress[station.id];
}

export function freezePlan(plan, actor, now, cause, reason) {
  if (plan.freeze) return false;
  plan.freeze = { actor, at: now, cause, reason };
  return true;
}
