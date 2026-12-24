import type { Pool } from "../../src/common/db.js";
import {
  CRYPTO_24X7,
  registerInstrument,
  registerSeries,
  registerSource,
  saveCalendar,
  SeriesLoader,
  TradingCalendar,
  type CalendarDef,
  type LoadResult,
  type RawRecord,
} from "../../src/marketdata/index.js";
import type { DatasetRequest } from "../../src/research/pipeline/index.js";
import { FakeClock, silentLog } from "./fakes.js";
import { at, candle, FakeAdapter, macroSeries, observation, SYNTHETIC_SOURCE, syntheticSeries } from "./marketdata.js";
import { gaussian, rng, walk } from "./synthetic-market.js";

/**
 * СИНТЕТИЧЕСКИЙ МИР для сквозной проверки. Все цены и значения — генератор с фиксированным зерном,
 * случайное блуждание без сигнала: показать здесь «прогнозную силу» можно только по ошибке.
 */

export const COIN = "SYN_COIN"; // свечи 24/7
export const STOCK = "SYN_STOCK"; // свечи биржи с выходными и праздниками
export const INDEX = "SYN_INDEX"; // только закрытия, та же биржа: значение отзывали и вернули
export const YIELD = "SYN_YIELD"; // дневная ставка, публикуется на следующий день
export const CPI = "SYN_CPI"; // месячный ряд, публикуется через две недели и пересматривается

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Часы — по образцу Нью-Йорка, праздники выдуманы. Не справочник NYSE. */
export const EXCHANGE: CalendarDef = {
  id: "SYN_EXCHANGE",
  name: "Синтетическая биржа",
  tz: "America/New_York",
  coveredFrom: "2023-01-01",
  coveredTo: "2027-12-31",
  rules: [{ isoWeekdays: [1, 2, 3, 4, 5], validFrom: "2023-01-01", open: "09:30", close: "16:00" }],
  exceptions: [2023, 2024, 2025, 2026].flatMap((y) => [
    { date: `${y}-07-04`, hours: null, reason: "синтетический праздник" },
    { date: `${y}-12-25`, hours: null, reason: "синтетический праздник" },
    { date: `${y}-12-24`, hours: { open: "09:30", close: "13:00" }, reason: "синтетический короткий день" },
  ]),
};

/** История отзыва: пятничное закрытие отозвали в понедельник и вернули другим в четверг. */
export const EVENT = {
  date: "2026-02-27",
  closeAt: at("2026-02-27T21:00:00Z"),
  withdrawnAt: at("2026-03-02T15:00:00Z"),
  restoredAt: at("2026-03-05T15:00:00Z"),
  /** Моменты до отзыва, во время и после: каждый — и asOf, и receivedBy. */
  cutoffs: [at("2026-03-01T01:00:00Z"), at("2026-03-03T01:00:00Z"), at("2026-03-06T01:00:00Z")] as const,
};
/** День, за который у монеты нет свечи. */
export const COIN_GAP = "2026-02-10";
/** Публикация CPI за январь задержалась на две недели. */
export const CPI_DELAYED = { date: "2026-01-01", availableAt: at("2026-02-27T13:30:00Z") };
export const INDEX_RESTORED_FACTOR = 1.01;

export interface World {
  readonly clock: FakeClock;
  /** Загрузить всё, что источники опубликовали к этому моменту. Моменты — по возрастанию. */
  advance(to: Date): Promise<void>;
  readonly indexCloses: ReadonlyMap<string, string>;
}

