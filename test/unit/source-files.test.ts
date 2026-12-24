import { mkdtemp, readFile, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Limiter } from "../../src/common/limiter.js";
import {
  binanceSpotKlines,
  bybitSpotKlines,
  compareCloses,
  dailyCandlesCsv,
  FileArchive,
  NYSE_SPECIAL,
  parseChecksum,
  sha256Of,
  TradingCalendar,
  treasuryCurveCsv,
  vintageCsv,
  XNYS,
} from "../../src/marketdata/index.js";
import { archivePeriods, BinanceVisionClient, labConfig, parseProtocol, readProtocol } from "../../src/research/validation/index.js";
import { FakeClock, MemoryHealth, silentLog, startServer } from "../helpers/fakes.js";
import { bars, candlesCsv, curveCsv, klineFile, klineRow, makeZip, sessionDates } from "../helpers/source-files.js";

/** Файлы здесь придуманы в формате источников: настоящих данных в тестах нет. */

const buf = (s: string) => Buffer.from(s);
const btc = binanceSpotKlines("BTCUSDT");

describe("архив Binance", () => {
  const month = bars(sessionDates("crypto", "2024-01-01", "2024-01-31"), 1, 0.03);

  it("месячный файл: даты, строки-числа и ссылка на строку", () => {
    const p = btc(klineFile("BTCUSDT", "2024-01", month));
    expect(p).toMatchObject({ from: "2024-01-01", to: "2024-01-31" });
    expect(p.records).toHaveLength(31);
    expect(p.records[2]).toMatchObject({ kind: "candle", date: "2024-01-03", close: String(Number(month[2]!.close)), sourceRef: "BTCUSDT-1d-2024-01.csv:3" });
  });

  it("микросекунды 2025 года и миллисекунды до него дают одни и те же сутки", () => {
    const days = bars(["2024-12-31", "2025-01-01"], 2, 0.03);
    expect(klineRow(days[0]!).split(",")[0]).toHaveLength(13);
    expect(klineRow(days[1]!).split(",")[0]).toHaveLength(16);
    expect(btc(klineFile("BTCUSDT", "2024-12-31", [days[0]!])).records[0]!.date).toBe("2024-12-31");
    expect(btc(klineFile("BTCUSDT", "2025-01-01", [days[1]!])).records[0]!.date).toBe("2025-01-01");
  });

  it("пропущенный день не заполняется: файл отвечает за весь месяц", () => {
    const p = btc(klineFile("BTCUSDT", "2024-01", month.filter((b) => b.date !== "2024-01-10")));
    expect(p.records).toHaveLength(30);
    expect([p.from, p.to]).toEqual(["2024-01-01", "2024-01-31"]);
  });

  it.each([
    ["чужой символ", { ...klineFile("ETHUSDT", "2024-01", month) }, /ожидалось имя/],
    ["обрезанный архив", { name: "BTCUSDT-1d-2024-01.zip", data: klineFile("BTCUSDT", "2024-01", month).data.subarray(0, 300) }, /zip/],
    ["день из другого месяца", klineFile("BTCUSDT", "2024-02", month), /вне периода/],
    ["повтор дня", klineFile("BTCUSDT", "2024-01", [...month, month[0]!]), /две записи/],
    ["не полночь", { name: "BTCUSDT-1d-2024-01.zip", data: makeZip([{ name: "BTCUSDT-1d-2024-01.csv", data: klineRow(month[0]!).replace(/^\d+/, String(Date.parse("2024-01-01T01:00:00Z"))) }]) }, /не в полночь/],
    ["чужой CSV внутри", { name: "BTCUSDT-1d-2024-01.zip", data: makeZip([{ name: "x.csv", data: "" }]) }, /тем же именем/],
  ])("%s — ошибка всего файла", (_, file, message) => {
    expect(() => btc(file)).toThrow(message);
  });

  it("испорченный байт внутри zip замечен", () => {
    const f = { name: "BTCUSDT-1d-2024-01.zip", data: makeZip([{ name: "BTCUSDT-1d-2024-01.csv", data: klineRow(month[0]!) }], true) };
    f.data[60] = f.data[60]! ^ 1;
    expect(() => btc(f)).toThrow(/контрольная сумма/);
  });

  it("периоды: месяц целиком — месячный файл, остаток — по дням, сегодняшнего нет", () => {
    expect(archivePeriods("2024-01-05", "2024-12-31", "2024-03-03")).toEqual(["2024-01", "2024-02", "2024-03-01", "2024-03-02"]);
    expect(archivePeriods("2024-01-01", "2024-01-31", "2024-06-01")).toEqual(["2024-01"]);
    expect(archivePeriods("2024-02-10", "2024-02-12", "2024-06-01")).toEqual(["2024-02-10", "2024-02-11", "2024-02-12"]);
  });

  it("клиент: сначала хеш, готовый файл повторно не качается, 404 — это «нет файла»", async () => {
    const f = klineFile("BTCUSDT", "2024-01", month);
    const server = await startServer((req, res) => {
      if (!req.url!.startsWith("/data/spot/monthly/klines/BTCUSDT/1d/BTCUSDT-1d-2024-01.zip")) return void res.writeHead(404).end();
      res.end(req.url!.endsWith(".CHECKSUM") ? f.checksum : f.data);
    });
    try {
      const clock = new FakeClock(Date.parse("2024-06-01"));
      const client = new BinanceVisionClient(
        { limiter: new Limiter("binance_vision", { requests: [{ limit: 5, intervalMs: 1000 }] }, { clock }), health: new MemoryHealth(), log: silentLog, userAgent: "test", clock },
        server.url,
      );
      expect(await client.file("BTCUSDT", "2024-01")).toEqual(f);
      expect(await client.file("BTCUSDT", "2024-01", async () => f.data)).toEqual(f);
      expect(await client.file("BTCUSDT", "2024-02")).toBeNull();
      expect(server.requests.map((r) => r.url.split("/").at(-1))).toEqual(["BTCUSDT-1d-2024-01.zip.CHECKSUM", "BTCUSDT-1d-2024-01.zip", "BTCUSDT-1d-2024-01.zip.CHECKSUM", "BTCUSDT-1d-2024-02.zip.CHECKSUM"]);
    } finally {
      await server.close();
    }
  });
});

