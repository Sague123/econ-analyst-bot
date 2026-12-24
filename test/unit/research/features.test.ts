import { describe, expect, it } from "vitest";
import {
  AnalyticsInputError,
  buildDailyCalendar,
  computeSnapshot,
  type AnalyticsConfigOverrides,
  type AnalyticsInput,
  type Observation,
} from "../../../src/research/analytics/index.js";
import { after, COIN, cryptoCalendar, HOUR, series, STOCK, stockCalendar, walk } from "../../helpers/synthetic-market.js";

// Все ряды синтетические, см. test/helpers/synthetic-market.ts.

const cal = cryptoCalendar("2024-01-01", "2024-12-31");
const small: AnalyticsConfigOverrides = {
  returnHorizons: [1, 2, 5],
  volatilityWindows: [4],
  drawdownWindow: 5,
  volumeWindow: 3,
  relativeStrengthHorizons: [2],
  correlationWindows: [4],
};
const CLOSES = [100, 110, 99, 120, 90, 108];
const snap = (observations: Observation[], asOf: Date, cfg = small, extra: Partial<AnalyticsInput> = {}) =>
  computeSnapshot({ targetId: COIN, asOf, observations, calendar: cal, ...extra }, cfg);

describe("признаки одного инструмента: сверка с ручным расчётом", () => {
  const s = snap(series(COIN, cal, CLOSES, { volumes: [5, 5, 10, 20, 30, 40] }), after(cal, 5));

  it("доходности — простые, за число сессий", () => {
    expect(s.anchorDate).toBe("2024-01-06");
    expect(s.features["return:1"]!.value).toBeCloseTo(108 / 90 - 1, 12);
    expect(s.features["return:2"]!.value).toBeCloseTo(108 / 120 - 1, 12);
    expect(s.features["return:5"]!.value).toBeCloseTo(0.08, 12);
  });

  it("волатильность — выборочная σ логарифмических доходностей, годовая", () => {
    const r = [Math.log(99 / 110), Math.log(120 / 99), Math.log(90 / 120), Math.log(108 / 90)];
    const m = (r[0]! + r[1]! + r[2]! + r[3]!) / 4;
    const variance = r.reduce((a, x) => a + (x - m) ** 2, 0) / 3;
    expect(s.features["vol:4"]).toEqual({ value: expect.closeTo(Math.sqrt(variance * 365), 12), n: 4 });
  });

  it("просадка — от максимума закрытий окна", () => {
    expect(s.features["drawdown:5"]!.value).toBeCloseTo(108 / 120 - 1, 12);
  });

  it("объём — к среднему предыдущих сессий, сама сессия в среднее не входит", () => {
    expect(s.features["volume_ratio:3"]!.value).toBeCloseTo(40 / 20, 12);
  });

  it("истории меньше окна — нет значения, есть причина", () => {
    const f = snap(series(COIN, cal, CLOSES.slice(0, 4)), after(cal, 3)).features;
    expect(f["return:5"]).toEqual({ value: null, n: 0, reason: "insufficient_history" });
    expect(f["vol:4"]).toEqual({ value: null, n: 0, reason: "insufficient_history" });
    expect(f["volume_ratio:3"]).toEqual({ value: null, n: 0, reason: "missing_volume" });
  });

  it("горизонты по умолчанию — 1, 5, 20 и 60 сессий", () => {
    const closes = walk(100, 1);
    const f = computeSnapshot({ targetId: COIN, asOf: after(cal, 99), observations: series(COIN, cal, closes), calendar: cal }).features;
    for (const h of [1, 5, 20, 60]) expect(f[`return:${h}`]!.value).toBeCloseTo(closes[99]! / closes[99 - h]! - 1, 12);
  });
});

