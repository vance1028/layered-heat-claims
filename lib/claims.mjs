// 承诺与联合订单方案。
//
// 回水层“已受理、未实际到位”时，对仍可能的每个实际进层分别推演；只有
// 所有走向都成立的阶段才写入新承诺。所有入口判断都用读回区间的下界。

import { fromArray, isRange, meets, mix, range, text } from './interval.mjs';
import { applyUpperWashEffect, confirmReturn, effectiveRange } from './model.mjs';

export const PASS = '可承诺';
export const HOLD = '待确证';
export const BLOCKED = '不可办';

function cloneState(state) {
  return structuredClone(state);
}

// 把“尚未到位”的回水按每个可能进层展开成候选现状。
export function possibleStates(state, { at = state.at } = {}) {
  if (!state.pendingReturn) return [{ outcome: 'current', state }];
  const outcomes = ['lower', 'upper'];
  return outcomes.map((actualLayer) => {
    const next = cloneState(state);
    confirmReturn(next, {
      requestedLayer: state.pendingReturn.requestedLayer,
      actualLayer,
      at: state.pendingReturn.at,
      actualAt: at,
      device: state.pendingReturn.device,
      boot: state.pendingReturn.boot,
    });
    next.pendingReturn = state.pendingReturn;
    return { outcome: actualLayer, state: next };
  });
}

function aggregate(outcomes, evaluate) {
  const results = outcomes.map(({ outcome, state }) => ({ outcome, ...evaluate(state) }));
  const ok = results.length > 0 && results.every((result) => result.ok);
  return {
    ok,
    results,
    entry: pickWorst(results, 'entry'),
    volume: Math.min(...results.map((result) => result.volume)),
    flowMax: Math.min(...results.map((result) => result.flowMax)),
  };
}

function pickWorst(results, field) {
  const ranges = results.map((result) => result[field]).filter(isRange);
  if (!ranges.length) return null;
  return range(
    Math.min(...ranges.map((item) => item.lo)),
    Math.min(...ranges.map((item) => item.hi)),
  );
}

export function flowCapability(state) {
  const parameters = state.parameters ?? {};
  const confirmed = Number.isFinite(state.flow?.measuredMax) && state.flow?.confirmedAt !== null
    && state.flow?.confirmedAt !== undefined;
  const provisional = Number(parameters.provisionalFlowMax ?? 2);
  const confirmedCap = confirmed
    ? Math.min(Number(state.flow.measuredMax), Number(parameters.flowMax ?? 3), Number(parameters.mixedFlowMax ?? 3))
    : provisional;
  const pending = state.pendingReturn !== null && state.pendingReturn !== undefined;
  const max = pending ? Math.min(provisional, confirmedCap) : confirmedCap;
  const basis = pending
    ? '回水层已受理但未实际到位，按临时上限保守限制新承诺'
    : (confirmed
      ? `流量读回上限 ${state.flow.measuredMax}；与联合办理阀效上限取小`
      : '尚无流量读回，按临时上限');
  return { max, confirmed: confirmed && !pending, pending, basis, provisional };
}

function washVolume(parameters) {
  return {
    agreement: Number(parameters.washFull ?? 30),
    minimum: Number(parameters.washMinimum ?? 15),
  };
}

function lowerState(state) {
  return {
    entry: effectiveRange(state, 'lower'),
    volume: state.layers.lower?.volume ?? 0,
  };
}

function upperState(state) {
  return {
    entry: effectiveRange(state, 'upper'),
    volume: state.layers.upper?.volume ?? 0,
  };
}

