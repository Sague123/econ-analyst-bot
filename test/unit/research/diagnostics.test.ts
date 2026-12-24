import { readFileSync } from "node:fs";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { diagnose, diagnoseDir, quartiles, renderDiagnostics, RULES_VERSION, type Diagnostics } from "../../../src/research/diagnostics/index.js";
import { readProtocol } from "../../../src/research/validation/index.js";

/** Все числа здесь придуманы. Протокол — настоящий v1, он только читается. */
/* eslint-disable @typescript-eslint/no-explicit-any -- отчёт стенда — JSON без типов */

const PROTOCOL = "research/protocol-v1.json";
const protocol = await readProtocol(PROTOCOL);
const BTC = "SYN.BTCUSDT.SPOT.1D";
const day = (n: number) => new Date(Date.UTC(2022, 0, 1 + n)).toISOString();

const mismatch = (share: string) => ({ abstain_reason: "regime_mismatch", meta: { regime: "up/low", reasons: [{ code: "regime_mismatch", detail: `в режиме up/low доля аналогов ${share}, нужно от 0.5` }] } });
const few = (n: number) => ({ abstain_reason: "insufficient_analogs", meta: { regime: "down/high", reasons: [{ code: "insufficient_analogs", detail: `неперекрывающихся аналогов в пределах 1 σ: ${n}, нужно от 20` }] } });
const answer = (point: number) => ({ point, p_up: null, raw_frequency: { share: 0.77, n: 25, calibrated: false }, meta: { regime: "flat/low", analogs: Array(25).fill({}) } });
const row = (n: number, core: object, h = 5, instrument = BTC) => ({
  instrument, horizon_sessions: h, stage: "development", evidence: "synthetic", as_of: day(n), label_known_at: day(n + h), target: 0.02,
  forecasts: { ts_analogs: core, zero: { point: 0 }, historical_median: { point: 0.01 }, price_ridge: n === 0 ? { abstain_reason: "out_of_distribution" } : { point: 0.01 } },
});
const many = (n: number, core: object, from = 0) => Array.from({ length: n }, (_, i) => row(from + i, core));

interface Opts { status?: string; nEffective?: number; ci?: [number, number]; passed?: boolean }
/** Отчёт, согласованный с журналом: выигрыш посчитан по тем же строкам. */
function reportFor(rows: any[], { status = "not_proven", nEffective = 60, ci = [-0.001, 0.001], passed = true }: Opts = {}): any {
  const keys = [...new Set(rows.map((r) => `${r.instrument}|${r.horizon_sessions}`))];
  return {
    format: "econ-validation-report/1", dataClass: "synthetic", holdout: { start: "2024-07-01", opened: false },
    protocol: { id: "v1", sha256: protocol.sha256 }, blockers: [{ series: "SYN.SPX.PROXY.1D", role: "instrument", reason: "ряд не загружен" }],
    cells: keys.map((key) => {
      const [instrument, h] = key.split("|");
      const own = rows.filter((r) => r.instrument === instrument && r.horizon_sessions === Number(h));
      const ok = own.filter((r) => !r.forecasts.ts_analogs.abstain_reason);
      const compare = (ref: string) => {
        const both = ok.filter((r) => typeof r.forecasts[ref].point === "number");
        const mae = (m: string) => both.reduce((s, r) => s + Math.abs(r.forecasts[m].point - r.target), 0) / both.length;
        return { n: both.length, ...(both.length ? { mae: { skill: 1 - mae("ts_analogs") / mae(ref), loss_reduction: { mean: 0, ci_low: ci[0], ci_high: ci[1], p_value: 0.5 } } } : {}) };
      };
      return {
        name: `${instrument}-h${h}`, instrument, horizonSessions: Number(h), leakage_audit: { passed },
        models: { ts_analogs: "2", zero: "1", historical_median: "1", price_ridge: "1" },
        verdicts: { ts_analogs: { mae: { status, reason: "из v1" } } },
        stages: { development: {
          models: { ts_analogs: { n: ok.length, n_total: own.length, n_effective: nEffective, abstain_rate: 1 - ok.length / own.length } },
          comparisons: { ts_analogs: Object.fromEntries(["zero", "historical_median"].map((r) => [r, compare(r)])) },
        } },
      };
    }),
  };
}
const run = (rows: any[], opts?: Opts, change: (r: any) => void = () => {}): Diagnostics => {
  const report = reportFor(rows, opts);
  change(report);
  return diagnose({ report, rows, protocol, reportSha256: "a", forecastSha256: {} });
};
const cell = (d: Diagnostics, h = 5) => d.cells.find((c) => c.instrument === BTC && c.horizonSessions === h)!;
const ids = (d: Diagnostics) => d.hypotheses.map((h) => h.id);

