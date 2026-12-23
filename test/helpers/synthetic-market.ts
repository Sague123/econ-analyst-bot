import { buildCryptoCalendar, buildDailyCalendar, type Observation, type TradingCalendar } from "../../src/research/analytics/index.js";

/**
 * СИНТЕТИЧЕСКИЕ ДАННЫЕ — только для тестов. Ряды придуманы или получены генератором
 * с фиксированным зерном; к реальным ценам отношения не имеют. Имена начинаются с SYNTH.
 */
export const COIN = "SYNTH_COIN"; // торгуется каждый день
export const STOCK = "SYNTH_STOCK"; // понедельник–пятница, закрытие 16:00 по Нью-Йорку

export const HOUR = 3_600_000;
export const DAY = 86_400_000;

export const cryptoCalendar = (from: string, to: string) => buildCryptoCalendar(from, to);
export const stockCalendar = (from: string, to: string, holidays: string[] = []) =>
  buildDailyCalendar({ id: "synth-stock", from, to, sessionsPerYear: 252, holidays, close: { hour: 16, minute: 0, timeZone: "America/New_York" } });

/** Цены по сессиям календаря с начала; null — пропуск. Доступны через lagMs после закрытия. */
export function series(
  instrumentId: string,
  cal: TradingCalendar,
  closes: readonly (number | null)[],
  opts: { lagMs?: number; volumes?: readonly (number | undefined)[] } = {},
): Observation[] {
  return closes.flatMap((close, i) => {
    const s = cal.sessions[i];
    if (close === null || !s) return [];
    const volume = opts.volumes?.[i];
    return [{ instrumentId, observationAt: s.closeAt, availableAt: new Date(s.closeAt.getTime() + (opts.lagMs ?? 0)), close, ...(volume === undefined ? {} : { volume }) }];
  });
}

/** Момент сразу после закрытия сессии с этим индексом. */
export const after = (cal: TradingCalendar, i: number, ms = HOUR) => new Date(cal.sessions[i]!.closeAt.getTime() + ms);

/** mulberry32: одинаковая последовательность на любой машине. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

export function gaussian(random: () => number): () => number {
  return () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
}

/** Случайное блуждание: drift и vol — на сессию, могут зависеть от её номера. */
export function walk(n: number, seed: number, vol: number | ((i: number) => number) = 0.02, drift: number | ((i: number) => number) = 0): number[] {
  const g = gaussian(rng(seed));
  const at = (x: number | ((i: number) => number), i: number) => (typeof x === "number" ? x : x(i));
  let log = Math.log(100);
  return Array.from({ length: n }, (_, i) => Math.exp((log += at(drift, i) + at(vol, i) * g())));
}
