import type { RawCandle, RawObservation, RawRecord } from "../adapter.js";
import { addDays, isIsoDate } from "../calendar.js";
import type { IsoDate } from "../types.js";
import { canonicalDecimal } from "../versions.js";
import { readZip } from "./zip.js";

/**
 * Разбор исходных файлов. Файл либо разобран целиком, либо отклонён целиком: половина файла
 * выглядела бы как пропуски у источника. Числа остаются десятичными строками источника.
 */

export class FileFormatError extends Error {
  override name = "FileFormatError";
}

export interface ParsedFile {
  readonly records: readonly RawRecord[];
  /** За какие даты файл отвечает: нет строки за дату внутри — у источника нет значения. */
  readonly from: IsoDate;
  readonly to: IsoDate;
}

export type FileParser = (file: { readonly name: string; readonly data: Buffer }) => ParsedFile;

const DAY_MS = 86_400_000;
const fail = (name: string, why: string): never => {
  throw new FileFormatError(`${name}: ${why}`);
};

/** Строки CSV с номерами, без пустых. Кавычки — по RFC 4180, без переносов строк внутри поля. */
function csvLines(name: string, data: Buffer): { line: number; cells: string[] }[] {
  const text = data.toString("utf8").replace(/^\uFEFF/, "");
  if (text.includes("\uFFFD")) fail(name, "не UTF-8");
  return text.split(/\r\n|\n|\r/).flatMap((raw, i) => {
    if (raw.trim() === "") return [];
    const cells: string[] = [];
    const re = /(?:^|,)(?:"((?:[^"]|"")*)"|([^",]*))/gy;
    let end = 0;
    for (let m = re.exec(raw); m; m = re.exec(raw)) {
      cells.push((m[1]?.replaceAll('""', '"') ?? m[2] ?? "").trim());
      end = re.lastIndex;
      if (end >= raw.length) break;
    }
    if (end !== raw.length) fail(name, `строка ${i + 1}: неразборчивый CSV`);
    return [{ line: i + 1, cells }];
  });
}

function finish(name: string, records: RawRecord[], range?: { from: IsoDate; to: IsoDate }): ParsedFile {
  if (records.length === 0) fail(name, "в файле нет ни одной записи");
  records.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.availableAt?.getTime() ?? 0) - (b.availableAt?.getTime() ?? 0)));
  for (const [i, r] of records.entries()) {
    const next = records[i + 1];
    if (next && next.date === r.date && next.availableAt?.getTime() === r.availableAt?.getTime()) fail(name, `две записи за ${r.date}`);
  }
  const from = range?.from ?? records[0]!.date;
  const to = range?.to ?? records.at(-1)!.date;
  const outside = records.find((r) => r.date < from || r.date > to);
  if (outside) fail(name, `запись за ${outside.date} вне периода файла ${from} — ${to}`);
  return { records, from, to };
}

const decimal = (name: string, line: number, column: string, v: string | undefined): string =>
  canonicalDecimal(v ?? "") ?? fail(name, `строка ${line}: ${column} — не число: ${JSON.stringify(v ?? "")}`);

/** Имя из архива Binance Data Vision → за какие даты он отвечает. */
export function binanceKlinesPeriod(fileName: string, symbol: string): { from: IsoDate; to: IsoDate } | null {
  const m = new RegExp(`^${symbol}-1d-(\\d{4})-(\\d{2})(?:-(\\d{2}))?\\.zip$`).exec(fileName);
  if (!m) return null;
  const [, y, mo, d] = m;
  if (d) return isIsoDate(`${y}-${mo}-${d}`) ? { from: `${y}-${mo}-${d}`, to: `${y}-${mo}-${d}` } : null;
  const from = `${y}-${mo}-01`;
  if (!isIsoDate(from)) return null;
  return { from, to: new Date(Date.UTC(Number(y), Number(mo), 0)).toISOString().slice(0, 10) };
}

/**
 * Дневные свечи спота из архива Binance Data Vision: BTCUSDT-1d-2024-01.zip.
 * Открытие — ровно полночь UTC, закрытие — последний тик тех же суток. Отметки в миллисекундах,
 * а у спота с 2025 года — в микросекундах; единица определяется по величине, а не по дате.
 */
