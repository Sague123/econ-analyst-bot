import type { SourceRegistration } from "../common/health.js";

/**
 * Типы рыночных рядов. Календарная дата — всегда строка 'YYYY-MM-DD': Date для неё
 * не годится, у него есть время и пояс. Момент — Date в UTC. Число — десятичная
 * строка: через float значения источника не проходят.
 */

export type IsoDate = string;
export type Decimal = string;

export type Quality = "verified" | "preliminary" | "partial" | "single_source" | "delayed" | "stale" | "missing";
export const QUALITIES: readonly Quality[] = ["verified", "preliminary", "partial", "single_source", "delayed", "stale", "missing"];

export type Permission = "unverified" | "allowed" | "forbidden";

export interface MarketSourceDef extends SourceRegistration {
  /** Разрешение 'allowed' требует termsUrl и checkedOn: кто-то действительно прочитал условия. */
  storage: Permission;
  redistribution: Permission;
  commercialUse: Permission;
  attribution?: string;
  termsUrl?: string;
  checkedOn?: IsoDate;
  /** Только для тестов; id обязан начинаться с 'synthetic_'. */
  synthetic?: boolean;
}

/** Часы торгов в поясе календаря, 'HH:MM'. Сдвиг дня: открытие накануне (−1), закрытие назавтра (+1). */
export interface SessionHours {
  open: string;
  openDayOffset?: -1 | 0;
  close: string;
  closeDayOffset?: 0 | 1;
}

export interface CalendarRule extends SessionHours {
  /** 1 — понедельник, 7 — воскресенье. */
  isoWeekdays: readonly number[];
  validFrom: IsoDate;
  validTo?: IsoDate;
}

export interface CalendarException {
  date: IsoDate;
  /** null — торгов нет; часы — сокращённая или дополнительная сессия. */
  hours: SessionHours | null;
  reason: string;
}

export interface CalendarDef {
  id: string;
  name: string;
  tz: string;
  coveredFrom: IsoDate;
  /** Не задано — правила действуют бессрочно. Для бирж с праздниками задавать обязательно. */
  coveredTo?: IsoDate;
  rules: readonly CalendarRule[];
  exceptions: readonly CalendarException[];
}

export interface InstrumentDef {
  id: string;
  name: string;
  assetClass: "crypto" | "equity" | "index" | "fx" | "commodity" | "rate" | "volatility";
  kind: "spot" | "perpetual" | "future" | "index" | "etf" | "stock";
  underlying: string;
  quote: string;
  venue?: string;
  calendarId: string;
}

export type Frequency = "session" | "weekly" | "monthly" | "quarterly" | "irregular";

/**
 * Что делать, если адаптер не назвал момент публикации:
 * source — отклонить запись; derived — конец периода + publicationLagMs;
 * received — считать известной только с момента получения.
 */
export type AvailabilityPolicy = "source" | "derived" | "received";
export type AvailableBasis = "source" | "derived" | "received";

export interface SeriesDef {
  id: string;
  kind: "candle" | "observation";
  sourceId: string;
  sourceSymbol: string;
  instrumentId?: string;
  name: string;
  unit: string;
  volumeUnit?: string;
  adjustment?: "none" | "split" | "total_return";
  frequency: Frequency;
  calendarId: string;
  historyFrom: IsoDate;
  publicationLagMs: number;
  availabilityPolicy: AvailabilityPolicy;
  /** Сколько периодов до водяного знака перечитывать: так находятся пересмотры и опоздавшие данные. */
  recheckPeriods?: number;
  storage: Permission;
  termsNote?: string;
}

/** Ряд из базы вместе с тем, что нужно проверять у источника. */
export interface Series extends SeriesDef {
  adjustment: "none" | "split" | "total_return";
  recheckPeriods: number;
  sourceStorage: Permission;
  synthetic: boolean;
}

/** Период ряда: сессия, неделя, месяц. [startAt, endAt) в UTC. */
export interface Period {
  date: IsoDate;
  startAt: Date;
  endAt: Date;
}

export type MarketDataErrorCode =
  | "adapter_not_connected"
  | "adapter_mismatch"
  | "adapter_error"
  | "page_token_expired"
  | "pagination_loop"
  | "storage_not_allowed"
  | "unknown_series"
  | "unknown_calendar"
  | "calendar_coverage"
  | "invalid_definition"
  | "immutable_definition"
  | "invalid_request"
  | "synthetic_not_allowed"
  | "clock_backwards";

export class MarketDataError extends Error {
  override name = "MarketDataError";
  constructor(
    readonly code: MarketDataErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}
