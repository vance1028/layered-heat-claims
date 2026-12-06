#!/usr/bin/env node
// 本地读数、供热和结算办理的命令行。
//
//   npm run plan                    按 fixtures/scenario.json 输出方案
//   npm run orders -- request 42    受理下一时段并给出能否办、何时办
//   npm run orders -- settle        输出结算与入口见证
//   npm run serve                   启动台架，首行公布端口

import { loadScenario, replay, report } from '../lib/bench.mjs';
import { describePlan, planJointOrder } from '../lib/claims.mjs';
import { settle } from '../lib/settle.mjs';
import { reserveNext, reserveWash, commitments } from '../lib/ledger.mjs';
import { applyUpperWashEffect } from '../lib/model.mjs';
import { openBench } from './device.mjs';

const scenarioPath = new URL('../fixtures/scenario.json', import.meta.url);
const raw = process.argv.slice(2);
const first = raw[0] ?? 'plan';
// `npm run orders -- request 42` 会把参数直接追加到 node 命令后，
// 因此这里同时接受 "orders request" 和 "request" 两种写法。
const command = first === 'orders' ? 'orders' : (['request', 'wash', 'commitments'].includes(first) ? 'orders' : first);
const rest = first === 'orders' ? raw.slice(1) : raw;
const { fixture, parameters } = await loadScenario(scenarioPath);
const state = replay(fixture, parameters);

if (command === 'plan') {
  process.stdout.write(describePlan(planJointOrder(state)) + '\n');
} else if (command === 'settle') {
  process.stdout.write(JSON.stringify(settle(state), null, 2) + '\n');
} else if (command === 'orders') {
  const op = rest[0] ?? 'request';
  const value = rest[1];
  if (op === 'request') {
    const at = Number(value ?? parameters.nextRequest);
    const plan = planJointOrder(state, { at });
    const reservation = reserveNext(state, { at, amount: Number(rest[2] ?? parameters.curingAmount) });
    process.stdout.write(JSON.stringify({
      at,
      canStart: Number.isFinite(plan.nextPossibleAt) && at >= plan.nextPossibleAt && reservation.granted > 0,
      nextPossibleAt: plan.nextPossibleAt,
      reservation,
      route: plan.recommended,
      warnings: plan.warnings,
    }, null, 2) + '\n');
  } else if (op === 'wash') {
    const reservation = reserveWash(state, { at: Number(value ?? state.at + 1) });
    process.stdout.write(JSON.stringify(reservation, null, 2) + '\n');
  } else if (op === 'commitments') {
    process.stdout.write(JSON.stringify(commitments(state), null, 2) + '\n');
  } else {
    process.stderr.write(`未知操作 ${op}\n`);
    process.exitCode = 2;
  }
} else if (command === 'serve') {
  const bench = await openBench(fixture);
  process.stdout.write(JSON.stringify(bench.addresses) + '\n');
  process.stdout.write(describePlan(planJointOrder(state)) + '\n');
  const stop = async () => {
    await bench.close();
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} else if (command === 'wash') {
  // 演示一条上回路清洗的阀效后果：上层降级、下层回流按来路温度单列。
  const effects = applyUpperWashEffect(state, { volume: parameters.washFull, at: state.at, job: 'new-combined' });
  process.stdout.write(JSON.stringify({ effects, settlement: settle(state).diverted }, null, 2) + '\n');
} else {
  process.stderr.write(`未知命令 ${command}\n`);
  process.exitCode = 2;
}
