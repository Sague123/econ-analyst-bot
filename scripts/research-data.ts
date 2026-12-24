import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "../src/common/config.js";
import { createPool, type Pool } from "../src/common/db.js";
import { PgHealth } from "../src/common/health.js";
import { Limiter } from "../src/common/limiter.js";
import { createLogger } from "../src/common/logger.js";
import { migrate, readMigrations } from "../src/common/migrate.js";
import { bybitSpotKlines, compareCloses, FileArchive, FileImporter, parseChecksum, sha256Of } from "../src/marketdata/index.js";
import { acceptTerms, archivePeriods, BinanceVisionClient, BTC_SYMBOL, datasetByKey, DATASETS, registerCatalog } from "../src/research/validation/index.js";

/**
 * Данные для проверки ядра. Запускается на компьютере человека; условия и выбор источников — docs/DATA-SOURCES.md.
 *   setup                                                     — миграции, календари, ряды
 *   download btc --accept-terms <редакция> [--from] [--to]     — архив Binance Vision в data/inbox
 *   import <набор> <файл или каталог…> --accept-terms <редакция> [--terms-url <ссылка>]
 *   status                                                    — что загружено
 *   compare-bybit <файл…>                                     — сверить BTC с сохранёнными ответами Bybit
 */

const INBOX = "data/inbox";
const print = (text: string) => process.stdout.write(`${text}\n`);

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { "accept-terms": { type: "string", default: "" }, "terms-url": { type: "string" }, from: { type: "string" }, to: { type: "string" } },
  });
  const [command, ...args] = positionals;
  const pool = createPool(loadConfig(["db"]).db, "analyst:research-data");
  const today = new Date().toISOString().slice(0, 10);
  const accept = async (key: string | undefined) => {
    const d = datasetByKey(key);
    await registerCatalog(pool);
    await acceptTerms(pool, d, { version: values["accept-terms"], on: today, ...(values["terms-url"] ? { url: values["terms-url"] } : {}) });
    return d;
  };
  try {
    if (command === "setup") {
      const { applied } = await migrate(pool, await readMigrations("db/migrations"), createLogger("migrate", "warn"));
      await registerCatalog(pool);
      print(`миграций применено: ${applied.length}; ряды: ${DATASETS.map((d) => `${d.key} → ${d.series.id}`).join(", ")}`);
    } else if (command === "download") {
      if (args[0] !== "btc") throw new Error("автоматически скачивается только btc; остальные файлы — вручную, см. docs/DATA-SOURCES.md");
      await accept("btc");
      await download(pool, values.from ?? "2017-08-17", values.to ?? today, today);
    } else if (command === "import") {
      const [key, ...inputs] = args;
      if (inputs.length === 0) throw new Error("укажите файлы или каталоги");
      const d = await accept(key);
      const importer = new FileImporter({ pool, log: createLogger("import", "warn"), archive: new FileArchive("data/raw"), termsVersion: values["accept-terms"] });
      for (const file of await listFiles(inputs)) {
        const checksum = await readFile(`${file}.CHECKSUM`, "utf8").catch(() => undefined);
        const r = await importer.import(d.series.id, d.parse, { name: path.basename(file), data: await readFile(file), ...(checksum === undefined ? {} : { checksum }) }, d.requireChecksum);
        print(
          r.status === "already_imported"
            ? `${r.file}: уже загружен`
            : `${r.file}: ${r.from} — ${r.to}, записей ${r.records}, новых ${r.inserted}, пересмотров ${r.revised}, отзывов ${r.withdrawn}${r.skipped ? `, до начала ряда пропущено ${r.skipped}` : ""}${r.gaps?.length ? `, нет значений за ${r.gaps.join(", ")}` : ""}`,
        );
      }
    } else if (command === "status") await status(pool);
    else if (command === "compare-bybit") await compareBybit(pool, args);
    else throw new Error("команды: setup, download, import, status, compare-bybit");
  } finally {
    await pool.end();
  }
}