// 路径 A：清洗实际走下层，保持上层连续温限。上层养护在回水走向未定时
// 无法在所有走向下成立，因此只先承诺下层清洗，养护待回水实际到位。
function routeA(state, outcomes, capacity) {
  const parameters = state.parameters ?? {};
  const wash = washVolume(parameters);
  const washMin = Number(parameters.isolatedWashMin ?? 40);
  const washFlow = Math.min(capacity.max, Number(parameters.isolatedWashFlow ?? 1.4));
  const curingMin = Number(parameters.curingMin ?? 60);
  const curingAmount = Number(parameters.curingAmount ?? 36);

  const washEval = aggregate(outcomes, (candidate) => {
    const lower = lowerState(candidate);
    const deliverable = Math.min(wash.agreement, lower.volume);
    return {
      ok: isRange(lower.entry) && meets(lower.entry, washMin)
        && deliverable >= wash.minimum && washFlow > 0,
      entry: lower.entry,
      volume: deliverable,
      flowMax: washFlow,
      reason: !isRange(lower.entry)
        ? '下层入口失去可证区间'
        : !meets(lower.entry, washMin)
          ? `下层入口下限低于 ${washMin}`
          : deliverable < wash.minimum
            ? `下层可交体积 ${deliverable} 低于最小 ${wash.minimum}`
            : '清洗走下层，未扰动上层',
    };
  });

  const curingEval = aggregate(outcomes, (candidate) => {
    const upper = upperState(candidate);
    return {
      ok: isRange(upper.entry) && meets(upper.entry, curingMin) && upper.volume >= curingAmount,
      entry: upper.entry,
      volume: Math.min(curingAmount, upper.volume),
      flowMax: Math.min(capacity.max, Number(parameters.flowMax ?? 3)),
      reason: !isRange(upper.entry)
        ? '上层入口失去可证区间'
        : !meets(upper.entry, curingMin)
          ? `上层入口下限 ${upper.entry.lo} 低于养护 ${curingMin}`
          : upper.volume < curingAmount
            ? `上层可证体积 ${upper.volume} 低于累计取热 ${curingAmount}`
            : '上层连续温限在任何回水走向下都成立',
    };
  });

  const washStage = {
    seq: 1,
    service: 'wash',
    layer: 'lower',
    mode: 'lower-wash-actual',
    entryMin: washMin,
    entry: washEval.entry,
    flowMax: washEval.flowMax,
    claimVolume: wash.agreement,
    minimumVolume: wash.minimum,
    status: washEval.ok ? PASS : BLOCKED,
    settlement: '按实际交够约定的体积结算；不足最小体积只算未办成',
    effects: '清洗实际走下层，不占用上回路，也不触发上层混合。',
    perOutcome: washEval.results,
  };

  const curingStage = {
    seq: 2,
    service: 'curing',
    layer: 'upper',
    mode: 'upper-continuous',
    entryMin: curingMin,
    entry: curingEval.entry,
    flowMax: curingEval.flowMax,
    claimVolume: curingAmount,
    status: state.pendingReturn ? HOLD : (curingEval.ok ? PASS : BLOCKED),
    settlement: '连续温限和累计取热分别成立；按实际交够的体积结算',
    effects: '清洗已经在另一支路走下层，上层不被搅动；但回水实际进上层会降级上层端口，'
      + '因此在未确证前不能承诺连续养护。',
    perOutcome: curingEval.results,
  };

  return {
    id: 'A',
    name: '清洗实际走下层，随后办理上层连续养护',
    feasible: washEval.ok && !state.pendingReturn && curingEval.ok,
    partial: washEval.ok,
    rationale: '清洗不经过上回路，上层连续温限保持读回区间；代价是下层支路流量较小，'
      + '且回水实际进层未定前不能承诺上层连续养护。',
    stages: [washStage, curingStage],
    flow: {
      washMax: washFlow,
      curingMax: curingStage.flowMax,
      jointMax: capacity.max,
      note: `下层清洗 ${washFlow} 与养护 ${curingStage.flowMax} 合流受罐口总流量 ${capacity.max} 限制；`
        + '同时全开会超过上限，实际需分时或降流。',
    },
    valveEffect: {
      washTo: 'lower',
      upperBypassed: true,
      returnTo: 'lower',
      triggersLowerReturn: false,
      note: '清洗不在上回路取热，故不触发中低层回流；代价是下层入口品位与可用流量都较低。',
    },
    returnEffect: {
      requestedLayer: 'lower',
      pending: !!state.pendingReturn,
      note: '回水按下层接入；实际到位前，凡在“进上层”走向下会降级的承诺都不算成立。',
    },
  };
}

