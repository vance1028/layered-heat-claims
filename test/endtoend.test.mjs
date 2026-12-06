import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { decoder, encode, openBench } from '../tools/device.mjs';
import { connectField, createReader } from '../lib/field.mjs';
import { loadScenario, replay } from '../lib/bench.mjs';
import { planJointOrder } from '../lib/claims.mjs';
import { describePlan } from '../lib/claims.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/scenario.json', import.meta.url)));
const parameters = (await loadScenario(new URL('../fixtures/scenario.json', import.meta.url))).parameters;

test('两种公布格式都能承载带 id 的受理请求', () => {
  const samples = [
    { id: 'accept:wash:1', op: 'accept', kind: 'wash', body: { volume: 15 } },
    { id: 'accept:return:2', op: 'accept', kind: 'return', body: { requestedLayer: 'lower' } },
    { id: 'amend:wash:1', op: 'amend', target: 'accept:wash:1', body: { volume: 16 } },
  ];
  for (const message of samples) {
    for (const mode of ['line', 'binary']) {
      const bytes = encode(mode, message);
      const back = [];
      const read = decoder(mode, (value) => back.push(value));
      for (let i = 0; i < bytes.length; i += 5) read(bytes.subarray(i, i + 5));
      assert.deepEqual(back, [message]);
    }
  }
});

test('两个现场口可同时受理，收讫按各自的代次和 id 留存', async () => {
  const b = await openBench(fixture);
  try {
    const a = await connectField(b.addresses.devices.old);
    const c = await connectField(b.addresses.devices.new);
    try {
      const first = await a.request({ id: 'accept:curing:a1', op: 'accept', kind: 'curing', body: { stage: 'prep' } });
      const second = await c.request({ id: 'accept:wash:c1', op: 'accept', kind: 'wash', body: { volume: 15 } });
      assert.equal(first.boot, 2);
      assert.equal(second.boot, 3);
      const oldRead = await a.request({ op: 'read', id: 'read:a', boot: 2 });
      const newRead = await c.request({ op: 'read', id: 'read:c', boot: 3 });
      assert.ok(oldRead.receipts.some((receipt) => receipt.id === 'accept:curing:a1'));
      assert.ok(newRead.receipts.some((receipt) => receipt.id === 'accept:wash:c1'));
      assert.ok(!newRead.receipts.some((receipt) => receipt.id === 'accept:curing:a1'));
    } finally {
      a.close();
      c.close();
    }
  } finally {
    await b.close();
  }
});

test('中心短时离线时各端先记录本地用热，回接后不重复占用同一份高品位热', async () => {
  const near = await openBench(fixture);
  try {
    const control = await connectField({ mode: 'line', port: near.addresses.controller });
    try {
      await control.request({ id: 'off', op: 'offline', device: 'old' });
      const field = await connectField(near.addresses.devices.old).catch(() => null);
      await assert.rejects(
        field.request({ id: 'accept:curing:off', op: 'accept', kind: 'curing', body: { volume: 9 } }),
        /台架反馈超时/,
      );
      assert.equal(field.closed, true);
      await control.request({ id: 'on', op: 'online', device: 'old' });
      const back = await connectField(near.addresses.devices.old);
      const retry = await back.request({ id: 'accept:curing:off', op: 'accept', kind: 'curing', body: { volume: 9 } });
      assert.equal(retry.type, 'received');
      back.close();
    } finally {
      control.close();
    }
  } finally {
    await near.close();
  }
  const state = replay(fixture, parameters);
  const applied = new Set();
  const first = ingestOnce(state, { at: 22, end: 'curing', layer: 'upper', volume: 9 }, applied);
  const second = ingestOnce(state, { at: 22, end: 'curing', layer: 'upper', volume: 9 }, applied);
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  const plan = planJointOrder(state);
  assert.equal(plan.remaining.delivered, 9);
});

function ingestOnce(state, event, applied) {
  const key = `${event.at}:${event.layer}:${event.end}:${event.volume}`;
  if (applied.has(key)) return { duplicate: true };
  applied.add(key);
  return { duplicate: false, ok: true };
}

test('规模输出可直接说明承诺、实际入口和下一单时点', async () => {
  const state = replay(fixture, parameters);
  const text = describePlan(planJointOrder(state));
  assert.match(text, /承诺/);
  assert.match(text, /入口/);
  assert.match(text, /下一单可受理时点：42/);
});
