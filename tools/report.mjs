// 连上本地台架逐端口读回，并附方案与结算摘要。

import { openBench } from './device.mjs';
import { loadScenario, report, replay } from '../lib/bench.mjs';
import { connectField } from '../lib/field.mjs';

const scenarioPath = new URL('../fixtures/scenario.json', import.meta.url);
const { fixture, parameters } = await loadScenario(scenarioPath);
const state = replay(fixture, parameters);
const summary = report(state);
const bench = await openBench(fixture);
try {
  const devices = {};
  for (const profile of fixture.devices) {
    const field = await connectField(bench.addresses.devices[profile.id]);
    try {
      const hello = await field.request({ op: 'hello', id: `hello:${profile.id}` });
      const read = await field.request({ op: 'read', id: `read:${profile.id}`, boot: hello.boot });
      devices[profile.id] = {
        mode: profile.mode,
        port: bench.addresses.devices[profile.id].port,
        boot: hello.boot,
        gap: read.gap,
        observations: read.observations.length,
        receipts: read.receipts.length,
      };
    } finally {
      field.close();
    }
  }
  process.stdout.write(JSON.stringify({ devices, summary }, null, 2) + '\n');
} finally {
  await bench.close();
}
