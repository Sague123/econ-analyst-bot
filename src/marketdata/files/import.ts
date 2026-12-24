import type { Pool } from "../../common/db.js";
import { systemClock, type Clock } from "../../common/limiter.js";
import type { Logger } from "../../common/logger.js";
import type { MarketDataAdapter, RawCandle, RawObservation, RawRecord } from "../adapter.js";
import { loadSeries } from "../catalog.js";
import { SeriesLoader } from "../loader.js";
import { assertStorable, tableOf } from "../store.js";
import { MarketDataError, type IsoDate, type Series } from "../types.js";
import { FileArchive, parseChecksum, sha256Of } from "./archive.js";
import type { FileParser, ParsedFile } from "./formats.js";

/**
 * Импорт исходного файла в ряд. Повторять безопасно.
 *
 * - Файл сначала попадает в архив под своим хешем, затем разбирается: по ссылке версии
 *   (file:<sha256>#<имя>:<строка>) всегда можно вернуться к исходной строке.
 * - Уже загруженный файл пропускается, даже если после него загрузили более новый.
 * - Новая версия файла с тем же именем: изменённые значения становятся пересмотром с моментом
 *   получения, пропавшие строки — отзывом. Задним числом ничего не правится.
 */

export interface SourceFile {
  readonly name: string;
  readonly data: Buffer;
  /** Содержимое опубликованного источником файла .CHECKSUM. */
  readonly checksum?: string;
}

export interface FileImport {
  readonly file: string;
  readonly sha256: string;
  readonly status: "imported" | "already_imported";
  readonly from?: IsoDate;
  readonly to?: IsoDate;
  readonly records?: number;
  readonly inserted?: number;
  readonly revised?: number;
  readonly withdrawn?: number;
  /** Строки раньше начала истории ряда: не загружаются. */
  readonly skipped?: number;
  /** Даты по календарю внутри периода файла, за которые значения нет. */
  readonly gaps?: readonly IsoDate[];
}

export interface FileImporterOptions {
  readonly pool: Pool;
  readonly log: Logger;
  readonly archive: FileArchive;
  /** Редакция условий источника, с которой согласился человек. */
  readonly termsVersion: string;
  readonly clock?: Clock;
}

export class FileImporter {
  private readonly clock: Clock;
  constructor(private readonly opts: FileImporterOptions) {
    this.clock = opts.clock ?? systemClock;
    if (opts.termsVersion.trim() === "") throw new MarketDataError("invalid_request", "импорт без указания редакции условий источника");
  }

