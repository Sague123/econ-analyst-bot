import type { Distribution } from "./types.js";

/** Ниже этого разброс — погрешность double, а не изменчивость. */
const EPS = 1e-12;

export const mean = (xs: readonly number[]): number => xs.reduce((s, x) => s + x, 0) / xs.length;

/** Выборочное стандартное отклонение (n − 1); нужны хотя бы два значения. */
export function sampleStd(xs: readonly number[]): number {
  const m = mean(xs);
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
}

export const isDegenerate = (std: number, scale = 0): boolean => !(std > EPS * Math.max(1, Math.abs(scale)));

export function covariance(xs: readonly number[], ys: readonly number[]): number {
  const mx = mean(xs);
  const my = mean(ys);
  return xs.reduce((s, x, i) => s + (x - mx) * (ys[i]! - my), 0) / (xs.length - 1);
}

/** Квантиль с линейной интерполяцией (тип 7: как в NumPy и Excel PERCENTILE.INC). */
export function quantileSorted(sorted: readonly number[], p: number): number {
  const h = (sorted.length - 1) * p;
  const lo = Math.floor(h);
  const a = sorted[lo]!;
  const b = sorted[Math.min(lo + 1, sorted.length - 1)]!;
  return a + (h - lo) * (b - a);
}

export function distribution(xs: readonly number[], ps: readonly number[]): Distribution {
  const s = [...xs].sort((a, b) => a - b);
  return {
    n: s.length,
    median: quantileSorted(s, 0.5),
    quantiles: ps.map((p) => ({ p, value: quantileSorted(s, p) })),
    min: s[0]!,
    max: s.at(-1)!,
  };
}

/** Место x среди прошлых значений: доля меньших плюс половина равных (с точностью до погрешности double). */
export function percentileRank(history: readonly number[], x: number): number {
  let below = 0;
  let equal = 0;
  for (const h of history) {
    if (Math.abs(h - x) <= EPS * Math.max(1, Math.abs(x))) equal++;
    else if (h < x) below++;
  }
  return (below + equal / 2) / history.length;
}
