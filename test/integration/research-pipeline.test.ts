import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "../../src/common/db.js";
import { readSnapshot, SeriesLoader, type ObservationSnapshot } from "../../src/marketdata/index.js";
import { computeSnapshot, findAnalogs } from "../../src/research/analytics/index.js";
import {
  latestKnown,
  loadDataset,
  provenanceOf,
  REQUIRED_QUANTILES,
  runLab,
  toAnalyticsInput,
  writeDataset,
  type ResearchDataset,
} from "../../src/research/pipeline/index.js";
import { silentLog } from "../helpers/fakes.js";
import { buildDist, labViews, pyInstant } from "../helpers/lab.js";
import { at, createTestDb, FakeAdapter, observation } from "../helpers/marketdata.js";
import { COIN, COIN_GAP, CPI, CPI_DELAYED, createWorld, datasetRequest, EVENT, INDEX, INDEX_RESTORED_FACTOR, STOCK, YIELD, type World } from "../helpers/research-world.js";

/** PostgreSQL → снимок → адаптер → ядро → стенд. Данные синтетические: test/helpers/research-world.ts. */

const FROM = "2024-11-01";
const END = at("2026-06-02T01:00:00Z");
const [BEFORE, DURING, AFTER] = EVENT.cutoffs;
const config = { analogs: { quantiles: [...REQUIRED_QUANTILES] } };

let db: Awaited<ReturnType<typeof createTestDb>>;
let pool: Pool;
let world: World;
let tmp: string;
const live: ResearchDataset[] = [];
let full: ResearchDataset;

const load = (asOf: Date, receivedBy = asOf) => loadDataset(pool, datasetRequest(FROM, asOf, receivedBy), world.clock);
const versionsOf = (d: ResearchDataset, id: string, date: string) => d.series.find((s) => s.id === id)!.versions.filter((v) => v.date === date);
const quality = (d: ResearchDataset, id: string, asOf: Date) => computeSnapshot(toAnalyticsInput(d, id, asOf)).quality[0]!;

beforeAll(async () => {
  db = await createTestDb();
  ({ pool } = db);
  // Внутри репозитория: пути к данным входят в конфигурацию стенда относительными.
  await mkdir("experiments/market-validation/data", { recursive: true });
  tmp = await mkdtemp("experiments/market-validation/data/pipeline-test-");
  world = await createWorld(pool, { from: FROM, to: "2026-06-01" });
  // Набор, снятый «вживую» в каждый из трёх моментов, — до того как в базу попало следующее событие.
  for (const cutoff of EVENT.cutoffs) {
    await world.advance(cutoff);
    live.push(await load(cutoff));
  }
  await world.advance(END);
  full = await load(END);
}, 120_000);