export function binanceSpotKlines(symbol: string): FileParser {
  return ({ name, data }) => {
    const period = binanceKlinesPeriod(name, symbol) ?? fail(name, `ожидалось имя вида ${symbol}-1d-ГГГГ-ММ.zip`);
    const entries = readZip(data);
    const csv = entries[0];
    if (entries.length !== 1 || csv?.name !== name.replace(/\.zip$/, ".csv")) return fail(name, "в архиве ожидался один CSV с тем же именем");
    const records = csvLines(name, csv.data).flatMap(({ line, cells }): RawCandle[] => {
      if (line === 1 && cells[0] === "open_time") return [];
      if (cells.length !== 12) fail(name, `строка ${line}: колонок ${cells.length}, а не 12`);
      const [open, close] = [cells[0]!, cells[6]!].map((v) => (/^\d{13}$|^\d{16}$/.test(v) ? v : fail(name, `строка ${line}: неизвестная единица времени ${v}`))) as [string, string];
      if (open.length !== close.length) fail(name, `строка ${line}: открытие и закрытие в разных единицах`);
      const unit = open.length === 16 ? 1000 : 1;
      const at = Number(open) / unit;
      if (at % DAY_MS !== 0) fail(name, `строка ${line}: свеча открывается не в полночь UTC`);
      if (Number(close) !== (at + DAY_MS) * unit - 1) fail(name, `строка ${line}: свеча закрывается не в конце тех же суток`);
      const n = (i: number, column: string) => decimal(name, line, column, cells[i]);
      return [
        {
          kind: "candle",
          date: new Date(at).toISOString().slice(0, 10),
          open: n(1, "open"),
          high: n(2, "high"),
          low: n(3, "low"),
          close: n(4, "close"),
          volume: n(5, "volume"),
          sourceRef: `${csv.name}:${line}`,
        },
      ];
    });
    return finish(name, records, period);
  };
}

/** Дата в файлах Treasury: 01/31/2024, 01/31/24 или 2024-01-31. */
function treasuryDate(name: string, line: number, v: string): IsoDate {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(v);
  const date = m ? `${m[3]!.length === 2 ? `20${m[3]}` : m[3]}-${m[1]!.padStart(2, "0")}-${m[2]!.padStart(2, "0")}` : v;
  return isIsoDate(date) ? date : fail(name, `строка ${line}: неверная дата ${JSON.stringify(v)}`);
}

/**
 * CSV дневной кривой Министерства финансов США: колонка Date и по колонке на срок.
 * Пустая ячейка или N/A — источник явно говорит «значения нет».
 */
export function treasuryCurveCsv(column: string): FileParser {
  const norm = (v: string) => v.toLowerCase().replace(/\s+/g, " ").replace(/\byears?\b/, "yr");
  return ({ name, data }) => {
    const [head, ...rows] = csvLines(name, data);
    const cols = head?.cells.map(norm) ?? [];
    const date = cols.indexOf("date");
    const value = cols.indexOf(norm(column));
    if (date < 0 || value < 0) fail(name, `нет колонки Date или ${column}; есть: ${head?.cells.join(", ") ?? "ничего"}`);
    return finish(
      name,
      rows.map(({ line, cells }): RawObservation => {
        if (cells.length !== cols.length) fail(name, `строка ${line}: колонок ${cells.length}, а в заголовке ${cols.length}`);
        const v = cells[value]!;
        const absent = v === "" || /^n\/?a$/i.test(v);
        return { kind: "observation", date: treasuryDate(name, line, cells[date]!), value: absent ? null : decimal(name, line, column, v), sourceRef: `${name}:${line}` };
      }),
    );
  };
}

/**
 * Дневные свечи биржи из CSV с заголовком date,open,high,low,close,volume в любом порядке.
 * Лишние колонки (например, adjClose) не читаются: берутся цены без поправок.
 */
export const dailyCandlesCsv: FileParser = ({ name, data }) => {
  const [head, ...rows] = csvLines(name, data);
  const cols = head?.cells.map((c) => c.toLowerCase()) ?? [];
  const index = Object.fromEntries(
    ["date", "open", "high", "low", "close", "volume"].map((c) => {
      const found = cols.flatMap((x, i) => (x === c ? [i] : []));
      return [c, found.length === 1 ? found[0]! : fail(name, `нужна ровно одна колонка ${c}`)];
    }),
  ) as Record<"date" | "open" | "high" | "low" | "close" | "volume", number>;
  return finish(
    name,
    rows.map(({ line, cells }): RawCandle => {
      if (cells.length !== cols.length) fail(name, `строка ${line}: колонок ${cells.length}, а в заголовке ${cols.length}`);
      // Tiingo пишет дату как 2024-01-02T00:00:00.000Z: полночь здесь — обозначение даты, а не момент.
      const date = cells[index.date]!.replace(/T00:00:00(?:\.0+)?(?:Z|\+00:00)$/, "");
      if (!isIsoDate(date)) fail(name, `строка ${line}: неверная дата ${JSON.stringify(cells[index.date])}`);
      const n = (c: keyof typeof index) => decimal(name, line, c, cells[index[c]]);
      return { kind: "candle", date, open: n("open"), high: n("high"), low: n("low"), close: n("close"), volume: n("volume"), sourceRef: `${name}:${line}` };
    }),
  );
};

