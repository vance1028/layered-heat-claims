// 结算只按已读回的取水、回水层和代次周期记账。已交热量的品位保留到当时入口
// 读回的区间；后来的一次混合或回水只影响当前剩余承诺，不重写旧账。
//
// 三类口径分开成立，不合并成一张总量表：
//   1. 养护：连续温限成立 + 累计取热成立，各按交付当时的入口证据。
//   2. 清洗：按实际交够约定的体积结算，不足最小体积只算未办成。
//   3. 预热：保温支路上够一次可独立计价的交付才计价。

import { meets, text } from './interval.mjs';
import { entryAt } from './model.mjs';

const DEFAULTS = Object.freeze({
  curingMinimum: 60,
  curingAmount: 36,
  washMinimum: 15,
  washFull: 30,
  preheatMinimum: 47,
  preheatAmount: 12,
  priorCuringReceived: 0,
});

export function settle(state, options = {}) {
  const parameters = { ...DEFAULTS, ...(state.parameters ?? {}) };
  const curingMinimum = Number(options.curingMinimum ?? parameters.curingMin ?? parameters.curingMinimum);
  const curingAmount = Number(options.curingAmount ?? parameters.curingAmount ?? DEFAULTS.curingAmount);

  const orderJobs = state.claims.map((claim) => claim.job).filter(Boolean);
  const drawsByJob = new Map();
  for (const draw of state.draws) {
    if (!draw.job) continue;
    if (!drawsByJob.has(draw.job)) drawsByJob.set(draw.job, []);
    drawsByJob.get(draw.job).push(draw);
  }
  // 已收讫的订单如果其取水没有带订单标签，按用途、体积和入口证据对上；
  // 这里只做对账归属，不改写原始观测，也不把未达温限的段硬算进来。
  for (const claim of state.claims) {
    if (claim.stage !== 'received' || drawsByJob.has(claim.job)) continue;
    const match = state.draws.find((draw) => !draw.job
      && draw.end === 'curing'
      && Math.abs(draw.volume - Number(claim.amount ?? 0)) < 1e-9
      && meets(draw.entry, curingMinimum));
    if (!match) continue;
    drawsByJob.set(claim.job, [match]);
  }

  const jobs = {};
  for (const job of new Set([...orderJobs, ...drawsByJob.keys()])) {
    const draws = (drawsByJob.get(job) ?? []).slice().sort((a, b) => a.startAt - b.startAt);
    const claims = state.claims.filter((claim) => claim.job === job);
    const delivered = draws.reduce((sum, draw) => sum + draw.volume, 0);
    const entry = draws.length
      ? { lo: Math.min(...draws.map((draw) => draw.entry.lo)), hi: Math.max(...draws.map((draw) => draw.entry.hi)) }
      : null;
    const continuous = draws.filter((draw) => meets(draw.entry, curingMinimum));
    const temperatureCondition = entry !== null && meets(entry, curingMinimum);
    const received = claims.some((claim) => claim.stage === 'received')
      || (job === 'prior-curing' && parameters.priorCuringReceived > 0);
    // 已收讫的既有单按它自己声明的量对账；新联合单才按约定的养护累计量。
    const targetAmount = received && claims.length
      ? Number(claims.at(-1).amount ?? curingAmount)
      : curingAmount;
    const amountCondition = delivered >= targetAmount;
    jobs[job] = {
      job,
      claims: claims.map((claim) => ({ at: claim.at, stage: claim.stage, amount: claim.amount })),
      firstAt: draws.length ? draws[0].startAt : (claims[0]?.at ?? null),
      lastAt: draws.length ? draws[draws.length - 1].endAt : (claims.at(-1)?.at ?? null),
      delivered,
      entry: entry ? text(entry) : '未交付',
      conditions: {
        continuousTemperature: continuous.map((draw) => ({
          startAt: draw.startAt,
          endAt: draw.endAt,
          volume: draw.volume,
          worst: text(draw.entry),
          holds: meets(draw.entry, curingMinimum),
        })),
        continuous: temperatureCondition && continuous.length > 0,
        cumulative: amountCondition,
        received,
        settled: (temperatureCondition && amountCondition) || (received && job === 'prior-curing'),
      },
      note: '温限与累计取热分别成立；已交品位保留交付当时读回，不因后来混合重写。',
    };
  }

  // 独立清洗与联合办理中的清洗分开计价。
  const washDraws = state.draws.filter((draw) => draw.end === 'wash-separate');
  const washDelivered = washDraws.reduce((sum, draw) => sum + draw.volume, 0);
  const washEntry = washDraws.length
    ? { lo: Math.min(...washDraws.map((draw) => draw.entry.lo)), hi: Math.max(...washDraws.map((draw) => draw.entry.hi)) }
    : null;
  const washMinimum = Number(parameters.washMinimum ?? DEFAULTS.washMinimum);
  const washAgreement = Number(options.washVolume ?? parameters.dependentWashFull
    ?? parameters.washFull ?? DEFAULTS.washFull);
  const washOrdered = Number(parameters.independentWash ?? washAgreement);

  const wash = {
    item: 'wash-separate',
    agreement: washOrdered,
    minimum: washMinimum,
    delivered: washDelivered,
    entry: washEntry ? text(washEntry) : '未交付',
    progress: washDelivered >= washMinimum ? '按实际交付体积结算' : '未办成（不足最小体积）',
    complete: washDelivered >= washMinimum,
    note: '清洗按实际交够的约定体积结算；未够最小体积只算未办成，不按累计取热折算。',
  };

  const preheat = {
    branch: '保温支路',
    minimum: Number(parameters.preheatMin ?? DEFAULTS.preheatMinimum),
    amount: Number(parameters.preheatAmount ?? DEFAULTS.preheatAmount),
    billable: Boolean(state.draws.some((draw) => draw.layer === 'upper'
      && draw.entry.lo >= Number(parameters.preheatMin ?? DEFAULTS.preheatMinimum)
      && draw.volume >= Number(parameters.preheatAmount ?? DEFAULTS.preheatAmount))),
    note: '只有保温支路实际交够一次可独立计价的体积才计价；清洗交付量不能当预热。',
  };

  const returns = state.returns.map((item) => ({
    requestedLayer: item.requestedLayer,
    actualLayer: item.actualLayer,
    at: item.actualAt ?? item.at,
    status: item.status,
  }));

  // 上回路清洗触发的中低层回流作为独立份额结算：留下补充体积、来路
  // 与末端温度，不能并进原养护份额按高品位计价。
  const lower = state.layers.lower;
  const addition = lower?.projected?.addition ?? null;
  const diverted = addition ? {
    share: '清洗触发的中低层回流',
    volume: addition.volume,
    origin: addition.origin,
    incoming: addition.incoming ? text(addition.incoming) : '未知',
    quality: addition.quality ?? (addition.incoming ? text(addition.incoming) : '未知'),
    billable: meets(addition.incoming ?? { lo: -Infinity, hi: -Infinity },
      Number(parameters.isolatedWashMin ?? 40)),
    note: '补充了可取体积，但先留住来路与末端温度；原养护份额不能继续标成高品位。',
  } : null;

  const cycles = Object.entries(state.cycles).map(([device, cycle]) => ({
    device,
    current: cycle.current,
    boots: Object.entries(cycle.boots).map(([boot, info]) => ({
      boot: Number(boot),
      meter: info.meter,
      observations: info.observations,
    })),
  }));

  const pending = state.pendingReturn
    ? {
      requestedLayer: state.pendingReturn.requestedLayer,
      at: state.pendingReturn.at,
      note: '回水层尚未到位：新承诺按所有仍可能走向的最小容量；旧账不重算。',
    }
    : null;

  return {
    at: state.at,
    jobs,
    wash,
    preheat,
    diverted,
    returns,
    pendingReturn: pending,
    flow: { ...state.flow },
    layers: Object.fromEntries(Object.keys(state.layers).map((name) => {
      const layer = state.layers[name];
      return [name, { range: text(layer.range), volume: layer.volume }];
    })),
    cycles,
    notes: [...state.notes],
    witness: {
      curingMinimum,
      draws: state.draws.map((draw) => ({
        at: draw.at,
        startAt: draw.startAt,
        endAt: draw.endAt,
        layer: draw.layer,
        end: draw.end,
        volume: draw.volume,
        entry: text(draw.entry),
        reaching: meets(draw.entry, curingMinimum),
      })),
    },
  };
}

// 某时刻的入口见证：只返回确实达到温限的交付出处，不返回罐均温。
export function witnessAt(state, at, minimum = Number(state.parameters?.curingMin ?? 60)) {
  return entryAt(state, at, minimum);
}

// 演示：按代次周期结转水表。重装/重启后旧启动累计不计入新周期。
export function readMeter(state, { device, boot, volume }) {
  const key = String(device);
  if (!state.cycles[key]) state.cycles[key] = { current: boot, boots: {} };
  const cycle = state.cycles[key];
  const bootKey = String(boot);
  if (!cycle.boots[bootKey]) {
    cycle.boots[bootKey] = { boot, observations: 0, meter: 0, startedAt: state.at };
  }
  cycle.current = boot;
  cycle.boots[bootKey].meter = Math.max(0, Number(volume ?? 0));
  return cycle.boots[bootKey];
}