describe("разбор отказов", () => {
  const rows = [...many(4, answer(0.015)), ...many(3, mismatch("0.30"), 10), row(20, mismatch("0.10")), ...many(2, few(4), 30)];
  const d = run(rows, { status: "insufficient_data" });

  it("считает причины, состояния рынка и число аналогов", () => {
    const c = cell(d);
    expect(c.answers).toMatchObject({ points: 10, answered: 4, answeredShare: 0.4, requiredOutcomes: 52, requiredAnsweredShare: 0.5 });
    expect(c.refusals).toMatchObject({
      total: 6, main: "regime_mismatch", requiredRegimeMatch: 0.5, requiredAnalogs: 20,
      byReason: [{ code: "regime_mismatch", count: 4, shareOfPoints: 0.4 }, { code: "insufficient_analogs", count: 2, shareOfPoints: 0.2 }],
      analogsFoundWhenRefused: { n: 2, median: 4 }, analogsUsedWhenAnswered: { n: 4, median: 25 },
    });
    expect(c.refusals!.regimeMatch!.median).toBeCloseTo(0.3);
    expect(c.refusals!.byRegime.map((r) => [r.regime, r.points, r.answered])).toEqual([["down/high", 2, 0], ["flat/low", 4, 4], ["up/low", 4, 0]].sort((a, b) => (b[1] as number) - (a[1] as number) || ((a[0] as string) < (b[0] as string) ? -1 : 1)));
    expect(c.otherModels.find((m) => m.model === "price_ridge")).toMatchObject({ answeredShare: 0.9, refusals: { out_of_distribution: 1 } });
  });

  it("сравнивает на общих точках", () => {
    expect(cell(d).comparisons.find((x) => x.baseline === "historical_median")).toMatchObject({ points: 4, reading: "unclear" });
    expect(cell(d).comparisons.find((x) => x.baseline === "historical_median")!.skill).toBeCloseTo(0.5);
    expect(cell(run(rows, { ci: [-0.002, -0.001] })).comparisons.map((x) => x.reading)).toEqual(["worse", "worse"]);
  });

  it("пары без данных остаются без чисел", () => {
    const empty = d.cells.filter((c) => c.verdict.code === "no_data");
    expect(d.cells).toHaveLength(6);
    expect(empty).toHaveLength(5);
    for (const c of empty) expect(c).toMatchObject({ answers: null, refusals: null, comparisons: [] });
    expect(empty.find((c) => c.instrument === "SYN.SPX.PROXY.1D")!.verdict.v1Reason).toBe("ряд не загружен");
  });

  it("квартили: пусто — null, одно значение — оно само", () => {
    expect(quartiles([])).toBeNull();
    expect(quartiles([3])).toEqual({ n: 1, p25: 3, median: 3, p75: 3 });
    expect(quartiles([4, 1, 2, 3])).toEqual({ n: 4, p25: 1.75, median: 2.5, p75: 3.25 });
  });
});

describe("вывод", () => {
  const good = many(10, answer(0.015));
  it.each([
    [good, { status: "not_proven" }, "not_proven"],
    [good, { status: "preliminary_dev_only" }, "validation_only"],
    [good, { status: "insufficient_data", nEffective: 3 }, "too_few_outcomes"],
    [[...good, ...many(20, mismatch("0.2"), 20)], { status: "insufficient_data" }, "too_many_refusals"],
    [good, { status: "suspect_leakage" }, "check_data"],
    [good, { status: "preliminary_dev_only", passed: false }, "check_data"],
  ])("%#: повторяет вердикт v1", (rows, opts, code) => {
    expect(cell(run(rows, opts)).verdict.code).toBe(code);
  });

  it("«только на validation» не превращается в «доказано»", () => {
    const d = run(good, { status: "preliminary_dev_only", ci: [0.001, 0.002] });
    expect(cell(d).verdict.text).toMatch(/только на validation/);
    expect(d.summary.headline).toMatch(/только на validation/);
    expect(renderDiagnostics(d)).not.toMatch(/доказано\b(?<!не доказано)/);
  });

  it("полный отказ — без сравнений и без ошибок", () => {
    const d = run(many(5, mismatch("0.2")), { status: "insufficient_data", nEffective: 0 });
    expect(cell(d)).toMatchObject({ verdict: { code: "too_many_refusals" }, comparisons: [], interval80: null });
    expect(renderDiagnostics(d)).toContain("BTC, 5 сессий | 0%");
  });

  it("сырая частота и p_up наружу не выходят", () => {
    const text = JSON.stringify(run(good)) + renderDiagnostics(run(good));
    expect(text).not.toMatch(/p_up|raw_?frequency|0\.77|77%|уверенност|вероятност/i);
  });
});