describe("пропуски", () => {
  const long: AnalyticsConfigOverrides = { ...small, volatilityWindows: [5, 10], returnHorizons: [1, 5, 6] };
  const closes: (number | null)[] = walk(30, 2);
  closes[24] = null;
  const s = snap(series(COIN, cal, closes), after(cal, 29), long);

  it("пропущенный конец окна не подменяется соседней ценой", () => {
    expect(s.features["return:5"]).toEqual({ value: null, n: 0, reason: "missing_endpoint" });
    expect(s.features["return:6"]!.value).toBeCloseTo(closes[29]! / closes[23]! - 1, 12);
  });

  it("волатильность не считает доходность через пропуск и требует покрытия окна", () => {
    // Пропуск портит две доходности: 23→24 и 24→25.
    expect(s.features["vol:10"]).toMatchObject({ n: 8 });
    expect(s.features["vol:10"]!.value).not.toBeNull();
    const strict = snap(series(COIN, cal, closes), after(cal, 29), { ...long, minWindowCoverage: 0.9 });
    expect(strict.features["vol:10"]).toEqual({ value: null, n: 8, reason: "insufficient_coverage" });
  });

  it("пропуск назван в качестве данных", () => {
    expect(s.quality[0]).toMatchObject({ staleSessions: 0, missingSessions: [cal.sessions[24]!.date] });
  });

  it("цена устарела сильнее допустимого — признаков нет", () => {
    const obs = series(COIN, cal, walk(20, 3));
    expect(snap(obs, after(cal, 20)).quality[0]).toMatchObject({ anchorDate: cal.sessions[19]!.date, staleSessions: 1 });
    const stale = snap(obs, after(cal, 21));
    expect(stale.anchorDate).toBeNull();
    expect(stale.features["return:1"]).toEqual({ value: null, n: 0, reason: "no_recent_observation" });
    expect(stale.regime.label).toBeNull();
  });
});

