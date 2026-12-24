import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool } from "../../src/common/db.js";
import { PgHealth } from "../../src/common/health.js";
import { HttpClient } from "../../src/common/http.js";
import { Limiter } from "../../src/common/limiter.js";
import { migrate, readMigrations } from "../../src/common/migrate.js";
import {
  CRYPTO_24X7,
  loadCalendar,
  MarketDataError,
  readSnapshot,
  registerInstrument,
  registerSeries,
  registerSource,
  saveCalendar,
  SeriesLoader,
  StubAdapter,
  type CandleSnapshot,
  type ObservationSnapshot,
  type SeriesDef,
} from "../../src/marketdata/index.js";
import { FakeClock, silentLog, startServer } from "../helpers/fakes.js";
import {
  at,
  candle,
  createTestDb,
  FakeAdapter,
  HttpTestAdapter,
  macroSeries,
  observation,
  SYNTHETIC_SOURCE,
  syntheticSeries,
  TEST_EXCHANGE,
} from "../helpers/marketdata.js";

/** Рыночные ряды на настоящем PostgreSQL. Все данные синтетические: см. test/helpers/marketdata.ts. */

let db: Awaited<ReturnType<typeof createTestDb>>;
let pool: Pool;
let clock: FakeClock;
let seq = 0;

const DAY = 86_400_000;
const loader = (over: { pool?: Pool; maxPages?: number } = {}) => new SeriesLoader({ pool, log: silentLog, clock, ...over });

/** Новый ряд на каждый тест: тесты не видят данных друг друга. */
async function series(over: Partial<SeriesDef> = {}, make = syntheticSeries): Promise<string> {
  const id = `SYN_${++seq}`;
  await registerSeries(pool, make({ ...over, id }));
  return id;
}

async function snap(id: string, asOf: string, over: { receivedBy?: Date; from?: string } = {}) {
  const s = await readSnapshot(
    pool,
    { seriesIds: [id], from: over.from ?? "2026-11-01", asOf: at(asOf), receivedBy: over.receivedBy ?? new Date(clock.now()), allowSynthetic: true },
    clock,
  );
  return s.series[0]!;
}
const candles = async (...args: Parameters<typeof snap>) => (await snap(...args)) as CandleSnapshot;
const values = async (...args: Parameters<typeof snap>) => ((await snap(...args)) as ObservationSnapshot).points.map((p) => [p.date, p.value]);
const closes = (s: CandleSnapshot) => s.points.map((p) => [p.date, p.close]);
const errors = async (id: string) =>
  (await pool.query("select stage, code, record_key, occurrences, retry_at from md_ingest_errors where series_id = $1 order by id", [id])).rows;
const count = async (id: string) => (await pool.query("select count(*)::int as n from md_candles where series_id = $1", [id])).rows[0].n as number;

beforeAll(async () => {
  db = await createTestDb();
  pool = db.pool;
  await registerSource(pool, SYNTHETIC_SOURCE);
  await saveCalendar(pool, CRYPTO_24X7);
  await saveCalendar(pool, TEST_EXCHANGE);
  const base = { assetClass: "crypto", kind: "spot", underlying: "SYNTHETIC", quote: "USD" } as const;
  await registerInstrument(pool, { ...base, id: "SYNTHETIC.COIN", name: "Синтетическая монета", calendarId: CRYPTO_24X7.id });
  await registerInstrument(pool, { ...base, id: "SYNTHETIC.STOCK", name: "Синтетическая акция", assetClass: "equity", kind: "stock", calendarId: TEST_EXCHANGE.id });
});
afterAll(() => db?.drop());
beforeEach(() => {
  clock = new FakeClock(Date.parse("2026-11-20T06:00:00Z")); // пятница
});

const FIVE = [16, 17, 18, 19].map((d) => candle(`2026-11-${d}`, 100 + d));

