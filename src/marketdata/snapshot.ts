import type { Pool, PoolClient } from "../common/db.js";
import { systemClock, type Clock } from "../common/limiter.js";
import { expectedPeriods, isIsoDate, utcDateOf } from "./calendar.js";
import { loadCalendar, loadSeries } from "./catalog.js";
import { lockForRead, tableOf, transaction, withClient } from "./store.js";
import { MarketDataError, type AvailableBasis, type Decimal, type IsoDate, type Quality, type Series } from "./types.js";
import { canonicalDecimal, VALUE_COLUMNS } from "./versions.js";

/**
 * Дневной снимок as-of: что было известно на заданный момент. Единственный вход
 * аналитического ядра к рядам — прямое чтение таблиц обходит защиту от look-ahead.
 *
 * Снимок задают два момента:
 * - asOf       — что уже было опубликовано (available_at <= asOf);
 * - receivedBy — какой версией нашей базы пользуемся (received_at <= receivedBy).
 * Прогноз «сейчас» — receivedBy = asOf. Ретроспектива — asOf в прошлом, receivedBy
 * один на весь прогон. Та же пара даёт тот же снимок, сколько бы данных ни пришло потом.
 */

export interface SnapshotRequest {
  seriesIds: readonly string[];
  /** Первая дата периода в снимке. */
  from: IsoDate;
  asOf: Date;
  receivedBy: Date;
  /**
   * effective (по умолчанию) — одна действующая к asOf версия на период.
   * all — все версии, известные к asOf: нужны, когда расчёт сам ходит по прошлым датам
   * и на каждую должен увидеть тогдашнее значение, а не позднейший пересмотр.
   * Отзывы значений лежат отдельно, в withdrawals: без них цепочка неполна.
   */
  versions?: "effective" | "all";
  /** Только для тестов. */
  allowSynthetic?: boolean;
}

export interface PointBase {
  /** Устойчивая ссылка на версию: 'md:<ряд>:<дата>:r<версия>'. */
  ref: string;
  date: IsoDate;
  observationAt: Date;
  periodEnd: Date;
  availableAt: Date;
  availableBasis: AvailableBasis;
  receivedAt: Date;
  revision: number;
  quality: Quality;
}

export interface CandlePoint extends PointBase {
  open: Decimal;
  high: Decimal;
  low: Decimal;
  close: Decimal;
  volume: Decimal | null;
}

export interface ObservationPoint extends PointBase {
  value: Decimal;
}

export interface MissingPeriod {
  date: IsoDate;
  /** absent — срок прошёл, данных нет; source_missing — источник сам сообщил, что значения нет. */
  reason: "absent" | "source_missing";
}

interface SeriesSnapshotBase {
  series: Series;
  missing: MissingPeriod[];
  /**
   * Версии, которыми источник сообщил «значения нет»: с availableAt и до следующей версии
   * период пуст. Вместе с points это вся выборка: при versions 'all' — каждый отзыв, даже если
   * значение потом вернули, при 'effective' — только действующие (они же source_missing).
   */
  withdrawals: PointBase[];
  /** Период закончился, но срок публикации ещё не прошёл. Это не пропуск. */
  pending: IsoDate[];
  /** unknown — у нерегулярного ряда нет расписания, полноту проверить нельзя. */
  status: "complete" | "partial" | "empty" | "unknown";
  /** Последний период, который к asOf обязан был выйти, и последний, который есть. */
  lastExpected: IsoDate | null;
  lastAvailable: IsoDate | null;
}

export interface CandleSnapshot extends SeriesSnapshotBase {
  kind: "candle";
  /** По дате, затем по availableAt. */
  points: CandlePoint[];
}

export interface ObservationSnapshot extends SeriesSnapshotBase {
  kind: "observation";
  points: ObservationPoint[];
}

export type SeriesSnapshot = CandleSnapshot | ObservationSnapshot;

export interface DailySnapshot {
  asOf: Date;
  receivedBy: Date;
  from: IsoDate;
  /** Все ряды со статусом complete. */
  complete: boolean;
  /** В порядке запроса. */
  series: SeriesSnapshot[];
}

export async function readSnapshot(pool: Pool, req: SnapshotRequest, clock: Clock = systemClock): Promise<DailySnapshot> {
  validateRequest(req, clock.now());
  return withClient(pool, (client) =>
    transaction(client, async () => {
      await lockForRead(client, req.seriesIds);
      const series: SeriesSnapshot[] = [];
      for (const id of req.seriesIds) series.push(await readSeries(client, id, req));
      return {
        asOf: req.asOf,
        receivedBy: req.receivedBy,
        from: req.from,
        complete: series.every((s) => s.status === "complete"),
        series,
      };
    }),
  );
}

