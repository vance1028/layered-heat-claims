// 装置接线与场景回放。全流程使用本机合成台架，不模拟真实阀门。

import { readFile } from 'node:fs/promises';
import { parametersFromFixture } from './config.mjs';
import { createState, ingest } from './model.mjs';
import { planJointOrder, describePlan } from './claims.mjs';
import { settle } from './settle.mjs';

export async function loadScenario(path) {
  const fixture = JSON.parse(await readFile(path, 'utf8'));
  return { fixture, parameters: parametersFromFixture(fixture.parameters) };
}

export function replay(fixture, parameters) {
  const state = createState(parameters, 0);
  for (const [at, device, kind, body] of fixture.events) {
    ingest(state, { at, device, kind, body });
  }
  return state;
}

// 设备重启或缓存溢出后，旧代次的事件不能并入新周期。把读回结果按
// (device,boot) 分开，缺口只报告，不补齐。
export function readback(fixture, parameters) {
  const events = fixture.events.map(([at, device, kind, body]) => ({ at, device, kind, body }));
  const boots = new Map(fixture.devices.map((device) => [device.id, device.boot]));
  const groups = new Map();
  for (const event of events) {
    const boot = boots.get(event.device);
    const key = `${event.device}:${boot}`;
    if (!groups.has(key)) groups.set(key, { device: event.device, boot, events: [] });
    groups.get(key).events.push(event);
  }
  const state = createState(parameters, 0);
  for (const group of groups.values()) {
    for (const event of group.events) ingest(state, { ...event, boot: group.boot });
  }
  return {
    groups: [...groups.values()],
    state,
  };
}

export function report(state) {
  const plan = planJointOrder(state);
  const settlement = settle(state);
  return {
    at: state.at,
    layers: settlement.layers,
    pendingReturn: settlement.pendingReturn,
    flow: settlement.flow,
    settlement,
    plan: {
      recommended: plan.recommended,
      nextPossibleAt: plan.nextPossibleAt,
      capacity: plan.capacity,
      routes: plan.routes.map((route) => ({
        id: route.id,
        feasible: route.feasible,
        partial: route.partial,
        stages: route.stages.map((stage) => ({
          service: stage.service,
          layer: stage.layer,
          status: stage.status,
          entryMin: stage.entryMin,
          entry: stage.entry,
          flowMax: stage.flowMax,
          claimVolume: stage.claimVolume,
        })),
      })),
      preheat: plan.preheat,
      independentWash: plan.independentWash,
      warnings: plan.warnings,
    },
  };
}

export { describePlan };
