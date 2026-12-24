/** Публичный вход модуля рыночных данных. Контракт — в CONTRACT.md рядом. */
export * from "./types.js";
export { StubAdapter, type MarketDataAdapter, type Page, type PageRequest, type RawCandle, type RawObservation, type RawRecord } from "./adapter.js";
export { CRYPTO_24X7, expectedPeriods, TradingCalendar } from "./calendar.js";
export { loadCalendar, loadSeries, registerInstrument, registerSeries, registerSource, saveCalendar } from "./catalog.js";
export { SeriesLoader, type LoaderOptions, type LoadError, type LoadResult } from "./loader.js";
export {
  readSnapshot,
  type CandlePoint,
  type CandleSnapshot,
  type DailySnapshot,
  type MissingPeriod,
  type ObservationPoint,
  type ObservationSnapshot,
  type PointBase,
  type SeriesSnapshot,
  type SnapshotRequest,
} from "./snapshot.js";
export { NYSE_SPECIAL, XNYS } from "./nyse.js";
export { FileArchive, parseChecksum, sha256Of } from "./files/archive.js";
export {
  binanceKlinesPeriod,
  binanceSpotKlines,
  bybitSpotKlines,
  compareCloses,
  dailyCandlesCsv,
  FileFormatError,
  monthsBetween,
  treasuryCurveCsv,
  vintageCsv,
  type Comparison,
  type FileParser,
  type ParsedFile,
} from "./files/formats.js";
export { FileImporter, type FileImport, type FileImporterOptions, type SourceFile } from "./files/import.js";