describe("Treasury, ETF и макроряды", () => {
  it("кривая: нужный срок, порядок дат любой, пустая ячейка — «нет значения»", () => {
    const f = curveCsv("r.csv", [{ date: "2024-01-02", value: "-0.05" }, { date: "2024-01-03", value: "N/A" }]);
    expect(treasuryCurveCsv("10 YR")(f).records.map((r) => [r.date, r.kind === "observation" && r.value])).toEqual([["2024-01-02", "-0.05"], ["2024-01-03", null]]);
    expect(() => treasuryCurveCsv("2 YR")(f)).toThrow(/нет колонки/);
    expect(treasuryCurveCsv("10 Yr")({ name: "n.csv", data: buf("date,10 year\n2024-01-02,3.95") }).records[0]).toMatchObject({ value: "3.95" });
    expect(() => treasuryCurveCsv("10 YR")({ name: "n.csv", data: buf("Date,10 YR\n13/45/2024,1") })).toThrow(/неверная дата/);
  });

  it("ETF: берутся цены без поправок, порядок колонок любой, дата Tiingo понятна", () => {
    const [bar] = bars(["2024-01-02"], 3, 0.01);
    expect(dailyCandlesCsv(candlesCsv("SPY.csv", [bar!])).records[0]).toMatchObject({ close: String(Number(bar!.close)), sourceRef: "SPY.csv:2" });
    const iso = { name: "t.csv", data: buf("date,open,high,low,close,volume\n2024-01-02T00:00:00.000Z,1,2,1,2,5") };
    expect(dailyCandlesCsv(iso).records[0]!.date).toBe("2024-01-02");
    expect(() => dailyCandlesCsv({ name: "t.csv", data: buf("date,open,high,low,adjclose,volume\n2024-01-02,1,2,1,2,5") })).toThrow(/колонка close/);
    expect(() => dailyCandlesCsv({ name: "t.csv", data: buf("date,open,high,low,close,volume\n2024-01-02,1,2,1,,5") })).toThrow(/не число/);
  });

  it("винтажи: ранняя оценка, пересмотр и отзыв — отдельные записи; без пояса — ошибка", () => {
    const p = vintageCsv({ name: "v.csv", data: buf("period,available_at,value\n2024-01-01,2024-01-20T13:30:00Z,2.0\n2024-01-01,2024-02-15T08:30:00-05:00,2.1\n2024-01-01,2024-03-01T00:00:00Z,withdrawn") });
    expect(p.records.map((r) => [r.availableAt!.toISOString(), r.kind === "observation" && r.value])).toEqual([
      ["2024-01-20T13:30:00.000Z", "2"],
      ["2024-02-15T13:30:00.000Z", "2.1"],
      ["2024-03-01T00:00:00.000Z", null],
    ]);
    expect(() => vintageCsv({ name: "v.csv", data: buf("period,available_at,value\n2024-01-01,2024-01-20T13:30:00,2.0") })).toThrow(/часовым поясом/);
  });
});

