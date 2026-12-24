import type { Pool, PoolClient } from "../common/db.js";
import type { RawRecord } from "./adapter.js";
import { expectedPeriods, type TradingCalendar } from "./calendar.js";
import {
  contentOf,
  decide,
  normalizeRecord,
  resolveAvailability,
  VALUE_COLUMNS,
  type NormalizedRecord,
  type Rejection,
  type Version,
} from "./versions.js";
import { MarketDataError, type AvailableBasis, type IsoDate, type Quality, type Series } from "./types.js";

/**
 * Запись рядов. Страница источника и сдвиг водяного знака — одна транзакция:
 * после обрыва в базе либо есть и данные, и отметка о них, либо нет ни того, ни другого.
 */

/** Пространства ключей advisory lock: загрузка ряда целиком и запись одной страницы. */
const LOCK_LOAD = 7_331_001;
const LOCK_WRITE = 7_331_002;

export const tableOf = (kind: Series["kind"]) => (kind === "candle" ? "md_candles" : "md_observations");

export interface Window {
  from: IsoDate;
  to: IsoDate;
}

export interface Watermark {
  loadedThrough: IsoDate | null;
  window: Window | null;
  pageToken: string | null;
}

export interface SaveStats {
  inserted: number;
  revised: number;
  duplicates: number;
  rejected: number;
}

/** Один загрузчик на ряд. Не удалось — ряд уже грузит другой процесс. */
export async function tryLockLoad(client: PoolClient, seriesId: string): Promise<boolean> {
  const { rows } = await client.query<{ ok: boolean }>("select pg_try_advisory_lock($1, hashtext($2)) as ok", [LOCK_LOAD, seriesId]);
  return rows[0]!.ok;
}

export async function unlockLoad(client: PoolClient, seriesId: string): Promise<void> {
  await client.query("select pg_advisory_unlock($1, hashtext($2))", [LOCK_LOAD, seriesId]);
}

/**
 * Читатель снимка ждёт, пока закончится запись страницы, и не пускает новую. Без этого
 * строка с received_at раньше снимка могла бы закоммититься после него, и повтор
 * того же снимка дал бы другой ответ.
 */
export async function lockForRead(client: PoolClient, seriesIds: readonly string[]): Promise<void> {
  for (const id of [...new Set(seriesIds)].sort()) await client.query("select pg_advisory_xact_lock_shared($1, hashtext($2))", [LOCK_WRITE, id]);
}

/** Соединение на время работы. Обрыв взятого из пула соединения без обработчика уронил бы процесс. */
export async function withClient<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  const onError = (err: Error) => {
    broken = err;
  };
  client.on("error", onError);
  try {
    return await fn(client);
  } finally {
    client.off("error", onError);
    client.release(broken);
  }
}

export async function transaction<T>(client: PoolClient, fn: () => Promise<T>): Promise<T> {
  await client.query("begin");
  try {
    const out = await fn();
    await client.query("commit");
    return out;
  } catch (err) {
    // Соединение могло оборваться: важна исходная ошибка, а не сбой отката.
    await client.query("rollback").catch(() => undefined);
    throw err;
  }
}

export async function readWatermark(client: PoolClient, seriesId: string): Promise<Watermark> {
  const { rows } = await client.query<{ loaded: string | null; wf: string | null; wt: string | null; page_token: string | null }>(
    "select loaded_through::text as loaded, window_from::text as wf, window_to::text as wt, page_token from md_watermarks where series_id = $1",
    [seriesId],
  );
  const r = rows[0];
  return { loadedThrough: r?.loaded ?? null, window: r?.wf && r.wt ? { from: r.wf, to: r.wt } : null, pageToken: r?.page_token ?? null };
}

/** Открыть окно с первой страницы. Повторный вызов начинает его заново. */
export async function openWindow(client: PoolClient, seriesId: string, w: Window, at: Date): Promise<void> {
  await client.query(
    `insert into md_watermarks (series_id, window_from, window_to, updated_at) values ($1, $2, $3, $4)
     on conflict (series_id) do update set window_from = $2, window_to = $3, page_token = null, pages_done = 0, updated_at = $4`,
    [seriesId, w.from, w.to, at],
  );
}

export interface SavePageInput {
  series: Series;
  calendar: TradingCalendar;
  window: Window;
  records: readonly RawRecord[];
  nextPageToken: string | null;
  /** false — ручная перезагрузка диапазона: водяной знак не трогаем. */
  trackWatermark: boolean;
  now: () => number;
}