// 路径 B：先在上回路交付清洗的均匀中温量；清洗本身会触发中低层回流，
// 上层端口按读回的中温登记，因此养护只办准备阶段（低品位证据），
// 不把原养护份额继续标成高品位。
function routeB(state, outcomes, capacity) {
  const parameters = state.parameters ?? {};
  const wash = washVolume(parameters);
  const washMin = Number(parameters.upperMixMin ?? 45);
  const preheatMin = Number(parameters.preheatMin ?? 47);
  const preheatAmount = Number(parameters.preheatAmount ?? 12);
  const preheatFlow = Number(parameters.preheatFlowMax ?? 1.2);
  const curingMin = Number(parameters.curingMin ?? 60);
  const curingAmount = Number(parameters.curingAmount ?? 36);

  const washEval = aggregate(outcomes, (candidate) => {
    const upper = upperState(candidate);
    const deliverable = Math.min(wash.agreement, upper.volume);
    return {
      ok: isRange(upper.entry) && meets(upper.entry, washMin)
        && deliverable >= wash.minimum && capacity.max > 0,
      entry: upper.entry,
      volume: deliverable,
      flowMax: capacity.max,
      reason: !isRange(upper.entry)
        ? '上层入口失去可证区间'
        : !meets(upper.entry, washMin)
          ? `上层入口下限低于清洗 ${washMin}`
          : deliverable < wash.minimum
            ? `上层可交体积 ${deliverable} 低于最小 ${wash.minimum}`
            : '上回路可交均匀中温量',
    };
  });

  // 清洗在上回路造成的实际阀效与回水混合，先作用在每个走向上。
  const afterWash = outcomes.map(({ outcome, state: candidate }) => {
    const next = cloneState(candidate);
    applyUpperWashEffect(next, { volume: wash.agreement, at: next.at, job: 'new-combined' });
    return { outcome, state: next };
  });

  const prepEval = aggregate(afterWash, (candidate) => {
    const upper = upperState(candidate);
    return {
      ok: isRange(upper.entry) && meets(upper.entry, preheatMin) && upper.volume >= preheatAmount,
      entry: upper.entry,
      volume: Math.min(preheatAmount, upper.volume),
      flowMax: preheatFlow,
      reason: !isRange(upper.entry)
        ? '上回路混合后没有可证区间'
        : !meets(upper.entry, preheatMin)
          ? `混合后上层下限低于准备阶段 ${preheatMin}`
          : upper.volume < preheatAmount
            ? `混合后可证体积 ${upper.volume} 低于预热 ${preheatAmount}`
            : '仍有较低品位证据，保温支路够一次可独立计价的预热',
    };
  });

  const continuous = aggregate(afterWash, (candidate) => {
    const upper = upperState(candidate);
    return {
      ok: isRange(upper.entry) && meets(upper.entry, curingMin) && upper.volume >= curingAmount,
      entry: upper.entry,
      volume: Math.min(curingAmount, upper.volume),
      flowMax: Math.min(capacity.max, Number(parameters.flowMax ?? 3)),
      reason: '上回路清洗混合后上层已不再具备连续养护的高品位证据',
    };
  });

  const washStage = {
    seq: 1,
    service: 'wash',
    layer: 'upper',
    mode: 'upper-homogeneous-wash',
    entryMin: washMin,
    entry: washEval.entry,
    flowMax: washEval.flowMax,
    claimVolume: wash.agreement,
    minimumVolume: wash.minimum,
    status: washEval.ok ? PASS : BLOCKED,
    settlement: '按实际交够约定的体积结算；均匀中温量按交付体积计价',
    effects: '上回路取清洗会触发中低层回流；上层端口按末端读回登记为中温区间。',
    perOutcome: washEval.results,
  };

  const prepStage = {
    seq: 2,
    service: 'curing',
    layer: 'upper',
    mode: 'preparation-only',
    entryMin: preheatMin,
    entry: prepEval.entry,
    flowMax: prepEval.flowMax,
    claimVolume: preheatAmount,
    status: prepEval.ok ? PASS : BLOCKED,
    settlement: '只按准备阶段实际交付的体积结算；连续养护另行受理',
    effects: '原本的养护份额在上回路清洗后降为中温，不能继续标成高品位；'
      + '下层因回流增加的可取体积须注明来路与末端温度。',
    perOutcome: prepEval.results,
  };

  const continuousStage = {
    seq: 2,
    service: 'curing',
    layer: 'upper',
    mode: 'upper-continuous',
    entryMin: curingMin,
    entry: continuous.entry,
    flowMax: continuous.flowMax,
    claimVolume: curingAmount,
    status: BLOCKED,
    settlement: '连续养护需单独受理，且必须在没有上层混合的支路上',
    effects: '与路径 A 互斥：一旦上回路清洗，原上层高品位份额已被置换。',
    perOutcome: continuous.results,
  };

  return {
    id: 'B',
    name: '先交上回路清洗的均匀中温量，养护只办准备阶段',
    feasible: washEval.ok && prepEval.ok,
    partial: washEval.ok,
    rationale: '先把清洗在上回路办完，可以立即交付均匀中温量；但由此触发的中低层回流'
      + '会把上层端口降为读回的中温区间，所以下一张联合单中的养护只能办准备阶段。',
    stages: [washStage, prepStage],
    rejected: [continuousStage],
    flow: {
      washMax: capacity.max,
      preheatMax: preheatFlow,
      jointMax: capacity.max,
      note: `清洗后保温支路预热 ${preheatFlow}，不与其他支路叠加超过 ${capacity.max}。`,
    },
    valveEffect: {
      washTo: 'upper',
      upperBypassed: false,
      returnTo: 'upper',
      triggersLowerReturn: true,
      note: '上回路清洗触发中低层回流：下层补充了可取体积，但须先留住来路与末端温度；'
        + '上层原高品位份额不可继续按原品位计。',
    },
    returnEffect: {
      requestedLayer: 'upper',
      pending: !!state.pendingReturn,
      note: '回水实际进上层时，上层按末端读回的中温区间登记，连续养护暂不成立。',
    },
  };
}

