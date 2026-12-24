import type { Pool } from "../../common/db.js";
import {
  binanceSpotKlines,
  CRYPTO_24X7,
  dailyCandlesCsv,
  registerInstrument,
  registerSeries,
  registerSource,
  saveCalendar,
  treasuryCurveCsv,
  XNYS,
  type FileParser,
  type InstrumentDef,
  type MarketSourceDef,
  type SeriesDef,
} from "../../marketdata/index.js";

/**
 * Настоящие ряды проверки. Условия, права и обоснование выбора — docs/DATA-SOURCES.md.
 *
 * Источник заводится с storage: 'unverified', и загрузка в него закрыта. Открывает её человек,
 * когда называет при импорте редакцию условий, с которой он согласен: код за него не соглашается.
 */

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

export interface SourceTerms {
  readonly def: MarketSourceDef;
  /** Что нужно указать в --accept-terms. null — условия у поставщика свои, их называет человек вместе со ссылкой. */
  readonly version: string | null;
}

export interface DatasetEntry {
  /** Имя в командах research:data. */
  readonly key: string;
  readonly source: SourceTerms;
  readonly instrument?: InstrumentDef;
  readonly series: SeriesDef;
  readonly parse: FileParser;
  /** Источник публикует хеш файла: без него импорт не идёт. */
  readonly requireChecksum: boolean;
}

export const BTC_SYMBOL = "BTCUSDT";

const BINANCE: SourceTerms = {
  version: "binance-vision-1.1",
  def: {
    id: "binance_vision",
    name: "Binance Vision",
    termsNote: "Binance Vision Dataset Terms 1.1 от 21.12.2026: CC BY-NC-SA 4.0, без коммерческого использования",
    staleAfterMs: 3 * DAY_MS,
    storage: "unverified",
    redistribution: "forbidden",
    commercialUse: "forbidden",
    attribution: "Данные: Binance Vision, CC BY-NC-SA 4.0",
    termsUrl: "https://github.com/binance/binance-public-data/blob/master/TERMS_AND_CONDITIONS.md",
  },
};

const TREASURY: SourceTerms = {
  version: "us-treasury-public-data",
  def: {
    id: "us_treasury",
    name: "U.S. Department of the Treasury",
    termsNote: "дневные кривые Министерства финансов США; отдельных условий для файлов на сайте не нашли, проверено 24.12.2026",
    staleAfterMs: 5 * DAY_MS,
    storage: "unverified",
    redistribution: "unverified",
    commercialUse: "unverified",
    attribution: "Данные: U.S. Department of the Treasury",
    termsUrl: "https://home.treasury.gov/policy-issues/financing-the-government/interest-rate-statistics",
  },
};

const EQUITY: SourceTerms = {
  version: null,
  def: {
    id: "equity_local",
    name: "Поставщик дневных цен ETF на S&P 500 (файл Максима)",
    termsNote: "условия зависят от поставщика: их называет человек при импорте",
    staleAfterMs: 5 * DAY_MS,
    storage: "unverified",
    redistribution: "forbidden",
    commercialUse: "forbidden",
  },
};

const curve = (id: string, key: string, name: string, column: string, symbol: string): DatasetEntry => ({
  key,
  source: TREASURY,
  series: {
    id,
    kind: "observation",
    sourceId: TREASURY.def.id,
    sourceSymbol: symbol,
    name,
    unit: "% годовых",
    // Кривая выходит по дням рынка облигаций, а не NYSE; официального календаря у нас нет, поэтому
    // пропуски не объявляются. Период — сутки UTC.
    frequency: "irregular",
    calendarId: CRYPTO_24X7.id,
    historyFrom: "2003-01-02",
    // Обычно публикуется к 18:00 по Нью-Йорку, то есть до конца этих суток UTC; час — запас.
    publicationLagMs: 60 * MINUTE_MS,
    availabilityPolicy: "derived",
    storage: "allowed",
  },
  parse: treasuryCurveCsv(column),
  requireChecksum: false,
});

