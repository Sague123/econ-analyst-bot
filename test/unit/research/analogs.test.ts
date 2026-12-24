import { describe, expect, it } from "vitest";
import {
  AnalyticsInputError,
  computeSnapshot,
  findAnalogs,
  type AnalogsFound,
  type AnalogsRefused,
  type AnalyticsConfigOverrides,
  type AnalyticsInput,
  type Observation,
} from "../../../src/research/analytics/index.js";
import { after, COIN, cryptoCalendar, DAY, HOUR, series, STOCK, stockCalendar, walk } from "../../helpers/synthetic-market.js";

// Все ряды синтетические, см. test/helpers/synthetic-market.ts.

const cal = cryptoCalendar("2021-01-01", "2024-12-31");
const N = 1200;
const LAST = 1000;
const asOf = after(cal, LAST);
const closes = walk(N, 21);
const obs = series(COIN, cal, closes);
/** Проверка режима отключена там, где тест о другом. */
const loose: AnalyticsConfigOverrides = { analogs: { minRegimeMatchShare: 0 } };
const input = (over: Partial<AnalyticsInput> = {}): AnalyticsInput => ({ targetId: COIN, asOf, observations: obs, calendar: cal, ...over });

function found(r: ReturnType<typeof findAnalogs>): AnalogsFound {
  if (r.status !== "ok") throw new Error(`отказ: ${JSON.stringify(r.reasons)}`);
  return r;
}
function refused(r: ReturnType<typeof findAnalogs>): AnalogsRefused {
  if (r.status !== "refused") throw new Error("ожидался отказ");
  expect(r).not.toHaveProperty("outcomes");
  expect(r).not.toHaveProperty("analogs");
  return r;
}
const codes = (r: ReturnType<typeof findAnalogs>) => refused(r).reasons.map((x) => x.code);

