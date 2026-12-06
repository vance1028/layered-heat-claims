// 罐内状态只按现场读回的层位温度区间和体积记账。这里刻意不做罐均温、
// 累计热量或温度中点的推导：入口承诺只用区间下界。

import { fromArray, hull, isRange, lower, mix, range, text } from './interval.mjs';

const clone = (value) => structuredClone(value);

export function createState(parameters, at = 0) {
  const layers = {};
  for (const [name, layer] of Object.entries(parameters.layers ?? {})) {
    const degree = layer.degree;
    layers[name] = {
      name,
      range: degree ? range(degree.lo, degree.hi) : null,
      volume: Number(layer.amount ?? 0),
      evidence: degree
        ? [{ kind: 'designation', at, range: range(degree.lo, degree.hi), volume: Number(layer.amount ?? 0) }]
        : [],
      projected: null,
      conflicts: [],
    };
  }
  return {
    at,
    parameters,
    layers,
    pendingReturn: null,
    returns: [],
    flow: {
      max: Number(parameters.provisionalFlowMax ?? 2),
      confirmedAt: null,
      measuredMax: null,
      source: '尚未确证，按临时上限',
    },
    mixTest: null,
    draws: [],
    claims: [],
    cycles: {},
    seen: [],
    notes: [],
  };
}

export function effectiveRange(state, layerName, at = state.at) {
  const layer = state.layers[layerName];
  if (!layer) return null;
  if (layer.projected && at >= layer.projected.from) return layer.projected.range;
  return layer.range;
}

export function layerSnapshot(state, layerName, at = state.at) {
  const layer = state.layers[layerName];
  if (!layer) return null;
  return {
    layer: layerName,
    range: effectiveRange(state, layerName, at),
    observedRange: layer.range,
    volume: layer.volume,
    projected: layer.projected ? { ...layer.projected, range: isRange(layer.projected.range) ? { ...layer.projected.range } : null } : null,
  };
}

