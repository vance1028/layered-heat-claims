// 温度、体积和流量的区间工具。所有对外承诺一律使用区间下界，
// 不用区间中点、罐均温或累计热量来替换“持续温度下限”。

export function range(lo, hi) {
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) {
    throw new RangeError('温度区间无效');
  }
  return Object.freeze({ lo, hi });
}

export function fromArray(value) {
  if (!Array.isArray(value) || value.length !== 2) throw new TypeError('需要二元温度区间');
  return range(value[0], value[1]);
}

export function isRange(value) {
  return value !== null && typeof value === 'object'
    && Number.isFinite(value.lo) && Number.isFinite(value.hi) && value.lo <= value.hi;
}

export function lower(value) {
  return isRange(value) ? value.lo : -Infinity;
}

export function upper(value) {
  return isRange(value) ? value.hi : Infinity;
}

export function meets(value, minimum) {
  return lower(value) >= minimum;
}

export function contains(value, temperature) {
  return isRange(value) && temperature >= value.lo && temperature <= value.hi;
}

export function intersect(a, b) {
  if (!isRange(a)) return b;
  if (!isRange(b)) return a;
  const lo = Math.max(a.lo, b.lo);
  const hi = Math.min(a.hi, b.hi);
  return lo <= hi ? range(lo, hi) : null;
}

export function hull(a, b) {
  if (!isRange(a)) return b;
  if (!isRange(b)) return a;
  return range(Math.min(a.lo, b.lo), Math.max(a.hi, b.hi));
}

// 体积加权混合，端点按同样的权重计算，因而结果仍是保守区间。
export function mix(a, volumeA, b, volumeB) {
  const total = volumeA + volumeB;
  if (!(total > 0)) throw new RangeError('混合体积必须为正');
  return range(
    (a.lo * volumeA + b.lo * volumeB) / total,
    (a.hi * volumeA + b.hi * volumeB) / total,
  );
}

export function addVolume(a, volumeA, b, volumeB) {
  return mix(a, volumeA, b, volumeB);
}

export function subtractVolume(a, volumeA, volumeB) {
  const rest = volumeA - volumeB;
  if (!(rest > 0)) throw new RangeError('混合后体积必须为正');
  // 区间减法不是闭区间，保留下界不变即可；体积只用于下一段温限判断。
  return range(a.lo, a.hi);
}

export function text(value) {
  if (!isRange(value)) return '未知';
  return value.lo === value.hi ? `${value.lo}` : `${value.lo}–${value.hi}`;
}

export function clone(value) {
  return isRange(value) ? range(value.lo, value.hi) : value;
}