describe("аналоги: отбор и статистика", () => {
  const r = found(findAnalogs(input(), loose));
  const keys = ["return:5", "return:20", "return:60", "vol:5", "vol:20", "drawdown:60"];

  it("окна исхода не перекрываются и закончились к asOf", () => {
    const ts = r.analogs.map((a) => a.asOf.getTime()).sort((a, b) => a - b);
    for (let i = 1; i < ts.length; i++) expect(ts[i]! - ts[i - 1]!).toBeGreaterThanOrEqual(7 * DAY);
    expect(ts.at(-1)! + 7 * DAY).toBeLessThanOrEqual(asOf.getTime());
    expect(r.analogs.length).toBeGreaterThanOrEqual(20);
    expect(r.analogs.length).toBeLessThanOrEqual(50);
  });

  it("исход — движение ровно за 7 дней после эпизода", () => {
    const index = new Map(cal.sessions.map((s, i) => [s.date, i]));
    for (const a of r.analogs) {
      const from = index.get(a.outcomeFrom)!;
      expect(index.get(a.outcomeTo)).toBe(from + 7);
      expect(a.outcome).toBeCloseTo(closes[from + 7]! / closes[from]! - 1, 12);
    }
  });

  it("масштаб, расстояния и отбор совпадают с независимым перебором", () => {
    // Эпизоды заново: снимок на каждую прошлую дату, без общего кода поиска.
    const features = (t: Date) => {
      const f = computeSnapshot(input({ asOf: t })).features;
      return keys.map((k) => f[k]!.value);
    };
    const past: { i: number; x: number[] }[] = [];
    for (let i = 0; i <= LAST - 7; i++) {
      const x = features(after(cal, i));
      if (x.every((v) => v !== null)) past.push({ i, x: x as number[] });
    }
    const now = features(asOf) as number[];
    expect(r.scaling.n).toBe(past.length);
    const std = keys.map((k, f) => {
      const v = past.map((p) => p.x[f]!);
      const m = v.reduce((a, b) => a + b, 0) / v.length;
      const s = Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (v.length - 1));
      expect(r.scaling.features[k]!.mean).toBeCloseTo(m, 10);
      expect(r.scaling.features[k]!.std).toBeCloseTo(s, 10);
      return s;
    });
    const ranked = past
      .map((p) => ({ i: p.i, d: Math.sqrt(p.x.reduce((a, v, f) => a + ((v - now[f]!) / std[f]!) ** 2, 0) / keys.length) }))
      .filter((p) => p.d <= 1)
      .sort((a, b) => a.d - b.d);
    const chosen: typeof ranked = [];
    for (const p of ranked) if (chosen.length < 50 && chosen.every((c) => Math.abs(c.i - p.i) >= 7)) chosen.push(p);
    expect(r.coverage.withinMaxDistance).toBe(ranked.length);
    expect(r.analogs.map((a) => a.asOf.toISOString())).toEqual(chosen.map((c) => after(cal, c.i).toISOString()));
    r.analogs.forEach((a, k) => expect(a.distance).toBeCloseTo(chosen[k]!.d, 9));
  });

  it("распределение: размер выборки, медиана, квантили", () => {
    const s = r.analogs.map((a) => a.outcome).sort((a, b) => a - b);
    const n = s.length;
    const median = n % 2 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2;
    expect(r.outcomes.n).toBe(n);
    expect(r.outcomes.median).toBeCloseTo(median, 12);
    expect(r.outcomes.quantiles.map((q) => q.p)).toEqual([0.1, 0.25, 0.5, 0.75, 0.9]);
    const h = (n - 1) * 0.1;
    const lo = Math.floor(h);
    expect(r.outcomes.quantiles[0]!.value).toBeCloseTo(s[lo]! + (h - lo) * (s[lo + 1]! - s[lo]!), 12);
    expect([r.outcomes.min, r.outcomes.max]).toEqual([s[0], s.at(-1)]);
    expect(r.baseline.n).toBe(r.coverage.eligible);
  });

  it("покрытие сходится: все эпизоды либо пригодны, либо исключены по названной причине", () => {
    const c = r.coverage;
    expect(c.eligible + Object.values(c.excluded).reduce((a, b) => a + b, 0)).toBe(c.episodes);
    // Сессии 0 … LAST − 7; первые 60 — разгон самого длинного признака.
    expect(c.episodes).toBe(LAST - 7 + 1);
    expect(c.excluded).toEqual({ features_unavailable: 60, outcome_unavailable: 0, no_session_in_horizon: 0 });
    expect(c.eligibleShare).toBeCloseTo(c.eligible / c.episodes, 12);
  });

  it("прогнозная ценность не заявлена", () => {
    expect(r.predictiveValue).toBe("not_established");
  });
});