export function planJointOrder(state, { id = 'new-combined', stage = 'requested', at = state.at } = {}) {
  const parameters = state.parameters ?? {};
  const capacity = flowCapability(state);
  const outcomes = possibleStates(state, { at });
  const routes = [routeA(state, outcomes, capacity), routeB(state, outcomes, capacity)];
  const full = routes.filter((route) => route.feasible);
  const partial = routes.filter((route) => route.partial);
  const recommended = full.find((route) => route.id === 'B')
    ?? full.find((route) => route.id === 'A')
    ?? partial[0]
    ?? null;
  const remaining = computeRemaining(state, { capacity, job: id });
  const preheat = preheatStatus(state, outcomes);

  return {
    id,
    stage,
    at,
    request: {
      sequence: '清洗在前；养护的连续温限和累计取热分别成立',
      curingMinimum: Number(parameters.curingMin ?? 60),
      curingAmount: Number(parameters.curingAmount ?? 36),
      washMinimumVolume: Number(parameters.washMinimum ?? 15),
      washAgreementVolume: Number(parameters.washFull ?? 30),
    },
    capacity,
    possibleReturns: outcomes.map((item) => item.outcome),
    routes,
    recommended: recommended ? { id: recommended.id, mode: recommended.stages.map((stage) => stage.mode).join('+'), safe: recommended.feasible } : null,
    nextPossibleAt: remaining.nextPossibleAt,
    remaining,
    preheat,
    independentWash: independentWashStatus(state),
    warnings: buildWarnings(state, parameters, capacity),
  };
}

function preheatStatus(state, outcomes) {
  const parameters = state.parameters ?? {};
  const min = Number(parameters.preheatMin ?? 47);
  const amount = Number(parameters.preheatAmount ?? 12);
  const flow = Number(parameters.preheatFlowMax ?? 1.2);
  const results = outcomes.map(({ outcome, state: candidate }) => {
    const upper = upperState(candidate);
    const alreadyPreheated = candidate.draws
      .filter((draw) => draw.end !== 'wash-separate' && draw.entry.lo >= min)
      .reduce((sum, draw) => sum + draw.volume, 0);
    const remaining = Math.max(0, amount - alreadyPreheated);
    return {
      outcome,
      entry: upper.entry,
      volume: upper.volume,
      alreadyPreheated,
      remaining,
      billable: isRange(upper.entry) && upper.entry.lo >= min && alreadyPreheated >= amount,
    };
  });
  const billable = results.every((item) => item.billable);
  const shortage = Math.max(0, ...results.map((item) => item.remaining));
  return {
    branch: '保温支路',
    minimum: min,
    amount,
    flow,
    billable,
    note: billable
      ? '读回体积和品位够一次可独立计价的预热'
      : `已按合格入口交付 ${results[0]?.alreadyPreheated ?? 0}，离一次可独立计价的预热还差 ${shortage}；`
        + '不能把清洗交付量当预热计价',
    perOutcome: results,
  };
}

