import { parseManifest } from './manifest.mjs';
import { parseEnvelope } from '../protocol/signature.mjs';
import { digest, ensure, fields, flag, indexed, int, list, named, option, phrase, time } from '../protocol/value.mjs';
import { familyOf, permit } from '../trust/scope.mjs';
import { keyOf, trustedEnvelope } from '../trust/keys.mjs';
import { protocolAt, protocolOf } from './protocols.mjs';

const checks = ['isolation', 'format', 'startup'];

function parseReadings(raw) {
  fields(raw, ['latency', 'loss']);
  return { latency: int(raw.latency, 1, 120000), loss: int(raw.loss, 0, 10000) };
}

function parseReport(raw) {
  fields(raw, ['release', 'manifest', 'signedAt', 'baseline', 'measurements', 'checks', 'protocol', 'note']);
  const checklist = list(raw.checks, 3, 3, (row) => {
    fields(row, ['check', 'passed']);
    return { check: option(row.check, checks), passed: flag(row.passed) };
  }, (row) => row.check);
  return { release: named(raw.release), manifest: digest(raw.manifest), signedAt: time(raw.signedAt),
    baseline: digest(raw.baseline), measurements: parseReadings(raw.measurements), checks: checklist,
    protocol: named(raw.protocol), note: phrase(raw.note) };
}

function checkedReport(state, report, family) {
  const protocol = protocolOf(state, report.protocol);
  ensure(protocol.family === family, 'protocol_family', '检验证所引规程不属于此台架族');
  const applicable = protocolAt(state, family, report.signedAt);
  ensure(applicable?.id === protocol.id, 'protocol_period', '独立检验证须在其所引规程的适用期限内签发');
  ensure(report.checks.every((row) => row.passed) &&
    report.measurements.latency <= protocol.measures.latency.threshold &&
    report.measurements.loss <= protocol.measures.loss.threshold,
  'report_result', '独立检测未达到所引规程口径的阈值');
  return protocol;
}

export function releaseOf(state, id) {
  return indexed(state.releases, id, 'release', '配置版本');
}

export function acceptRelease(state, actor, raw, ctx) {
  fields(raw, ['kind', 'artifact', 'inspection']);
  permit(state, actor, 'admin');
  const artifact = parseEnvelope(raw.artifact);
  const inspection = parseEnvelope(raw.inspection);
  const manifest = parseManifest(artifact.body);
  const family = familyOf(state, manifest.family);
  const report = parseReport(inspection.body);
  ensure(manifest.id === ctx.request, 'release_identity', '登记请求号应与清单版本代号一致');
  const supplier = trustedEnvelope(state, artifact, 'supplier', family.id, manifest.signedAt, ctx.now);
  const verifier = trustedEnvelope(state, inspection, 'inspector', family.id, report.signedAt, ctx.now);
  ensure(report.release === manifest.id && report.manifest === manifest.digest && report.signedAt >= manifest.signedAt,
    'report_binding', '检验证需要针对已签名的同一清单');
  const protocol = checkedReport(state, report, family.id);
  ensure(supplier.fingerprint !== verifier.fingerprint, 'report_independence', '供应方与检验方必须独立');
  ensure(!Object.values(state.releases).some((r) => r.family === manifest.family && r.version === manifest.version),
    'version_reused', '此台架族的版本号已登记');
  const release = { ...manifest, received: ctx.now, supplier: supplier.id, inspector: verifier.id,
    protocol: protocol.id, artifact, inspection, report, recertifications: [], quarantine: null };
  state.releases[release.id] = release;
  return { id: release.id, version: release.version, manifest: release.digest, protocol: release.protocol };
}

// Re-confirm that an already accepted configuration is covered by a procedure that
// was not in force when its original independent inspection was signed. The original
// certificate is retained; the new one is additional evidence, not a replacement.
export function recertifyRelease(state, actor, raw, ctx) {
  fields(raw, ['kind', 'release', 'inspection', 'note']);
  permit(state, actor, 'admin');
  const release = releaseOf(state, raw.release);
  const inspection = parseEnvelope(raw.inspection);
  const report = parseReport(inspection.body);
  ensure(report.release === release.id && report.manifest === release.digest && report.signedAt >= release.report.signedAt,
    'report_binding', '复检证需要针对原配置清单');
  ensure(report.protocol !== release.protocol &&
    !release.recertifications.some((row) => row.protocol === report.protocol),
  'recert_duplicate', '该规程下的复检证已经登记');
  const family = familyOf(state, release.family);
  const protocol = checkedReport(state, report, family.id);
  const verifier = trustedEnvelope(state, inspection, 'inspector', family.id, report.signedAt, ctx.now);
  ensure(verifier.fingerprint !== keyOf(state, release.supplier).fingerprint,
    'report_independence', '复检方须独立于供应方');
  const recertification = { protocol: protocol.id, report, inspection, inspector: verifier.id, received: ctx.now,
    note: phrase(raw.note) };
  release.recertifications.push(recertification);
  return { id: release.id, protocol: protocol.id, version: release.version, manifest: release.digest };
}

export function releaseAvailable(state, release) {
  return Boolean(release && !release.quarantine && !keyOf(state, release.supplier).withdrawal &&
    !keyOf(state, release.inspector).withdrawal);
}

// Which independent certificate, if any, lets this configuration be used under the
// given procedure. A primary certificate only covers its own procedure; a later
// re-certification covers the procedure it was signed under.
export function releaseCoverage(release, protocol) {
  if (release.protocol === protocol.id) {
    return { protocol: protocol.id, basis: 'inspection', signedAt: release.report.signedAt, inspector: release.inspector };
  }
  const recert = (release.recertifications ?? []).find((row) => row.protocol === protocol.id);
  return recert ? { protocol: protocol.id, basis: 'recertification', signedAt: recert.report.signedAt,
    inspector: recert.inspector, received: recert.received } : null;
}

export function suspendRelease(state, actor, raw, ctx) {
  fields(raw, ['kind', 'release', 'reason']);
  permit(state, actor, 'admin');
  const entry = releaseOf(state, raw.release);
  ensure(!entry.quarantine, 'release_suspended', '该配置版本已经隔离');
  entry.quarantine = { actor, at: ctx.now, reason: phrase(raw.reason) };
  return entry;
}