afterAll(async () => {
  await db?.drop();
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

describe("gate: значение → отзыв → возврат", () => {
  it("снимок versions: all отдаёт отзыв, даже когда значение уже вернули", async () => {
    const read = async (asOf: Date, versions: "all" | "effective") => {
      const s = (await readSnapshot(pool, { seriesIds: [INDEX], from: EVENT.date, asOf, receivedBy: END, versions, allowSynthetic: true }, world.clock)).series[0] as ObservationSnapshot;
      return { points: s.points.filter((p) => p.date === EVENT.date).map((p) => p.ref), gone: s.withdrawals.map((p) => p.ref) };
    };
    const ref = (r: number) => `md:${INDEX}:${EVENT.date}:r${r}`;
    expect(await read(AFTER, "all")).toEqual({ points: [ref(0), ref(2)], gone: [ref(1)] });
    expect(await read(AFTER, "effective")).toEqual({ points: [ref(2)], gone: [] });
    expect(await read(DURING, "all")).toEqual({ points: [ref(0)], gone: [ref(1)] });
    expect(await read(DURING, "effective")).toEqual({ points: [], gone: [ref(1)] });
    expect(await read(BEFORE, "all")).toEqual({ points: [ref(0)], gone: [] });
  });

  it("повтор каждого старого снимка после будущих загрузок совпадает с тем, что было снято тогда", async () => {
    for (const [i, cutoff] of EVENT.cutoffs.entries()) expect(await load(cutoff)).toEqual(live[i]);
  });

  it("адаптер: времена версий не подменены, закрытие — по календарю", () => {
    const old = Number(world.indexCloses.get(EVENT.date));
    expect(versionsOf(full, INDEX, EVENT.date)).toEqual([
      expect.objectContaining({ order: 0, value: old, basis: "derived", observationAt: EVENT.closeAt, availableAt: new Date(EVENT.closeAt.getTime() + 15 * 60_000), receivedAt: BEFORE }),
      expect.objectContaining({ order: 1, value: null, basis: "received", observationAt: EVENT.closeAt, availableAt: EVENT.withdrawnAt, receivedAt: EVENT.withdrawnAt }),
      expect.objectContaining({ order: 2, value: Number((old * INDEX_RESTORED_FACTOR).toFixed(4)), basis: "received", observationAt: EVENT.closeAt, availableAt: EVENT.restoredAt, receivedAt: EVENT.restoredAt }),
    ]);
  });

  it("ядро: по одному набору на три момента — прежнее значение, пропуск, новое значение", () => {
    const old = Number(world.indexCloses.get(EVENT.date));
    const previous = Number(world.indexCloses.get("2026-02-26"));
    const oneDay = (d: ResearchDataset, asOf: Date) => computeSnapshot(toAnalyticsInput(d, INDEX, asOf));
    // Набор, снятый во время отзыва, обязан помнить, что было известно до него.
    for (const d of [...live, full]) {
      expect(oneDay(d, BEFORE).anchorDate).toBe(EVENT.date);
      expect(oneDay(d, BEFORE).features["return:1"]!.value).toBeCloseTo(old / previous - 1, 12);
      expect(quality(d, INDEX, BEFORE).missingSessions).toEqual([]);
    }
    for (const d of [live[1]!, live[2]!, full]) {
      expect(quality(d, INDEX, DURING).missingSessions).toEqual([EVENT.date]);
      // Понедельник есть, пятницы нет: доходность за день не считается и нулём не становится.
      expect(oneDay(d, DURING).features["return:1"]).toEqual({ value: null, n: 0, reason: "missing_endpoint" });
    }
    for (const d of [live[2]!, full]) {
      expect(quality(d, INDEX, AFTER).missingSessions).toEqual([]);
      const closes = d.series.find((s) => s.id === INDEX)!.versions;
      const friday = closes.filter((v) => v.date === EVENT.date).at(-1)!.value!;
      const thursday = closes.find((v) => v.date === "2026-03-05")!.value!;
      expect(oneDay(d, AFTER).features["return:5"]!.value).toBeCloseTo(thursday / closes.find((v) => v.date === "2026-02-26")!.value! - 1, 12);
      expect(friday).toBeCloseTo(old * INDEX_RESTORED_FACTOR, 3);
    }
  });

  it("стенд: тот же файл на три момента — прежнее значение, пропуск, новое значение", async () => {
    const dir = path.join(tmp, "gate");
    await writeDataset(dir, full, config);
    const views = await labViews(dir, INDEX, EVENT.cutoffs);
    const during = path.join(tmp, "gate-during");
    await writeDataset(during, live[1]!, config);
    expect(await labViews(during, INDEX, [BEFORE, DURING])).toEqual(views.slice(0, 2));
    const key = pyInstant(EVENT.closeAt);
    const old = Number(world.indexCloses.get(EVENT.date));
    expect(views.map((v) => v.values[key])).toEqual([old, undefined, Number((old * INDEX_RESTORED_FACTOR).toFixed(4))]);
    expect(views.map((v) => v.vintages)).toEqual([[], [[key, old], [key, null]], [[key, old], [key, null]]]);
  });

  it("стенд на любую дату видит ровно то же, что снимок базы на эту дату", async () => {
    const dir = path.join(tmp, "gate");
    const moments = [BEFORE, DURING, AFTER, at("2026-01-31T01:00:00Z"), at("2026-05-18T01:00:00Z")];
    for (const id of [COIN, INDEX, YIELD, CPI]) {
      const views = await labViews(dir, id, moments);
      for (const [i, asOf] of moments.entries()) {
        const s = (await readSnapshot(pool, { seriesIds: [id], from: FROM, asOf, receivedBy: END, allowSynthetic: true }, world.clock)).series[0]!;
        // Месячный ряд контекста отмечен началом периода, ряды сессий — закрытием.
        const values = s.kind === "candle" ? s.points.map((p) => [pyInstant(p.periodEnd), Number(p.close)]) : s.points.map((p) => [pyInstant(id === CPI ? p.observationAt : p.periodEnd), Number(p.value)]);
        expect(views[i]!.values, `${id} ${asOf.toISOString()}`).toEqual(Object.fromEntries(values));
      }
    }
  });

  it("винтаж, пришедший задним числом: старый receivedBy его не видит, новый ставит на своё место", async () => {
    // Источник прислал версию, действовавшую между первой публикацией и пересмотром CPI.
    const date = "2025-03-01";
    const [first, second] = versionsOf(full, CPI, date);
    const middle = new Date((first!.availableAt.getTime() + second!.availableAt.getTime()) / 2);
    world.clock.t = END.getTime() + 3_600_000;
    const received = new Date(world.clock.t);
    const loader = new SeriesLoader({ pool, log: silentLog, clock: world.clock });
    expect(await loader.reload(CPI, new FakeAdapter([observation(date, "9.9", middle)]), { from: date, to: date })).toMatchObject({ revised: 1 });

    expect(await load(END)).toEqual(full);
    const later = versionsOf(await load(received), CPI, date);
    expect(later.map((v) => [v.order, v.value, v.ref.split(":r")[1]])).toEqual([
      [0, first!.value, "0"],
      [1, 9.9, "2"],
      [2, second!.value, "1"],
    ]);
    // Порядок действия, а не получения: иначе стенд навсегда остался бы с 9.9.
    const dir = path.join(tmp, "late");
    await writeDataset(dir, await load(received), config);
    const views = await labViews(dir, CPI, [middle, END]);
    const key = pyInstant(first!.observationAt);
    expect(views.map((v) => v.values[key])).toEqual([9.9, second!.value]);
  });
});

describe("календари, задержки и разреженность", () => {
  it("воскресенье: крипто идёт, биржа стоит на пятнице и пропусков у неё нет", () => {
    const sunday = at("2026-03-01T12:00:00Z");
    expect(quality(full, COIN, sunday)).toMatchObject({ anchorDate: "2026-02-28", staleSessions: 0, offCalendar: [] });
    expect(quality(full, STOCK, sunday)).toMatchObject({ anchorDate: "2026-02-27", staleSessions: 0, missingSessions: [], offCalendar: [] });
    const weekend = full.series.find((s) => s.id === STOCK)!.versions.filter((v) => ["2026-02-28", "2026-03-01"].includes(v.date));
    expect(weekend).toEqual([]);
  });

  it("закрытия в разное время: у биржи свой час, зимой и летом разный, у крипто — полночь UTC", () => {
    const close = (id: string, date: string) => versionsOf(full, id, date)[0]!.observationAt.toISOString();
    expect(close(COIN, "2026-02-27")).toBe("2026-02-28T00:00:00.000Z");
    expect(close(STOCK, "2026-02-27")).toBe("2026-02-27T21:00:00.000Z");
    expect(close(STOCK, "2026-05-15")).toBe("2026-05-15T20:00:00.000Z");
    expect(close(STOCK, "2025-12-24")).toBe("2025-12-24T18:00:00.000Z");
    // В 22:00 пятницы биржа уже закрылась, а сутки крипто ещё идут.
    const evening = at("2026-02-27T22:00:00Z");
    expect([quality(full, STOCK, evening).anchorDate, quality(full, COIN, evening).anchorDate]).toEqual(["2026-02-27", "2026-02-26"]);
  });

  it("ставка публикуется назавтра: до публикации видна вчерашняя сессия, а не перенесённое значение", () => {
    const asOf = at("2026-05-20T01:00:00Z"); // сессия 19 мая закрылась, публикация — 20 мая в 20:15
    expect(quality(full, YIELD, asOf)).toMatchObject({ anchorDate: "2026-05-18", staleSessions: 1, missingSessions: ["2026-05-19"] });
    // Вышло значение за 19 мая; сессия 20 мая уже закрылась, её публикация — ещё через сутки.
    expect(quality(full, YIELD, at("2026-05-20T20:15:00Z"))).toMatchObject({ anchorDate: "2026-05-19", staleSessions: 1, missingSessions: ["2026-05-20"] });
  });

  it("задержанная публикация CPI видна только с фактического момента выхода", async () => {
    const views = await labViews(path.join(tmp, "gate"), CPI, [new Date(CPI_DELAYED.availableAt.getTime() - 1), CPI_DELAYED.availableAt]);
    const key = pyInstant(at(`${CPI_DELAYED.date}T00:00:00Z`));
    expect(key in views[0]!.values).toBe(false);
    expect(key in views[1]!.values).toBe(true);
  });

  it("пропущенный день остаётся пропуском на всём пути", async () => {
    expect(full.series.find((s) => s.id === COIN)!.missing).toEqual([{ date: COIN_GAP, reason: "absent" }]);
    expect(quality(full, COIN, at("2026-02-12T01:00:00Z")).missingSessions).toEqual([COIN_GAP]);
    const [view] = await labViews(path.join(tmp, "gate"), COIN, [END]);
    expect(pyInstant(at("2026-02-11T00:00:00Z")) in view!.values).toBe(false);
  });

  it("ранняя оценка месячного ряда доходит до стенда со своим моментом, цена раньше закрытия — ошибка", async () => {
    const date = "2026-06-01";
    const loader = new SeriesLoader({ pool, log: silentLog, clock: world.clock });
    const early = at("2026-06-20T12:00:00Z");
    world.clock.t = Math.max(world.clock.t, at("2026-06-25T00:00:00Z").getTime());
    await loader.reload(CPI, new FakeAdapter([observation(date, "2.0", early)]), { from: date, to: date });
    const now = await load(new Date(world.clock.t));
    const cpi = now.series.find((s) => s.id === CPI)!;
    expect(latestKnown(cpi, at("2026-06-20T11:59:59Z"))!.period < date).toBe(true);
    expect(latestKnown(cpi, early)).toMatchObject({ period: date, value: 2, early: true, availableAt: early });
    expect(provenanceOf(cpi).early).toBe(1);
    await writeDataset(path.join(tmp, "early"), now, {});
    const [before, after] = await labViews(path.join(tmp, "early"), CPI, [new Date(early.getTime() - 1000), early]);
    const key = pyInstant(at("2026-06-01T00:00:00Z"));
    expect([key in before!.values, after!.values[key]]).toEqual([false, 2]);

    await loader.reload(YIELD, new FakeAdapter([observation("2026-06-24", "4.0", at("2026-06-24T15:00:00Z"))]), { from: "2026-06-24", to: "2026-06-24" });
    await expect(load(new Date(world.clock.t))).rejects.toMatchObject({ code: "early_estimate" });
    expect(await load(END)).toEqual(full);
  });
});

interface LabForecast {
  stage: string;
  instrument: string;
  as_of: string;
  fold_cutoff: string;
  target: number;
  label_known_at: string;
  forecasts: Record<string, { point?: number; p_up?: number | null; raw_frequency?: object; abstain_reason?: string; meta?: Record<string, unknown> }>;
}

describe("мост и стенд", () => {
  // Малые окна и без сверки режима — чтобы на полутора годах были и ответы, и отказы.
  // Это проверка механики; значения по умолчанию у ядра не менялись.
  const small = {
    volatilityWindows: [5, 20],
    regime: { trendWindow: 20, volatilityMinHistory: 40 },
    analogs: { quantiles: [...REQUIRED_QUANTILES], features: ["return:5", "vol:5"], minAnalogs: 20, maxDistance: 1.2, minScalingSample: 60, minRegimeMatchShare: 0 },
  };
  const lab = { min_train: 200, holdout_start: null, history_limit: 100, bootstrap_samples: 200, decision_hour_utc: 1, test_fold_days: 45, min_effective_n: 5 };
  const run = async (name: string, overrides: object) => {
    const dataDir = path.join(tmp, name);
    const outDir = path.join(tmp, `${name}-report`);
    await writeDataset(dataDir, full, overrides);
    const configFile = path.join(tmp, "lab.json");
    await writeFile(configFile, JSON.stringify(lab));
    await runLab({ dataDir, outDir, configFile, ledger: path.join(tmp, "ledger.jsonl"), instruments: [INDEX], holdoutStart: "2026-02-20", openHoldout: true });
    const report = JSON.parse(await readFile(path.join(outDir, "report.json"), "utf8"));
    const rows = (await readFile(path.join(outDir, "forecasts.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as LabForecast);
    return { report, rows };
  };
  let first: Awaited<ReturnType<typeof run>>;

  beforeAll(async () => {
    buildDist();
    first = await run("small", small);
  }, 240_000);

  it("аудит утечек пройден, есть и прогнозы, и отказы; отказ не содержит чисел", () => {
    const result = first.report.instruments[INDEX];
    expect(result.leakage_audit).toMatchObject({ passed: true, failures: [] });
    const ours = first.rows.map((r) => r.forecasts.ts_analogs!);
    const refused = ours.filter((f) => f.abstain_reason);
    expect(refused.length).toBeGreaterThan(0);
    expect(refused.length).toBeLessThan(ours.length);
    for (const f of refused) expect(Object.keys(f).sort()).toEqual(["abstain_reason", "meta"]);
    const { n, n_total } = result.stages.holdout.models.ts_analogs;
    expect(n_total - n).toBe(first.rows.filter((r) => r.stage === "holdout" && r.forecasts.ts_analogs!.abstain_reason).length);
  });

  it("прогноз через стенд равен прямому расчёту ядра по снимку базы на ту же дату", async () => {
    // Берём и точки вокруг отзыва: там расхождение версий проявилось бы первым.
    const near = first.rows.filter((r) => r.as_of >= "2026-02-26" && r.as_of <= "2026-03-12");
    const answered = first.rows.filter((r) => !r.forecasts.ts_analogs!.abstain_reason).filter((_, i) => i % 9 === 0);
    expect(near.length).toBeGreaterThan(5);
    expect(answered.length).toBeGreaterThan(2);
    for (const row of [...near, ...answered]) {
      const asOf = new Date(row.as_of);
      const input = toAnalyticsInput(await load(asOf, END), INDEX);
      const f = row.forecasts.ts_analogs!;
      const direct = findAnalogs({ ...input, episodes: { from: new Date(0), outcomesKnownBy: new Date(f.meta!.outcomes_known_by as string) } }, small);
      if (direct.status === "refused") expect(f.abstain_reason).toBe(direct.reasons.map((r) => r.code).join("+"));
      else {
        expect(f.point).toBeCloseTo(Math.log1p(direct.outcomes.median), 12);
        expect((f.meta!.analogs as unknown[]).length).toBe(direct.analogs.length);
      }
      expect(f.meta!.eligible).toBe(direct.coverage.eligible);
    }
  });

  it("обучение моста кончается за неделю до теста, внутри holdout не продлевается", () => {
    const week = 7 * 86_400_000;
    for (const r of first.rows) {
      const known = Date.parse(r.forecasts.ts_analogs!.meta!.outcomes_known_by as string);
      expect(known).toBeLessThanOrEqual(Date.parse(r.fold_cutoff) - week);
      expect(Date.parse(r.label_known_at)).toBeGreaterThanOrEqual(Date.parse(r.as_of) + week);
      for (const a of (r.forecasts.ts_analogs!.meta!.analogs as { as_of: string }[] | undefined) ?? []) {
        expect(Date.parse(a.as_of) + week).toBeLessThanOrEqual(known);
      }
    }
    const holdout = first.rows.filter((r) => r.stage === "holdout");
    expect(new Set(holdout.map((r) => r.forecasts.ts_analogs!.meta!.outcomes_known_by)).size).toBe(1);
  });

  it("исход — ровно между сессиями календаря, по первой публикации", () => {
    const sessions = full.instruments[INDEX]!.calendar.sessions;
    const lastClosed = (t: number) => sessions.findLast((s) => s.closeAt.getTime() <= t)!.date;
    for (const r of first.rows) {
      const t = Date.parse(r.as_of);
      const known = new Date(r.label_known_at);
      const value = (date: string, firstOnly: boolean) => {
        const v = versionsOf(full, INDEX, date).filter((x) => x.availableAt <= known);
        return (firstOnly ? v[0] : v.at(-1))!.value!;
      };
      expect(r.target).toBeCloseTo(Math.log(value(lastClosed(t + 7 * 86_400_000), true) / value(lastClosed(t), false)), 12);
    }
    expect(first.rows.some((r) => r.as_of.startsWith("2026-02-28"))).toBe(true);
  });

  it("версии, моменты и ссылки сохраняются вместе с прогнозом", () => {
    const { params, version } = first.report.models.ts_analogs;
    expect(params).toMatchObject({ dataset_as_of: END.toISOString(), dataset_received_by: END.toISOString() });
    expect(version).toBe(`2+${params.config_sha256.slice(0, 12)}`);
    for (const r of first.rows) {
      const { meta } = r.forecasts.ts_analogs!;
      expect(meta).toMatchObject({ as_of: new Date(r.as_of).toISOString(), received_by: END.toISOString(), config_sha256: params.config_sha256 });
      expect(meta!.anchor_ref).toMatch(new RegExp(`^md:${INDEX}:\\d{4}-\\d{2}-\\d{2}:r\\d+$`));
    }
    const at26 = (day: string) => first.rows.find((r) => r.as_of.startsWith(day))!.forecasts.ts_analogs!.meta!.anchor_ref;
    expect(at26("2026-02-28")).toBe(`md:${INDEX}:${EVENT.date}:r0`);
  });

  it("журнал: повтор — не новое открытие holdout, другая конфигурация ядра — новое", async () => {
    expect(first.report.multiplicity.prior_holdout_openings).toBe(0);
    const { rows, report } = await run("small", small);
    expect(report.multiplicity.prior_holdout_openings).toBe(0);
    expect(rows).toEqual(first.rows);
    const changed = await run("changed", { ...small, analogs: { ...small.analogs, maxDistance: 1.1 } });
    expect(changed.report.multiplicity.prior_holdout_openings).toBe(1);
  }, 240_000);
});