export function independentWashStatus(state) {
  const parameters = state.parameters ?? {};
  const delivered = state.draws
    .filter((draw) => draw.end === 'wash-separate')
    .reduce((sum, draw) => sum + draw.volume, 0);
  const agreement = Number(parameters.independentWash ?? 3);
  const entry = state.draws
    .filter((draw) => draw.end === 'wash-separate')
    .reduce((worst, draw) => (worst === null || draw.entry.lo < worst.lo ? draw.entry : worst), null);
  return {
    item: 'wash-separate',
    agreement,
    delivered,
    entry: entry ? text(entry) : '无',
    complete: delivered >= agreement && (entry === null || meets(entry, Number(parameters.isolatedWashMin ?? 40))),
    note: '独立清洗项与联合订单分开办理；联合单的养护待确证不影响它继续。',
  };
}

function buildWarnings(state, parameters, capacity) {
  const warnings = [];
  if (state.pendingReturn) {
    warnings.push('回水层已受理但未实际到位：新承诺按所有仍可能走向取小，'
      + `临时容量 ${capacity.max}；凡会在“回水进上层”走向下降级的养护不能成立。`);
  }
  if (!capacity.confirmed) {
    warnings.push(capacity.pending
      ? `流量读回 ${state.flow?.measuredMax ?? '未知'} 已到，但回水实际进层未定，新承诺仍压到临时上限 ${capacity.provisional}；`
        + '到位后只更新当前剩余承诺，不重写已交结算。'
      : '流量尚未读回确证；之后的确证只更新当前剩余承诺，不重写已交结算。');
  }
  if (state.mixTest) {
    warnings.push(`上回路混合末端读回 ${text(state.mixTest.portAfter)}；`
      + `下层回流来路 ${text(state.mixTest.incoming)}。`);
  }
  if (!isRange(state.layers.lower?.range) || !isRange(state.layers.upper?.range)) {
    warnings.push('有层位失去可证区间；不能把旧的高品位标签直接沿用到新承诺。');
  }
  void parameters;
  return warnings;
}

export function computeRemaining(state, { capacity = flowCapability(state), job = 'new-combined' } = {}) {
  const parameters = state.parameters ?? {};
  const curingMin = Number(parameters.curingMin ?? 60);
  const curingAmount = Number(parameters.curingAmount ?? 36);
  const upper = state.layers.upper;
  const entry = effectiveRange(state, 'upper');
  const settled = state.draws.filter((draw) => draw.entry.lo >= curingMin);
  const delivered = settled.reduce((sum, draw) => sum + draw.volume, 0);
  const current = state.draws.filter((draw) => draw.job === job);
  const currentDelivered = current.reduce((sum, draw) => sum + draw.volume, 0);
  const entryOkay = isRange(entry) && entry.lo >= curingMin;
  const continuous = continuousRun(state, curingMin, job);
  const nextPossibleAt = nextTime(state, { capacity, entryOkay, upperVolume: upper?.volume ?? 0 });
  const addition = lowerAddition(state);
  return {
    job,
    delivered: delivered,
    deliveredBasis: '已交热量按交付当时入口区间保留；后来混合不重写旧结算',
    currentJobDelivered: currentDelivered,
    availableVolume: upper?.volume ?? 0,
    availableEntry: entry ? text(entry) : '失去可证区间',
    curingMinimum: curingMin,
    curingAmount,
    entryOkay,
    continuousOkay: continuous !== null,
    continuous,
    // 清洗回流的补充份额单列，保留来路和末端温度，不并入原养护份额。
    divertedShare: addition,
    flow: { max: capacity.max, confirmed: capacity.confirmed, basis: capacity.basis },
    nextPossibleAt,
  };
}

