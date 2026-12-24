import type { RawRecord } from "./adapter.js";
import { isIsoDate, periodFor, type TradingCalendar } from "./calendar.js";
import { QUALITIES, type AvailableBasis, type Decimal, type IsoDate, type Period, type Quality, type SeriesDef } from "./types.js";

/**
 * Чистая логика записи: проверка строки источника и решение, что она такое —
 * дубль, первая версия или пересмотр. Базы здесь нет.
 */

export type RejectCode =
  | "invalid_record"
  | "invalid_number"
  | "invalid_ohlc"
  | "out_of_window"
  | "no_period"
  | "incomplete_period"
  | "available_at_missing"
  | "available_too_early"
  | "vintage_conflict";

export interface Rejection {
  code: RejectCode;
  message: string;
  date: IsoDate | null;
}

export interface NormalizedRecord {
  period: Period;
  values: Readonly<Record<string, Decimal | null>>;
  quality: Quality;
  sourceRef: string | null;
  /** Момент публикации, названный источником. */
  claimedAt: Date | null;
}

export interface Version {
  revision: number;
  availableAt: Date;
  basis: AvailableBasis;
  receivedAt: Date;
  /** Значения и качество одной строкой: по ней версии сравниваются. */
  content: string;
}

export const VALUE_COLUMNS = {
  candle: ["open", "high", "low", "close", "volume"],
  observation: ["value"],
} as const;

const DECIMAL_RE = /^([+-]?)(\d{1,40})(?:\.(\d{1,40}))?$/;

/** '+01.50' → '1.5', '-0.0' → '0'. Не десятичное число — null. */
export function canonicalDecimal(v: unknown): Decimal | null {
  const m = typeof v === "string" ? DECIMAL_RE.exec(v) : null;
  if (!m) return null;
  const int = m[2]!.replace(/^0+(?=\d)/, "");
  const frac = (m[3] ?? "").replace(/0+$/, "");
  const abs = frac ? `${int}.${frac}` : int;
  return m[1] === "-" && abs !== "0" ? `-${abs}` : abs;
}

/** Точное сравнение десятичных строк. */
export function compareDecimal(a: Decimal, b: Decimal): number {
  const scale = Math.max(...[a, b].map((v) => v.split(".")[1]?.length ?? 0));
  const [x, y] = [a, b].map((v) => {
    const [int, frac = ""] = v.split(".");
    return BigInt(int! + frac.padEnd(scale, "0"));
  }) as [bigint, bigint];
  return x < y ? -1 : x > y ? 1 : 0;
}

export function contentOf(kind: SeriesDef["kind"], values: Readonly<Record<string, Decimal | null>>, quality: Quality): string {
  return [...VALUE_COLUMNS[kind].map((c) => (values[c] == null ? "-" : canonicalDecimal(values[c]))), quality].join("|");
}

