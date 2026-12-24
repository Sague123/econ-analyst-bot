import { zonedToUtc } from "../../common/time.js";
import { AnalyticsInputError, type Session, type TradingCalendar } from "./types.js";

export const DAY_MS = 86_400_000;

export interface DailyCalendarSpec {
  readonly id: string;
  /** Первая и последняя дата YYYY-MM-DD, включительно. */
  readonly from: string;
  readonly to: string;
  readonly sessionsPerYear: number;
  /** Закрытие по местному времени; dayOffset = 1 — на следующий день после торговой даты. */
  readonly close: { readonly hour: number; readonly minute: number; readonly timeZone: string; readonly dayOffset?: number };
  /** Дни недели с торгами, 0 — воскресенье. По умолчанию понедельник–пятница. */
  readonly weekdays?: readonly number[];
  readonly holidays?: readonly string[];
  /** Сокращённые дни: дата → местное время закрытия. */
  readonly earlyCloses?: Readonly<Record<string, { readonly hour: number; readonly minute: number }>>;
}

function parseDate(s: string): number {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T00:00:00Z`) : NaN;
  if (Number.isNaN(ms) || isoDate(ms) !== s) throw new AnalyticsInputError(`неверная дата ${JSON.stringify(s)}`);
  return ms;
}

const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Календарь по правилу. Праздники и сокращённые дни передаёт вызывающий: списка бирж в модуле нет. */
export function buildDailyCalendar(spec: DailyCalendarSpec): TradingCalendar {
  const weekdays = new Set(spec.weekdays ?? [1, 2, 3, 4, 5]);
  const holidays = new Set(spec.holidays ?? []);
  const sessions: Session[] = [];
  for (let day = parseDate(spec.from), end = parseDate(spec.to); day <= end; day += DAY_MS) {
    const date = isoDate(day);
    if (!weekdays.has(new Date(day).getUTCDay()) || holidays.has(date)) continue;
    const closeDay = new Date(day + (spec.close.dayOffset ?? 0) * DAY_MS);
    const { hour, minute } = spec.earlyCloses?.[date] ?? spec.close;
    const wall = { year: closeDay.getUTCFullYear(), month: closeDay.getUTCMonth() + 1, day: closeDay.getUTCDate(), hour, minute };
    sessions.push({ date, closeAt: zonedToUtc(wall, spec.close.timeZone) });
  }
  return { id: spec.id, sessions, sessionsPerYear: spec.sessionsPerYear };
}

/** Крипто: торги каждый день, сессия даты D закрывается в 00:00 UTC следующего дня. */
export function buildCryptoCalendar(from: string, to: string): TradingCalendar {
  return buildDailyCalendar({
    id: "crypto-utc",
    from,
    to,
    sessionsPerYear: 365,
    weekdays: [0, 1, 2, 3, 4, 5, 6],
    close: { hour: 0, minute: 0, timeZone: "UTC", dayOffset: 1 },
  });
}

export function assertCalendar(cal: TradingCalendar, asOf: Date): void {
  const fail = (m: string) => {
    throw new AnalyticsInputError(`календарь ${cal.id}: ${m}`);
  };
  if (!(cal.sessionsPerYear > 0 && Number.isFinite(cal.sessionsPerYear))) fail("sessionsPerYear должен быть больше 0");
  cal.sessions.forEach((s, i) => {
    parseDate(s.date);
    if (Number.isNaN(s.closeAt.getTime())) fail(`неверное закрытие ${s.date}`);
    const prev = cal.sessions[i - 1];
    if (prev && !(prev.date < s.date && prev.closeAt < s.closeAt)) fail(`сессии не по возрастанию у ${s.date}`);
  });
  // Кончившийся календарь скрыл бы устаревшие данные: новых сессий в нём просто нет.
  const last = cal.sessions.at(-1);
  if (!last || last.closeAt <= asOf) fail(`не заходит за asOf ${asOf.toISOString()}`);
}

/** Индекс последнего элемента, у которого at ≤ t; −1 — такого нет. */
export function lastIndexAtOrBefore<T>(items: readonly T[], at: (x: T) => number, t: number): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (at(items[mid]!) <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

export const lastClosedSession = (cal: TradingCalendar, t: number): number =>
  lastIndexAtOrBefore(cal.sessions, (s) => s.closeAt.getTime(), t);
