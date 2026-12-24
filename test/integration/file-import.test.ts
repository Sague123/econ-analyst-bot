import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool } from "../../src/common/db.js";
import { FileArchive, FileImporter, readSnapshot, registerSeries, vintageCsv, type SourceFile } from "../../src/marketdata/index.js";
import { latestKnown, loadDataset } from "../../src/research/pipeline/index.js";
import { acceptTerms, assertSealed, datasetByKey, DATASETS, registerCatalog, syntheticTwin } from "../../src/research/validation/index.js";
import { FakeClock, silentLog } from "../helpers/fakes.js";
import { at, createTestDb } from "../helpers/marketdata.js";
import { bars, candlesCsv, curveCsv, klineFile, sessionDates } from "../helpers/source-files.js";

/** Импорт придуманных файлов в формате источников в настоящий PostgreSQL. */

const twin = (key: string) => syntheticTwin(datasetByKey(key));
const btc = twin("btc");
const spx = twin("spx");
const rate = twin("real10y");
let db: Awaited<ReturnType<typeof createTestDb>>;
let pool: Pool;
let dir: string;
let clock: FakeClock;
let importer: FileImporter;

beforeAll(async () => {
  db = await createTestDb();
  ({ pool } = db);
});
afterAll(async () => {
  await db?.drop();
});
beforeEach(async () => {
  await pool.query("truncate md_series, md_source_terms, md_source_files, md_file_imports, md_candles, md_observations cascade");
  await registerCatalog(pool, DATASETS.map(syntheticTwin));
  dir = await mkdtemp(path.join(tmpdir(), "import-"));
  clock = new FakeClock(at("2026-01-10T00:00:00Z").getTime());
  importer = new FileImporter({ pool, log: silentLog, archive: new FileArchive(dir), termsVersion: "synthetic", clock });
  return () => rm(dir, { recursive: true, force: true });
});

const month = bars(sessionDates("crypto", "2024-01-01", "2024-01-31"), 5, 0.03);
const load = (f: SourceFile) => importer.import(btc.series.id, btc.parse, f, true);
const snapshot = (receivedBy: Date, asOf = receivedBy) => readSnapshot(pool, { seriesIds: [btc.series.id], from: "2024-01-01", asOf, receivedBy, versions: "all", allowSynthetic: true }, clock).then((s) => s.series[0]!);