export const DATASETS: readonly DatasetEntry[] = [
  {
    key: "btc",
    source: BINANCE,
    instrument: { id: "BTCUSDT.SPOT.BINANCE", name: "Bitcoin / Tether, спот Binance", assetClass: "crypto", kind: "spot", underlying: "BTC", quote: "USDT", venue: "Binance", calendarId: CRYPTO_24X7.id },
    series: {
      id: "BTCUSDT.SPOT.1D",
      kind: "candle",
      sourceId: BINANCE.def.id,
      sourceSymbol: `spot/klines/${BTC_SYMBOL}/1d`,
      instrumentId: "BTCUSDT.SPOT.BINANCE",
      name: "BTC/USDT, дневные свечи спота, сутки UTC",
      unit: "USDT",
      volumeUnit: "BTC",
      frequency: "session",
      calendarId: CRYPTO_24X7.id,
      historyFrom: "2017-08-17",
      publicationLagMs: 10 * MINUTE_MS,
      availabilityPolicy: "derived",
      storage: "allowed",
    },
    parse: binanceSpotKlines(BTC_SYMBOL),
    requireChecksum: true,
  },
  {
    key: "spx",
    source: EQUITY,
    instrument: { id: "SPY.ETF.US", name: "SPDR S&P 500 ETF Trust", assetClass: "equity", kind: "etf", underlying: "SPX", quote: "USD", venue: "NYSE Arca", calendarId: XNYS.id },
    series: {
      id: "SPX.PROXY.1D",
      kind: "candle",
      sourceId: EQUITY.def.id,
      sourceSymbol: "SPY",
      instrumentId: "SPY.ETF.US",
      name: "SPY, дневные свечи без поправки на дивиденды",
      unit: "USD",
      volumeUnit: "акций",
      adjustment: "none",
      frequency: "session",
      calendarId: XNYS.id,
      historyFrom: "2005-01-03",
      publicationLagMs: 180 * MINUTE_MS,
      availabilityPolicy: "derived",
      storage: "allowed",
    },
    parse: dailyCandlesCsv,
    requireChecksum: false,
  },
  curve("UST.REAL.10Y", "real10y", "Реальная доходность Казначейства США, 10 лет (par real yield)", "10 YR", "par-real-yield-curve/10YR"),
  curve("UST.NOMINAL.10Y", "nominal10y", "Номинальная доходность Казначейства США, 10 лет (par yield)", "10 Yr", "par-yield-curve/10YR"),
];

export function datasetByKey(key: string | undefined): DatasetEntry {
  const found = DATASETS.find((d) => d.key === key);
  if (!found) throw new Error(`неизвестный набор ${key ?? "(не указан)"}; есть: ${DATASETS.map((d) => d.key).join(", ")}`);
  return found;
}

/** Тот же ряд под синтетическим источником: проверить весь путь на придуманных файлах. */
export function syntheticTwin(d: DatasetEntry): DatasetEntry {
  const id = `synthetic_${d.source.def.id}`;
  return {
    ...d,
    source: { version: "synthetic", def: { ...d.source.def, id, name: `СИНТЕТИКА: ${d.source.def.name}`, storage: "allowed", synthetic: true } },
    series: { ...d.series, id: `SYN.${d.series.id}`, sourceId: id, name: `СИНТЕТИКА: ${d.series.name}` },
  };
}

/** Календари, инструменты, источники и ряды. Уже заведённый источник не трогает: согласие с условиями остаётся. */
export async function registerCatalog(pool: Pool, datasets: readonly DatasetEntry[] = DATASETS): Promise<void> {
  await saveCalendar(pool, CRYPTO_24X7);
  await saveCalendar(pool, XNYS);
  for (const d of datasets) {
    const known = await pool.query("select 1 from md_source_terms where source_id = $1", [d.source.def.id]);
    if (!known.rowCount) await registerSource(pool, d.source.def);
    if (d.instrument) await registerInstrument(pool, d.instrument);
    await registerSeries(pool, d.series);
  }
}

/** Записать согласие человека с условиями и открыть загрузку. */
export async function acceptTerms(pool: Pool, d: DatasetEntry, given: { version: string; url?: string; on: string }): Promise<void> {
  const { def, version } = d.source;
  if (version !== null && given.version !== version) {
    throw new Error(`${def.name}: нужна редакция условий ${version}, указана ${given.version || "пустая"}. Прочитайте ${def.termsUrl} и docs/DATA-SOURCES.md`);
  }
  const termsUrl = given.url ?? def.termsUrl;
  if (!termsUrl || given.version.trim() === "") throw new Error(`${def.name}: укажите редакцию (--accept-terms) и ссылку на условия поставщика (--terms-url)`);
  await registerSource(pool, { ...def, storage: "allowed", termsUrl, checkedOn: given.on, termsNote: `${def.termsNote}; принято: ${given.version}` });
}