  async import(seriesId: string, parse: FileParser, file: SourceFile, requireChecksum = false): Promise<FileImport> {
    const { pool, archive } = this.opts;
    const series = await loadSeries(pool, seriesId);
    assertStorable(series); // до архива: запрещённый файл не должен оказаться у нас и там
    const sha256 = sha256Of(file.data);
    if (requireChecksum && file.checksum === undefined) throw new MarketDataError("invalid_request", `${file.name}: рядом нет файла ${file.name}.CHECKSUM`);
    if (file.checksum !== undefined && parseChecksum(file.checksum, file.name) !== sha256) {
      throw new MarketDataError("invalid_request", `${file.name}: хеш не совпал с опубликованным — файл повреждён или скачан не полностью`);
    }
    const done = await pool.query("select 1 from md_file_imports where series_id = $1 and sha256 = $2", [seriesId, sha256]);
    if (done.rowCount) {
      await archive.read(series.sourceId, sha256);
      return { file: file.name, sha256, status: "already_imported" };
    }

    const whole = parse(file);
    if (whole.to < series.historyFrom) throw new MarketDataError("invalid_request", `${file.name}: файл кончается ${whole.to}, раньше начала ряда ${series.historyFrom}`);
    const parsed: ParsedFile = {
      records: whole.records.filter((r) => r.date >= series.historyFrom),
      from: whole.from < series.historyFrom ? series.historyFrom : whole.from,
      to: whole.to,
    };
    await archive.put(series.sourceId, file.data);
    await pool.query(
      `insert into md_source_files (sha256, source_id, file_name, bytes, checksum, terms_version, received_at) values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (sha256) do nothing`,
      [sha256, series.sourceId, file.name, file.data.length, file.checksum === undefined ? "none" : "publisher", this.opts.termsVersion, new Date(this.clock.now())],
    );
    const ref = (r: RawRecord): RawRecord => ({ ...r, sourceRef: `file:${sha256}#${r.sourceRef ?? file.name}` });
    const gone = await this.withdrawals(series, file.name, parsed);
    const records = [...parsed.records, ...gone].map(ref);

    const loader = new SeriesLoader({ pool, log: this.opts.log, clock: this.clock });
    const result = await loader.reload(seriesId, new MemoryAdapter(series.sourceId, records), { from: parsed.from, to: parsed.to });
    if (result.status !== "loaded") throw new MarketDataError("adapter_error", `${file.name}: загрузка не закончена — ${result.error?.message ?? result.status}`);
    if (result.rejected > 0) {
      // Отметку об импорте не ставим: после исправления причины файл можно подать ещё раз.
      const { rows } = await pool.query<{ message: string }>("select message from md_ingest_errors where series_id = $1 and stage = 'validate' order by last_at desc, id desc limit 1", [seriesId]);
      throw new MarketDataError("adapter_error", `${file.name}: отклонено записей ${result.rejected}, например «${rows[0]?.message ?? "?"}»; все причины — в md_ingest_errors`);
    }
    await pool.query(
      `insert into md_file_imports (series_id, sha256, imported_at, covers_from, covers_to, records, inserted, revised, withdrawn)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict do nothing`,
      [seriesId, sha256, new Date(this.clock.now()), parsed.from, parsed.to, parsed.records.length, result.inserted, result.revised, gone.length],
    );
    return {
      file: file.name,
      sha256,
      status: "imported",
      from: parsed.from,
      to: parsed.to,
      records: parsed.records.length,
      inserted: result.inserted,
      revised: result.revised,
      withdrawn: gone.length,
      skipped: whole.records.length - parsed.records.length,
      gaps: result.gaps,
    };
  }

  /**
   * Даты, которые были в прежней версии этого же файла, а в новой исчезли. Значения из других файлов
   * не трогаем: дневной архив не отвечает за то, что было в месячном.
   */
  private async withdrawals(series: Series, fileName: string, parsed: ParsedFile): Promise<RawRecord[]> {
    // Файл с моментами публикации сам перечисляет отзывы: пропавшая строка там — не сообщение источника.
    if (parsed.records.some((r) => r.availableAt)) return [];
    const { rows } = await this.opts.pool.query<{ date: string }>(
      `select date from (
         select distinct on (period_date) period_date::text as date, quality, source_ref from ${tableOf(series.kind)}
          where series_id = $1 and period_date between $2 and $3 order by period_date, available_at desc, revision desc) v
        where v.quality <> 'missing'
          and exists (select 1 from md_source_files f where f.sha256 = substring(v.source_ref from '^file:([0-9a-f]{64})#') and f.source_id = $4 and f.file_name = $5)
        order by date`,
      [series.id, parsed.from, parsed.to, series.sourceId, fileName],
    );
    const present = new Set(parsed.records.map((r) => r.date));
    return rows.filter((r) => !present.has(r.date)).map(({ date }) => withdrawal(series.kind, date));
  }
}

const withdrawal = (kind: Series["kind"], date: IsoDate): RawCandle | RawObservation =>
  kind === "candle" ? { kind, date, open: null, high: null, low: null, close: null, volume: null } : { kind, date, value: null };

/** Записи уже в памяти: одна страница. */
class MemoryAdapter implements MarketDataAdapter {
  constructor(
    readonly sourceId: string,
    private readonly records: readonly RawRecord[],
  ) {}
  async fetchPage() {
    return { records: this.records, nextPageToken: null };
  }
}