describe("исправления файла", () => {
  it("повтор — без изменений, правка — новая версия с момента получения, пропавшая строка — отзыв, старый файл ничего не откатывает", async () => {
    const v1 = klineFile("BTCUSDT", "2024-01", month);
    expect(await load(v1)).toMatchObject({ status: "imported", records: 31, inserted: 31, revised: 0, withdrawn: 0, gaps: [] });
    const first = new Date(clock.t);
    const before = await snapshot(first);
    expect(before.points[0]).toMatchObject({ availableBasis: "derived", availableAt: at("2024-01-02T00:10:00Z") });

    clock.advance(86_400_000);
    expect(await load(v1)).toMatchObject({ status: "already_imported" });

    const fixed = month.filter((b) => b.date !== "2024-01-20").map((b) => (b.date === "2024-01-10" ? { ...b, close: b.high } : b));
    const v2 = klineFile("BTCUSDT", "2024-01", fixed);
    expect(await load(v2)).toMatchObject({ status: "imported", records: 30, withdrawn: 1 });
    const second = new Date(clock.t);
    const after = await snapshot(second);
    expect(after.points.filter((p) => p.date === "2024-01-10").map((p) => [p.revision, p.availableBasis, p.availableAt])).toEqual([
      [0, "derived", at("2024-01-11T00:10:00Z")],
      [1, "received", second],
    ]);
    expect(after.withdrawals).toMatchObject([{ date: "2024-01-20", availableAt: second, availableBasis: "received" }]);

    clock.advance(86_400_000);
    expect(await load(v1)).toMatchObject({ status: "already_imported" });
    expect(await snapshot(second)).toEqual(after);
    // Состояние базы до правки воспроизводится точно.
    expect(await snapshot(first)).toEqual(before);
    const { rows } = await pool.query("select source_ref from md_candles where series_id = $1 and period_date = '2024-01-10' order by revision", [btc.series.id]);
    expect(rows.map((r: { source_ref: string }) => r.source_ref)).toEqual([expect.stringMatching(/^file:[0-9a-f]{64}#BTCUSDT-1d-2024-01\.csv:10$/), expect.stringMatching(/^file:[0-9a-f]{64}#BTCUSDT-1d-2024-01\.csv:10$/)]);
  });

  it("дневной файл не отзывает дни месячного, пропуск в файле остаётся пропуском", async () => {
    expect(await load(klineFile("BTCUSDT", "2024-01", month.filter((b) => b.date !== "2024-01-15")))).toMatchObject({ gaps: ["2024-01-15"], withdrawn: 0 });
    expect(await load(klineFile("BTCUSDT", "2024-01-16", month.filter((b) => b.date === "2024-01-16")))).toMatchObject({ inserted: 0, withdrawn: 0 });
    // Пропуск закрыт позже другим файлом: значение известно только с момента получения.
    clock.advance(1000);
    await load(klineFile("BTCUSDT", "2024-01-15", month.filter((b) => b.date === "2024-01-15")));
    const s = await snapshot(new Date(clock.t));
    expect(s.points.find((p) => p.date === "2024-01-15")).toMatchObject({ availableBasis: "received", availableAt: new Date(clock.t) });
  });

  it("исходники и отметки об импорте не меняются", async () => {
    await load(klineFile("BTCUSDT", "2024-01", month));
    await expect(pool.query("update md_source_files set file_name = 'x'")).rejects.toThrow();
    await expect(pool.query("update md_file_imports set records = 0")).rejects.toThrow();
  });
});

describe("отказы импорта", () => {
  it("нет хеша, чужой хеш, выходной день в файле биржи", async () => {
    const f = klineFile("BTCUSDT", "2024-01", month);
    await expect(load({ name: f.name, data: f.data })).rejects.toThrow(/CHECKSUM/);
    await expect(load({ ...f, checksum: `${"0".repeat(64)}  ${f.name}` })).rejects.toThrow(/хеш не совпал/);
    await expect(importer.import(spx.series.id, spx.parse, candlesCsv("SPY.csv", bars(["2024-01-12", "2024-01-15"], 1, 0.01)))).rejects.toThrow(/2024-01-15: по календарю XNYS/);
    expect((await pool.query("select 1 from md_file_imports")).rowCount).toBe(0);
  });

  it("настоящий источник закрыт, пока человек не назвал редакцию условий", async () => {
    const real = datasetByKey("btc");
    await registerCatalog(pool);
    const f = klineFile("BTCUSDT", "2024-01", month);
    await expect(importer.import(real.series.id, real.parse, f, true)).rejects.toMatchObject({ code: "storage_not_allowed" });
    await expect(acceptTerms(pool, real, { version: "да", on: "2026-12-24" })).rejects.toThrow(/binance-vision-1.1/);
    await expect(acceptTerms(pool, datasetByKey("spx"), { version: "tiingo", on: "2026-12-24" })).rejects.toThrow(/terms-url/);
    await acceptTerms(pool, real, { version: "binance-vision-1.1", on: "2026-12-24" });
    // Повторная настройка каталога согласие не сбрасывает.
    await registerCatalog(pool);
    expect(await importer.import(real.series.id, real.parse, f, true)).toMatchObject({ inserted: 31 });
  });
});

describe("набор для проверки", () => {
  it("короткий день биржи, ставка вечером того же дня, до holdout — ни одной поздней версии", async () => {
    const dates = sessionDates("nyse", "2024-06-03", "2024-07-10");
    await importer.import(spx.series.id, spx.parse, candlesCsv("SPY.csv", bars(dates, 2, 0.01)));
    await importer.import(rate.series.id, rate.parse, curveCsv("2024.csv", dates.map((date) => ({ date, value: "2.10" }))));
    const request = { instruments: { [spx.series.id]: { changeMode: "relative" as const, sessionsPerYear: 252 } }, context: [rate.series.id], from: "2024-06-03", receivedBy: new Date(clock.t), allowSynthetic: true };
    const sealed = await loadDataset(pool, { ...request, asOf: at("2024-07-01T00:00:00Z") }, clock);
    assertSealed(sealed, at("2024-07-01T00:00:00Z"));
    expect(sealed.series.map((s) => s.versions.at(-1)!.date)).toEqual(["2024-06-28", "2024-06-28"]);
    const all = await loadDataset(pool, { ...request, asOf: at("2024-07-12T00:00:00Z") }, clock);
    expect(() => assertSealed(all, at("2024-07-01T00:00:00Z"))).toThrow(/holdout/);
    const short = all.series[0]!.versions.find((v) => v.date === "2024-07-03")!;
    expect([short.observationAt, short.availableAt]).toEqual([at("2024-07-03T17:00:00Z"), at("2024-07-03T20:00:00Z")]);
    expect(latestKnown(all.series[1]!, at("2024-07-06T01:00:00Z"))).toMatchObject({ period: "2024-07-05", value: 2.1 });
  });

  it("винтажи: ранняя оценка, пересмотр и отзыв с моментами источника", async () => {
    const id = "SYN.CPI";
    await registerSeries(pool, { ...rate.series, id, sourceSymbol: "cpi", frequency: "monthly", availabilityPolicy: "source", historyFrom: "2003-01-01" });
    const data = Buffer.from("period,available_at,value\n2024-01-01,2024-01-25T13:30:00Z,2.0\n2024-01-01,2024-02-13T13:30:00Z,2.1\n2024-02-01,2024-03-12T12:30:00Z,2.3\n2024-02-01,2024-03-20T12:30:00Z,withdrawn");
    expect(await importer.import(id, vintageCsv, { name: "cpi.csv", data })).toMatchObject({ records: 4, withdrawn: 0 });
    const d = await loadDataset(pool, { instruments: {}, context: [id], from: "2024-01-01", asOf: new Date(clock.t), receivedBy: new Date(clock.t), allowSynthetic: true }, clock);
    const known = (iso: string) => latestKnown(d.series[0]!, at(iso));
    expect(known("2024-01-25T13:29:59Z")).toBeNull();
    expect(known("2024-01-26T00:00:00Z")).toMatchObject({ period: "2024-01-01", value: 2, early: true, basis: "source" });
    expect(known("2024-02-14T00:00:00Z")).toMatchObject({ value: 2.1, early: false, versions: 2 });
    expect(known("2024-03-13T00:00:00Z")).toMatchObject({ period: "2024-02-01", value: 2.3 });
    expect(known("2024-03-21T00:00:00Z")).toMatchObject({ period: "2024-01-01", value: 2.1 });
  });
});
