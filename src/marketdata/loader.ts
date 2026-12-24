import type { Pool, PoolClient } from "../common/db.js";
import { SourceRequestError } from "../common/http.js";
import { QuotaExhaustedError, systemClock, type Clock } from "../common/limiter.js";
import type { Logger } from "../common/logger.js";
import type { MarketDataAdapter, Page } from "./adapter.js";
import { addDays, expectedPeriods, isIsoDate, utcDateOf, type TradingCalendar } from "./calendar.js";
import { loadCalendar, loadSeries } from "./catalog.js";
import { assertStorable, logFailure, openWindow, readWatermark, savePage, tryLockLoad, unlockLoad, withClient, type SaveStats, type Window } from "./store.js";
import { MarketDataError, type IsoDate, type Series } from "./types.js";

/**
 * Загрузчик одного ряда: первичная история, ежедневное обновление и догрузка после
 * простоя — один и тот же вызов run(). Он продолжает незаконченное окно с сохранённой
 * страницы, затем проходит новое: от водяного знака минус recheckPeriods до сейчас.
 *
 * Лимиты соблюдает HttpClient адаптера. Если источник велел подождать дольше, чем
 * готов ждать лимитер, загрузка возвращает 'deferred' с моментом retryAt: прогресс
 * сохранён, повторить вызов позже — дело планировщика.
 */

export interface LoadError {
  code: string;
  message: string;
  retryAt: Date | null;
}

export interface LoadResult extends SaveStats {
  /** paused — исчерпан maxPages; busy — ряд уже грузит другой процесс. */
  status: "loaded" | "paused" | "deferred" | "failed" | "busy";
  pages: number;
  /** Ожидаемые периоды пройденных окон, которых источник не дал. */
  gaps: IsoDate[];
  error?: LoadError;
}

export interface LoaderOptions {
  pool: Pool;
  log: Logger;
  clock?: Clock;
  /** Предел страниц на один вызов. */
  maxPages?: number;
}

class Paused extends Error {}
/** Сбой на стороне источника или адаптера, а не базы. */
class FetchError extends Error {
  constructor(override readonly cause: unknown) {
    super();
  }
}

export class SeriesLoader {
  private readonly clock: Clock;
  private readonly maxPages: number;

  constructor(private readonly opts: LoaderOptions) {
    this.clock = opts.clock ?? systemClock;
    this.maxPages = opts.maxPages ?? 1000;
    if (!(Number.isInteger(this.maxPages) && this.maxPages >= 1)) throw new MarketDataError("invalid_request", "maxPages — целое от 1");
  }

  run(seriesId: string, adapter: MarketDataAdapter): Promise<LoadResult> {
    return this.locked(seriesId, adapter, async (ctx) => {
      const mark = await readWatermark(ctx.client, seriesId);
      if (mark.window) await this.walk(ctx, mark.window, mark.pageToken, true);
      const { loadedThrough } = await readWatermark(ctx.client, seriesId);
      const next = this.nextWindow(ctx, loadedThrough);
      // Догруженное окно уже дошло до последнего периода: перечитывать его хвост сразу — впустую тратить квоту.
      if (!next || (mark.window && next.to <= mark.window.to)) return;
      await openWindow(ctx.client, seriesId, next, this.now());
      await this.walk(ctx, next, null, true);
    });
  }

  /** Перечитать произвольный диапазон: данные, опоздавшие сильнее recheckPeriods. Водяной знак не меняется. */
  reload(seriesId: string, adapter: MarketDataAdapter, range: Window): Promise<LoadResult> {
    if (!isIsoDate(range.from) || !isIsoDate(range.to) || range.from > range.to) {
      return Promise.reject(new MarketDataError("invalid_request", `неверный диапазон ${range.from} — ${range.to}`));
    }
    return this.locked(seriesId, adapter, (ctx) => this.walk(ctx, range, null, false));
  }

  private now(): Date {
    return new Date(this.clock.now());
  }

  private nextWindow({ series, calendar }: Context, loadedThrough: IsoDate | null): Window | null {
    const now = this.now();
    if (series.frequency === "irregular") {
      const from = loadedThrough ? addDays(loadedThrough, -series.recheckPeriods) : series.historyFrom;
      const to = utcDateOf(now);
      return from <= to ? { from: from < series.historyFrom ? series.historyFrom : from, to } : null;
    }
    const started = expectedPeriods(series, calendar, series.historyFrom, utcDateOf(now));
    // Свеча готова после закрытия; оценка показателя может выйти и до конца периода.
    const ready = started.filter((p) => (series.kind === "candle" ? p.endAt : p.startAt) <= now);
    const last = ready.at(-1);
    if (!last) return null;
    const done = loadedThrough ? ready.filter((p) => p.date <= loadedThrough).length : 0;
    // Пройдено всё и перечитывать нечего — берём последний период, чтобы окно не было пустым.
    const first = ready[Math.min(Math.max(0, done - series.recheckPeriods), ready.length - 1)]!;
    return { from: first.date, to: last.date };
  }