function lowerAddition(state) {
  const lower = state.layers.lower;
  const addition = lower?.projected?.addition ?? null;
  if (!addition) return null;
  return {
    ...addition,
    note: '补充体积先留住来路与末端温度，作为独立份额；不能把原本养护用的份额继续标成高品位。',
  };
}

function continuousRun(state, minimum, job) {
  const draws = state.draws
    .filter((draw) => draw.entry.lo >= minimum)
    .filter((draw) => draw.job === job)
    .sort((a, b) => a.startAt - b.startAt);
  if (!draws.length) return null;
  let startAt = draws[0].startAt;
  let endAt = draws[0].endAt;
  let volume = draws[0].volume;
  const gaps = [];
  for (const draw of draws.slice(1)) {
    if (draw.startAt > endAt + 1e-9) {
      gaps.push({ after: endAt, before: draw.startAt, length: draw.startAt - endAt });
      startAt = draw.startAt;
      endAt = draw.endAt;
      volume = draw.volume;
    } else {
      endAt = Math.max(endAt, draw.endAt);
      volume += draw.volume;
    }
  }
  return { startAt, endAt, volume, gaps };
}

function nextTime(state, { capacity, entryOkay, upperVolume }) {
  const parameters = state.parameters ?? {};
  const now = state.at;
  if (upperVolume <= 0) return null;
  // 下一张单只能落在下一个完整时段，而不是当前时段的剩余部分。
  let readyAt = now + Number(parameters.window ?? 12);
  const scheduled = Number(parameters.nextRequest);
  if (Number.isFinite(scheduled)) readyAt = Math.max(readyAt, scheduled);
  if (state.pendingReturn) readyAt = Math.max(readyAt, Number(state.pendingReturn.at) + 1);
  if (!capacity.confirmed) readyAt = Math.max(readyAt, now + 1);
  if (!entryOkay) readyAt = Math.max(readyAt, now + 1);
  return readyAt;
}

export function witness(state, at, minimum = Number(state.parameters?.curingMin ?? 60)) {
  const covering = state.draws
    .filter((draw) => draw.entry.lo >= minimum)
    .filter((draw) => at >= draw.startAt - 1e-9 && at <= draw.endAt + 1e-9);
  if (!covering.length) return null;
  const worst = range(
    Math.min(...covering.map((draw) => draw.entry.lo)),
    Math.min(...covering.map((draw) => draw.entry.hi)),
  );
  return {
    at,
    entry: worst,
    text: text(worst),
    draws: covering.map((draw) => ({
      startAt: draw.startAt, endAt: draw.endAt, end: draw.end, floor: draw.entry.lo,
    })),
  };
}

export function describePlan(plan) {
  const lines = [];
  lines.push(`联合订单 ${plan.id}（${plan.stage}），${plan.at} 时刻`);
  for (const route of plan.routes) {
    lines.push(`${route.id} ${route.name}；可承诺=${route.feasible}，至少清洗=${route.partial}`);
    for (const stage of route.stages) {
      lines.push(`  ${stage.seq}. ${stage.service}@${stage.layer} 入口≥${stage.entryMin} `
        + `读回 ${text(stage.entry)} 流量≤${stage.flowMax} 体积 ${stage.claimVolume}：`
        + `${stage.status}；${stage.settlement}`);
      for (const result of stage.perOutcome) {
        lines.push(`     - 回水进${result.outcome}：${result.ok ? '成立' : '不成立'}，${result.reason}`);
      }
    }
    lines.push(`  阀效：${route.valveEffect.note}`);
    lines.push(`  回水：${route.returnEffect.note}`);
  }
  lines.push(`推荐：${plan.recommended ? `${plan.recommended.id} ${plan.recommended.safe ? '（保守可承诺）' : '（仅部分阶段）'}` : '无'}`);
  lines.push(`预热：${plan.preheat.note}`);
  lines.push(`独立清洗：${plan.independentWash.note}`);
  lines.push(`下一单可受理时点：${plan.nextPossibleAt ?? '无'}`);
  for (const warning of plan.warnings) lines.push(`注意：${warning}`);
  return lines.join('\n');
}

export { fromArray, mix };
