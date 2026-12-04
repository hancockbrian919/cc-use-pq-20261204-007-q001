import { ensure, fields, indexed, int, option, phrase, time } from '../protocol/value.mjs';
import { familyOf, permit } from '../trust/scope.mjs';

export const maxProtocolDays = 365 * 86400000;
export const measureChannels = ['latency', 'loss'];
const units = { latency: ['ms', 'us'], loss: ['per-10000'] };

function measure(channel, raw) {
  fields(raw, ['unit', 'method', 'conditions', 'threshold']);
  return {
    unit: option(raw.unit, units[channel]),
    method: phrase(raw.method, 160),
    conditions: phrase(raw.conditions, 200),
    threshold: channel === 'latency' ? int(raw.threshold, 1, 120000) : int(raw.threshold, 0, 9999),
  };
}

function parseMeasures(raw) {
  fields(raw, measureChannels);
  return { latency: measure('latency', raw.latency), loss: measure('loss', raw.loss) };
}

export function protocolOf(state, id) {
  return indexed(state.protocols, id, 'protocol', '规程');
}

// A family has at most one applicable procedure at any instant. Approvals therefore
// describe non-overlapping validity windows instead of an implicit "latest wins".
export function protocolAt(state, family, at) {
  const matches = Object.values(state.protocols)
    .filter((row) => row.family === family && row.starts <= at && at < row.ends);
  ensure(matches.length <= 1, 'protocol_overlap', '同一台架族在同一时点只能适用一版规程');
  return matches[0] ?? null;
}

export function protocolCalibers(protocol) {
  return measureChannels.map((channel) => ({
    channel,
    unit: protocol.measures[channel].unit,
    method: protocol.measures[channel].method,
    conditions: protocol.measures[channel].conditions,
    threshold: protocol.measures[channel].threshold,
    validFrom: protocol.starts,
    validUntil: protocol.ends,
  }));
}

export function protocolView(protocol) {
  return {
    id: protocol.id, family: protocol.family, version: protocol.version,
    starts: protocol.starts, ends: protocol.ends, approvedAt: protocol.approvedAt,
    approver: protocol.approver, note: protocol.note, calibers: protocolCalibers(protocol),
  };
}

export function approveProtocol(state, actor, raw, ctx) {
  fields(raw, ['kind', 'family', 'version', 'measures', 'starts', 'ends', 'note']);
  permit(state, actor, 'admin');
  const family = familyOf(state, raw.family).id;
  const version = int(raw.version, 1, 2147483647);
  const measures = parseMeasures(raw.measures);
  const starts = time(raw.starts);
  const ends = time(raw.ends);
  ensure(starts >= ctx.now, 'protocol_window', '规程须从办理之后的明确时点开始用于新活动');
  ensure(ends > starts && ends - starts <= maxProtocolDays, 'protocol_window', '规程适用期限无效');
  ensure(!Object.values(state.protocols).some((row) =>
    row.family === family && row.starts < ends && starts < row.ends), 'protocol_overlap', '规程适用期限不得重叠');
  ensure(!Object.values(state.protocols).some((row) => row.family === family && row.version === version),
    'protocol_version', '此台架族的规程版本号已登记');
  const protocol = {
    id: ctx.request, family, version, measures, starts, ends,
    approver: actor, approvedAt: ctx.now, note: phrase(raw.note),
  };
  state.protocols[protocol.id] = protocol;
  return { id: protocol.id, family, version, starts, ends, calibers: protocolCalibers(protocol) };
}