describe("аналоги: утечка будущего", () => {
  const lagged = series(COIN, cal, closes, { lagMs: 3 * HOUR });

  it("любые данные, недоступные на asOf, не меняют результат", () => {
    const usable = lagged.filter((o) => o.availableAt <= asOf);
    const poisoned: Observation[] = [
      ...usable,
      // будущие цены
      ...lagged.filter((o) => o.availableAt > asOf).map((o) => ({ ...o, close: 1e9 })),
      // поздние пересмотры всего прошлого
      ...usable.map((o) => ({ ...o, close: o.close! * 5, availableAt: new Date(asOf.getTime() + 1) })),
      // мусор, который иначе был бы ошибкой
      { instrumentId: COIN, observationAt: after(cal, LAST + 5), availableAt: after(cal, LAST + 6), close: NaN },
    ];
    const clean = findAnalogs(input({ observations: usable }), loose);
    expect(clean.status).toBe("ok");
    expect(findAnalogs(input({ observations: poisoned }), loose)).toEqual(clean);
  });

  it("проверка чувствительна: те же пересмотры, доступные на asOf, результат меняют", () => {
    const visible = lagged.slice(500, 900).map((o) => ({ ...o, close: o.close! * 5, availableAt: asOf }));
    const clean = findAnalogs(input({ observations: lagged }), loose);
    expect(findAnalogs(input({ observations: [...lagged, ...visible] }), loose)).not.toEqual(clean);
  });

  it("эпизод с ещё не опубликованным исходом не годится", () => {
    // asOf через час после закрытия, публикация через три: у эпизода ровно неделю назад цена исхода не вышла.
    const c = findAnalogs(input({ observations: lagged }), loose).coverage;
    expect(c.excluded.outcome_unavailable).toBe(1);
    expect(c.lastEligible).toEqual(after(cal, LAST - 8));
    expect(findAnalogs(input(), loose).coverage.lastEligible).toEqual(after(cal, LAST - 7));
  });

  it("признаки эпизода — в версии, доступной тогда; исход — в версии на asOf на обоих концах", () => {
    // Весь ряд пересмотрен задним числом, у каждой сессии свой множитель.
    const factor = walk(N, 22, 0.05);
    const revised = closes.map((c, i) => c * factor[i]!);
    const late = series(COIN, cal, revised).filter((o) => o.availableAt < asOf).map((o) => ({ ...o, availableAt: asOf }));
    const index = new Map(cal.sessions.map((s, i) => [s.date, i]));
    const wide = { analogs: { minRegimeMatchShare: 0, maxDistance: 1000, maxAnalogs: 1000 } };
    for (const x of found(findAnalogs(input({ observations: [...obs, ...late] }), wide)).analogs) {
      const i = index.get(x.outcomeFrom)!;
      expect(x.features["return:20"]).toBeCloseTo(closes[i]! / closes[i - 20]! - 1, 10);
      expect(x.outcome).toBeCloseTo(revised[i + 7]! / revised[i]! - 1, 10);
    }
  });

  it("признаки эпизода равны снимку, сделанному в тот день по данным того дня", () => {
    for (const a of found(findAnalogs(input(), loose)).analogs.slice(0, 5)) {
      const then = computeSnapshot(input({ asOf: a.asOf, observations: obs.filter((o) => o.availableAt <= a.asOf) }));
      for (const [k, v] of Object.entries(a.features)) expect(then.features[k]!.value).toBe(v);
      expect(then.regime.label).toBe(a.regime);
    }
  });
});

describe("аналоги: выходные и пропуски", () => {
  const stock = stockCalendar("2021-01-01", "2024-12-31");
  const stocks = walk(stock.sessions.length, 31, 0.012);
  const stockInput = (at: Date, observations = series(STOCK, stock, stocks)): AnalyticsInput => ({
    targetId: STOCK,
    asOf: at,
    observations,
    calendar: stock,
  });

  it("биржевой инструмент: одна сессия — один эпизод, исход через неделю в тот же день недели", () => {
    const r = found(findAnalogs(stockInput(new Date("2024-09-04T22:00:00Z")), loose));
    // Горизонт закончился у сессий по 2024-08-28 включительно; выходные отдельных эпизодов не дают.
    expect(r.coverage.episodes).toBe(stock.sessions.filter((s) => s.date <= "2024-08-28").length);
    for (const a of r.analogs) expect(Date.parse(a.outcomeTo) - Date.parse(a.outcomeFrom)).toBe(7 * DAY);
  });

  it("конец горизонта в праздник: берётся последняя сессия перед ним", () => {
    // В 2023 году закрыт каждый второй четверг: от открытого четверга неделя ведёт в закрытый.
    const holidays = Array.from({ length: 26 }, (_, k) => new Date(Date.UTC(2023, 0, 5 + 14 * k)).toISOString().slice(0, 10));
    const c = stockCalendar("2021-01-01", "2024-12-31", holidays);
    const r = found(
      findAnalogs(
        { ...stockInput(new Date("2024-09-04T22:00:00Z"), series(STOCK, c, stocks)), calendar: c },
        { analogs: { minRegimeMatchShare: 0, maxDistance: 1000, maxAnalogs: 1000 } },
      ),
    );
    const short = r.analogs.filter((a) => Date.parse(a.outcomeTo) - Date.parse(a.outcomeFrom) !== 7 * DAY);
    expect(short.length).toBeGreaterThan(0);
    for (const a of short) {
      expect(Date.parse(a.outcomeTo) - Date.parse(a.outcomeFrom)).toBe(6 * DAY);
      expect(holidays).toContain(new Date(Date.parse(a.outcomeTo) + DAY).toISOString().slice(0, 10));
    }
  });

  it("биржа закрыта всю неделю: исхода нет, а не нулевое движение", () => {
    const closed = ["2024-06-10", "2024-06-11", "2024-06-12", "2024-06-13", "2024-06-14"];
    const c = stockCalendar("2021-01-01", "2024-12-31", closed);
    const r = findAnalogs({ ...stockInput(new Date("2024-09-04T22:00:00Z"), series(STOCK, c, stocks)), calendar: c }, loose);
    expect(r.coverage.excluded.no_session_in_horizon).toBe(1);
  });

  it("пропуск цены исключает эпизоды, а не подменяет исход соседним днём", () => {
    const gappy = obs.filter((o) => o.observationAt.getTime() !== cal.sessions[500]!.closeAt.getTime());
    const c = findAnalogs(input({ observations: gappy }), loose).coverage;
    const full = findAnalogs(input(), loose).coverage;
    expect(c.eligible).toBeLessThan(full.eligible);
    expect(c.episodes).toBe(full.episodes);
    // Эпизод 493: признаки полны, цены исхода нет.
    expect(c.excluded.outcome_unavailable).toBeGreaterThanOrEqual(1);
  });

  it("признаки связи с другим календарём работают в поиске", () => {
    const r = findAnalogs(
      input({ observations: [...obs, ...series(STOCK, stock, stocks)], instruments: { [STOCK]: { calendar: stock } } }),
      { benchmarks: [STOCK], analogs: { minRegimeMatchShare: 0, features: ["return:20", `rs:20:${STOCK}`, `corr:60:${STOCK}`] } },
    );
    expect(Object.keys(found(r).analogs[0]!.differences)).toEqual(["return:20", `rs:20:${STOCK}`, `corr:60:${STOCK}`]);
  });
});

