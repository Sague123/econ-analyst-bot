import { describe, expect, it } from "vitest";
import { computeSnapshot, type AnalyticsConfigOverrides } from "../../../src/research/analytics/index.js";
import { after, COIN, cryptoCalendar, series, walk } from "../../helpers/synthetic-market.js";

// Все ряды синтетические, см. test/helpers/synthetic-market.ts.

const cal = cryptoCalendar("2022-01-01", "2024-12-31");
const regimeAt = (closes: readonly (number | null)[], i: number, cfg?: AnalyticsConfigOverrides) =>
  computeSnapshot({ targetId: COIN, asOf: after(cal, i), observations: series(COIN, cal, closes), calendar: cal }, cfg).regime;

describe("режим: тренд × волатильность", () => {
  // Три отрезка: спокойный рост, бурное падение, спокойный рост.
  const N = 900;
  const phase = (i: number) => (i < 400 ? 0 : i < 600 ? 1 : 2);
  const closes = walk(N, 11, (i) => [0.005, 0.03, 0.005][phase(i)]!, (i) => [0.003, -0.015, 0.003][phase(i)]!);

  it("смена режима видна, когда окно заполнилось новым отрезком", () => {
    expect(regimeAt(closes, 390).trend).toBe("up");
    expect(regimeAt(closes, 470).label).toBe("down/high");
    expect(regimeAt(closes, 790).label).toBe("up/low");
  });

  it("до смены режима результат не знает о ней", () => {
    const calm = walk(N, 11, 0.005, 0.003);
    expect(regimeAt(closes, 399)).toEqual(regimeAt(calm, 399));
  });

  it("вместе с меткой отдаются числа, из которых она получена", () => {
    const r = regimeAt(closes, 470);
    const c = closes;
    const steps = Array.from({ length: 60 }, (_, k) => Math.log(c[470 - k]! / c[469 - k]!));
    const m = steps.reduce((a, b) => a + b, 0) / 60;
    const sd = Math.sqrt(steps.reduce((a, b) => a + (b - m) ** 2, 0) / 59);
    expect(r.trendScore).toEqual({ value: expect.closeTo(Math.log(c[470]! / c[410]!) / (sd * Math.sqrt(60)), 10), n: 60 });
    expect(r.volatilityPercentile.n).toBe(252);
    expect(r).toMatchObject({ trendThreshold: 1, lowPercentile: 1 / 3, highPercentile: 2 / 3 });
  });

  it("порог настраивается: тот же ряд при высоком пороге — боковик", () => {
    const score = regimeAt(closes, 390).trendScore.value!;
    expect(regimeAt(closes, 390, { regime: { trendThreshold: score } }).trend).toBe("up");
    expect(regimeAt(closes, 390, { regime: { trendThreshold: score + 1e-9 } }).trend).toBe("flat");
  });

  it("мало истории волатильности — тренд есть, общей метки нет", () => {
    const r = regimeAt(closes, 100);
    expect(r.trend).toBe("up");
    expect(r.volatilityPercentile).toEqual({ value: null, n: 80, reason: "insufficient_history" });
    expect(r.label).toBeNull();
  });

  it("неподвижная цена: тренд не определён, а не «боковик»", () => {
    const r = regimeAt(new Array<number>(300).fill(100), 299);
    expect(r.trendScore).toMatchObject({ value: null, reason: "zero_variance" });
    expect(r.volatility).toBe("normal");
    expect(r.label).toBeNull();
  });
});
