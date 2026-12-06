import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { openBench } from '../tools/device.mjs';
import { connectField } from '../lib/field.mjs';
import { Phone } from '../lib/desk.mjs';
import { createState } from '../lib/model.mjs';
import { parametersFromFixture } from '../lib/config.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/scenario.json', import.meta.url)));
const parameters = parametersFromFixture(fixture.parameters);

test('Phone 受理两个现场口的动作，并按 id 保留收讫', async () => {
  const bench = await openBench(fixture);
  const model = createState(parameters, 0);
  const intakes = {};
  try {
    for (const id of ['old', 'new']) {
      const field = await connectField(bench.addresses.devices[id]);
      const hello = await field.request({ op: 'hello', id: `hello:${id}` });
      intakes[id] = { id, device: id, boot: hello.boot, field };
    }
    const phone = new Phone({ intakes, model });
    const first = await phone.accept('old', 'claim', { job: 'curing-next', stage: 'requested' }, { id: 'claim:1' });
    assert.equal(first.type, 'received');
    await phone.accept('new', 'return', { requestedLayer: 'lower' }, { id: 'return:1' });
    assert.equal(phone.receipts.get('claim:1').device, 'old');
    assert.equal(phone.receipts.get('return:1').device, 'new');
    // 受理收讫本身不当作物理观测入账。
    assert.equal(model.claims.length, 0);
    assert.equal(model.pendingReturn, null);
  } finally {
    for (const intake of Object.values(intakes)) intake.field.close();
    await bench.close();
  }
});

test('Phone 用设备保留的收讫对账，gaps 不被补齐', async () => {
  const bench = await openBench(fixture);
  try {
    const field = await connectField(bench.addresses.devices.new);
    try {
      const hello = await field.request({ op: 'hello', id: 'hello:new' });
      await field.request({ id: 'accept:wash:1', op: 'accept', kind: 'wash', body: {} });
      const phone = new Phone({ intakes: { new: { id: 'new', device: 'new', boot: hello.boot, field } }, model: createState(parameters, 0) });
      const applied = new Set();
      const first = await phone.reconcile('new', { applied });
      assert.equal(first.receipts.filter((item) => item.id === 'accept:wash:1').length, 1);
      const second = await phone.reconcile('new', { applied });
      assert.equal(second.receipts.filter((item) => item.id === 'accept:wash:1').length, 0);
      const missing = await field.request({ op: 'read', id: 'read:missing', boot: hello.boot - 1, after: 0 });
      assert.equal(missing.gap, true);
      assert.deepEqual(missing.receipts, []);
    } finally {
      field.close();
    }
  } finally {
    await bench.close();
  }
});
