import type { Pool } from "../../common/db.js";
import { systemClock, type Clock } from "../../common/limiter.js";
import {
  loadCalendar,
  readSnapshot,
  type AvailableBasis,
  type IsoDate,
  type MissingPeriod,
  type PointBase,
  type SeriesSnapshot,
} from "../../marketdata/index.js";
import type { AnalyticsInput, ChangeMode, Observation, Session, TradingCalendar } from "../analytics/index.js";

/**
 * Адаптер между снимком базы и потребителями: аналитическим ядром и проверочным стендом.
 * Оба получают один и тот же набор — полную цепочку версий вместе с отзывами, поэтому на любую
 * прошлую дату видят одно и то же. Времена не меняются: чего нельзя передать без подмены,
 * на том адаптер останавливается с ошибкой.
 */

export type ResearchDataErrorCode = "early_estimate" | "unsupported_frequency" | "invalid_number" | "unknown_instrument";

export class ResearchDataError extends Error {
  override name = "ResearchDataError";
  constructor(
    readonly code: ResearchDataErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** То, чего в базе нет и что задаёт исследователь. */
export interface InstrumentOptions {
  readonly changeMode: ChangeMode;
  readonly sessionsPerYear: number;
}

export interface DatasetRequest {
  /** Ряды с периодом «сессия»: идут и в ядро, и в стенд. */
  readonly instruments: Readonly<Record<string, InstrumentOptions>>;
  /** Остальные ряды любой частоты: только контекст стенда. */
  readonly context?: readonly string[];
  readonly from: IsoDate;
  readonly asOf: Date;
  readonly receivedBy: Date;
  readonly allowSynthetic?: boolean;
}

/**
 * recorded — момент назвал источник или это время, когда значение получили мы.
 * reconstructed — момент рассчитан по правилу; пересматривалось ли значение раньше, неизвестно.
 */
export type VintageKind = "recorded" | "reconstructed";
export const vintageKind = (basis: AvailableBasis): VintageKind => (basis === "derived" ? "reconstructed" : "recorded");

export interface ResearchVersion {
  readonly ref: string;
  readonly date: IsoDate;
  /**
   * Ряд сессий — фактическое закрытие по календарю (periodEnd снимка). Недели, месяцы и нерегулярные
   * ряды контекста — начало периода: их оценка может выйти раньше его конца, и так момент,
   * к которому она относится, не приходится сдвигать.
   */
  readonly observationAt: Date;
  readonly periodEnd: Date;
  readonly availableAt: Date;
  readonly receivedAt: Date;
  readonly basis: AvailableBasis;
  /**
   * Порядок действия версий периода: 0 — опубликована первой. Это не revision базы: тот считает
   * порядок получения, а старый винтаж может прийти позже нового.
   */
  readonly order: number;
  /** null — источник отозвал значение. */
  readonly value: number | null;
  readonly volume?: number;
}

export interface ResearchSeries {
  readonly id: string;
  readonly sourceId: string;
  readonly synthetic: boolean;
  readonly frequency: string;
  readonly calendarId: string;
  readonly role: "instrument" | "context";
  readonly status: SeriesSnapshot["status"];
  /** По дате, затем по порядку действия. */
  readonly versions: readonly ResearchVersion[];
  readonly missing: readonly MissingPeriod[];
  readonly pending: readonly IsoDate[];
}

export interface ResearchInstrument {
  readonly calendar: TradingCalendar;
  readonly changeMode: ChangeMode;
}

export interface ResearchDataset {
  readonly from: IsoDate;
  readonly asOf: Date;
  readonly receivedBy: Date;
  readonly synthetic: boolean;
  readonly series: readonly ResearchSeries[];
  readonly instruments: Readonly<Record<string, ResearchInstrument>>;
}

const DAY_MS = 86_400_000;
/** Ядру нужна хотя бы одна сессия после asOf; самые длинные праздники бирж короче. */
const CALENDAR_AHEAD_DAYS = 14;

export async function loadDataset(pool: Pool, req: DatasetRequest, clock: Clock = systemClock): Promise<ResearchDataset> {
  const instrumentIds = Object.keys(req.instruments);
  const snapshot = await readSnapshot(
    pool,
    {
      seriesIds: [...instrumentIds, ...(req.context ?? [])],
      from: req.from,
      asOf: req.asOf,
      receivedBy: req.receivedBy,
      versions: "all",
      allowSynthetic: req.allowSynthetic ?? false,
    },
    clock,
  );
  const series: ResearchSeries[] = [];
  const instruments: Record<string, ResearchInstrument> = {};
  for (const s of snapshot.series) {
    const options = req.instruments[s.series.id];
    if (options) {
      if (s.series.frequency !== "session") {
        throw new ResearchDataError("unsupported_frequency", `${s.series.id}: ядро считает по сессиям, а период ряда — ${s.series.frequency}; такому ряду место в context`);
      }
      const calendar = await loadCalendar(pool, s.series.calendarId);
      const from = req.from < s.series.historyFrom ? s.series.historyFrom : req.from;
      const ahead = new Date(req.asOf.getTime() + CALENDAR_AHEAD_DAYS * DAY_MS).toISOString().slice(0, 10);
      const { coveredTo } = calendar.def;
      const sessions = calendar.sessions(from, coveredTo && coveredTo < ahead ? coveredTo : ahead);
      instruments[s.series.id] = {
        calendar: {
          id: s.series.calendarId,
          sessionsPerYear: options.sessionsPerYear,
          sessions: sessions.map((p): Session => ({ date: p.date, closeAt: p.endAt })),
        },
        changeMode: options.changeMode,
      };
    }
    series.push(toSeries(s, options ? "instrument" : "context"));
  }
  return { from: req.from, asOf: req.asOf, receivedBy: req.receivedBy, synthetic: series.some((s) => s.synthetic), series, instruments };
}

function toSeries(s: SeriesSnapshot, role: ResearchSeries["role"]): ResearchSeries {
  const { id } = s.series;
  type Entry = { point: PointBase; value: number | null; volume?: number };
  const entries: Entry[] = s.withdrawals.map((point) => ({ point, value: null }));
  if (s.kind === "observation") for (const p of s.points) entries.push({ point: p, value: toNumber(p.value, p.ref) });
  else {
    for (const p of s.points) {
      entries.push({ point: p, value: toNumber(p.close, p.ref), ...(p.volume === null ? {} : { volume: toNumber(p.volume, p.ref) }) });
    }
  }
  entries.sort((a, b) => (a.point.date < b.point.date ? -1 : a.point.date > b.point.date ? 1 : a.point.availableAt.getTime() - b.point.availableAt.getTime()));

  const byPeriod = role === "context" && s.series.frequency !== "session";
  let order = 0;
  const versions = entries.map(({ point, value, volume }, i): ResearchVersion => {
    if (!byPeriod && point.availableAt < point.periodEnd) {
      // Ни ядро, ни стенд не различают оценку до закрытия, а сдвинуть availableAt значило бы его подменить.
      throw new ResearchDataError("early_estimate", `${point.ref}: оценка вышла ${point.availableAt.toISOString()}, до конца периода ${point.periodEnd.toISOString()}`);
    }
    order = entries[i - 1]?.point.date === point.date ? order + 1 : 0;
    return {
      ref: point.ref,
      date: point.date,
      observationAt: byPeriod ? point.observationAt : point.periodEnd,
      periodEnd: point.periodEnd,
      availableAt: point.availableAt,
      receivedAt: point.receivedAt,
      basis: point.availableBasis,
      order,
      value,
      ...(volume === undefined ? {} : { volume }),
    };
  });
  return {
    id,
    sourceId: s.series.sourceId,
    synthetic: s.series.synthetic,
    frequency: s.series.frequency,
    calendarId: s.series.calendarId,
    role,
    status: s.status,
    versions,
    missing: s.missing,
    pending: s.pending,
  };
}

function toNumber(decimal: string, ref: string): number {
  const n = Number(decimal);
  if (!Number.isFinite(n)) throw new ResearchDataError("invalid_number", `${ref}: ${decimal} не помещается в число`);
  return n;
}

/** Вход ядра. asOf не позже момента набора: дальше него данных просто нет. */
export function toAnalyticsInput(dataset: ResearchDataset, targetId: string, asOf: Date = dataset.asOf): AnalyticsInput {
  const target = dataset.instruments[targetId];
  if (!target) throw new ResearchDataError("unknown_instrument", `${targetId}: нет среди инструментов набора`);
  if (asOf > dataset.asOf) throw new RangeError(`asOf ${asOf.toISOString()} позже набора ${dataset.asOf.toISOString()}`);
  return {
    targetId,
    asOf,
    calendar: target.calendar,
    instruments: dataset.instruments,
    observations: dataset.series
      .filter((s) => s.role === "instrument")
      .flatMap((s) =>
        s.versions.map((v): Observation => ({
          instrumentId: s.id,
          observationAt: v.observationAt,
          availableAt: v.availableAt,
          close: v.value,
          ...(v.volume === undefined ? {} : { volume: v.volume }),
        })),
      ),
  };
}

export interface KnownValue {
  readonly ref: string;
  readonly period: IsoDate;
  readonly value: number;
  readonly availableAt: Date;
  readonly basis: AvailableBasis;
  /** Оценка опубликована до конца своего периода. */
  readonly early: boolean;
  /** Сколько версий этого периода было известно к моменту: больше одной — значение пересматривали. */
  readonly versions: number;
}

/**
 * Последнее значение ряда, известное на момент: самый поздний период, у которого тогда было
 * значение, в тогдашней версии. Для месячных рядов это единственный честный способ «протянуть»
 * значение на дни: возраст и ссылка остаются видны, сам ряд дневным не становится.
 */
export function latestKnown(s: ResearchSeries, at: Date): KnownValue | null {
  const byDate = new Map<IsoDate, ResearchVersion[]>();
  for (const v of s.versions) if (v.availableAt <= at) byDate.set(v.date, [...(byDate.get(v.date) ?? []), v]);
  for (const [period, known] of [...byDate].reverse()) {
    const v = known.at(-1)!;
    if (v.value === null) continue;
    return { ref: v.ref, period, value: v.value, availableAt: v.availableAt, basis: v.basis, early: v.availableAt < v.periodEnd, versions: known.length };
  }
  return null;
}

export interface Provenance {
  readonly periods: number;
  readonly versions: number;
  readonly recorded: { readonly source: number; readonly received: number };
  readonly reconstructed: number;
  readonly withdrawals: number;
  /** Оценки, вышедшие до конца своего периода. */
  readonly early: number;
  readonly firstDate: IsoDate | null;
  readonly lastDate: IsoDate | null;
}

/** Сколько версий записано источником или нами, а сколько восстановлено расчётом. */
export function provenanceOf(s: ResearchSeries): Provenance {
  const count = (basis: AvailableBasis) => s.versions.filter((v) => v.basis === basis).length;
  return {
    periods: new Set(s.versions.map((v) => v.date)).size,
    versions: s.versions.length,
    recorded: { source: count("source"), received: count("received") },
    reconstructed: count("derived"),
    withdrawals: s.versions.filter((v) => v.value === null).length,
    early: s.versions.filter((v) => v.availableAt < v.periodEnd).length,
    firstDate: s.versions[0]?.date ?? null,
    lastDate: s.versions.at(-1)?.date ?? null,
  };
}