/** Сохранить страницу. Последняя страница закрывает окно: отмечает пропуски и двигает водяной знак. */
export async function savePage(client: PoolClient, input: SavePageInput): Promise<SaveStats & { gaps: IsoDate[] }> {
  const { series, calendar, window } = input;
  assertStorable(series);
  return transaction(client, async () => {
    await client.query("select pg_advisory_xact_lock($1, hashtext($2))", [LOCK_WRITE, series.id]);
    // Время получения берётся под блокировкой: см. lockForRead.
    const receivedAt = new Date(input.now());
    const stats = await saveRecords(client, series, calendar, window, input.records, receivedAt);
    if (input.nextPageToken !== null) {
      if (input.trackWatermark) {
        await client.query("update md_watermarks set page_token = $2, pages_done = pages_done + 1, updated_at = $3 where series_id = $1", [
          series.id,
          input.nextPageToken,
          receivedAt,
        ]);
      }
      return { ...stats, gaps: [] };
    }
    const due = expectedPeriods(series, calendar, window.from, window.to).filter((p) => p.endAt.getTime() + series.publicationLagMs <= receivedAt.getTime());
    const gaps = await recordGaps(client, series, due.map((p) => p.date), receivedAt);
    if (input.trackWatermark) {
      // Период, срок которого ещё не подошёл, пройденным не считается: иначе его больше не запросят.
      const through = series.frequency === "irregular" ? window.to : (due.at(-1)?.date ?? null);
      await client.query(
        `update md_watermarks set loaded_through = greatest(loaded_through, $2::date), window_from = null, window_to = null,
                page_token = null, pages_done = 0, updated_at = $3 where series_id = $1`,
        [series.id, through, receivedAt],
      );
    }
    return { ...stats, gaps };
  });
}

export function assertStorable(series: Series): void {
  if (series.storage === "allowed" && series.sourceStorage === "allowed") return;
  throw new MarketDataError(
    "storage_not_allowed",
    `${series.id}: хранение не разрешено (источник ${series.sourceId}: ${series.sourceStorage}, ряд: ${series.storage})`,
  );
}

async function saveRecords(
  client: PoolClient,
  series: Series,
  calendar: TradingCalendar,
  window: Window,
  records: readonly RawRecord[],
  receivedAt: Date,
): Promise<SaveStats> {
  const stats: SaveStats = { inserted: 0, revised: 0, duplicates: 0, rejected: 0 };
  const accepted: NormalizedRecord[] = [];
  const rejected: Array<{ rejection: Rejection; raw: RawRecord }> = [];
  for (const raw of records) {
    const r = normalizeRecord(series, calendar, raw, window, receivedAt);
    if ("code" in r) rejected.push({ rejection: r, raw });
    else accepted.push(r);
  }

  const dates = [...new Set(accepted.map((r) => r.period.date))];
  const versions = await readVersions(client, series, dates);
  const openGaps = await openGapDates(client, series.id, dates);
  const rows: Array<{ rec: NormalizedRecord; version: Version }> = [];
  for (const rec of accepted) {
    const { date } = rec.period;
    const existing = versions.get(date) ?? [];
    if (existing.some((v) => v.receivedAt > receivedAt)) {
      throw new MarketDataError("clock_backwards", `${series.id} ${date}: сохранённая версия получена позже текущего времени — проверьте часы компьютера`);
    }
    const available = resolveAvailability(series, rec, receivedAt, openGaps.has(date));
    const d = decide(existing, { content: contentOf(series.kind, rec.values, rec.quality), ...available }, receivedAt);
    if (d.action === "duplicate") stats.duplicates++;
    else if (d.action === "conflict") {
      rejected.push({
        rejection: { code: "vintage_conflict", date, message: `${date}: источник изменил уже заменённую версию от ${available.at.toISOString()}` },
        raw: { kind: series.kind, date, ...rec.values, availableAt: available.at } as unknown as RawRecord,
      });
    } else {
      versions.set(date, [...existing, d.version]);
      rows.push({ rec, version: d.version });
      if (existing.length === 0) stats.inserted++;
      else stats.revised++;
    }
  }

  await insertRows(client, series, rows);
  if (dates.length > 0) {
    await client.query("update md_gaps set resolved_at = $3 where series_id = $1 and period_date = any($2::date[]) and resolved_at is null", [
      series.id,
      dates,
      receivedAt,
    ]);
  }
  for (const { rejection, raw } of rejected) {
    await logRejection(client, series.id, rejection, raw, receivedAt);
    stats.rejected++;
  }
  return stats;
}