describe("миграции", () => {
  it("ставятся поверх 001–005 с данными и не меняют старые таблицы", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "migrations-"));
    const old = (await readdir("db/migrations")).filter((n) => n < "006");
    let base: Awaited<ReturnType<typeof createTestDb>> | undefined;
    try {
      for (const n of old) await cp(path.join("db/migrations", n), path.join(dir, n));
      base = await createTestDb(dir);
      const p = base.pool;
      await p.query("insert into sources (id, name) values ('bls', 'BLS')");
      await p.query("insert into facts (fact_key, metric, kind, unit, value, source_id, published_at) values ('K', 'm', 'level', '%', 1, 'bls', now())");
      await p.query("insert into jobs (kind, dedupe_key) values ('k', 'd')");
      await p.query(`insert into ingest_cursors (source_id, cursor) values ('bls', '{"a":1}')`);
      const shape = async () => ({
        columns: (
          await p.query(`select table_name, column_name, data_type, is_nullable, column_default from information_schema.columns
                          where table_schema = 'public' and table_name not like 'md\\_%' order by 1, ordinal_position`)
        ).rows,
        constraints: (
          await p.query(`select conrelid::regclass::text as t, conname, pg_get_constraintdef(oid) as def from pg_constraint
                          where connamespace = 'public'::regnamespace and conrelid <> 0 and conrelid::regclass::text not like 'md\\_%' order by 1, 2`)
        ).rows,
        data: (await p.query("select (select json_agg(f) from facts f) f, (select json_agg(j) from jobs j) j, (select json_agg(c) from ingest_cursors c) c")).rows,
      });
      const before = await shape();
      const { applied } = await migrate(p, await readMigrations("db/migrations"), { info: () => {} });
      expect(applied).toEqual(["006_market_reference.sql", "007_market_data.sql", "008_source_files.sql"]);
      expect(await shape()).toEqual(before);
    } finally {
      await base?.drop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("загрузка и дубли", () => {
  it("первая загрузка берёт закрытые сессии, повторная ничего не добавляет", async () => {
    const id = await series();
    const adapter = new FakeAdapter(FIVE);
    expect(await loader().run(id, adapter)).toMatchObject({ status: "loaded", inserted: 4, duplicates: 0, rejected: 0, gaps: [] });
    expect(adapter.requests[0]).toMatchObject({ from: "2026-11-16", to: "2026-11-19", pageToken: null });

    clock.advance(1000);
    adapter.records = FIVE.map((c) => ({ ...c, close: `${(c as { close: string }).close}.00` })); // то же число, другая запись
    expect(await loader().run(id, adapter)).toMatchObject({ status: "loaded", inserted: 0, revised: 0, duplicates: 4 });
    expect(await count(id)).toBe(4);
  });

  it("дубль внутри одной страницы сохраняется один раз", async () => {
    const id = await series();
    expect(await loader().run(id, new FakeAdapter([...FIVE, FIVE[0]!]))).toMatchObject({ inserted: 4, duplicates: 1 });
  });

  it("три времени, источник и качество доходят до снимка", async () => {
    const id = await series({ publicationLagMs: 3_600_000 });
    await loader().run(id, new FakeAdapter([candle("2026-11-16", "1.10", { quality: "verified", sourceRef: "файл-1" }), ...FIVE.slice(1)]));
    const s = await candles(id, "2026-11-20T00:00:00Z");
    expect(s.series).toMatchObject({ sourceId: "synthetic_test", synthetic: true });
    expect(s.points[0]).toEqual({
      ref: `md:${id}:2026-11-16:r0`,
      date: "2026-11-16",
      observationAt: at("2026-11-16T00:00:00Z"),
      periodEnd: at("2026-11-17T00:00:00Z"),
      availableAt: at("2026-11-17T01:00:00Z"),
      availableBasis: "derived",
      receivedAt: at("2026-11-20T06:00:00Z"),
      revision: 0,
      quality: "verified",
      open: "1.1",
      high: "1.1",
      low: "1.1",
      close: "1.1",
      volume: "10",
    });
  });
});

describe("пересмотры", () => {
  it("новая версия видна только с момента получения, прежняя остаётся", async () => {
    const id = await series();
    const adapter = new FakeAdapter([...FIVE]);
    await loader().run(id, adapter);
    clock.advance(DAY);
    adapter.records = [...FIVE.slice(0, 3), candle("2026-11-19", "777"), candle("2026-11-20", "120")];
    expect(await loader().run(id, adapter)).toMatchObject({ inserted: 1, revised: 1, duplicates: 3 });

    expect(closes(await candles(id, "2026-11-20T12:00:00Z")).at(-1)).toEqual(["2026-11-19", "119"]);
    const now = await candles(id, "2026-11-21T06:00:00Z");
    expect(now.points.find((p) => p.date === "2026-11-19")).toMatchObject({ close: "777", revision: 1, availableBasis: "received" });
  });

  it("винтажи макроряда: на каждую дату — тогдашнее значение, даже если пришли задом наперёд", async () => {
    const id = await series({ frequency: "monthly", historyFrom: "2026-08-01", publicationLagMs: 45 * DAY, availabilityPolicy: "source" }, macroSeries);
    const adapter = new FakeAdapter([
      observation("2026-08-01", "3.3", at("2026-10-14T12:30:00Z")),
      observation("2026-08-01", "3.1", at("2026-09-14T12:30:00Z")),
      observation("2026-09-01", "3.0", at("2026-10-14T12:30:00Z")),
    ]);
    expect(await loader().run(id, adapter)).toMatchObject({ inserted: 2, revised: 1, rejected: 0 });
    const from = "2026-08-01";
    expect(await values(id, "2026-09-14T12:29:59Z", { from })).toEqual([]);
    expect(await values(id, "2026-09-14T12:30:00Z", { from })).toEqual([["2026-08-01", "3.1"]]);
    expect(await values(id, "2026-10-14T12:30:00Z", { from })).toEqual([
      ["2026-08-01", "3.3"],
      ["2026-09-01", "3"],
    ]);
    expect(await loader().run(id, adapter)).toMatchObject({ inserted: 0, revised: 0, duplicates: 3 });
  });

  it("сохранённую версию нельзя переписать", async () => {
    const id = await series();
    await loader().run(id, new FakeAdapter(FIVE));
    await expect(pool.query("update md_candles set close = 1 where series_id = $1", [id])).rejects.toThrow(/версии неизменяемы/);
  });

  it("часы ушли назад — запись останавливается, а не путает порядок версий", async () => {
    const id = await series();
    await loader().run(id, new FakeAdapter(FIVE));
    clock.t -= 3_600_000;
    expect(await loader().run(id, new FakeAdapter(FIVE))).toMatchObject({ status: "failed", error: { code: "clock_backwards" } });
  });
});

describe("пропуски и позднее поступление", () => {
  it("пропуск явный: в снимке, в md_gaps и в итоге загрузки; свеча не выдумывается", async () => {
    const id = await series();
    expect(await loader().run(id, new FakeAdapter(FIVE.filter((c) => c.date !== "2026-11-18")))).toMatchObject({ inserted: 3, gaps: ["2026-11-18"] });
    const s = await candles(id, "2026-11-20T06:00:00Z", { from: "2026-11-16" });
    expect(s.points.map((p) => p.date)).toEqual(["2026-11-16", "2026-11-17", "2026-11-19"]);
    expect(s).toMatchObject({ status: "partial", missing: [{ date: "2026-11-18", reason: "absent" }], lastExpected: "2026-11-19", lastAvailable: "2026-11-19" });
  });

  it("опоздавшая свеча закрывает пропуск, но в прошлое не попадает", async () => {
    const id = await series();
    const adapter = new FakeAdapter(FIVE.slice(0, 3)); // 19-го ещё нет, хотя срок прошёл
    expect((await loader().run(id, adapter)).gaps).toEqual(["2026-11-19"]);
    clock.advance(DAY);
    adapter.records = [...FIVE, candle("2026-11-20", "120")];
    expect(await loader().run(id, adapter)).toMatchObject({ inserted: 2, gaps: [] });

    const past = await candles(id, "2026-11-20T12:00:00Z", { from: "2026-11-16" });
    expect(past.missing).toEqual([{ date: "2026-11-19", reason: "absent" }]);
    const now = await candles(id, "2026-11-21T06:00:00Z", { from: "2026-11-16" });
    expect(now.status).toBe("complete");
    expect(now.points.map((p) => p.availableBasis)).toEqual(["derived", "derived", "derived", "received", "derived"]);
    const gap = await pool.query("select detected_at, resolved_at from md_gaps where series_id = $1", [id]);
    expect(gap.rows).toEqual([{ detected_at: at("2026-11-20T06:00:00Z"), resolved_at: at("2026-11-21T06:00:00Z") }]);
  });

  it("опоздание за пределами перечитывания закрывает reload и не двигает водяной знак", async () => {
    const id = await series({ recheckPeriods: 1 });
    const adapter = new FakeAdapter(FIVE.filter((c) => c.date !== "2026-11-16"));
    await loader().run(id, adapter);
    clock.advance(1000);
    adapter.records = [...FIVE];
    await loader().run(id, adapter);
    expect(await count(id)).toBe(3);
    expect(await loader().reload(id, adapter, { from: "2026-11-16", to: "2026-11-17" })).toMatchObject({ status: "loaded", inserted: 1, duplicates: 1, gaps: [] });
    const { rows } = await pool.query("select loaded_through::text as d, window_from from md_watermarks where series_id = $1", [id]);
    expect(rows).toEqual([{ d: "2026-11-19", window_from: null }]);
  });

  it("срок публикации не прошёл — это ожидание, а не пропуск, и период запросят снова", async () => {
    const id = await series({ publicationLagMs: 12 * 3_600_000, recheckPeriods: 0 });
    const adapter = new FakeAdapter(FIVE.slice(0, 3));
    expect((await loader().run(id, adapter)).gaps).toEqual([]);
    expect(await candles(id, "2026-11-20T06:00:00Z", { from: "2026-11-16" })).toMatchObject({ status: "complete", missing: [], pending: ["2026-11-19"] });
    clock.advance(DAY / 4);
    adapter.records = [...FIVE];
    expect(await loader().run(id, adapter)).toMatchObject({ inserted: 1 });
    expect(adapter.requests.at(-1)).toMatchObject({ from: "2026-11-19", to: "2026-11-19" });
  });

  it("явно пустое значение источника видно как source_missing; позднее значение — пересмотр", async () => {
    const id = await series({ calendarId: TEST_EXCHANGE.id, availabilityPolicy: "derived", historyFrom: "2026-11-18" }, macroSeries);
    const adapter = new FakeAdapter([observation("2026-11-18", "4.1"), observation("2026-11-19", null)]);
    await loader().run(id, adapter);
    expect(await snap(id, "2026-11-20T06:00:00Z", { from: "2026-11-18" })).toMatchObject({ status: "partial", missing: [{ date: "2026-11-19", reason: "source_missing" }] });
    clock.advance(3_600_000);
    adapter.records = [observation("2026-11-18", "4.1"), observation("2026-11-19", "4.2")];
    expect(await loader().run(id, adapter)).toMatchObject({ revised: 1 });
    expect(await values(id, "2026-11-20T06:30:00Z", { from: "2026-11-18" })).toEqual([["2026-11-18", "4.1"]]);
    expect(await values(id, "2026-11-20T07:00:00Z", { from: "2026-11-18" })).toHaveLength(2);
  });
});

describe("разные календари", () => {
  it("за одни и те же даты у криптовалюты есть выходные, у биржи нет — и оба ряда полные", async () => {
    clock.t = Date.parse("2026-11-30T23:00:00Z");
    const crypto = await series({ historyFrom: "2026-11-25" });
    const stock = await series({ historyFrom: "2026-11-25", calendarId: TEST_EXCHANGE.id, instrumentId: "SYNTHETIC.STOCK" });
    const all = [25, 26, 27, 28, 29, 30].map((d) => candle(`2026-11-${d}`, d));
    await loader().run(crypto, new FakeAdapter(all.slice(0, 5)));
    // Источник прислал и праздник, и выходные: такие «свечи» в ряд не попадают.
    expect(await loader().run(stock, new FakeAdapter(all))).toMatchObject({ inserted: 3, rejected: 3, gaps: [] });

    const s = await readSnapshot(pool, { seriesIds: [stock, crypto], from: "2026-11-25", asOf: at("2026-11-30T23:00:00Z"), receivedBy: at("2026-11-30T23:00:00Z"), allowSynthetic: true }, clock);
    expect(s.complete).toBe(true);
    expect(s.series.map((x) => x.points.map((p) => p.date.slice(8)))).toEqual([
      ["25", "27", "30"],
      ["25", "26", "27", "28", "29"],
    ]);
    expect(await errors(stock)).toMatchObject([26, 28, 29].map((d) => ({ stage: "validate", code: "no_period", record_key: `2026-11-${d}` })));
  });

  it("свеча биржи появляется в снимке ровно с закрытия, в короткий день — раньше", async () => {
    clock.t = Date.parse("2026-11-28T00:00:00Z");
    const id = await series({ historyFrom: "2026-11-25", calendarId: TEST_EXCHANGE.id, instrumentId: "SYNTHETIC.STOCK" });
    await loader().run(id, new FakeAdapter([candle("2026-11-25", 1), candle("2026-11-27", 2)]));
    const last = async (t: string) => (await candles(id, t)).lastAvailable;
    expect(await last("2026-11-25T20:59:59Z")).toBeNull();
    expect(await last("2026-11-25T21:00:00Z")).toBe("2026-11-25");
    expect(await last("2026-11-27T17:59:59Z")).toBe("2026-11-25");
    expect(await last("2026-11-27T18:00:00Z")).toBe("2026-11-27");
  });

  it("календарь переживает запись и чтение; конец покрытия останавливает загрузку", async () => {
    const stored = await loadCalendar(pool, TEST_EXCHANGE.id);
    expect(stored.session("2026-11-27")!.endAt).toEqual(at("2026-11-27T18:00:00Z"));
    expect(stored.session("2026-11-26")).toBeNull();
    clock.t = Date.parse("2027-01-05T00:00:00Z");
    const id = await series({ historyFrom: "2026-12-28", calendarId: TEST_EXCHANGE.id, instrumentId: "SYNTHETIC.STOCK" });
    expect(await loader().run(id, new FakeAdapter([]))).toMatchObject({ status: "failed", error: { code: "calendar_coverage" } });
    expect(await errors(id)).toMatchObject([{ stage: "config", code: "calendar_coverage" }]);
  });
});

describe("восстановление", () => {
  const TEN = Array.from({ length: 10 }, (_, i) => candle(new Date(Date.UTC(2026, 10, 10 + i)).toISOString().slice(0, 10), 100 + i));

  it("обрыв посреди истории: новый процесс продолжает с сохранённой страницы", async () => {
    const id = await series({ historyFrom: "2026-11-10" });
    const first = new FakeAdapter(TEN, 3);
    first.before = (n) => {
      if (n === 3) throw new Error("связь оборвалась");
    };
    expect(await loader().run(id, first)).toMatchObject({ status: "failed", pages: 2, inserted: 6, error: { code: "adapter_error" } });
    const mid = await pool.query("select loaded_through, window_from::text as f, window_to::text as t, page_token, pages_done from md_watermarks where series_id = $1", [id]);
    expect(mid.rows).toEqual([{ loaded_through: null, f: "2026-11-10", t: "2026-11-19", page_token: "2026-11-16", pages_done: 2 }]);

    const pool2 = db.connect(); // «перезапуск»: новые соединения, новый загрузчик и адаптер
    const second = new FakeAdapter(TEN, 3);
    expect(await loader({ pool: pool2 }).run(id, second)).toMatchObject({ status: "loaded", inserted: 4, gaps: [] });
    expect(second.requests[0]).toMatchObject({ from: "2026-11-10", to: "2026-11-19", pageToken: "2026-11-16" });
    expect(await count(id)).toBe(10);
  });

  it("сбой базы внутри страницы откатывает и данные, и водяной знак", async () => {
    const id = await series({ historyFrom: "2026-11-10" });
    await pool.query(`create function test_fail() returns trigger language plpgsql as $$ begin raise exception 'диск полон'; end $$`);
    await pool.query("create trigger test_fail before update on md_watermarks for each row when (new.pages_done = 2) execute function test_fail()");
    try {
      await expect(loader().run(id, new FakeAdapter(TEN, 3))).rejects.toThrow("диск полон");
    } finally {
      await pool.query("drop trigger test_fail on md_watermarks; drop function test_fail()");
    }
    expect(await count(id)).toBe(3);
    expect(await loader().run(id, new FakeAdapter(TEN, 3))).toMatchObject({ status: "loaded", inserted: 7 });
  });

  it("убитое соединение не роняет процесс и не запирает ряд", async () => {
    const id = await series({ historyFrom: "2026-11-10" });
    const adapter = new FakeAdapter(TEN, 3);
    adapter.before = async (n) => {
      if (n === 2) await pool.query("select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and pid <> pg_backend_pid()");
    };
    await expect(loader().run(id, adapter)).rejects.toThrow();
    adapter.before = () => {};
    expect(await loader().run(id, adapter)).toMatchObject({ status: "loaded", inserted: 7 });
  });

  it("после простоя дозагружаются все пропущенные дни одним вызовом", async () => {
    const id = await series();
    const adapter = new FakeAdapter([...FIVE]);
    await loader().run(id, adapter);
    clock.advance(10 * DAY);
    adapter.records.push(...Array.from({ length: 10 }, (_, i) => candle(`2026-11-${20 + i}`, i)));
    expect(await loader().run(id, adapter)).toMatchObject({ inserted: 10, gaps: [] });
    expect((await candles(id, "2026-11-30T06:00:00Z", { from: "2026-11-16" })).status).toBe("complete");
  });

  it("устаревший токен страницы: окно проходится с начала без дублей", async () => {
    const id = await series({ historyFrom: "2026-11-10" });
    await loader({ maxPages: 2 }).run(id, new FakeAdapter(TEN, 3));
    const adapter = new FakeAdapter(TEN, 3);
    adapter.before = (n) => {
      if (n === 1) throw new MarketDataError("page_token_expired", "токен устарел");
    };
    expect(await loader().run(id, adapter)).toMatchObject({ status: "loaded", inserted: 4 });
    expect(adapter.requests.slice(0, 2).map((r) => r.pageToken)).toEqual(["2026-11-16", null]);
    expect(await count(id)).toBe(10);
  });

  it("maxPages останавливает с сохранением места; зацикленная пагинация — ошибка", async () => {
    const id = await series({ historyFrom: "2026-11-10" });
    expect(await loader({ maxPages: 1 }).run(id, new FakeAdapter(TEN, 3))).toMatchObject({ status: "paused", pages: 1, inserted: 3 });
    const loop = { sourceId: SYNTHETIC_SOURCE.id, fetchPage: async () => ({ records: [], nextPageToken: "2026-11-13" }) };
    expect(await loader().run(id, loop)).toMatchObject({ status: "failed", error: { code: "pagination_loop" } });
  });

  it("второй загрузчик того же ряда не мешает первому", async () => {
    const id = await series();
    const adapter = new FakeAdapter(FIVE);
    let inner: unknown;
    adapter.before = async (n) => {
      if (n === 1) inner = await loader().run(id, new FakeAdapter(FIVE));
    };
    expect(await loader().run(id, adapter)).toMatchObject({ status: "loaded", inserted: 4 });
    expect(inner).toMatchObject({ status: "busy", pages: 0 });
  });
});

describe("пагинация и лимиты через HttpClient", () => {
  const ROWS = Array.from({ length: 9 }, (_, i) => [`2026-11-${11 + i}`, "1", "2", "1", "2", "5"]);

  async function setup(requestLimit: { limit: number; intervalMs: number }, fail: (n: number) => { status: number; headers?: Record<string, string> } | null = () => null) {
    const server = await startServer((req, res, n) => {
      const f = fail(n);
      if (f) return void res.writeHead(f.status, f.headers).end();
      const from = new URL(req.url!, "http://x").searchParams.get("from")!;
      const rest = ROWS.filter((r) => r[0]! >= from);
      res.writeHead(200).end(JSON.stringify({ rows: rest.slice(0, 3), next: rest[3]?.[0] ?? null }));
    });
    const limiter = new Limiter(SYNTHETIC_SOURCE.id, { requests: [requestLimit] }, { clock });
    const http = new HttpClient({ sourceId: SYNTHETIC_SOURCE.id, limiter, health: new PgHealth(pool), log: silentLog, userAgent: "test", clock });
    return { server, adapter: new HttpTestAdapter(http, server.url) };
  }

  it("страницы идут не чаще лимита, итог попадает в source_health", async () => {
    const { server, adapter } = await setup({ limit: 1, intervalMs: 2000 });
    try {
      const id = await series({ historyFrom: "2026-11-11" });
      expect(await loader().run(id, adapter)).toMatchObject({ status: "loaded", pages: 3, inserted: 9 });
      expect(server.requests).toHaveLength(3);
      expect(clock.sleeps).toEqual([2000, 2000]);
      const { rows } = await pool.query("select last_ok_at from source_health where source_id = $1", [SYNTHETIC_SOURCE.id]);
      expect(rows[0].last_ok_at.getTime()).toBe(clock.t);
    } finally {
      await server.close();
    }
  });

  it("исчерпанная квота: deferred с retryAt, продолжение — со следующей страницы", async () => {
    const { server, adapter } = await setup({ limit: 2, intervalMs: DAY / 2 });
    try {
      const id = await series({ historyFrom: "2026-11-11" });
      const retryAt = new Date(clock.t + DAY / 2);
      expect(await loader().run(id, adapter)).toMatchObject({ status: "deferred", pages: 2, inserted: 6, gaps: [], error: { code: "quota", retryAt } });
      expect(server.requests).toHaveLength(2);
      expect(await errors(id)).toMatchObject([{ stage: "fetch", code: "quota", retry_at: retryAt }]);
      clock.t = retryAt.getTime();
      expect(await loader().run(id, adapter)).toMatchObject({ status: "loaded", inserted: 3 });
      expect(new URL(server.requests[2]!.url, "http://x").searchParams.get("from")).toBe("2026-11-17");
    } finally {
      await server.close();
    }
  });

  it("Retry-After источника: загрузка откладывается, повторный вызов до срока в сеть не идёт", async () => {
    const { server, adapter } = await setup({ limit: 100, intervalMs: 1000 }, (n) => (n === 2 ? { status: 429, headers: { "retry-after": "3600" } } : null));
    try {
      const id = await series({ historyFrom: "2026-11-11" });
      expect(await loader().run(id, adapter)).toMatchObject({ status: "deferred", pages: 1, error: { code: "rate_limited", retryAt: new Date(clock.t + 3_600_000) } });
      expect(await loader().run(id, adapter)).toMatchObject({ status: "deferred", pages: 0 });
      expect(server.requests).toHaveLength(2);
      clock.advance(3_600_000);
      expect(await loader().run(id, adapter)).toMatchObject({ status: "loaded", inserted: 6 });
    } finally {
      await server.close();
    }
  });
});

describe("отсутствие look-ahead", () => {
  it("случайные ряды: снимок совпадает с тем, что было известно, и не меняется от будущих данных", async () => {
    let state = 20261223; // воспроизводимая последовательность
    const rnd = () => ((state = (state * 1103515245 + 12345) % 2147483648) / 2147483648);
    const id = await series({ historyFrom: "2026-11-01", recheckPeriods: 1000 });
    const start = Date.parse("2026-11-02T03:00:00Z");
    const adapter = new FakeAdapter([], 4);
    const known: Array<{ t: Date; view: Array<[string, string]> }> = [];
    const world = new Map<string, string>();
    let mutations = 0;

    for (let day = 0; day < 25; day++) {
      clock.t = start + day * DAY;
      const today = new Date(clock.t - DAY).toISOString().slice(0, 10);
      if (rnd() > 0.25) world.set(today, String(Math.floor(rnd() * 1000)));
      for (const d of [...world.keys()]) {
        if (rnd() >= 0.08) continue;
        world.set(d, String(Math.floor(rnd() * 1000) + 1000)); // пересмотр
        mutations++;
      }
      for (let k = 1; k < 6; k++) {
        const late = new Date(clock.t - k * DAY).toISOString().slice(0, 10);
        if (late < "2026-11-01" || world.has(late) || rnd() >= 0.2) continue;
        world.set(late, String(Math.floor(rnd() * 1000))); // опоздание
        mutations++;
      }
      adapter.records = [...world].sort(([a], [b]) => (a < b ? -1 : 1)).map(([d, v]) => candle(d, v));
      expect((await loader().run(id, adapter)).status).toBe("loaded");
      known.push({ t: new Date(clock.t), view: [...world].sort(([a], [b]) => (a < b ? -1 : 1)) });
    }
    expect(mutations).toBeGreaterThan(10);

    // Спустя месяц: ретроспектива по итоговой базе на каждый прошлый момент видит ровно тогдашний мир.
    const receivedBy = new Date(clock.t);
    for (const { t, view } of known) {
      const live = await candles(id, t.toISOString(), { receivedBy: t });
      const backtest = await candles(id, t.toISOString(), { receivedBy });
      expect(closes(live)).toEqual(view);
      expect(closes(backtest)).toEqual(view);
      for (const p of backtest.points) {
        expect(p.availableAt.getTime()).toBeLessThanOrEqual(t.getTime());
        expect(p.periodEnd.getTime()).toBeLessThanOrEqual(t.getTime());
      }
    }
  });

  it("история, загруженная задним числом: для ретроспективы видна, для «что знали мы» — нет", async () => {
    const id = await series();
    await loader().run(id, new FakeAdapter(FIVE));
    const t = "2026-11-18T12:00:00Z";
    expect(closes(await candles(id, t))).toHaveLength(2);
    expect(closes(await candles(id, t, { receivedBy: at(t) }))).toEqual([]);
  });

  it("зафиксированный receivedBy даёт тот же снимок после новых загрузок", async () => {
    const id = await series({ frequency: "monthly", historyFrom: "2026-08-01", availabilityPolicy: "source" }, macroSeries);
    const adapter = new FakeAdapter([observation("2026-08-01", "2", at("2026-10-14T00:00:00Z"))]);
    await loader().run(id, adapter);
    const receivedBy = new Date(clock.t);
    const read = () => snap(id, "2026-10-20T00:00:00Z", { receivedBy, from: "2026-08-01" });
    const before = await read();
    clock.advance(DAY);
    // Более ранний винтаж пришёл позже и меняет представление о прошлом — но не зафиксированный снимок.
    adapter.records.unshift(observation("2026-08-01", "1", at("2026-09-14T00:00:00Z")), observation("2026-09-01", "5", at("2026-10-15T00:00:00Z")));
    expect(await loader().run(id, adapter)).toMatchObject({ inserted: 1, revised: 1 });
    expect(await read()).toEqual(before);
    expect(await values(id, "2026-10-20T00:00:00Z", { from: "2026-08-01" })).toHaveLength(2);
  });

  it("versions: all — вся цепочка версий, известная к asOf, и ни одной более поздней", async () => {
    const id = await series({ frequency: "monthly", historyFrom: "2026-08-01", availabilityPolicy: "source" }, macroSeries);
    await loader().run(
      id,
      new FakeAdapter([
        observation("2026-08-01", "3", at("2026-11-14T00:00:00Z")),
        observation("2026-08-01", "2", at("2026-10-14T00:00:00Z")),
        observation("2026-08-01", "1", at("2026-09-14T00:00:00Z")),
        observation("2026-09-01", "9", at("2026-10-14T00:00:00Z")),
      ]),
    );
    const read = async (asOf: string, versions: "effective" | "all") => {
      const s = await readSnapshot(pool, { seriesIds: [id], from: "2026-08-01", asOf: at(asOf), receivedBy: new Date(clock.t), versions, allowSynthetic: true }, clock);
      return (s.series[0] as ObservationSnapshot).points.map((p) => p.value);
    };
    expect(await read("2026-10-20T00:00:00Z", "all")).toEqual(["1", "2", "9"]);
    expect(await read("2026-10-20T00:00:00Z", "effective")).toEqual(["2", "9"]);
    expect(await read("2026-11-15T00:00:00Z", "all")).toEqual(["1", "2", "3", "9"]);
  });

  it("база сама не принимает свечу, известную до закрытия или раньше получения", async () => {
    const id = await series();
    const insert = (available: string, received: string) =>
      pool.query(
        `insert into md_candles (series_id, period_date, revision, observation_at, period_end, available_at, available_basis, received_at, quality, open, high, low, close)
         values ($1, '2026-11-16', 0, '2026-11-16Z', '2026-11-17Z', $2, 'source', $3, 'verified', 1, 1, 1, 1)`,
        [id, available, received],
      );
    await expect(insert("2026-11-16T12:00:00Z", "2026-11-18Z")).rejects.toThrow(/md_candles_available_check/);
    await expect(insert("2026-11-19Z", "2026-11-18Z")).rejects.toThrow(/md_candles_available_check/);
  });

  it("снимок ждёт незаконченную запись страницы", async () => {
    const id = await series();
    const writer = await pool.connect();
    try {
      await writer.query("begin");
      await writer.query("select pg_advisory_xact_lock(7331002, hashtext($1))", [id]);
      let done = false;
      const reading = candles(id, "2026-11-20T06:00:00Z").then((s) => ((done = true), s));
      await new Promise((r) => setTimeout(r, 150));
      expect(done).toBe(false);
      await writer.query(
        `insert into md_candles (series_id, period_date, revision, observation_at, period_end, available_at, available_basis, received_at, quality, open, high, low, close)
         values ($1, '2026-11-16', 0, '2026-11-16Z', '2026-11-17Z', '2026-11-17Z', 'derived', '2026-11-20T05:59:59Z', 'verified', 1, 1, 1, 1)`,
        [id],
      );
      await writer.query("commit");
      expect((await reading).points).toHaveLength(1);
    } finally {
      writer.release();
    }
  });
});

describe("условия источников и границы", () => {
  it("без разрешения на хранение загрузка не начинается: ни запроса, ни строки", async () => {
    const adapter = new FakeAdapter(FIVE);
    for (const storage of ["unverified", "forbidden"] as const) {
      const id = await series({ storage });
      expect(await loader().run(id, adapter)).toMatchObject({ status: "failed", error: { code: "storage_not_allowed" } });
      expect(await count(id)).toBe(0);
    }
    expect(adapter.requests).toEqual([]);
  });

  it("разрешение без ссылки на условия не принимают ни код, ни база", async () => {
    const def = { ...SYNTHETIC_SOURCE, id: "someone", synthetic: false };
    await expect(registerSource(pool, def)).rejects.toThrow(/без ссылки на условия/);
    await pool.query("insert into sources (id, name) values ('someone', 'x')");
    await expect(pool.query("insert into md_source_terms (source_id, storage) values ('someone', 'allowed')")).rejects.toThrow(/evidence_check/);
    await expect(registerSource(pool, { ...def, id: "synthetic_x" })).rejects.toThrow(/synthetic_/);
  });

  it("заглушка отвечает ошибкой и не превращает историю в пропуски", async () => {
    const id = await series();
    expect(await loader().run(id, new StubAdapter(SYNTHETIC_SOURCE.id))).toMatchObject({ status: "failed", gaps: [], error: { code: "adapter_not_connected" } });
    expect((await pool.query("select 1 from md_gaps where series_id = $1", [id])).rowCount).toBe(0);
  });

  it("синтетика не попадает в рабочий снимок", async () => {
    const id = await series();
    const t = new Date(clock.t);
    await expect(readSnapshot(pool, { seriesIds: [id], from: "2026-11-16", asOf: t, receivedBy: t }, clock)).rejects.toThrow(/синтетический ряд/);
  });

  it("снимок на будущее не строится", async () => {
    const id = await series();
    await expect(snap(id, "2026-11-20T06:00:00Z", { receivedBy: new Date(clock.t + 1) })).rejects.toThrow(/в будущем/);
    await expect(snap(id, "2026-11-20T07:00:00Z")).rejects.toThrow(/asOf позже receivedBy/);
  });

  it("повтор отклонённой записи считается, а не плодит строки", async () => {
    const id = await series();
    const adapter = new FakeAdapter([...FIVE.slice(0, 3), candle("2026-11-19", "100", { high: "1" })]);
    expect(await loader().run(id, adapter)).toMatchObject({ inserted: 3, rejected: 1, gaps: ["2026-11-19"] });
    await loader().run(id, adapter);
    expect(await errors(id)).toMatchObject([{ code: "invalid_ohlc", record_key: "2026-11-19", occurrences: 2 }]);
  });

  it("единицу и источник существующего ряда поменять нельзя", async () => {
    const id = await series();
    await registerSeries(pool, syntheticSeries({ id, name: "Новое имя", historyFrom: "2026-11-01" }));
    await expect(registerSeries(pool, syntheticSeries({ id, unit: "EUR" }))).rejects.toThrow(/заведите новый id/);
  });
});
