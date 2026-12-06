// 把本地台账转成人能读的摘要：承诺怎么兑现、哪段实际入口达过品位、
// 下一单什么时候可以办。不生成事后排程。

import { text } from './interval.mjs';
import { describePlan, planJointOrder } from './claims.mjs';

export function summarize({ observations = [], boot = null, state = null } = {}) {
  const lines = [];
  lines.push(`代次 ${boot ?? '未知'}，近期观测 ${observations.length} 条`);
  for (const observation of observations) {
    lines.push(`  ${observation.at} ${observation.device} ${observation.kind} ${describeBody(observation.body)}`);
  }
  if (state) lines.push(...playbook(state));
  return lines.join('\n');
}

function describeBody(body = {}) {
  if (body.layer && body.range) return `${body.layer} ${text(body.range)} 体积 ${body.volume}`;
  if (body.volume && body.tempRange) return `${body.layer ?? ''} 取 ${body.volume} @${text(body.tempRange)}`;
  if (body.requestedLayer) return `回水请求 ${body.requestedLayer} 实际 ${body.actualLayer ?? '未到位'}`;
  if (body.job) return `${body.job} ${body.stage ?? ''} ${body.amount ?? ''}`;
  return JSON.stringify(body);
}

export function playbook(state, options = {}) {
  const lines = [];
  for (const [name, layer] of Object.entries(state.layers)) {
    lines.push(`${name}: 入口证据 ${layer.range ? text(layer.range) : '不可证'}，可证体积 ${layer.volume}`);
  }
  for (const draw of state.draws) {
    lines.push(`取水 ${draw.job ?? draw.end ?? '未命名'} ${draw.startAt}–${draw.endAt} `
      + `层 ${draw.layer} 体积 ${draw.volume} 入口 ${text(draw.entry)}`);
  }
  lines.push(describePlan(planJointOrder(state, options)));
  return lines;
}