async function readVersions(client: PoolClient, series: Series, dates: readonly IsoDate[]): Promise<Map<IsoDate, Version[]>> {
  const out = new Map<IsoDate, Version[]>();
  if (dates.length === 0) return out;
  const columns = VALUE_COLUMNS[series.kind];
  const { rows } = await client.query<Record<string, string | null> & { revision: number; available_at: Date; received_at: Date; basis: AvailableBasis; quality: Quality }>(
    `select period_date::text as date, revision, available_at, available_basis as basis, received_at, quality, ${columns.join(", ")}
       from ${tableOf(series.kind)} where series_id = $1 and period_date = any($2::date[]) order by period_date, revision`,
    [series.id, dates],
  );
  for (const r of rows) {
    const date = r.date!;
    const v: Version = { revision: r.revision, availableAt: r.available_at, basis: r.basis, receivedAt: r.received_at, content: contentOf(series.kind, r, r.quality) };
    out.set(date, [...(out.get(date) ?? []), v]);
  }
  return out;
}

async function insertRows(client: PoolClient, series: Series, rows: ReadonlyArray<{ rec: NormalizedRecord; version: Version }>): Promise<void> {
  if (rows.length === 0) return;
  const columns = VALUE_COLUMNS[series.kind];
  await client.query(
    `insert into ${tableOf(series.kind)}
       (series_id, period_date, revision, observation_at, period_end, available_at, available_basis, received_at, quality, source_ref, ${columns.join(", ")})
     select $1, * from unnest($2::date[], $3::int[], $4::timestamptz[], $5::timestamptz[], $6::timestamptz[], $7::md_available_basis[],
                              $8::timestamptz[], $9::data_quality[], $10::text[], ${columns.map((_, i) => `$${11 + i}::numeric[]`).join(", ")})`,
    [
      series.id,
      rows.map((r) => r.rec.period.date),
      rows.map((r) => r.version.revision),
      rows.map((r) => r.rec.period.startAt),
      rows.map((r) => r.rec.period.endAt),
      rows.map((r) => r.version.availableAt),
      rows.map((r) => r.version.basis),
      rows.map((r) => r.version.receivedAt),
      rows.map((r) => r.rec.quality),
      rows.map((r) => r.rec.sourceRef),
      ...columns.map((c) => rows.map((r) => r.rec.values[c] ?? null)),
    ],
  );
}

async function openGapDates(client: PoolClient, seriesId: string, dates: readonly IsoDate[]): Promise<Set<IsoDate>> {
  if (dates.length === 0) return new Set();
  const { rows } = await client.query<{ date: string }>(
    "select period_date::text as date from md_gaps where series_id = $1 and period_date = any($2::date[]) and resolved_at is null",
    [seriesId, dates],
  );
  return new Set(rows.map((r) => r.date));
}

/** Отметить ожидаемые периоды без единой версии. Возвращает их даты. */
async function recordGaps(client: PoolClient, series: Series, due: readonly IsoDate[], at: Date): Promise<IsoDate[]> {
  if (due.length === 0) return [];
  const { rows } = await client.query<{ date: string }>(
    `insert into md_gaps (series_id, period_date, detected_at, last_checked_at)
     select $1, d, $3, $3 from unnest($2::date[]) d
      where not exists (select 1 from ${tableOf(series.kind)} t where t.series_id = $1 and t.period_date = d)
     on conflict (series_id, period_date) do update set last_checked_at = excluded.last_checked_at, resolved_at = null
     returning period_date::text as date`,
    [series.id, due, at],
  );
  return rows.map((r) => r.date).sort();
}

const MAX_MESSAGE = 500;

async function logRejection(client: PoolClient, seriesId: string, r: Rejection, raw: RawRecord, at: Date): Promise<void> {
  await client.query(
    `insert into md_ingest_errors as e (series_id, stage, code, message, record_key, record, first_at, last_at)
     values ($1, 'validate', $2, $3, $4, $5, $6, $6)
     on conflict (series_id, code, record_key) do update set
       message = excluded.message, record = excluded.record, last_at = excluded.last_at, occurrences = e.occurrences + 1`,
    [seriesId, r.code, r.message.slice(0, MAX_MESSAGE), r.date ?? "без даты", JSON.stringify(raw) ?? "null", at],
  );
}

export async function logFailure(
  client: PoolClient,
  seriesId: string,
  e: { stage: "config" | "fetch"; code: string; message: string; retryAt: Date | null },
  at: Date,
): Promise<void> {
  await client.query(
    `insert into md_ingest_errors (series_id, stage, code, message, retry_at, first_at, last_at) values ($1, $2, $3, $4, $5, $6, $6)`,
    [seriesId, e.stage, e.code, e.message.slice(0, MAX_MESSAGE), e.retryAt, at],
  );
}