describe("разные календари и выходные", () => {
  const stock = stockCalendar("2024-01-01", "2024-12-31", ["2024-01-01", "2024-01-15"]);
  const instruments = { [STOCK]: { calendar: stock } };
  const cfg: AnalyticsConfigOverrides = { ...small, benchmarks: [STOCK] };
  const coin = walk(60, 4);
  const stocks = walk(60, 5, 0.01);
  const dateIndex = new Map(cal.sessions.map((s, i) => [s.date, i]));
  const obs = [...series(COIN, cal, coin), ...series(STOCK, stock, stocks)];
  const coinOn = (stockIndex: number) => coin[dateIndex.get(stock.sessions[stockIndex]!.date)!]!;

  it("час закрытия биржи учитывает переход на летнее время", () => {
    const close = (date: string) => stock.sessions.find((s) => s.date === date)!.closeAt.toISOString();
    expect(close("2024-03-08")).toBe("2024-03-08T21:00:00.000Z");
    expect(close("2024-03-11")).toBe("2024-03-11T20:00:00.000Z");
    expect(stock.sessions.some((s) => s.date === "2024-01-15")).toBe(false);
  });

  it("сокращённый день закрывается раньше", () => {
    const c = buildDailyCalendar({
      id: "synth",
      from: "2024-11-29",
      to: "2024-11-29",
      sessionsPerYear: 252,
      close: { hour: 16, minute: 0, timeZone: "America/New_York" },
      earlyCloses: { "2024-11-29": { hour: 13, minute: 0 } },
    });
    expect(c.sessions[0]!.closeAt.toISOString()).toBe("2024-11-29T18:00:00.000Z");
  });

  it("относительная сила и связи — на общих датах: у крипто пятница → понедельник, а не воскресенье → понедельник", () => {
    // Вторник 2024-02-06: в окне из четырёх общих сессий есть выходные.
    const k = stock.sessions.findIndex((s) => s.date === "2024-02-06");
    const f = snap(obs, new Date("2024-02-07T01:00:00Z"), cfg, { instruments }).features;
    expect(f[`rs:2:${STOCK}`]!.value).toBeCloseTo(coinOn(k) / coinOn(k - 2) - stocks[k]! / stocks[k - 2]!, 12);

    const x = [3, 2, 1, 0].map((b) => Math.log(coinOn(k - b) / coinOn(k - b - 1)));
    const y = [3, 2, 1, 0].map((b) => Math.log(stocks[k - b]! / stocks[k - b - 1]!));
    const avg = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
    const cross = (u: number[], v: number[]) => u.reduce((a, _, i) => a + (u[i]! - avg(u)) * (v[i]! - avg(v)), 0);
    expect(f[`beta:4:${STOCK}`]!.value).toBeCloseTo(cross(x, y) / cross(y, y), 10);
    expect(f[`corr:4:${STOCK}`]!.value).toBeCloseTo(cross(x, y) / Math.sqrt(cross(x, x) * cross(y, y)), 10);
  });

  it("в воскресенье связи считаются по пятницу и устаревшими не становятся", () => {
    const sunday = snap(obs, new Date("2024-02-05T01:00:00Z"), cfg, { instruments });
    const friday = snap(obs, new Date("2024-02-03T01:00:00Z"), cfg, { instruments });
    expect(sunday.anchorDate).toBe("2024-02-04");
    expect(sunday.features[`corr:4:${STOCK}`]).toEqual(friday.features[`corr:4:${STOCK}`]);
    expect(sunday.quality[1]).toMatchObject({ instrumentId: STOCK, anchorDate: "2024-02-02", staleSessions: 0, missingSessions: [] });
  });

  it("бенчмарк закрывается позже: пара ждёт обоих закрытий, а не считается устаревшей", () => {
    // 22:00 UTC: биржа уже закрылась, крипто-сессия той же даты — ещё нет.
    const asOf = new Date("2024-02-06T22:00:00Z");
    const s = computeSnapshot(
      { targetId: STOCK, asOf, observations: obs, calendar: stock, instruments: { [COIN]: { calendar: cal } } },
      { ...small, benchmarks: [COIN], maxStaleSessions: 0 },
    );
    const k = stock.sessions.findIndex((x) => x.date === "2024-02-05");
    expect(s.anchorDate).toBe("2024-02-06");
    expect(s.features[`rs:2:${COIN}`]!.value).toBeCloseTo(stocks[k]! / stocks[k - 2]! - coinOn(k) / coinOn(k - 2), 12);
  });

  it("фиктивная торговля биржи в субботу в расчёт не входит и видна в отчёте", () => {
    const saturday = new Date("2024-02-03T21:00:00Z");
    const fake = { instrumentId: STOCK, observationAt: saturday, availableAt: saturday, close: 1 };
    const clean = snap(obs, new Date("2024-02-07T01:00:00Z"), cfg, { instruments });
    const dirty = snap([...obs, fake], new Date("2024-02-07T01:00:00Z"), cfg, { instruments });
    expect(dirty.features).toEqual(clean.features);
    expect(dirty.quality[1]!.offCalendar).toEqual([saturday]);
  });

  it("линейно связанный ряд даёт корреляцию 1 и заданную бету", () => {
    const base = walk(60, 6);
    const levered = base.map((x) => 100 * (x / base[0]!) ** 2);
    const f = snap([...series(COIN, cal, levered), ...series(STOCK, cal, base)], after(cal, 59), cfg).features;
    expect(f[`corr:4:${STOCK}`]!.value).toBeCloseTo(1, 10);
    expect(f[`beta:4:${STOCK}`]!.value).toBeCloseTo(2, 10);
  });

  it("неподвижный бенчмарк: связи не определены", () => {
    const flat = series(STOCK, cal, new Array<number>(60).fill(100));
    const f = snap([...series(COIN, cal, coin), ...flat], after(cal, 59), cfg).features;
    expect(f[`corr:4:${STOCK}`]).toMatchObject({ value: null, reason: "zero_variance" });
    expect(f[`beta:4:${STOCK}`]).toMatchObject({ value: null, reason: "zero_variance" });
  });
});

