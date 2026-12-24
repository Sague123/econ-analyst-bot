import { crc32, deflateRawSync } from "node:zlib";
import { CRYPTO_24X7, sha256Of, TradingCalendar, XNYS, type SourceFile } from "../../src/marketdata/index.js";
import { gaussian, rng, walk } from "./synthetic-market.js";

/** СИНТЕТИЧЕСКИЕ файлы в формате настоящих источников. Цены — случайное блуждание. */

export function makeZip(entries: readonly { name: string; data: Buffer | string }[], store = false): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const data = Buffer.from(e.data);
    const body = store ? data : deflateRawSync(data);
    const name = Buffer.from(e.name);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(store ? 0 : 8, 4);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(body.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(name.length, 22);
    const sig = (n: number) => Buffer.from(Uint32Array.of(n).buffer);
    parts.push(sig(0x04034b50), common, name, body);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    central.push(sig(0x02014b50), Buffer.from([20, 0]), common, tail, name);
    offset += 30 + name.length + body.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

export interface Bar {
  date: string;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
}

export function bars(dates: readonly string[], seed: number, vol: number, start = 100): Bar[] {
  const closes = walk(dates.length, seed, vol).map((c) => (c * start) / 100);
  const g = gaussian(rng(seed + 1));
  return dates.map((date, i) => {
    const close = closes[i]!;
    const open = closes[i - 1] ?? close;
    const wick = 1 + Math.abs(g()) * vol * 0.5;
    const f = (x: number) => x.toFixed(2);
    return { date, open: f(open), high: f(Math.max(open, close) * wick), low: f(Math.min(open, close) / wick), close: f(close), volume: f(1000 + 100 * Math.abs(g())) };
  });
}

export const klineRow = (b: Bar): string => {
  const at = Date.parse(b.date);
  const [open, close] = b.date >= "2025-01-01" ? [`${at}000`, `${at + 86_400_000 - 1}999`] : [`${at}`, `${at + 86_400_000 - 1}`];
  return [open, b.open, b.high, b.low, b.close, b.volume, close, "0", "1", "0", "0", "0"].join(",");
};

export function klineFile(symbol: string, period: string, rows: readonly Bar[]): SourceFile {
  const stem = `${symbol}-1d-${period}`;
  const data = makeZip([{ name: `${stem}.csv`, data: `${rows.map(klineRow).join("\n")}\n` }]);
  return { name: `${stem}.zip`, data, checksum: `${sha256Of(data)}  ${stem}.zip\n` };
}

export const candlesCsv = (name: string, rows: readonly Bar[]): SourceFile => ({
  name,
  data: Buffer.from(["date,close,high,low,open,volume,adjClose", ...rows.map((b) => `${b.date},${b.close},${b.high},${b.low},${b.open},${b.volume},1`)].join("\n")),
});

/** Как у Treasury: свежие даты сверху, несколько сроков. */
export const curveCsv = (name: string, rows: readonly { date: string; value: string }[]): SourceFile => ({
  name,
  data: Buffer.from(['Date,"5 YR","7 YR","10 YR","20 YR","30 YR"', ...[...rows].reverse().map(({ date, value }) => `${date.slice(5, 7)}/${date.slice(8)}/${date.slice(0, 4)},0.1,0.2,${value},0.4,0.5`)].join("\r\n")),
});

export const sessionDates = (calendar: "crypto" | "nyse", from: string, to: string): string[] =>
  new TradingCalendar(calendar === "crypto" ? CRYPTO_24X7 : XNYS).sessions(from, to).map((s) => s.date);

/** Три источника настоящего размера: BTC помесячно, SPY одним файлом, реальная ставка по годам. */
export function syntheticSourceFiles(to: string): { btc: SourceFile[]; spx: SourceFile[]; real10y: SourceFile[] } {
  const group = (rows: readonly Bar[], key: (d: string) => string) => {
    const by = new Map<string, Bar[]>();
    for (const b of rows) by.set(key(b.date), [...(by.get(key(b.date)) ?? []), b]);
    return [...by];
  };
  const btc = bars(sessionDates("crypto", "2017-08-17", to), 11, 0.035, 4000);
  const spx = bars(sessionDates("nyse", "2010-01-04", to), 12, 0.011, 113);
  const g = gaussian(rng(13));
  let rate = 1.5;
  const rates = sessionDates("nyse", "2010-01-04", to).map((date) => ({ date, open: "", high: "", low: "", volume: "", close: (rate += 0.04 * g()).toFixed(2) }));
  return {
    btc: group(btc, (d) => d.slice(0, 7)).map(([month, rows]) => klineFile("BTCUSDT", month, rows)),
    spx: [candlesCsv("SPY.csv", spx)],
    real10y: group(rates, (d) => d.slice(0, 4)).map(([year, rows]) => curveCsv(`par-real-yield-${year}.csv`, rows.map((r) => ({ date: r.date, value: r.close })))),
  };
}
