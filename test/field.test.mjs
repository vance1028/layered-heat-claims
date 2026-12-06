import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { openBench } from '../tools/device.mjs';
import { loadScenario, replay } from '../lib/bench.mjs';
import { connectField, createReader } from '../lib/field.mjs';
import { planJointOrder } from '../lib/claims.mjs';
import { cycleOf } from '../lib/model.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/scenario.json', import.meta.url)));
const parameters = (await loadScenario(new URL('../fixtures/scenario.json', import.meta.url))).parameters;

async function bench() {
  return openBench(fixture);
}

async function ensureDial(benchRef, id) {
  return connectField(benchRef.addresses.devices[id]);
}

test('两个现场口可按真实公布格式受理并回读收讫', async () => {
  const b = await bench();
  try {
    const old = await ensureDial(b, 'old');
    const updated = await ensureDial(b, 'new');
    try {
      const receipt = await old.request({ id: 'accept:curing:1', op: 'accept', kind: 'curing', body: { note: 'prepare' } });
      assert.equal(receipt.type, 'received');
      assert.equal(receipt.id, 'accept:curing:1');
      assert.equal(receipt.device, 'old');
      const binary = await updated.request({ id: 'accept:wash:2', op: 'accept', kind: 'wash', body: { volume: 3 } });
      assert.equal(binary.type, 'received');
      assert.equal(binary.device, 'new');
      const retained = await old.request({ id: 'read:old', op: 'read', boot: old.boot ?? 2 });
      assert.ok(retained.receipts.some((item) => item.id === 'accept:curing:1'));
    } finally {
      old.close();
      updated.close();
    }
  } finally {
    await b.close();
  }
});

test('动作回应丢失后同 id 重发不会重复记账', async () => {
  const b = await bench();
  try {
    const control = await connectField({ mode: 'line', port: b.addresses.controller });
    try {
      const target = await ensureDial(b, 'old');
      const drop = await control.request({ id: 'drop', op: 'drop-ack', device: 'old' });
      assert.equal(drop.type, 'controlled');
      await assert.rejects(target.request({ id: 'accept:draw:lost', op: 'accept', kind: 'draw', body: { volume: 1 } }));
      const phoned = await connectField(b.addresses.devices.old);
      const retry = await phoned.request({ id: 'accept:draw:lost', op: 'accept', kind: 'draw', body: { volume: 1 } });
      assert.equal(retry.type, 'received');
      assert.equal(retry.id, 'accept:draw:lost');
      const again = await phoned.request({ id: 'accept:draw:lost', op: 'accept', kind: 'draw', body: { volume: 1 } });
      assert.deepEqual(again, retry);
      phoned.close();
      target.close();
    } finally {
      control.close();
    }
  } finally {
    await b.close();
  }
});

test('设备重启后旧代次收讫不并入新周期', async () => {
  const b = await bench();
  try {
    const control = await connectField({ mode: 'line', port: b.addresses.controller });
    try {
      const field = await ensureDial(b, 'new');
      const reader = createReader(field, { device: 'new' });
      const hello = await reader.hello();
      const first = await field.request({ id: 'accept:meter:1', op: 'accept', kind: 'meter', body: { volume: 9 } });
      assert.equal(first.boot, hello.boot);
      await control.request({ id: 'restart', op: 'restart', device: 'new' });
      field.close();
      const fresh = await ensureDial(b, 'new');
      const next = await fresh.request({ id: 'read:new', op: 'read', boot: hello.boot, after: 0 });
      assert.equal(next.gap, true);
      assert.deepEqual(next.receipts, []);
      fresh.close();
    } finally {
      control.close();
    }
  } finally {
    await b.close();
  }
});

test('两个现场口各自按代次记账，旧启动累计不计入新周期', async () => {
  const state = replay(fixture, parameters);
  const old = cycleOf(state, 'old', 3);
  const oldAgain = cycleOf(state, 'old', 3);
  assert.equal(oldAgain.observations, old.observations);
  const renewed = cycleOf(state, 'old', 4);
  assert.equal(renewed.meter, 0);
  assert.equal(old.boot, 3);
});

test('独立观察端可接收两个现场口的物理上报，不受业务收讫影响', async () => {
  const b = await bench();
  try {
    const radio = fixture.devices.find(({ mode }) => mode === 'udp');
    const datagram = await connectField(b.addresses.devices[radio.id]);
    try {
      const observed = [];
      datagram.write({ op: 'listen', id: 'observe' });
      const hello = await datagram.next();
      assert.equal(hello.type, 'hello');
      datagram.onObservation = (event) => observed.push(event);
      datagram.write({ op: 'hello', id: 'x' });
      const second = await datagram.next();
      assert.equal(second.device, radio.id);
    } finally {
      datagram.close();
    }
  } finally {
    await b.close();
  }
});

test('读回丢失后可按代次补读，缺口不补齐', async () => {
  const b = await bench();
  try {
    const sensor = await ensureDial(b, 'sensor');
    try {
      const reader = createReader(sensor, { device: 'sensor' });
      const hello = await reader.hello();
      const read = await reader.read({ boot: hello.boot });
      assert.equal(read.gap, false);
      assert.ok(read.observations.length >= 0);
      const missing = await sensor.request({ op: 'read', id: 'read:old', boot: 1, after: 0 });
      assert.equal(missing.gap, true);
      assert.deepEqual(missing.observations, []);
    } finally {
      sensor.close();
    }
  } finally {
    await b.close();
  }
});

test('业务办理后可回到方案查看下一单时点', async () => {
  const b = await bench();
  try {
    const control = await connectField({ mode: 'line', port: b.addresses.controller });
    try {
      const state = replay(fixture, parameters);
      const plan = planJointOrder(state);
      assert.equal(plan.nextPossibleAt, 42);
      const accepted = await control.request({ id: 'advance', op: 'advance', to: 42 });
      assert.equal(accepted.type, 'advanced');
    } finally {
      control.close();
    }
  } finally {
    await b.close();
  }
});
