import { randomBytes } from "node:crypto";
import path from "node:path";
import pg from "pg";
import { createPool, type Pool } from "../../src/common/db.js";
import { HttpClient } from "../../src/common/http.js";
import { migrate, readMigrations } from "../../src/common/migrate.js";
import {
  MarketDataError,
  type CalendarDef,
  type MarketDataAdapter,
  type MarketSourceDef,
  type Page,
  type PageRequest,
  type RawCandle,
  type RawObservation,
  type RawRecord,
  type SeriesDef,
} from "../../src/marketdata/index.js";

/**
 * СИНТЕТИЧЕСКИЕ ДАННЫЕ. Цены и значения здесь придуманы и к рынку отношения не имеют.
 * Источник назван synthetic_*, и рабочий снимок такие ряды не отдаёт.
 */

export const SYNTHETIC_SOURCE: MarketSourceDef = {
  id: "synthetic_test",
  name: "Синтетический источник для тестов",
  termsNote: "придуманные данные, только для тестов",
  staleAfterMs: 86_400_000,
  storage: "allowed",
  redistribution: "forbidden",
  commercialUse: "forbidden",
  synthetic: true,
};

/** Биржа по образцу американской: 9:30–16:00 по Нью-Йорку, один праздник и один короткий день. Не справочник NYSE. */
export const TEST_EXCHANGE: CalendarDef = {
  id: "TEST_EXCHANGE",
  name: "Тестовая биржа",
  tz: "America/New_York",
  coveredFrom: "2026-01-01",
  coveredTo: "2026-12-31",
  rules: [{ isoWeekdays: [1, 2, 3, 4, 5], validFrom: "2026-01-01", open: "09:30", close: "16:00" }],
  exceptions: [
    { date: "2026-11-26", hours: null, reason: "тестовый праздник" },
    { date: "2026-11-27", hours: { open: "09:30", close: "13:00" }, reason: "тестовый короткий день" },
  ],
};

export const at = (iso: string) => new Date(iso);

export function syntheticSeries(over: Partial<SeriesDef> & Pick<SeriesDef, "id">): SeriesDef {
  return {
    kind: "candle",
    sourceId: SYNTHETIC_SOURCE.id,
    sourceSymbol: `SYN:${over.id}`,
    instrumentId: "SYNTHETIC.COIN",
    name: `Синтетический ряд ${over.id}`,
    unit: "USD",
    frequency: "session",
    calendarId: "CRYPTO_24X7",
    historyFrom: "2026-11-16",
    publicationLagMs: 0,
    availabilityPolicy: "derived",
    storage: "allowed",
    ...over,
  };
}

export const macroSeries = (over: Partial<SeriesDef> & Pick<SeriesDef, "id">): SeriesDef => {
  const def = syntheticSeries({ kind: "observation", unit: "%", ...over });
  delete def.instrumentId;
  return def;
};

export function candle(date: string, close: number | string, over: Partial<RawCandle> = {}): RawCandle {
  const c = String(close);
  return { kind: "candle", date, open: c, high: c, low: c, close: c, volume: "10", ...over };
}

export const observation = (date: string, value: string | null, availableAt?: Date): RawObservation => ({
  kind: "observation",
  date,
  value,
  ...(availableAt ? { availableAt } : {}),
});

/** Источник в памяти: отдаёт записи окна страницами. Токен — дата, с которой продолжать. */
export class FakeAdapter implements MarketDataAdapter {
  readonly sourceId = SYNTHETIC_SOURCE.id;
  readonly requests: PageRequest[] = [];
  /** Вызывается перед ответом; может бросить ошибку. */
  before: (n: number, req: PageRequest) => void | Promise<void> = () => {};

  constructor(
    public records: RawRecord[],
    private readonly pageSize = 1000,
  ) {}

  async fetchPage(req: PageRequest): Promise<Page> {
    this.requests.push(req);
    await this.before(this.requests.length, req);
    const rest = this.records.filter((r) => r.date >= (req.pageToken ?? req.from) && r.date <= req.to);
    const page = rest.slice(0, this.pageSize);
    return { records: page, nextPageToken: rest[this.pageSize]?.date ?? null };
  }
}

/** Адаптер поверх настоящего HttpClient: образец для подключения источников. */
export class HttpTestAdapter implements MarketDataAdapter {
  readonly sourceId = SYNTHETIC_SOURCE.id;
  constructor(
    private readonly http: HttpClient,
    private readonly baseUrl: string,
  ) {}

  async fetchPage({ series, from, to, pageToken }: PageRequest): Promise<Page> {
    const url = new URL("/candles", this.baseUrl);
    url.search = new URLSearchParams({ symbol: series.sourceSymbol, from: pageToken ?? from, to }).toString();
    const body = (await this.http.get(url.toString())).json<{ rows: string[][]; next: string | null; expired?: boolean }>();
    if (body.expired) throw new MarketDataError("page_token_expired", "токен устарел");
    return {
      records: body.rows.map(([date, open, high, low, close, volume]) => ({ kind: "candle", date, open, high, low, close, volume }) as RawCandle),
      nextPageToken: body.next,
    };
  }
}

/** Чистая база с миграциями. TEST_DATABASE_URL — подключение с правом CREATEDB. */
export async function createTestDb(migrations = path.resolve("db/migrations")): Promise<{ pool: Pool; connect: () => Pool; drop: () => Promise<void> }> {
  const adminUrl = process.env.TEST_DATABASE_URL;
  if (!adminUrl) throw new Error("Задайте TEST_DATABASE_URL для интеграционных тестов");
  const name = `analyst_test_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`create database ${name}`);
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const pools: Pool[] = [];
  const connect = () => {
    const p = createPool({ DATABASE_URL: url.toString(), DB_POOL_MAX: 4 }, "analyst:test");
    pools.push(p);
    return p;
  };
  const pool = connect();
  await migrate(pool, await readMigrations(migrations), { info: () => {} });
  return {
    pool,
    connect,
    drop: async () => {
      for (const p of pools) if (!p.ended) await p.end();
      await admin.query(`drop database if exists ${name} with (force)`);
      await admin.end();
    },
  };
}