describe("гипотезы v2", () => {
  const good = many(10, answer(0.015));
  it("зависят от причины отказа", () => {
    expect(ids(run([...good, ...many(20, mismatch("0.2"), 20)], { status: "insufficient_data" }))).toEqual(["M1", "M2", "P2"]);
    expect(ids(run([...good, ...many(20, few(15), 20)], { status: "insufficient_data" }))).toEqual(["M3", "P2"]);
    expect(ids(run([...good, ...many(20, few(3), 20)], { status: "insufficient_data" }))).toEqual(["P1", "P2"]);
    expect(ids(run(good))).toEqual(["M4"]);
    expect(ids(run(good, { status: "suspect_leakage" }))).toEqual([]);
  });

  it("в плане один вариант, поправка учитывает и v1, и его", () => {
    const { comparisonPlan: p } = run([...good, ...many(20, mismatch("0.2"), 20)], { status: "insufficient_data" });
    expect(p).toMatchObject({ status: "draft", first: "M1", later: ["M2"], comparisonsV1: 24, comparisonsAdded: 6 });
    expect(p.pThreshold).toBeCloseTo(0.05 / 30);
    expect(run(good, { status: "suspect_leakage" }).comparisonPlan).toMatchObject({ first: null, comparisonsAdded: 0 });
  });
});

describe("защита", () => {
  const rows = many(3, answer(0.015));
  it("holdout, чужой протокол и чужой журнал — ошибка", () => {
    expect(() => run(rows, {}, (r) => (r.holdout.opened = true))).toThrow(/holdout/);
    expect(() => run(rows, {}, (r) => (r.protocol.sha256 = "x"))).toThrow(/другому протоколу/);
    expect(() => run(rows, {}, (r) => (r.format = "econ-validation-report/2"))).toThrow(/формат/);
    expect(() => run([{ ...rows[0]!, as_of: "2024-07-01T01:00:00Z" }])).toThrow(/вне периода/);
    expect(() => run([{ ...rows[0]!, label_known_at: "2024-07-02T01:00:00Z" }])).toThrow(/вне периода/);
    expect(() => run([{ ...rows[0]!, evidence: "reconstructed" }])).toThrow(/класс данных/);
    expect(() => run(rows, {}, (r) => r.cells[0].stages.development.models.ts_analogs.n_total++)).toThrow(/не от одного запуска/);
    expect(() => run(rows, {}, (r) => (r.cells[0].stages.development.comparisons.ts_analogs.zero.mae.skill += 0.01))).toThrow(/не от одного запуска/);
    expect(() => run(rows, { status: "holdout_reused" })).toThrow(/неизвестный вердикт/);
  });

  it("изменился текст причины в ядре — ошибка, а не пропуск", () => {
    const odd = { abstain_reason: "regime_mismatch", meta: { regime: "up/low", reasons: [{ code: "regime_mismatch", detail: "иначе" }] } };
    expect(() => run([...rows, row(9, odd)])).toThrow(/не удалось прочитать/);
  });

  it("читает строки, которые написало настоящее ядро; папку прогона не меняет", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "diag-"));
    try {
      const file = "forecasts.synthetic.jsonl";
      const text = readFileSync(`docs/report-sample/${file}`, "utf8");
      const lines = text.trimEnd().split("\n").map((l) => JSON.parse(l));
      const report = { ...reportFor(lines, { status: "insufficient_data" }), forecasts: { synthetic: { file, rows: lines.length } } };
      await cp(`docs/report-sample/${file}`, path.join(dir, file));
      await writeFile(path.join(dir, "report.json"), JSON.stringify(report));
      const a = await diagnoseDir(dir, PROTOCOL);
      expect(JSON.stringify(await diagnoseDir(dir, PROTOCOL))).toBe(JSON.stringify(a));
      expect(a.cells.filter((c) => c.answers)).toHaveLength(2);
      expect(readFileSync(path.join(dir, file), "utf8")).toBe(text);
      report.forecasts.synthetic.rows++;
      await writeFile(path.join(dir, "report.json"), JSON.stringify(report));
      await expect(diagnoseDir(dir, PROTOCOL)).rejects.toThrow(/строк/);
      await expect(diagnoseDir(path.join(dir, "нет"), PROTOCOL)).rejects.toThrow(/research:validate/);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("образец для ECO-02 — синтетика текущей версии правил", () => {
    const sample = JSON.parse(readFileSync("docs/diagnostics-sample/diagnostics.json", "utf8")) as Diagnostics;
    expect(sample).toMatchObject({ format: "econ-validation-diagnostics/1", rulesVersion: RULES_VERSION, dataClass: "synthetic", holdout: { opened: false } });
    expect(renderDiagnostics(sample)).toBe(readFileSync("docs/diagnostics-sample/diagnostics.md", "utf8"));
    expect(readFileSync("docs/DIAGNOSTICS-CONTRACT.md", "utf8")).toContain(sample.format);
  });
});
