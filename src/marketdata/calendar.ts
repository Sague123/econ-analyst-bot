import { zonedToUtc } from "../common/time.js";
import { MarketDataError, type CalendarDef, type IsoDate, type Period, type SeriesDef, type SessionHours } from "./types.js";

/**
 * Календари торгов и периоды рядов. Ожидаемые даты берутся только отсюда:
 * выходной — это отсутствие сессии, а не пропуск, и свечи на него быть не может.
 */

const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const toMs = (d: IsoDate) => Date.parse(`${d}T00:00:00Z`);
const fromMs = (ms: number): IsoDate => new Date(ms).toISOString().slice(0, 10);

export const isIsoDate = (v: unknown): v is IsoDate => typeof v === "string" && DATE_RE.test(v) && !Number.isNaN(toMs(v)) && fromMs(toMs(v)) === v;
export const addDays = (d: IsoDate, n: number): IsoDate => fromMs(toMs(d) + n * DAY_MS);
export const utcDateOf = (at: Date): IsoDate => fromMs(at.getTime());
const isoWeekday = (d: IsoDate) => new Date(toMs(d)).getUTCDay() || 7;

/** Круглосуточные торги; сессия — сутки UTC. */
export const CRYPTO_24X7: CalendarDef = {
  id: "CRYPTO_24X7",
  name: "Круглосуточно, сутки UTC",
  tz: "UTC",
  coveredFrom: "2009-01-03",
  rules: [{ isoWeekdays: [1, 2, 3, 4, 5, 6, 7], validFrom: "2009-01-03", open: "00:00", close: "00:00", closeDayOffset: 1 }],
  exceptions: [],
};

export class TradingCalendar {
  private readonly exceptions: Map<IsoDate, SessionHours | null>;
  private readonly cache = new Map<IsoDate, Period | null>();

  constructor(readonly def: CalendarDef) {
    validateCalendar(def);
    this.exceptions = new Map(def.exceptions.map((e) => [e.date, e.hours]));
  }

  /** Сессия на дату или null, если торгов нет. Вне покрытия — ошибка, а не «выходной». */
  session(date: IsoDate): Period | null {
    this.assertCovered(date);
    let s = this.cache.get(date);
    if (s === undefined) {
      const hours = this.hoursOn(date);
      s = hours ? { date, startAt: this.at(date, hours.openDayOffset ?? 0, hours.open), endAt: this.at(date, hours.closeDayOffset ?? 0, hours.close) } : null;
      this.cache.set(date, s);
    }
    return s;
  }

  sessions(from: IsoDate, to: IsoDate): Period[] {
    const out: Period[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const s = this.session(d);
      if (s) out.push(s);
    }
    return out;
  }

  private hoursOn(date: IsoDate): SessionHours | null {
    const exception = this.exceptions.get(date);
    if (exception !== undefined) return exception;
    const wd = isoWeekday(date);
    return this.def.rules.find((r) => r.isoWeekdays.includes(wd) && r.validFrom <= date && (!r.validTo || date <= r.validTo)) ?? null;
  }

  private at(date: IsoDate, dayOffset: number, hhmm: string): Date {
    const day = addDays(date, dayOffset);
    if (this.def.tz === "UTC") return new Date(`${day}T${hhmm}:00Z`);
    const [year, month, dayOfMonth] = day.split("-").map(Number) as [number, number, number];
    const [hour, minute] = hhmm.split(":").map(Number) as [number, number];
    return zonedToUtc({ year, month, day: dayOfMonth, hour, minute }, this.def.tz);
  }

  private assertCovered(date: IsoDate): void {
    const { id, coveredFrom, coveredTo } = this.def;
    if (date < coveredFrom || (coveredTo && date > coveredTo)) {
      throw new MarketDataError("calendar_coverage", `календарь ${id} не покрывает ${date} (есть ${coveredFrom} — ${coveredTo ?? "∞"}): дополните праздники`);
    }
  }
}

function validateCalendar(def: CalendarDef): void {
  const fail = (why: string): never => {
    throw new MarketDataError("invalid_definition", `календарь ${def.id}: ${why}`);
  };
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: def.tz });
  } catch {
    fail(`неизвестный пояс ${def.tz}`);
  }
  const dates = [def.coveredFrom, def.coveredTo, ...def.exceptions.map((e) => e.date), ...def.rules.flatMap((r) => [r.validFrom, r.validTo])];
  for (const d of dates) if (d !== undefined && !isIsoDate(d)) fail(`неверная дата ${d}`);
  if (def.coveredTo && def.coveredTo < def.coveredFrom) fail("конец покрытия раньше начала");
  for (const h of [...def.rules, ...def.exceptions.flatMap((e) => (e.hours ? [e.hours] : []))]) {
    if (!TIME_RE.test(h.open) || !TIME_RE.test(h.close)) fail(`время не HH:MM: ${h.open}–${h.close}`);
    if (`${1 + (h.openDayOffset ?? 0)}${h.open}` >= `${1 + (h.closeDayOffset ?? 0)}${h.close}`) fail(`закрытие не позже открытия: ${h.open}–${h.close}`);
  }
  if (new Set(def.exceptions.map((e) => e.date)).size !== def.exceptions.length) fail("две записи об одном праздничном дне");
  for (const [i, a] of def.rules.entries()) {
    if (a.isoWeekdays.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) fail("день недели вне 1–7");
    for (const b of def.rules.slice(i + 1)) {
      const sameDay = a.isoWeekdays.some((d) => b.isoWeekdays.includes(d));
      const overlap = a.validFrom <= (b.validTo ?? "9999-12-31") && b.validFrom <= (a.validTo ?? "9999-12-31");
      if (sameDay && overlap) fail("правила пересекаются по дням и срокам");
    }
  }
}

type PeriodSpec = Pick<SeriesDef, "frequency" | "historyFrom">;

/** Начало k-го периода от точки отсчёта historyFrom. */
function periodStart(spec: PeriodSpec, k: number): IsoDate {
  if (spec.frequency === "weekly") return addDays(spec.historyFrom, 7 * k);
  const [y, m, d] = spec.historyFrom.split("-").map(Number) as [number, number, number];
  return fromMs(Date.UTC(y, m - 1 + k * (spec.frequency === "quarterly" ? 3 : 1), d));
}

/**
 * Периоды ряда с датой в [from, to], но не раньше начала истории.
 * У нерегулярного ряда ожиданий нет: для него список пуст.
 */
export function expectedPeriods(spec: PeriodSpec, calendar: TradingCalendar, from: IsoDate, to: IsoDate): Period[] {
  const start = from < spec.historyFrom ? spec.historyFrom : from;
  if (spec.frequency === "session") return calendar.sessions(start, to);
  if (spec.frequency === "irregular") return [];
  const out: Period[] = [];
  for (let k = 0; ; k++) {
    const date = periodStart(spec, k);
    if (date > to) return out;
    if (date >= start) out.push({ date, startAt: new Date(toMs(date)), endAt: new Date(toMs(periodStart(spec, k + 1))) });
  }
}

/** Период, которому принадлежит дата записи, или null, если такого периода у ряда нет. */
export function periodFor(spec: PeriodSpec, calendar: TradingCalendar, date: IsoDate): Period | null {
  if (spec.frequency === "irregular") return { date, startAt: new Date(toMs(date)), endAt: new Date(toMs(date) + DAY_MS) };
  return expectedPeriods(spec, calendar, date, date)[0] ?? null;
}
