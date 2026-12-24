import { describe, expect, it } from "vitest";
import { computeSnapshot, findAnalogs, type Observation } from "../../../src/research/analytics/index.js";
import { AnalogsBridge, buildManifest, labArgs, observationsCsv, parseManifest, REQUIRED_QUANTILES, vintageKind, type ResearchDataset, type ResearchVersion } from "../../../src/research/pipeline/index.js";
import { after, COIN, cryptoCalendar, DAY, series, walk } from "../../helpers/synthetic-market.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/** Мост стенда без процессов и базы. Данные синтетические. */

const N = 500;
const cal = cryptoCalendar("2024-01-01", "2025-12-31");
const closes = walk(N, 7);
const loose = { analogs: { quantiles: [...REQUIRED_QUANTILES], features: ["return:5", "vol:5"], minRegimeMatchShare: 0, maxDistance: 3 } };

const version = (i: number, over: Partial<ResearchVersion> = {}): ResearchVersion => {
  const s = cal.sessions[i]!;
  return { ref: `md:${COIN}:${s.date}:r0`, date: s.date, observationAt: s.closeAt, periodEnd: s.closeAt, availableAt: s.closeAt, receivedAt: s.closeAt, basis: "derived", order: 0, value: closes[i]!, ...over };
};
const dataset = (synthetic = true): ResearchDataset => ({
  from: "2024-01-01",
  asOf: after(cal, N - 1),
  receivedBy: after(cal, N - 1),
  synthetic,
  series: [{ id: COIN, sourceId: "synthetic_x", synthetic, frequency: "session", calendarId: cal.id, role: "instrument", status: "complete", versions: closes.map((_, i) => version(i)), missing: [], pending: [] }],
  instruments: { [COIN]: { calendar: cal, changeMode: "relative" } },
});

const wire = (i: number) => ({ series_id: COIN, observed_at: cal.sessions[i]!.closeAt.toISOString(), available_at: cal.sessions[i]!.closeAt.toISOString(), value: closes[i]!, volume: null, source: "s", revision: 0 });
const HELLO = { type: "hello", contract_version: "1", seed: 1, history_limit: 400 };
const example = (i: number, target = Math.log(closes[i + 7]! / closes[i]!)) => ({
  instrument: COIN,
  as_of: cal.sessions[i]!.closeAt.toISOString(),
  target,
  label_known_at: cal.sessions[i + 7]!.closeAt.toISOString(),
});
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, k) => from + k);
const fit = (examples = range(0, 380).map((i) => example(i))) => ({ type: "fit", observations: range(0, 380).map(wire), examples });
const predict = (i: number, over: object = {}) => ({ type: "predict", snapshot: { instrument: COIN, as_of: cal.sessions[i]!.closeAt.toISOString(), history: range(i - 99, i + 1).map(wire), context: {}, ...over } });
const ready = (config: object = loose) => {
  const b = new AnalogsBridge(buildManifest(dataset(), config));
  b.handle(HELLO);
  return b;
};