function assertVolume(value, label = '体积') {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${label}无效`);
  return value;
}

function eventKey(observation) {
  const { device = '?', boot = '?', seq = '?', kind = '?', id, at = '?', body } = observation;
  // 现场批量回放常常没有 seq；这时用时刻和报文内容区分，不能只按设备
  // 去重，否则同一设备的两笔独立取水会被误当成重复。
  const suffix = seq === '?' || seq === null
    ? `${at}:${JSON.stringify(body ?? {})}`
    : String(seq);
  return `${device}:${boot}:${suffix}:${kind}:${id ?? ''}`;
}

// 写入一条物理观测。返回写入后的记录；重复观测按设备代次和序号去重。
export function ingest(state, observation) {
  const body = observation.body ?? {};
  const kind = observation.kind;
  const at = Number(body.observedAt ?? observation.at ?? state.at);
  if (!Number.isFinite(at) || at < 0) throw new RangeError('观测时刻无效');
  const key = eventKey(observation);
  if (state.seen.includes(key)) return { duplicate: true, key };
  state.seen.push(key);
  if (state.seen.length > 4000) state.seen.shift();
  state.at = Math.max(state.at, at);

  const device = observation.device ?? null;
  const boot = observation.boot ?? null;

  switch (kind) {
    case 'stratum': {
      const name = body.layer;
      const layer = state.layers[name];
      if (!layer) throw new RangeError(`未知层位 ${name}`);
      const bounds = isRange(body.range) ? body.range : fromArray(body.range);
      const volume = assertVolume(body.volume ?? layer.volume);
      layer.range = range(bounds.lo, bounds.hi);
      layer.volume = volume;
      layer.projected = null;
      layer.evidence.push({ kind, at, device, boot, range: { ...layer.range }, volume });
      break;
    }
    case 'draw': {
      const volume = assertVolume(body.volume);
      const entry = isRange(body.tempRange) ? body.tempRange : fromArray(body.tempRange);
      const layer = body.layer && body.layer !== 'external' ? state.layers[body.layer] : null;
      // 来件未给起始时刻时，按该观测时刻起计；未给流量时按合成单位流量，
      // 使一段交付仍有时长。没有时长的段不能在事后凭罐均温补成连续温限。
      const startAt = Number(body.startAt ?? body.startedAt ?? at);
      const flow = Number(body.flow ?? 1);
      const duration = Number(body.duration ?? (flow > 0 ? volume / flow : 0));
      const endAt = Number(body.endAt ?? (startAt + duration));
      if (layer) {
        if (volume > layer.volume + 1e-9) {
          layer.conflicts.push({ at, reason: '取水体积超过该层可证体积', requested: volume, available: layer.volume });
        }
        layer.volume = Math.max(0, layer.volume - volume);
      }
      state.draws.push({
        at, startAt, endAt, flow, volume, entry: range(entry.lo, entry.hi),
        layer: body.layer ?? 'unknown', end: body.end ?? null, job: body.job ?? null,
        device, boot, seq: observation.seq ?? null,
      });
      break;
    }
    case 'return': {
      const requestedLayer = body.requestedLayer ?? body.layer ?? null;
      const actualLayer = body.actualLayer ?? null;
      const actualAt = body.actualAt ?? (actualLayer ? at : null);
      if (actualLayer === null) {
        state.pendingReturn = { requestedLayer, at, actualAt, device, boot, seq: observation.seq ?? null };
        state.returns.push({ requestedLayer, actualLayer: null, at, actualAt, status: 'pending', device });
      } else {
        confirmReturn(state, { requestedLayer, actualLayer, at, actualAt, device, boot });
      }
      break;
    }
    case 'returnMixTest': {
      const incoming = isRange(body.lowerIncoming) ? body.lowerIncoming : fromArray(body.lowerIncoming);
      const portAfter = isRange(body.upperPortAfterReturn)
        ? body.upperPortAfterReturn : fromArray(body.upperPortAfterReturn);
      state.mixTest = {
        at, incoming: range(incoming.lo, incoming.hi), portAfter: range(portAfter.lo, portAfter.hi),
        rateMax: Number(body.heatedWithdrawalRateMax ?? state.flow.max),
      };
      state.flow.measuredMax = state.mixTest.rateMax;
      state.flow.max = Math.min(state.mixTest.rateMax, Number(state.params?.flowMax ?? state.mixTest.rateMax));
      state.flow.confirmedAt = at;
      state.flow.source = '流量已读回';
      break;
    }
    case 'claim': {
      state.claims.push({
        at, job: body.job ?? null, amount: Number(body.amount ?? 0),
        stage: body.stage ?? 'requested', minimum: Number(body.temperatureMin ?? NaN),
        route: body.route ?? null,
        device, boot, seq: observation.seq ?? null,
      });
      break;
    }
    case 'meter': {
      const cycle = cycleOf(state, device, boot);
      const volume = Number(body.volume);
      if (Number.isFinite(volume) && volume >= 0) cycle.meter = volume;
      break;
    }
    default:
      break;
  }
  return { key, kind, at };
}

export function cycleOf(state, device, boot) {
  const key = String(device);
  if (!state.cycles[key]) state.cycles[key] = { current: boot, boots: {} };
  const cycles = state.cycles[key];
  const bootKey = String(boot);
  if (!cycles.boots[bootKey]) {
    cycles.boots[bootKey] = { boot, observations: 0, meter: 0, startedAt: state.at };
  }
  cycles.current = boot;
  cycles.boots[bootKey].observations += 1;
  return cycles.boots[bootKey];
}

// 确认回水实际进入的层位。实际走上层时按已读回的上回路末端温度降级；
// 实际走下层时按回水温度与体积下界混合。没有温度证据时区间置空，不猜。
export function confirmReturn(state, { requestedLayer, actualLayer, at, actualAt, device, boot }) {
  const when = Number(actualAt ?? at);
  const effects = [];
  const adds = Number(state.parameters?.upperReturnAddsAtLeast ?? 5);
  const incoming = state.mixTest?.incoming ?? null;
  state.pendingReturn = null;
  state.returns.push({ requestedLayer, actualLayer, at, actualAt: actualAt ?? at, status: 'actual', device });

  if (actualLayer === 'upper') {
    const layer = state.layers.upper;
    if (layer) {
      const before = { range: { ...layer.range }, volume: layer.volume };
      const after = state.mixTest?.portAfter ?? null;
      layer.range = after ? range(after.lo, after.hi) : null;
      if (Number.isFinite(adds) && adds > 0) layer.volume += adds;
      effects.push({ layer: 'upper', cause: '回水实际进入上层', before, after: { range: layer.range, volume: layer.volume }, at: when });
    }
  } else if (actualLayer === 'lower') {
    const layer = state.layers.lower;
    if (layer) {
      const before = { range: { ...layer.range }, volume: layer.volume };
      const weighted = incoming
        ? mix(layer.range, layer.volume, incoming, adds)
        : null;
      layer.range = weighted;
      layer.volume += adds;
      effects.push({ layer: 'lower', cause: '回水实际进入下层', before, after: { range: layer.range, volume: layer.volume }, at: when });
    }
  }
  state.at = Math.max(state.at, when);
  return effects;
}

// 上回路清洗会触发中低层回流：上层端口降级到实测的混合温度，下层得到
// 至少 5 个体积单位。这是阀效的实际后果，必须写进计划说明里。
export function applyUpperWashEffect(state, { volume, at, job }) {
  const upper = state.layers.upper;
  const lower = state.layers.lower;
  if (!upper) throw new RangeError('缺少上层');
  const effects = [];
  const mixed = state.mixTest?.portAfter ?? null;
  const incoming = state.mixTest?.incoming ?? null;
  const adds = Number(state.parameters?.upperReturnAddsAtLeast ?? 5);
  const beforeUpper = { range: { ...upper.range }, volume: upper.volume };
  upper.range = mixed ? range(mixed.lo, mixed.hi) : null;
  upper.projected = { range: upper.range, from: at, by: job ?? null, cause: '上回路清洗混合' };
  effects.push({
    layer: 'upper',
    cause: '上回路清洗，端口温度按末端读回降级',
    before: beforeUpper,
    after: { range: upper.range, volume: upper.volume },
    at,
  });
  if (lower && incoming && adds > 0) {
    const beforeLower = { range: { ...lower.range }, volume: lower.volume };
    lower.range = mix(lower.range, lower.volume, incoming, adds);
    lower.volume += adds;
    // 补充进来的这一份单独记“来路”和“末端温度”，有独立账单，
    // 不能直接并入原有高品位份额。
    lower.projected = {
      range: lower.range, from: at, by: job ?? null,
      cause: '清洗触发的下层回水补充',
      addition: {
        volume: adds,
        origin: 'upper-wash-return',
        incoming: incoming ? { lo: incoming.lo, hi: incoming.hi } : null,
        quality: incoming ? text(incoming) : '未知',
      },
    };
    effects.push({
      layer: 'lower',
      cause: '清洗触发的下层回流，体积至少增加',
      before: beforeLower,
      after: { range: lower.range, volume: lower.volume },
      addition: lower.projected.addition,
      at,
    });
  }
  void volume;
  return effects;
}

// 某时刻覆盖该时刻的最差入口区间。用于判断“此刻入口是否连续达到温限”。
export function entryAt(state, at, min = -Infinity) {
  const covering = state.draws.filter((draw) =>
    draw.entry.lo >= min && at >= draw.startAt - 1e-9 && at <= draw.endAt + 1e-9);
  if (!covering.length) return null;
  let worst = covering[0].entry;
  for (const draw of covering) worst = { lo: Math.min(worst.lo, draw.entry.lo), hi: Math.min(worst.hi, draw.entry.hi) };
  return {
    range: range(worst.lo, worst.hi),
    draws: covering,
    at,
  };
}

// 按入口温限把取水记录分成连续段。段与段之间只要有重叠或紧接就算连续；
// 断流超过容差即视为新的一段。
export function runs(state, { min = -Infinity, job = null, end = null, gap = 1e-6 } = {}) {
  const draws = state.draws
    .filter((draw) => draw.entry.lo >= min)
    .filter((draw) => (job === null || draw.job === job))
    .filter((draw) => (end === null || draw.end === end))
    .sort((a, b) => a.startAt - b.startAt || a.endAt - b.endAt);
  const groups = [];
  let current = null;
  for (const draw of draws) {
    if (!current || draw.startAt > current.endAt + gap) {
      current = { startAt: draw.startAt, endAt: draw.endAt, volume: 0, draws: [], worst: draw.entry };
      groups.push(current);
    }
    current.endAt = Math.max(current.endAt, draw.endAt);
    current.volume += draw.volume;
    current.worst = { lo: Math.min(current.worst.lo, draw.entry.lo), hi: Math.min(current.worst.hi, draw.entry.hi) };
    current.draws.push(draw);
  }
  return groups.map((group) => ({ ...group, worst: range(group.worst.lo, group.worst.hi) }));
}

export function describeLayer(state, name) {
  const layer = state.layers[name];
  if (!layer) return `${name}: 未知`;
  const bounds = text(effectiveRange(state, name));
  return `${name}: ${bounds}，可证体积 ${layer.volume}`;
}

export function snapshot(state) {
  return clone(state);
}

export { hull, lower };