export async function createWorld(pool: Pool, opts: { from: string; to: string }): Promise<World> {
  const clock = new FakeClock(0);
  const loader = new SeriesLoader({ pool, log: silentLog, clock });
  await registerSource(pool, SYNTHETIC_SOURCE);
  await saveCalendar(pool, CRYPTO_24X7);
  await saveCalendar(pool, EXCHANGE);
  const instrument = (id: string, assetClass: "crypto" | "equity" | "index", kind: "spot" | "stock" | "index", calendarId: string) =>
    registerInstrument(pool, { id, name: id, assetClass, kind, underlying: id, quote: "USD", calendarId });
  await instrument("SYNTHETIC.COIN", "crypto", "spot", CRYPTO_24X7.id);
  await instrument("SYNTHETIC.STOCK", "equity", "stock", EXCHANGE.id);
  await instrument("SYNTHETIC.INDEX", "index", "index", EXCHANGE.id);
  const historyFrom = opts.from;
  const monthly = `${historyFrom.slice(0, 7)}-01`;
  const minute = 60_000;
  await registerSeries(pool, syntheticSeries({ id: COIN, historyFrom, publicationLagMs: 5 * minute }));
  await registerSeries(pool, syntheticSeries({ id: STOCK, historyFrom, instrumentId: "SYNTHETIC.STOCK", calendarId: EXCHANGE.id, publicationLagMs: 15 * minute }));
  await registerSeries(pool, {
    ...syntheticSeries({ id: INDEX, historyFrom, instrumentId: "SYNTHETIC.INDEX", calendarId: EXCHANGE.id, publicationLagMs: 15 * minute }),
    kind: "observation",
    unit: "points",
  });
  await registerSeries(pool, macroSeries({ id: YIELD, historyFrom, calendarId: EXCHANGE.id, availabilityPolicy: "source", publicationLagMs: DAY }));
  await registerSeries(pool, macroSeries({ id: CPI, historyFrom: monthly, frequency: "monthly", availabilityPolicy: "source", publicationLagMs: 14 * DAY }));

  const exchange = new TradingCalendar(EXCHANGE);
  const days = new TradingCalendar(CRYPTO_24X7).sessions(opts.from, opts.to);
  const sessions = exchange.sessions(opts.from, opts.to);
  const price = (x: number) => x.toFixed(4);
  const coin = walk(days.length, 101, 0.03);
  const stock = walk(sessions.length, 102, 0.012);
  const index = walk(sessions.length, 103, 0.01);
  const shock = gaussian(rng(104));
  let level = 4;
  const candles = (periods: typeof days, closes: number[]): RawRecord[] => periods.map((p, i) => candle(p.date, price(closes[i]!), { volume: String(1000 + ((i * 37) % 200)) }));
  const months: RawRecord[] = [];
  for (let m = monthly, k = 0; m <= opts.to; k++) {
    const [y, mo] = m.split("-").map(Number) as [number, number];
    const end = Date.UTC(y, mo, 1);
    const value = 2 + ((k * 7) % 10) / 10;
    const published = m === CPI_DELAYED.date ? CPI_DELAYED.availableAt : new Date(end + 12 * DAY + 13.5 * HOUR);
    // Предварительная оценка, затем пересмотр через месяц.
    months.push(observation(m, value.toFixed(1), published), observation(m, (value + 0.1).toFixed(1), new Date(published.getTime() + 30 * DAY)));
    m = new Date(end).toISOString().slice(0, 10);
  }
  const records: Record<string, RawRecord[]> = {
    [COIN]: candles(days, coin).filter((r) => r.date !== COIN_GAP),
    [STOCK]: candles(sessions, stock),
    [INDEX]: sessions.map((p, i) => observation(p.date, price(index[i]!))),
    // Публикация — назавтра в 20:15 UTC: к отметке прогноза последнего значения ещё нет.
    [YIELD]: sessions.map((p) => observation(p.date, (level += 0.04 * shock()).toFixed(3), new Date(Date.parse(`${p.date}T20:15:00Z`) + DAY))),
    [CPI]: months,
  };

  const loadAll = async () => {
    const now = new Date(clock.t);
    for (const [id, all] of Object.entries(records)) {
      const published = all.filter((r) => !r.availableAt || r.availableAt <= now);
      expectLoaded(id, await loader.run(id, new FakeAdapter(published)));
    }
  };
  const say = async (value: string | null) =>
    expectLoaded(INDEX, await loader.reload(INDEX, new FakeAdapter([observation(EVENT.date, value)]), { from: EVENT.date, to: EVENT.date }));
  const setIndex = (value: string | null) => {
    records[INDEX] = records[INDEX]!.map((r) => (r.date === EVENT.date ? observation(EVENT.date, value) : r));
  };
  const indexCloses = new Map(sessions.map((p, i) => [p.date, price(index[i]!)]));

  const events = [
    { at: EVENT.withdrawnAt, value: null },
    { at: EVENT.restoredAt, value: price(Number(indexCloses.get(EVENT.date) ?? 0) * INDEX_RESTORED_FACTOR) },
  ];
  return {
    clock,
    indexCloses,
    async advance(to) {
      for (const e of events.splice(0, events.filter((x) => x.at <= to).length)) {
        // До события источник уже опрашивали: прежняя версия успела попасть в базу.
        clock.t = Math.max(clock.t, e.at.getTime() - HOUR);
        await loadAll();
        clock.t = e.at.getTime();
        setIndex(e.value);
        await say(e.value);
      }
      clock.t = to.getTime();
      await loadAll();
    },
  };
}

function expectLoaded(id: string, r: LoadResult): void {
  if (r.status !== "loaded" || r.rejected > 0) throw new Error(`${id}: ${JSON.stringify(r)}`);
}

export const datasetRequest = (from: string, asOf: Date, receivedBy = asOf): DatasetRequest => ({
  instruments: {
    [COIN]: { changeMode: "relative", sessionsPerYear: 365 },
    [STOCK]: { changeMode: "relative", sessionsPerYear: 252 },
    [INDEX]: { changeMode: "relative", sessionsPerYear: 252 },
    [YIELD]: { changeMode: "absolute", sessionsPerYear: 252 },
  },
  context: [CPI],
  from,
  asOf,
  receivedBy,
  allowSynthetic: true,
});