  private async walk(ctx: Context, window: Window, startToken: string | null, trackWatermark: boolean): Promise<void> {
    const { client, series, calendar, adapter, result } = ctx;
    let token = startToken;
    let restarted = false;
    let seen = new Set<string | null>([token]);
    for (;;) {
      if (result.pages >= this.maxPages) throw new Paused();
      let page: Page;
      try {
        page = await adapter.fetchPage({ series, from: window.from, to: window.to, pageToken: token });
        if (!Array.isArray(page?.records) || !(page.nextPageToken === null || typeof page.nextPageToken === "string")) {
          throw new MarketDataError("adapter_error", "страница не по контракту: нужны records и nextPageToken");
        }
        if (page.nextPageToken !== null && seen.has(page.nextPageToken)) {
          throw new MarketDataError("pagination_loop", "источник повторно выдал уже пройденный токен страницы");
        }
      } catch (err) {
        if (err instanceof MarketDataError && err.code === "page_token_expired" && token !== null && !restarted) {
          this.opts.log.info({ series: series.id, window }, "токен страницы устарел, окно читается с начала");
          restarted = true;
          token = null;
          seen = new Set([null]);
          if (trackWatermark) await openWindow(client, series.id, window, this.now());
          continue;
        }
        throw new FetchError(err);
      }
      const saved = await savePage(client, {
        series,
        calendar,
        window,
        records: page.records,
        nextPageToken: page.nextPageToken,
        trackWatermark,
        now: () => this.clock.now(),
      });
      result.pages++;
      result.inserted += saved.inserted;
      result.revised += saved.revised;
      result.duplicates += saved.duplicates;
      result.rejected += saved.rejected;
      if (page.nextPageToken === null) {
        result.gaps = [...new Set([...result.gaps, ...saved.gaps])].sort();
        return;
      }
      token = page.nextPageToken;
      seen.add(token);
    }
  }

  private locked(seriesId: string, adapter: MarketDataAdapter, work: (ctx: Context) => Promise<void>): Promise<LoadResult> {
    const result: LoadResult = { status: "loaded", pages: 0, inserted: 0, revised: 0, duplicates: 0, rejected: 0, gaps: [] };
    // Блокировка живёт, пока живо соединение: упавший загрузчик ряд не запирает.
    return withClient(this.opts.pool, async (client) => {
      const series = await loadSeries(client, seriesId);
      if (!(await tryLockLoad(client, seriesId))) return { ...result, status: "busy" };
      try {
        const calendar = await loadCalendar(client, series.calendarId);
        assertStorable(series);
        if (adapter.sourceId !== series.sourceId) {
          throw new MarketDataError("adapter_mismatch", `${series.id}: ряд источника ${series.sourceId}, а адаптер — ${adapter.sourceId}`);
        }
        await work({ client, series, calendar, adapter, result });
        this.opts.log.info({ series: seriesId, ...result, gaps: result.gaps.length }, "ряд загружен");
        return result;
      } catch (err) {
        if (err instanceof Paused) return { ...result, status: "paused" };
        const stage = err instanceof FetchError ? "fetch" : err instanceof MarketDataError ? "config" : null;
        if (!stage) throw err; // сбой базы или ошибка в коде: это не состояние источника
        const error = describe(err instanceof FetchError ? err.cause : err);
        await logFailure(client, seriesId, { stage, ...error }, this.now());
        this.opts.log.warn({ series: seriesId, stage, code: error.code, retryAt: error.retryAt }, "загрузка ряда прервана");
        return { ...result, status: error.retryAt ? "deferred" : "failed", error };
      } finally {
        // При обрыве соединения блокировка уже снята сервером.
        await unlockLoad(client, seriesId).catch(() => undefined);
      }
    });
  }
}

interface Context {
  client: PoolClient;
  series: Series;
  calendar: TradingCalendar;
  adapter: MarketDataAdapter;
  result: LoadResult;
}

function describe(err: unknown): LoadError {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof SourceRequestError) return { code: err.kind, message, retryAt: err.retryAt ?? null };
  if (err instanceof QuotaExhaustedError) return { code: "quota", message, retryAt: err.retryAt };
  if (err instanceof MarketDataError) return { code: err.code, message, retryAt: null };
  return { code: "adapter_error", message, retryAt: null };
}