describe("мост: протокол", () => {
  it("прогноз — медиана и квантили исходов аналогов ядра, в логарифмах", () => {
    const b = ready();
    expect(b.handle(fit())).toEqual({ ok: true, labels_checked: 373 });
    const reply = b.handle(predict(400)) as { point: number; p_up: null; raw_frequency: { share: number; n: number }; intervals: { level: number; low: number; high: number }[]; meta: Record<string, unknown> };
    const asOf = cal.sessions[400]!.closeAt;
    const outcomesKnownBy = cal.sessions[386]!.closeAt;
    const core = findAnalogs({ targetId: COIN, asOf, calendar: cal, observations: series(COIN, cal, closes), episodes: { from: cal.sessions[0]!.closeAt, outcomesKnownBy } }, loose);
    if (core.status !== "ok") throw new Error("ожидались аналоги");
    const logs = core.analogs.map((a) => Math.log1p(a.outcome));
    expect(reply.point).toBeCloseTo(Math.log1p(core.outcomes.median), 14);
    // Частота — отдельно, с размером выборки; вероятности ядро не обещает.
    expect(reply.p_up).toBeNull();
    expect(reply.raw_frequency).toEqual({ share: logs.filter((x) => x > 0).length / logs.length, n: logs.length });
    expect(reply.intervals.map((i) => i.level)).toEqual([0.5, 0.8, 0.9]);
    for (const i of reply.intervals) {
      expect(i.low).toBeGreaterThanOrEqual(Math.min(...logs));
      expect(i.high).toBeLessThanOrEqual(Math.max(...logs));
    }
    expect(reply.meta).toMatchObject({ outcomes_known_by: outcomesKnownBy.toISOString(), anchor_ref: `md:${COIN}:${cal.sessions[400]!.date}:r0` });
  });

  it("горизонт в сессиях: пять закрытий вперёд, окна исходов не перекрываются", () => {
    const config = { analogs: { ...loose.analogs, horizonSessions: 5 } };
    const five = range(0, 380).map((i) => ({ ...example(i, Math.log(closes[i + 5]! / closes[i]!)), label_known_at: cal.sessions[i + 5]!.closeAt.toISOString() }));
    const b = ready(config);
    expect(b.handle(fit(five))).toEqual({ ok: true, labels_checked: 375 });
    const reply = b.handle(predict(400)) as { point: number };
    const core = findAnalogs(
      { targetId: COIN, asOf: cal.sessions[400]!.closeAt, calendar: cal, observations: series(COIN, cal, closes), episodes: { from: cal.sessions[0]!.closeAt, outcomesKnownBy: cal.sessions[384]!.closeAt } },
      config,
    );
    if (core.status !== "ok") throw new Error("ожидались аналоги");
    expect(core.horizonSessions).toBe(5);
    expect(reply.point).toBeCloseTo(Math.log1p(core.outcomes.median), 14);
    const index = (date: string) => cal.sessions.findIndex((s) => s.date === date);
    const starts = core.analogs.map((a) => index(a.outcomeFrom)).sort((x, y) => x - y);
    for (const a of core.analogs) expect(index(a.outcomeTo) - index(a.outcomeFrom)).toBe(5);
    for (let i = 1; i < starts.length; i++) expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(5);
    // Семидневные исходы при пятисессионном горизонте мост не примет.
    expect(() => ready(config).handle(fit())).toThrow(/по календарю ядра/);
  });

  it("отказ ядра — причина и ни одного числа прогноза", () => {
    const b = ready({ analogs: { ...loose.analogs, maxDistance: 1e-6 } });
    b.handle(fit());
    const reply = b.handle(predict(400));
    expect(reply.abstain_reason).toBe("insufficient_analogs");
    expect(Object.keys(reply).sort()).toEqual(["abstain_reason", "meta"]);
  });

  it("исход стенда не по календарю ядра — ошибка", () => {
    const wrong = range(0, 380).map((i) => example(i, Math.log(closes[i + 6]! / closes[i]!)));
    expect(() => ready().handle(fit(wrong))).toThrow(/по календарю ядра/);
  });

  it("чужой контракт, неизвестная версия, будущее и обратный порядок — ошибки", () => {
    const manifest = buildManifest(dataset(), loose);
    expect(() => new AnalogsBridge(manifest).handle({ ...HELLO, contract_version: "2" })).toThrow(/контракт/);
    expect(() => new AnalogsBridge(manifest).handle(fit())).toThrow(/hello/);
    const b = ready();
    expect(() => b.handle(predict(400))).toThrow(/до fit/);
    b.handle(fit());
    expect(() => b.handle(predict(400, { history: [{ ...wire(400), revision: 5 }] }))).toThrow(/нет в манифесте/);
    expect(() => b.handle(predict(400, { history: [wire(401)] }))).toThrow(/из будущего/);
    b.handle(predict(400));
    expect(() => b.handle(predict(399))).toThrow(/по времени/);
  });

  it("настройки, при которых интервал пришлось бы выдумать, не принимаются", () => {
    const make = (analogs: object) => () => new AnalogsBridge(buildManifest(dataset(), { analogs: { ...loose.analogs, ...analogs } }));
    expect(make({ minAnalogs: 19 })).toThrow(/не меньше 20/);
    expect(make({ quantiles: [0.1, 0.5, 0.9] })).toThrow(/quantiles/);
  });
});