describe("сверка с Bybit", () => {
  const reply = (over: object = {}) => ({
    name: "b.json",
    data: buf(JSON.stringify({ retCode: 0, result: { category: "spot", symbol: "BTCUSDT", list: [["1704240000000", "1", "3", "1", "2", "5", "9"], ["1704153600000", "1", "2", "1", "1", "5", "9"]], ...over } })),
  });
  it("разбирает только спот и только полночь UTC", () => {
    expect(bybitSpotKlines("BTCUSDT")(reply()).records.map((r) => r.date)).toEqual(["2024-01-02", "2024-01-03"]);
    expect(() => bybitSpotKlines("BTCUSDT")(reply({ category: "linear" }))).toThrow(/не ответ Bybit по споту/);
    expect(() => bybitSpotKlines("BTCUSDT")(reply({ list: [["1704160000000", "1", "2", "1", "1", "5"]] }))).toThrow(/полночь/);
  });
  it("расхождения считаются только на общих датах", () => {
    const c = compareCloses(new Map([["2024-01-01", 100], ["2024-01-02", 100], ["2024-01-03", 100], ["2024-01-04", 100]]), new Map([["2024-01-02", 101], ["2024-01-04", 100]]), 0.005);
    expect(c).toMatchObject({ common: 2, onlyFirst: ["2024-01-03"], onlySecond: [], over: [{ date: "2024-01-02" }] });
    expect(c.maxGap!.value).toBeCloseTo(0.01, 12);
    expect(compareCloses(new Map(), new Map([["2024-01-02", 1]]), 0.1)).toMatchObject({ common: 0, maxGap: null, medianGap: null });
  });
});

describe("календарь NYSE", () => {
  const cal = new TradingCalendar(XNYS);
  const close = (d: string) => cal.sessions(d, d)[0]?.endAt.toISOString() ?? null;
  it("праздники, траур и ураган — без сессии; короткий день — до 13:00; зима и лето", () => {
    for (const d of [...Object.keys(NYSE_SPECIAL), "2024-03-29", "2021-12-24", "2022-06-20", "2024-06-19", "2026-07-03"]) expect(close(d)).toBeNull();
    expect(close("2024-11-29")).toBe("2024-11-29T18:00:00.000Z");
    expect(close("2024-07-03")).toBe("2024-07-03T17:00:00.000Z");
    expect(close("2024-01-02")).toBe("2024-01-02T21:00:00.000Z");
    expect(close("2024-07-02")).toBe("2024-07-02T20:00:00.000Z");
    expect(close("2021-12-31")).toBe("2021-12-31T21:00:00.000Z"); // Новый год 2022 — суббота, пятница рабочая
  });
  it("число сессий по годам совпадает с exchange_calendars", () => {
    expect(cal.sessions("2005-01-01", "2028-12-31")).toHaveLength(6036);
    expect([2008, 2012, 2020, 2024, 2025].map((y) => cal.sessions(`${y}-01-01`, `${y}-12-31`).length)).toEqual([253, 250, 253, 252, 250]);
  });
});

describe("архив файлов и протокол", () => {
  it("файл лежит под своим хешем, повтор ничего не меняет, порча заметна", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "archive-"));
    try {
      const a = new FileArchive(dir);
      const sha = await a.put("s", buf("данные"));
      expect(sha).toBe(sha256Of(buf("данные")));
      expect(await a.put("s", buf("данные"))).toBe(sha);
      expect((await a.read("s", sha)).toString()).toBe("данные");
      const file = a.pathOf("s", sha);
      await chmod(file, 0o644);
      await writeFile(file, "подмена");
      await expect(a.put("s", buf("данные"))).rejects.toThrow(/архив повреждён/);
      expect((await readFile(file)).toString()).toBe("подмена");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    expect(parseChecksum(`${"a".repeat(64)}  x.zip`, "x.zip")).toBe("a".repeat(64));
    expect(parseChecksum(`${"a".repeat(64)}  y.zip`, "x.zip")).toBeNull();
  });

  it("протокол v1 читается, его хеш зафиксирован", async () => {
    const p = await readProtocol("research/protocol-v1.json");
    // Правка протокола после просмотра результатов — это новый файл protocol-v2.json, а не новый хеш здесь.
    expect(p.sha256).toBe("405472554662603e05126439ab6d411257f7e635e185d5431708db659e66f48e");
    expect(p.horizons.map((h) => h.sessions)).toEqual([1, 5, 20]);
    expect(labConfig(p, p.instruments[0]!, p.horizons[2]!, null)).toMatchObject({ horizon_sessions: 20, planned_comparisons: 24, fee_bps: 10, slippage_bps: 5, max_abstain_rate: 0.5 });
    const raw = JSON.parse(await readFile("research/protocol-v1.json", "utf8")) as { lab: object };
    expect(() => parseProtocol({ ...raw, lab: { ...raw.lab, embargo_days: 0 } })).toThrow(/embargo_days/);
  });
});
