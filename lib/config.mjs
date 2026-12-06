// 现场合成参数集中在这里。数值只作台架合成，真实设备另有读回。

export const PARAMETER_DEFAULTS = Object.freeze({
  // 一次台架时段。时刻以合成时钟的单位计。
  window: 12,
  // 单次承诺可在当前时刻之后办到的提前量下限。小于该值不能办下一单。
  lead: 1,
  // 取热流量的上限。上回路与下层支路是独立管道，但联合办理时合流受此限制。
  flowMax: 3,
  // 上回路清洗随后与下层回水混合时的可用流量上限，来自阀门和保温支路的实际能力。
  mixedFlowMax: 3,
  // 保温支路可独立计价的预热最低温度和流量上限。
  preheatMin: 47,
  preheatFlowMax: 1.2,
  // 养护连续温限和累计热量下限。
  curingMin: 60,
  // 养护准备阶段的较低品位证据。
  lowerReadyMin: 45,
  // 上回路清洗的最低入口温度和可用流量。
  upperMixMin: 45,
  // 独立清洗的最低入口温度和流量。清洗与养护合流时受总流量上限约束。
  isolatedWashMin: 40,
  isolatedWashFlow: 1.4,
  // 清洗按体积结算：少于该体积不产生可计价承诺；达到该体积才按实际交付结算。
  washMinimum: 15,
  washFull: 30,
  // 回水首次确证前的初始可信流量上限。
  provisionalFlowMax: 2,
  // 上回路清洗触发的中低层回流，至少提高的可取体积比例（仅用于说明影响）。
  upperReturnAddsAtLeast: 5,
});

export function parametersFromFixture(value) {
  const parameters = { ...PARAMETER_DEFAULTS };
  if (!value || typeof value !== 'object') return parameters;
  const layers = value.layers ?? {};
  parameters.layers = {};
  for (const [name, layer] of Object.entries(layers)) {
    parameters.layers[name] = {
      degree: arrayRange(layer?.degree),
      amount: Number(layer?.amount ?? 0),
    };
  }
  const plans = value.plans ?? {};
  if (plans.isolatedWash) {
    parameters.isolatedWashMin = Number(plans.isolatedWash.min ?? parameters.isolatedWashMin);
    parameters.isolatedWashFlow = Number(plans.isolatedWash.flow ?? parameters.isolatedWashFlow);
  }
  if (plans.upperMix) {
    parameters.upperMixMin = Number(plans.upperMix.min ?? parameters.upperMixMin);
    parameters.mixedFlowMax = Number(plans.upperMix.flow ?? parameters.mixedFlowMax);
    const after = plans.upperMix.mixedUpperAfter ?? plans.upperMix.after ?? parameters.layers?.upper?.degree;
    parameters.mixedUpperAfter = arrayRange(after);
  }
  if (plans.curing) {
    parameters.curingMin = Number(plans.curing.min ?? parameters.curingMin);
    parameters.curingAmount = Number(plans.curing.amount ?? 0);
    parameters.preheatMin = Number(plans.curing.preheatMin ?? parameters.preheatMin);
    parameters.preheatAmount = Number(plans.curing.preheatAmount ?? 0);
    parameters.flowMax = Number(plans.curing.flowMax ?? parameters.flowMax);
  }
  if (plans.wash) {
    parameters.washMinimum = Number(plans.wash.minimum ?? parameters.washMinimum);
    parameters.washFull = Number(plans.wash.full ?? parameters.washFull);
  }
  if (typeof value.nextRequest === 'number') parameters.nextRequest = value.nextRequest;
  if (typeof value.advance === 'number') parameters.advanceAt = value.advance;
  if (typeof value.independentWash === 'number') parameters.independentWash = value.independentWash;
  const routes = value.routes ?? {};
  if (typeof routes.simultaneousLowerWashAllowed === 'boolean') {
    parameters.simultaneousLowerWashAllowed = routes.simultaneousLowerWashAllowed;
  }
  if (typeof routes.upperWashDivertsLowerReturn === 'boolean') {
    parameters.upperWashDivertsLowerReturn = routes.upperWashDivertsLowerReturn;
  }
  if (routes.preheatSecondaryOutlet) {
    parameters.preheatMin = Number(routes.preheatSecondaryOutlet.min ?? parameters.preheatMin);
    parameters.preheatFlowMax = Number(routes.preheatSecondaryOutlet.flow ?? parameters.preheatFlowMax);
  }
  if (typeof routes.upperReturnAddsAtLeast === 'number') {
    parameters.upperReturnAddsAtLeast = routes.upperReturnAddsAtLeast;
  }
  if (typeof value.prior?.curingReceived === 'number') {
    parameters.priorCuringReceived = value.prior.curingReceived;
  }
  return parameters;
}

function arrayRange(value) {
  return Array.isArray(value) && value.length === 2 ? { lo: value[0], hi: value[1] } : null;
}