/** Проверить запись источника. Отклонённая запись попадает в журнал, а не в ряд. */
export function normalizeRecord(
  series: SeriesDef,
  calendar: TradingCalendar,
  raw: RawRecord,
  window: { from: IsoDate; to: IsoDate },
  receivedAt: Date,
): NormalizedRecord | Rejection {
  const date = isIsoDate(raw?.date) ? raw.date : null;
  const reject = (code: RejectCode, message: string): Rejection => ({ code, message, date });

  if (!date) return reject("invalid_record", `неверная дата периода ${JSON.stringify(raw?.date)}`);
  if (raw.kind !== series.kind) return reject("invalid_record", `ряд ${series.kind}, а запись ${String(raw.kind)}`);
  if (date < window.from || date > window.to) return reject("out_of_window", `${date} вне запрошенного окна ${window.from} — ${window.to}`);
  const period = periodFor(series, calendar, date);
  if (!period) return reject("no_period", `${date}: по календарю ${series.calendarId} такого периода у ряда нет (выходной или сбой дат)`);
  if (receivedAt < (series.kind === "candle" ? period.endAt : period.startAt)) return reject("incomplete_period", `${date}: период ещё не закончился`);

  const quality = raw.quality ?? (raw.kind === "observation" && raw.value === null ? "missing" : "single_source");
  if (!QUALITIES.includes(quality)) return reject("invalid_record", `неизвестное качество ${String(quality)}`);

  const values: Record<string, Decimal | null> = {};
  const source = raw as unknown as Record<string, unknown>;
  for (const column of VALUE_COLUMNS[series.kind]) {
    const nullable = column === "volume" || column === "value";
    if (nullable && source[column] === null) {
      values[column] = null;
      continue;
    }
    const v = canonicalDecimal(source[column]);
    if (v === null) return reject("invalid_number", `${column}: не десятичная строка ${JSON.stringify(source[column])?.slice(0, 60)}`);
    values[column] = v;
  }

  if (raw.kind === "candle") {
    const { open, high, low, close, volume } = values as Record<string, string>;
    if ([open, close, low].some((v) => compareDecimal(high!, v!) < 0) || [open, close].some((v) => compareDecimal(low!, v!) > 0)) {
      return reject("invalid_ohlc", `high ${high} и low ${low} не охватывают open ${open} и close ${close}`);
    }
    if (volume != null && compareDecimal(volume, "0") < 0) return reject("invalid_ohlc", `отрицательный объём ${volume}`);
    if (quality === "missing") return reject("invalid_record", "свеча с качеством missing: нет свечи — не присылайте запись");
  } else if ((values.value === null) !== (quality === "missing")) {
    return reject("invalid_record", "пустое значение и качество missing бывают только вместе");
  }

  const claimedAt = raw.availableAt ?? null;
  if (claimedAt !== null) {
    if (!(claimedAt instanceof Date) || Number.isNaN(claimedAt.getTime())) return reject("invalid_record", "availableAt — не момент времени");
    if (claimedAt < (series.kind === "candle" ? period.endAt : period.startAt)) {
      return reject("available_too_early", `источник называет ${claimedAt.toISOString()}, это раньше, чем данные могли существовать`);
    }
  } else if (series.availabilityPolicy === "source") {
    return reject("available_at_missing", "источник не назвал момент публикации, а политика ряда его требует");
  }
  return { period, values, quality, sourceRef: raw.sourceRef ?? null, claimedAt };
}

/**
 * С какого момента запись считать известной.
 * gapOpen: источник уже опрашивали после срока и данных не было. Тогда расчётное время
 * заведомо неверно — данные опоздали, и берётся время получения.
 */
export function resolveAvailability(series: SeriesDef, rec: NormalizedRecord, receivedAt: Date, gapOpen: boolean): { at: Date; basis: AvailableBasis } {
  const received = { at: receivedAt, basis: "received" as const };
  if (rec.claimedAt) return rec.claimedAt <= receivedAt ? { at: rec.claimedAt, basis: "source" } : received;
  if (series.availabilityPolicy !== "derived" || gapOpen) return received;
  const due = new Date(rec.period.endAt.getTime() + series.publicationLagMs);
  return due <= receivedAt ? { at: due, basis: "derived" } : received;
}

/** Порядок действия версий: позже опубликованная важнее, при равенстве — позже полученная. */
export const byEffect = (a: Version, b: Version) => a.availableAt.getTime() - b.availableAt.getTime() || a.revision - b.revision;

export type Decision = { action: "insert"; version: Version } | { action: "duplicate" } | { action: "conflict" };

/**
 * Что делать с записью при уже сохранённых версиях того же периода.
 *
 * Главное правило против look-ahead: если значение изменилось, а источник не назвал
 * момент пересмотра, новая версия известна только с момента получения.
 */
export function decide(existing: readonly Version[], incoming: { content: string; at: Date; basis: AvailableBasis }, receivedAt: Date): Decision {
  const insert = (at: Date, basis: AvailableBasis): Decision => ({
    action: "insert",
    version: { revision: Math.max(-1, ...existing.map((v) => v.revision)) + 1, availableAt: at, basis, receivedAt, content: incoming.content },
  });
  const ordered = [...existing].sort(byEffect);
  const latest = ordered.at(-1);
  if (!latest) return insert(incoming.at, incoming.basis);

  if (incoming.basis !== "source") {
    return latest.content === incoming.content ? { action: "duplicate" } : insert(receivedAt, "received");
  }

  const t = incoming.at.getTime();
  const sameMoment = ordered.filter((v) => v.availableAt.getTime() === t);
  if (sameMoment.length === 0) {
    const predecessor = ordered.filter((v) => v.availableAt.getTime() < t).at(-1);
    return predecessor?.content === incoming.content ? { action: "duplicate" } : insert(incoming.at, "source");
  }
  if (sameMoment.some((v) => v.content === incoming.content)) return { action: "duplicate" };
  // Источник молча переписал уже полученную версию.
  if (ordered.some((v) => v.basis === "received" && v.availableAt.getTime() > t && v.content === incoming.content)) return { action: "duplicate" };
  return sameMoment.includes(latest) ? insert(receivedAt, "received") : { action: "conflict" };
}