describe("аналоги: отказ", () => {
  it("короткая история", () => {
    const r = refused(findAnalogs(input({ asOf: after(cal, 100) }), loose));
    expect(r.reasons.map((x) => x.code)).toEqual(["insufficient_scaling_sample"]);
    expect(r.coverage.eligible).toBe(34);
  });

  it("данных нет вовсе", () => {
    expect(codes(findAnalogs(input({ observations: [] })))).toEqual(["no_recent_observation", "insufficient_scaling_sample"]);
  });

  it("у текущей ситуации не хватает признака", () => {
    const gappy = obs.filter((o) => o.observationAt.getTime() !== cal.sessions[LAST - 20]!.closeAt.getTime());
    const r = refused(findAnalogs(input({ observations: gappy }), loose));
    expect(r.reasons).toEqual([{ code: "current_features_unavailable", detail: "return:20 (missing_endpoint)" }]);
  });

  it("небывалое движение: похожего в прошлом нет", () => {
    const crash = closes.map((c, i) => (i > LAST - 3 ? c * 0.3 : c));
    const r = refused(findAnalogs(input({ observations: series(COIN, cal, crash) }), loose));
    expect(r.reasons.map((x) => x.code)).toEqual(["insufficient_analogs"]);
    expect(r.coverage).toMatchObject({ withinMaxDistance: 0, selected: 0 });
  });

  it("аналоги из другого режима", () => {
    const share = found(findAnalogs(input(), loose)).coverage.regimeMatchShare!;
    expect(share).toBeLessThan(1);
    expect(findAnalogs(input(), { analogs: { minRegimeMatchShare: share } }).status).toBe("ok");
    expect(codes(findAnalogs(input(), { analogs: { minRegimeMatchShare: share + 1e-9 } }))).toEqual(["regime_mismatch"]);
  });

  it("признак не менялся в прошлой выборке", () => {
    const flat = series(COIN, cal, new Array<number>(N).fill(100));
    expect(codes(findAnalogs(input({ observations: flat }), loose))).toEqual(["degenerate_scaling"]);
  });

  it("признак не рассчитывается с этими настройками — ошибка, а не отказ", () => {
    expect(() => findAnalogs(input(), { analogs: { features: ["return:7"] } })).toThrow(AnalyticsInputError);
  });
});
