import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parametersFromFixture } from '../lib/config.mjs';
import { createState, ingest, confirmReturn, cycleOf } from '../lib/model.mjs';
import { planJointOrder, flowCapability, computeRemaining, witness } from '../lib/claims.mjs';
import { settle } from '../lib/settle.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/scenario.json', import.meta.url)));
const parameters = parametersFromFixture(fixture.parameters);

function stateAt(limit = Infinity) {
  const state = createState(parameters, 0);
  for (const [at, device, kind, body] of fixture.events) {
    if (at > limit) break;
    ingest(state, { at, device, kind, body });
  }
  return state;
}

test('现场读回按区间记账，不产生罐均温或累计热量', () => {
  const state = stateAt(26);
  assert.deepEqual(state.layers.upper.range, { lo: 63, hi: 66 });
  assert.deepEqual(state.layers.lower.range, { lo: 42, hi: 46 });
  assert.equal(state.layers.upper.volume, 46);
  assert.equal(state.layers.lower.volume, 30);
  assert.equal(state.layers.upper.volume, 55 - 9);
  assert.equal(Object.prototype.hasOwnProperty.call(state, 'averageTemperature'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(state, 'totalHeat'), false);
});

test('回水已受理但未到位时，对所有可能走向保守限制新承诺', () => {
  const state = stateAt(28);
  assert.equal(state.pendingReturn.requestedLayer, 'lower');
  const plan = planJointOrder(state);
  assert.deepEqual(plan.possibleReturns, ['lower', 'upper']);
  assert.equal(plan.capacity.max, parameters.provisionalFlowMax);
  assert.equal(plan.capacity.confirmed, false);
  assert.match(plan.capacity.basis, /未实际到位/);
  // A：清洗可先办；上层连续养护在任何进上层走向下都不能承诺。
  const a = plan.routes.find((route) => route.id === 'A');
  assert.equal(a.feasible, false);
  assert.equal(a.partial, true);
  const curing = a.stages.find((stage) => stage.service === 'curing');
  assert.equal(curing.status, '待确证');
  assert.equal(curing.flowMax, parameters.provisionalFlowMax);
});

test('两种联合办理路径都写清阀效和回水层影响', () => {
  const plan = planJointOrder(stateAt(28));
  const a = plan.routes.find((route) => route.id === 'A');
  const b = plan.routes.find((route) => route.id === 'B');
  assert.equal(a.valveEffect.washTo, 'lower');
  assert.equal(a.valveEffect.upperBypassed, true);
  assert.equal(a.valveEffect.triggersLowerReturn, false);
  assert.equal(a.returnEffect.pending, true);
  assert.equal(b.valveEffect.washTo, 'upper');
  assert.equal(b.valveEffect.triggersLowerReturn, true);
  assert.match(b.valveEffect.note, /来路与末端温度/);
  const prep = b.stages.find((stage) => stage.service === 'curing');
  assert.equal(prep.mode, 'preparation-only');
  assert.equal(prep.entryMin, parameters.preheatMin);
  assert.equal(b.rejected[0].status, '不可办');
  // B 在上回路交付中温清洗，因此养护的高品位份额不能被继续标成高品位。
  assert.ok(b.stages.every((stage) => stage.entry.lo < parameters.curingMin
    || stage.service === 'curing' && stage.entryMin < parameters.curingMin));
});

test('上回路清洗后不把原养护份额继续标成高品位', () => {
  const state = stateAt(28);
  const plan = planJointOrder(state);
  const b = plan.routes.find((route) => route.id === 'B');
  const rejected = b.rejected[0];
  assert.equal(rejected.service, 'curing');
  assert.equal(rejected.status, '不可办');
  assert.ok(rejected.perOutcome.every((result) => !result.ok));
  // 混合后的上层端口读回低于连续养护下限。
  assert.equal(state.mixTest.portAfter.lo < parameters.curingMin, true);
});

test('已取合格热段保持，后续承诺不重写旧结算', () => {
  const state = stateAt(28);
  computeRemaining(state);
  const remaining = computeRemaining(state);
  assert.equal(remaining.delivered, 9);
  assert.equal(state.draws[0].entry.lo, 62);
  const settlement = settle(state);
  assert.equal(settlement.witness.draws[0].entry, '62–63');
  assert.equal(settlement.witness.draws[0].reaching, true);
  // new-combined 只是“受理”，还没有交付，不能凭旧取水算成已交。
  assert.equal(settlement.jobs['new-combined'].delivered, 0);
  assert.equal(settlement.jobs['new-combined'].conditions.settled, false);
  const prior = state.draws.find((draw) => draw.end === 'curing');
  assert.equal(prior.volume, 9);
});

test('利用后来读回确证流量只更新当前剩余承诺', () => {
  const state = stateAt(28);
  ingest(state, {
    at: 31, device: 'sensor', kind: 'return', body: { requestedLayer: 'lower', actualLayer: 'lower', actualAt: 31 },
  });
  const before = planJointOrder(state);
  ingest(state, { at: 32, device: 'counter', kind: 'meter', body: { volume: 4.0 } });
  const after = planJointOrder(state);
  assert.equal(before.remaining.delivered, after.remaining.delivered);
  assert.equal(state.returns.at(-1).status, 'actual');
});

test('回水层实际到位后，剩余承诺按实际进层更新', () => {
  const state = stateAt(28);
  confirmReturn(state, { requestedLayer: 'lower', actualLayer: 'lower', at: 28, actualAt: 28 });
  assert.equal(state.pendingReturn, null);
  const plan = planJointOrder(state);
  assert.equal(plan.capacity.pending, false);
});
