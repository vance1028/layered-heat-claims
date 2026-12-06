// 承诺账本：把已受理的联合订单与已交付的份额分开。新时段受理前，先扣掉
// 旧承诺尚未交付且实际占用同一层位的部分；回接后两个窗口不能占用同一份
// 高品位热。清洗份额若实际走下层或外部支路，不占上层可证体积。

import { planJointOrder } from './claims.mjs';

function splitClaim(state, claim) {
  const parameters = state.parameters ?? {};
  const curingAmount = Number(parameters.curingAmount ?? 36);
  const total = Number(claim.amount ?? 0);
  // 联合订单的请求量按“养护 + 清洗”理解；养护份额占用上层，清洗份额
  // 默认按路径 A 走下层/外部，不占上层。若选择上回路清洗（路径 B），
  // 需要显式指定 route，届时清洗份额也占用上层。
  if (total > curingAmount) {
    return {
      curing: Math.min(total, curingAmount),
      wash: total - curingAmount,
      route: claim.route ?? 'A',
    };
  }
  return { curing: total, wash: 0, route: claim.route ?? 'A' };
}

function upperOccupancy(state, claim) {
  const parts = splitClaim(state, claim);
  if (parts.route === 'B') return parts.curing + parts.wash;
  return parts.curing;
}

export function commitments(state) {
  const entries = [];
  for (const claim of state.claims) {
    const delivered = state.draws
      .filter((draw) => draw.job === claim.job)
      .reduce((sum, draw) => sum + draw.volume, 0);
    const parts = splitClaim(state, claim);
    const outstanding = Math.max(0, Number(claim.amount ?? 0) - delivered);
    entries.push({
      job: claim.job,
      stage: claim.stage,
      amount: claim.amount,
      delivered,
      outstanding,
      upperOutstanding: Math.max(0, upperOccupancy(state, claim) - delivered),
      route: parts.route,
      at: claim.at,
    });
  }
  return entries;
}

export function reserveNext(state, { id = 'next', amount, at = state.at, route = 'A' } = {}) {
  const plan = planJointOrder(state, { id });
  const available = plan.remaining.availableVolume;
  const outstanding = commitments(state)
    .filter((entry) => entry.stage !== 'received')
    .reduce((sum, entry) => sum + entry.upperOutstanding, 0);
  const free = Math.max(0, available - outstanding);
  const requested = Number(amount ?? plan.remaining.curingAmount);
  const earliest = plan.nextPossibleAt;
  const inWindow = Number.isFinite(earliest) && at >= earliest;
  // 未到可受理时点或没有剩余份额时都不承诺；不能把“能办时点”当成已受理。
  const granted = inWindow ? Math.min(requested, free) : 0;
  return {
    id,
    at,
    route,
    requested,
    available,
    outstanding,
    free,
    granted,
    denied: requested - granted,
    nextPossibleAt: earliest,
    accepted: inWindow && granted > 0,
    basis: outstanding > 0
      ? '先扣已受理未交付、且占用上层的旧承诺；剩余部分才可用于新时段'
      : '按当前剩余可证体积受理',
    note: !inWindow
      ? `尚未到可受理时点 ${earliest}，这一请求只登记为未受理`
      : (granted < requested
        ? '新时段只能承诺剩余份额；累计取热不足时须等旧承诺交付后再受理，不能重复占用同一份高品位热。'
        : '剩余可证体积足以覆盖本次请求。'),
  };
}

export function reserveWash(state, { id = 'wash-next', amount, at = state.at, route = 'A' } = {}) {
  const parameters = state.parameters ?? {};
  const agreement = Number(amount ?? parameters.washFull ?? 30);
  const minimum = Number(parameters.washMinimum ?? 15);
  const lower = state.layers.lower;
  const addition = lower?.projected?.addition;
  const washable = route === 'B'
    ? Number(state.layers.upper?.volume ?? 0)
    : Number(lower?.volume ?? 0);
  // 清洗走下层时，回流补充份额体积可用，但必须按回流的来路温度另计；
  // 不能因为“总量够”就把份额算进高品位养护。
  return {
    id,
    at,
    agreement,
    minimum,
    route,
    washable,
    divertedVolume: addition?.volume ?? 0,
    divertedQuality: addition?.quality ?? null,
    granted: Math.min(agreement, washable),
    billable: Math.min(agreement, washable) >= minimum,
    note: '清洗按交够约定体积结算；回流补充份额按末端温度另计，不进入养护高品位份额。',
  };
}