function validateRequest(req: SnapshotRequest, nowMs: number): void {
  const fail = (why: string): never => {
    throw new MarketDataError("invalid_request", `снимок: ${why}`);
  };
  if (req.seriesIds.length === 0 || new Set(req.seriesIds).size !== req.seriesIds.length) fail("список рядов пуст или с повторами");
  if (!isIsoDate(req.from)) fail(`неверная дата from ${req.from}`);
  if ([req.asOf, req.receivedBy].some((d) => Number.isNaN(d.getTime()))) fail("неверный момент asOf или receivedBy");
  // Будущее ещё дополнится, и такой снимок нельзя будет повторить.
  if (req.receivedBy.getTime() > nowMs) fail("receivedBy в будущем");
  if (req.asOf > req.receivedBy) fail("asOf позже receivedBy: о публикациях между ними база ещё не знала");
}

type Row = Record<string, string | null> & {
  date: IsoDate;
  revision: number;
  observation_at: Date;
  period_end: Date;
  available_at: Date;
  basis: AvailableBasis;
  received_at: Date;
  quality: Quality;
};

async function readSeries(client: PoolClient, id: string, req: SnapshotRequest): Promise<SeriesSnapshot> {
  const series = await loadSeries(client, id);
  if (series.synthetic && !req.allowSynthetic) {
    throw new MarketDataError("synthetic_not_allowed", `${id}: синтетический ряд в рабочем снимке`);
  }
  const calendar = await loadCalendar(client, series.calendarId);
  const columns = VALUE_COLUMNS[series.kind];
  // Из версий с одним available_at действует последняя полученная, остальные не были видны никогда.
  const { rows: versions } = await client.query<Row>(
    `select distinct on (period_date, available_at) period_date::text as date, revision, observation_at, period_end, available_at,
            available_basis as basis, received_at, quality, ${columns.join(", ")}
       from ${tableOf(series.kind)}
      where series_id = $1 and period_date >= $2 and available_at <= $3 and received_at <= $4
      order by period_date, available_at, revision desc`,
    [id, req.from, req.asOf, req.receivedBy],
  );

  const rows = versions.filter((v, i) => versions[i + 1]?.date !== v.date);
  const present = new Set(rows.map((r) => r.date));
  const missing: MissingPeriod[] = rows.filter((r) => r.quality === "missing").map((r) => ({ date: r.date, reason: "source_missing" }));
  const pending: IsoDate[] = [];
  let lastExpected: IsoDate | null = null;
  const asOf = req.asOf.getTime();
  for (const p of expectedPeriods(series, calendar, req.from, utcDateOf(req.asOf))) {
    if (p.endAt.getTime() > asOf) continue;
    const due = p.endAt.getTime() + series.publicationLagMs <= asOf;
    if (due) lastExpected = p.date;
    if (present.has(p.date)) continue;
    if (due) missing.push({ date: p.date, reason: "absent" });
    else pending.push(p.date);
  }
  missing.sort((a, b) => (a.date < b.date ? -1 : 1));

  const withValue = rows.filter((r) => r.quality !== "missing");
  const selected = req.versions === "all" ? versions : rows;
  const returned = selected.filter((r) => r.quality !== "missing");
  const point = (r: Row): PointBase => ({
    ref: `md:${id}:${r.date}:r${r.revision}`,
    date: r.date,
    observationAt: r.observation_at,
    periodEnd: r.period_end,
    availableAt: r.available_at,
    availableBasis: r.basis,
    receivedAt: r.received_at,
    revision: r.revision,
    quality: r.quality,
  });
  const base: SeriesSnapshotBase = {
    series,
    missing,
    withdrawals: selected.filter((r) => r.quality === "missing").map((r) => point(r)),
    pending,
    status: withValue.length === 0 ? "empty" : series.frequency === "irregular" ? "unknown" : missing.length > 0 ? "partial" : "complete",
    lastExpected,
    lastAvailable: withValue.at(-1)?.date ?? null,
  };
  const num = (v: string | null | undefined) => canonicalDecimal(v)!;
  if (series.kind === "observation") {
    return { ...base, kind: "observation", points: returned.map((r) => ({ ...point(r), value: num(r.value) })) };
  }
  return {
    ...base,
    kind: "candle",
    points: returned.map((r) => ({
      ...point(r),
      open: num(r.open),
      high: num(r.high),
      low: num(r.low),
      close: num(r.close),
      volume: r.volume == null ? null : num(r.volume),
    })),
  };
}
