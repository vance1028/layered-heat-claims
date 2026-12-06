import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { loadScenario, replay } from '../lib/bench.mjs';
import { reserveNext, reserveWash, commitments } from '../lib/ledger.mjs';
import { applyUpperWashEffect } from '../lib/model.mjs';
import { settle } from '../lib/settle.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/scenario.json', import.meta.url)));
const parameters = (await loadScenario(new URL('../fixtures/scenario.json', import.meta.url))).parameters;

test('未到可受理时点时，新请求只登记为未受理', () => {
  const state = replay(fixture, parameters);
  const early = reserveNext(state, { at: 31 });
  assert.equal(early.nextPossibleAt, 42);
  assert.equal(early.accepted, false);
  assert.equal(early.granted, 0);
  assert.match(early.note, /尚未到可受理时点/);
  const due = reserveNext(state, { at: 42 });
  assert.equal(due.accepted, true);
  // 旧联合单尚未交付的养护份额（36）先占用上层，只剩 10 可用。
  assert.equal(due.outstanding, 36);
  assert.equal(due.free, 10);
  assert.equal(due.granted, 10);
});

test('回接后两个窗口不能占用同一份高品位热', () => {
  const state = replay(fixture, parameters);
  const outstandingBefore = commitments(state).reduce((sum, item) => sum + item.upperOutstanding, 0);
  const reserved = reserveNext(state, { at: 42 });
  // 新申请拿到剩余 10 之后，两笔占用的上层份额合计仍不超过可证体积 46。
  assert.equal(reserved.granted + reserved.outstanding, reserved.available);
  // 旧承诺的上层占用即 36；prior-curing 的 9 已收讫，不再重复占用。
  assert.equal(reserved.outstanding, 36);
  assert.equal(outstandingBefore, 45);
  assert.ok(reserved.outstanding < outstandingBefore);
  // 即便新时段的申请量更大，也不能超过剩余份额。
  const greedy = reserveNext(state, { at: 42, amount: 80 });
  assert.equal(greedy.granted, 10);
  assert.equal(greedy.denied, 70);
});

test('上回路清洗的回流份额按来路与末端温度单列，不并入养护高品位', () => {
  const state = replay(fixture, parameters);
  const effects = applyUpperWashEffect(state, { volume: parameters.washFull, at: state.at, job: 'new-combined' });
  const lower = effects.find((effect) => effect.layer === 'lower');
  assert.ok(lower.addition);
  assert.equal(lower.addition.volume, parameters.upperReturnAddsAtLeast);
  assert.equal(lower.addition.origin, 'upper-wash-return');
  assert.equal(lower.addition.quality, '38–41');
  const settlement = settle(state);
  assert.ok(settlement.diverted);
  assert.equal(settlement.diverted.origin, 'upper-wash-return');
  assert.equal(settlement.diverted.billable, false);
  // 上层已被混合到中温，养护的高品位份额不再成立。
  assert.equal(state.layers.upper.range.lo, parameters.mixedUpperAfter.lo);
  assert.ok(state.layers.upper.range.lo < parameters.curingMin);
});

test('清洗按交够约定体积结算，不足最小体积只算未办成', () => {
  const state = replay(fixture, parameters);
  const settlement = settle(state);
  // 夹具里的独立清洗只交了 3，低于最小 15。
  assert.equal(settlement.wash.delivered, 3);
  assert.equal(settlement.wash.complete, false);
  assert.match(settlement.wash.progress, /未办成/);
  const next = reserveWash(state);
  assert.equal(next.granted, Math.min(next.agreement, state.layers.lower.volume));
  assert.equal(next.billable, true);
});

test('保温支路只认一次可独立计价的预热', () => {
  const state = replay(fixture, parameters);
  const settlement = settle(state);
  // 已有的 9 个体积取水不足预热 12，不能当预热计价。
  assert.equal(settlement.preheat.billable, false);
  assert.match(settlement.preheat.note, /不能当预热/);
});

test('结算保留当时入口品位，后来混合不改写已交段', () => {
  const state = replay(fixture, parameters);
  const before = settle(state);
  const witnessBefore = before.witness.draws.find((draw) => draw.end === 'curing');
  assert.equal(witnessBefore.entry, '62–63');
  applyUpperWashEffect(state, { volume: parameters.washFull, at: state.at, job: 'new-combined' });
  const after = settle(state);
  const witnessAfter = after.witness.draws.find((draw) => draw.end === 'curing');
  assert.deepEqual(witnessAfter, witnessBefore);
  assert.equal(after.witness.draws.find((draw) => draw.end === 'curing').reaching, true);
});

test('既有已收讫单按自身申报量对账，新联合单按约定的养护累计量', () => {
  const state = replay(fixture, parameters);
  const jobs = settle(state).jobs;
  // prior-curing 申报 9、实际也交付 9，温限与累计都对上，才算结清。
  assert.equal(jobs['prior-curing'].delivered, 9);
  assert.equal(jobs['prior-curing'].conditions.continuous, true);
  assert.equal(jobs['prior-curing'].conditions.cumulative, true);
  assert.equal(jobs['prior-curing'].conditions.settled, true);
  // new-combined 只有“受理”，没有交付，不能凭旧的取水算成已交。
  assert.equal(jobs['new-combined'].delivered, 0);
  assert.equal(jobs['new-combined'].conditions.settled, false);
  assert.equal(jobs['new-combined'].entry, '未交付');
});

test('回水层未到位时，结算明确标出旧账不重算', () => {
  const state = replay(fixture, parameters);
  const settlement = settle(state);
  assert.equal(settlement.pendingReturn.requestedLayer, 'lower');
  assert.match(settlement.pendingReturn.note, /旧账不重算/);
  assert.equal(settlement.returns.at(-1).status, 'pending');
});