async function download(pool: Pool, from: string, to: string, today: string): Promise<void> {
  const dir = path.join(INBOX, "binance_vision");
  await mkdir(dir, { recursive: true });
  const client = new BinanceVisionClient({
    limiter: new Limiter("binance_vision", { requests: [{ limit: 5, intervalMs: 1000 }] }),
    health: new PgHealth(pool),
    log: createLogger("download", "warn"),
    userAgent: "econ-analyst-bot",
  });
  const have = async (name: string, checksum: string) => {
    const data = await readFile(path.join(dir, name)).catch(() => null);
    return data && parseChecksum(checksum, name) === sha256Of(data) ? data : null;
  };
  let saved = 0;
  const absent: string[] = [];
  for (const period of archivePeriods(from, to, today)) {
    // Месячный файл выходит не сразу после конца месяца: до этого берём дневные.
    const tried = await client.file(BTC_SYMBOL, period, have);
    const files = tried ? [tried] : period.length === 7 ? await Promise.all(archivePeriods(`${period}-01`, `${period}-28`, `${period}-29`).map((d) => client.file(BTC_SYMBOL, d, have))) : [null];
    for (const f of files) {
      if (!f) {
        absent.push(period);
        continue;
      }
      if (parseChecksum(f.checksum!, f.name) !== sha256Of(f.data)) throw new Error(`${f.name}: хеш не совпал с опубликованным, повторите загрузку`);
      await writeFile(path.join(dir, f.name), f.data);
      await writeFile(path.join(dir, `${f.name}.CHECKSUM`), f.checksum!);
      saved++;
    }
  }
  print(`файлов: ${saved}, каталог ${dir}${absent.length ? `; в архиве нет: ${[...new Set(absent)].join(", ")}` : ""}`);
}

async function listFiles(inputs: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const input of inputs) {
    if ((await stat(input)).isDirectory()) out.push(...(await readdir(input)).filter((f) => /\.(zip|csv)$/i.test(f)).sort().map((f) => path.join(input, f)));
    else out.push(input);
  }
  return out;
}

async function status(pool: Pool): Promise<void> {
  for (const d of DATASETS) {
    const { rows } = await pool.query(
      `select t.storage, (select count(*) from md_file_imports where series_id = $1)::int as files,
              count(distinct v.period_date)::int as periods, count(v.*)::int as versions, min(v.period_date)::text as first, max(v.period_date)::text as last,
              (select count(*) from md_gaps where series_id = $1)::int as gaps
         from md_source_terms t left join ${d.series.kind === "candle" ? "md_candles" : "md_observations"} v on v.series_id = $1
        where t.source_id = $2 group by t.storage`,
      [d.series.id, d.source.def.id],
    );
    const r = rows[0];
    print(r ? `${d.key} (${d.series.id}): условия ${r.storage === "allowed" ? "приняты" : "не приняты"}, файлов ${r.files}, дат ${r.periods}, версий ${r.versions}, ${r.first ?? "—"} — ${r.last ?? "—"}, открытых пропусков ${r.gaps}` : `${d.key}: ряд не заведён, выполните setup`);
  }
}

async function compareBybit(pool: Pool, files: readonly string[]): Promise<void> {
  if (files.length === 0) throw new Error("укажите сохранённые ответы Bybit (JSON)");
  const second = new Map<string, number>();
  for (const file of files) {
    for (const r of bybitSpotKlines(BTC_SYMBOL)({ name: path.basename(file), data: await readFile(file) }).records) if (r.kind === "candle") second.set(r.date, Number(r.close));
  }
  const { rows } = await pool.query<{ date: string; close: string }>(
    `select * from (select distinct on (period_date) period_date::text as date, close from md_candles where series_id = $1 order by period_date, available_at desc, revision desc) v where close is not null`,
    [datasetByKey("btc").series.id],
  );
  const c = compareCloses(new Map(rows.map((r) => [r.date, Number(r.close)])), second, 0.005);
  const pct = (v: number) => `${(v * 100).toFixed(3)}%`;
  print(`общих дней ${c.common}; медианное расхождение закрытий ${c.medianGap === null ? "—" : pct(c.medianGap)}; наибольшее ${c.maxGap ? `${pct(c.maxGap.value)} (${c.maxGap.date})` : "—"}`);
  print(`больше 0,5%: ${c.over.length} дней; только Binance: ${c.onlyFirst.length}; только Bybit: ${c.onlySecond.length}`);
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