describe("уровни и отрицательные значения", () => {
  it("ставка проходит через ноль: изменение — разность, просадка неприменима", () => {
    const f = snap(series(COIN, cal, [-0.2, -0.1, 0.1, 0.3, 0.2, 0.5]), after(cal, 5), small, {
      instruments: { [COIN]: { changeMode: "absolute" } },
    }).features;
    expect(f["return:5"]!.value).toBeCloseTo(0.7, 12);
    expect(f["vol:4"]!.value).toBeGreaterThan(0);
    expect(f["drawdown:5"]).toMatchObject({ value: null, reason: "not_applicable" });
  });

  it("отрицательная цена не даёт бессмысленной доходности", () => {
    const f = snap(series(COIN, cal, [100, 100, 100, 100, -37, 10]), after(cal, 5)).features;
    expect(f["return:1"]).toMatchObject({ value: null, reason: "non_positive_close" });
    expect(f["drawdown:5"]).toMatchObject({ value: null, reason: "non_positive_close" });
    expect(f["return:5"]!.value).toBeCloseTo(-0.9, 12);
  });
});

describe("доступность данных", () => {
  it("закрытие, опубликованное позже asOf, не видно", () => {
    const obs = series(COIN, cal, CLOSES, { lagMs: 6 * HOUR });
    expect(snap(obs, after(cal, 5, 5 * HOUR)).anchorDate).toBe("2024-01-05");
    expect(snap(obs, after(cal, 5, 6 * HOUR)).anchorDate).toBe("2024-01-06");
  });

  it("пересмотр виден только с момента публикации", () => {
    const revised = { instrumentId: COIN, observationAt: cal.sessions[4]!.closeAt, availableAt: after(cal, 5, 3 * HOUR), close: 54 };
    const obs = [revised, ...series(COIN, cal, CLOSES)];
    expect(snap(obs, after(cal, 5, 2 * HOUR)).features["return:1"]!.value).toBeCloseTo(0.2, 12);
    expect(snap(obs, after(cal, 5, 3 * HOUR)).features["return:1"]!.value).toBeCloseTo(1, 12);
  });

  it("порядок строк на входе не важен", () => {
    const obs = series(COIN, cal, walk(80, 7));
    expect(snap([...obs].reverse(), after(cal, 79))).toEqual(snap(obs, after(cal, 79)));
  });
});

describe("нарушения контракта — ошибка, а не тихий результат", () => {
  const obs = series(COIN, cal, CLOSES);
  const at = cal.sessions[2]!.closeAt;
  const bad: [string, Partial<Observation>][] = [
    ["доступно раньше наблюдения", { availableAt: new Date(at.getTime() - 1) }],
    ["close не число", { close: NaN, availableAt: new Date(at.getTime() + 1) }],
    ["отрицательный объём", { volume: -1, availableAt: new Date(at.getTime() + 1) }],
    ["две версии с одним availableAt", { close: 1 }],
    ["неверная дата", { observationAt: new Date(NaN) }],
  ];
  it.each(bad)("%s", (_, patch) => {
    const row = { instrumentId: COIN, observationAt: at, availableAt: at, close: 99, ...patch };
    expect(() => snap([...obs, row], after(cal, 5))).toThrow(AnalyticsInputError);
  });

  it("точный дубль допустим", () => {
    expect(snap([...obs, obs[2]!], after(cal, 5))).toEqual(snap(obs, after(cal, 5)));
  });

  it("календарь кончился раньше asOf", () => {
    const short = cryptoCalendar("2024-01-01", "2024-01-06");
    expect(() => snap(obs, after(cal, 5), small, { calendar: short })).toThrow(/не заходит за asOf/);
  });

  it("инструмент сравнивается сам с собой; неверные настройки", () => {
    expect(() => snap(obs, after(cal, 5), { benchmarks: [COIN] })).toThrow(AnalyticsInputError);
    expect(() => snap(obs, after(cal, 5), { minWindowCoverage: 0 })).toThrow(/minWindowCoverage/);
    expect(() => snap(obs, after(cal, 5), { analogs: { minSeparationDays: 3 } })).toThrow(/minSeparationDays/);
  });
});