/**
 * Макроряд с историей версий: period,available_at,value. Одна строка — одна публикация: первая оценка,
 * пересмотр (та же дата периода, позже available_at) или отзыв (value = withdrawn).
 */
export const vintageCsv: FileParser = ({ name, data }) => {
  const [head, ...rows] = csvLines(name, data);
  if (head?.cells.join() !== "period,available_at,value") fail(name, "нужен заголовок period,available_at,value");
  return finish(
    name,
    rows.map(({ line, cells }): RawObservation => {
      const [period, availableAt, value] = cells;
      if (cells.length !== 3 || !isIsoDate(period)) return fail(name, `строка ${line}: нужны дата начала периода, момент и значение`);
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/.test(availableAt!) || Number.isNaN(Date.parse(availableAt!))) {
        fail(name, `строка ${line}: момент публикации нужен с часовым поясом`);
      }
      return { kind: "observation", date: period, availableAt: new Date(availableAt!), value: value === "withdrawn" ? null : decimal(name, line, "value", value), sourceRef: `${name}:${line}` };
    }),
  );
};

/**
 * Сохранённый ответ Bybit GET /v5/market/kline (category=spot, interval=D). Только для сверки цен
 * в памяти: в базу такие данные не пишутся, пока условия Bybit о хранении не подтверждены.
 */
export function bybitSpotKlines(symbol: string): FileParser {
  return ({ name, data }) => {
    const body = JSON.parse(data.toString("utf8")) as { retCode?: unknown; result?: { category?: unknown; symbol?: unknown; list?: unknown } };
    const r = body.result;
    if (body.retCode !== 0 || r?.category !== "spot" || r.symbol !== symbol || !Array.isArray(r.list)) return fail(name, `это не ответ Bybit по споту ${symbol}`);
    return finish(
      name,
      (r.list as unknown[]).map((row, i): RawCandle => {
        if (!Array.isArray(row) || row.length < 6 || row.some((x) => typeof x !== "string")) return fail(name, `свеча ${i + 1}: неожиданный вид`);
        const [start, open, high, low, close, volume] = row as string[];
        if (!/^\d{13}$/.test(start!) || Number(start) % DAY_MS !== 0) return fail(name, `свеча ${i + 1}: открывается не в полночь UTC`);
        const n = (column: string, v: string | undefined) => decimal(name, i + 1, column, v);
        return { kind: "candle", date: new Date(Number(start)).toISOString().slice(0, 10), open: n("open", open), high: n("high", high), low: n("low", low), close: n("close", close), volume: n("volume", volume), sourceRef: `${name}:${i + 1}` };
      }),
    );
  };
}

export interface Comparison {
  readonly common: number;
  readonly onlyFirst: readonly IsoDate[];
  readonly onlySecond: readonly IsoDate[];
  /** |close₂ / close₁ − 1| */
  readonly medianGap: number | null;
  readonly maxGap: { readonly date: IsoDate; readonly value: number } | null;
  /** Дни с расхождением больше порога. */
  readonly over: readonly { readonly date: IsoDate; readonly value: number }[];
}

/** Сверить закрытия двух источников на общем отрезке дат. Ничего не исправляет и не выбирает «верное». */
export function compareCloses(first: ReadonlyMap<IsoDate, number>, second: ReadonlyMap<IsoDate, number>, threshold: number): Comparison {
  const bounds = [first, second].map((m) => [...m.keys()].sort());
  const from = [bounds[0]![0] ?? "9999", bounds[1]![0] ?? "9999"].sort()[1]!;
  const to = [bounds[0]!.at(-1) ?? "", bounds[1]!.at(-1) ?? ""].sort()[0]!;
  const inside = (d: IsoDate) => d >= from && d <= to;
  const gaps: { date: IsoDate; value: number }[] = [];
  const onlyFirst: IsoDate[] = [];
  for (const date of bounds[0]!.filter(inside)) {
    const b = second.get(date);
    if (b === undefined) onlyFirst.push(date);
    else gaps.push({ date, value: Math.abs(b / first.get(date)! - 1) });
  }
  const sorted = [...gaps].sort((a, b) => a.value - b.value);
  return {
    common: gaps.length,
    onlyFirst,
    onlySecond: bounds[1]!.filter((d) => inside(d) && !first.has(d)),
    medianGap: sorted[Math.floor((sorted.length - 1) / 2)]?.value ?? null,
    maxGap: sorted.at(-1) ?? null,
    over: gaps.filter((g) => g.value > threshold),
  };
}

export const monthsBetween = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let d = `${from.slice(0, 7)}-01`; d.slice(0, 7) <= to.slice(0, 7); d = `${addDays(d, 32).slice(0, 7)}-01`) out.push(d.slice(0, 7));
  return out;
};