describe("выгрузка", () => {
  it("в манифесте нет цен, а отзыв в CSV назван словом, не нулём и не пустой ячейкой", () => {
    const d = dataset();
    const gone = version(3, { ref: "md:x:r1", order: 1, value: null, basis: "received", availableAt: after(cal, 3) });
    const withGone = { ...d, series: [{ ...d.series[0]!, versions: [version(3), gone] }] };
    const lines = observationsCsv(withGone).trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[2]!.split(",").slice(3)).toEqual(["withdrawn", "", "synthetic_x:recorded", "1"]);
    expect(lines[1]!.split(",")[5]).toBe("synthetic_x:reconstructed");
    const text = JSON.stringify(buildManifest(d, loose));
    for (const c of closes.slice(0, 50)) expect(text).not.toContain(String(c));
  });

  it("расчётное время — реконструкция, названное источником и время получения — запись", () => {
    expect(["derived", "source", "received"].map((b) => vintageKind(b as "derived"))).toEqual(["reconstructed", "recorded", "recorded"]);
  });

  it("подменённая конфигурация в манифесте не проходит", () => {
    const m = buildManifest(dataset(), loose);
    expect(parseManifest(JSON.parse(JSON.stringify(m)))).toEqual(m);
    expect(() => parseManifest({ ...m, config: { ...m.config, drawdownWindow: 61 } })).toThrow(/хеш/);
  });

  it("holdout на несинтетических данных не открывается", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "lab-args-"));
    const run = { dataDir: dir, outDir: dir, ledger: path.join(dir, "l"), instruments: [COIN], holdoutStart: "2025-01-01", configFile: path.join(dir, "c") };
    try {
      await writeFile(path.join(dir, "manifest.json"), JSON.stringify(buildManifest(dataset(false), loose)));
      await expect(labArgs({ ...run, openHoldout: true })).rejects.toThrow(/не открывается/);
      expect(await labArgs({ ...run, openHoldout: false })).not.toContain("--final-holdout");
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});

describe("ядро: отзывы и окно эпизодов", () => {
  const obs = series(COIN, cal, closes);
  const at = (i: number) => cal.sessions[i]!.closeAt;
  const withdraw = (i: number, hours: number): Observation => ({ instrumentId: COIN, observationAt: at(i), availableAt: new Date(at(i).getTime() + hours * 3_600_000), close: null });

  it("отзыв действует с момента публикации и до новой версии", () => {
    const restored: Observation = { instrumentId: COIN, observationAt: at(100), availableAt: new Date(at(100).getTime() + 48 * 3_600_000), close: 777 };
    const day = (hours: number) =>
      computeSnapshot({ targetId: COIN, asOf: new Date(at(100).getTime() + hours * 3_600_000), calendar: cal, observations: [...obs, restored, withdraw(100, 24)] });
    expect(day(1).features["return:1"]!.value).toBeCloseTo(closes[100]! / closes[99]! - 1, 12);
    expect(day(25).features["return:1"]).toEqual({ value: null, n: 0, reason: "missing_endpoint" });
    expect(day(25).quality[0]!.missingSessions).toEqual([cal.sessions[100]!.date]);
    expect(day(49).features["return:1"]!.value).toBeCloseTo(closes[102]! / closes[101]! - 1, 12);
    expect(day(49).quality[0]!.missingSessions).toEqual([]);
  });

  it("исход, отозванный к концу обучения, эпизоду не засчитывается", () => {
    const input = { targetId: COIN, asOf: at(450), calendar: cal, observations: obs };
    const plain = findAnalogs(input, loose).coverage;
    const gone = findAnalogs({ ...input, observations: [...obs, withdraw(300, 24)] }, loose).coverage;
    // Сессия 300 — конец одного эпизода и начало другого.
    expect(gone.excluded.outcome_unavailable).toBe(plain.excluded.outcome_unavailable + 2);
  });

  it("окно эпизодов: исходы не позже outcomesKnownBy, поздние данные на отбор не влияют", () => {
    const episodes = { from: at(150), outcomesKnownBy: at(400) };
    const input = { targetId: COIN, asOf: at(450), calendar: cal, observations: obs, episodes };
    const r = findAnalogs(input, loose);
    if (r.status !== "ok") throw new Error("ожидались аналоги");
    expect(r.coverage).toMatchObject({ episodes: 244, firstEligible: at(150), lastEligible: at(393) });
    for (const a of r.analogs) expect(a.asOf.getTime() + 7 * DAY).toBeLessThanOrEqual(at(400).getTime());
    // Пересмотр исхода, вышедший после обучения, обучение не меняет.
    const late: Observation = { instrumentId: COIN, observationAt: at(200), availableAt: at(410), close: 1e6 };
    const revised = findAnalogs({ ...input, observations: [...obs, late] }, loose);
    if (revised.status !== "ok") throw new Error("ожидались аналоги");
    expect([revised.analogs, revised.baseline, revised.scaling]).toEqual([r.analogs, r.baseline, r.scaling]);
    expect(() => findAnalogs({ ...input, episodes: { ...episodes, outcomesKnownBy: at(451) } }, loose)).toThrow(/позже asOf/);
  });
});
