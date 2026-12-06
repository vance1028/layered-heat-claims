// 按夹具时间线输出两条联合办理路径。

import { loadScenario, replay } from '../lib/bench.mjs';
import { describePlan, planJointOrder } from '../lib/claims.mjs';

const scenarioPath = new URL('../fixtures/scenario.json', import.meta.url);
const { fixture, parameters } = await loadScenario(scenarioPath);
const state = replay(fixture, parameters);
process.stdout.write(describePlan(planJointOrder(state)) + '\n');
