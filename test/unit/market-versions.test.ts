import { describe, expect, it } from "vitest";
import type { RawRecord } from "../../src/marketdata/adapter.js";
import { CRYPTO_24X7, TradingCalendar } from "../../src/marketdata/calendar.js";
import {
  canonicalDecimal,
  compareDecimal,
  decide,
  normalizeRecord,
  resolveAvailability,
  type NormalizedRecord,
  type Version,
} from "../../src/marketdata/versions.js";
import { at, candle, macroSeries, observation, syntheticSeries, TEST_EXCHANGE } from "../helpers/marketdata.js";

const crypto = new TradingCalendar(CRYPTO_24X7);
const exchange = new TradingCalendar(TEST_EXCHANGE);
const NOW = at("2026-11-25T12:00:00Z");
const WINDOW = { from: "2026-11-16", to: "2026-11-25" };
const candles = syntheticSeries({ id: "C" });
const macro = macroSeries({ id: "M", availabilityPolicy: "source" });

describe("десятичные строки", () => {
  it.each([
    ["1.50", "1.5"],
    ["+007.0", "7"],
    ["-0.00", "0"],
    ["-37.630", "-37.63"],
    ["0.1", "0.1"],
  ])("%s → %s", (raw, expected) => expect(canonicalDecimal(raw)).toBe(expected));

  it.each(["", ".", "NaN", "Infinity", "1e5", "1,5", " 1", 1.5, null, undefined])("%s — не число", (v) => expect(canonicalDecimal(v)).toBeNull());

  it("сравниваются точно, без float", () => {
    expect(compareDecimal("0.1000000000000000000001", "0.1")).toBe(1);
    expect(compareDecimal("-2", "-1.5")).toBe(-1);
    expect(compareDecimal("10", "9.99")).toBe(1);
    expect(compareDecimal("1.50", "1.5")).toBe(0);
  });
});

describe("normalizeRecord", () => {
  const code = (raw: RawRecord, series = candles, calendar = crypto, now = NOW) => {
    const r = normalizeRecord(series, calendar, raw, WINDOW, now);
    return "code" in r ? r.code : "ok";
  };

  it("принимает верную свечу и отрицательную цену", () => {
    expect(code(candle("2026-11-20", "100"))).toBe("ok");
    expect(code(candle("2026-11-20", "-37.63"))).toBe("ok");
    expect(code(candle("2026-11-20", "100", { volume: null }))).toBe("ok");
  });

  it("свеча выходного дня биржи отклоняется, а у криптовалюты принимается", () => {
    const stock = syntheticSeries({ id: "S", calendarId: TEST_EXCHANGE.id });
    expect(code(candle("2026-11-21", "100"), stock, exchange)).toBe("no_period");
    expect(code(candle("2026-11-21", "100"))).toBe("ok");
  });

  it("незакрытая свеча отклоняется", () => {
    expect(code(candle("2026-11-25", "100"))).toBe("incomplete_period");
    expect(code(candle("2026-11-25", "100"), candles, crypto, at("2026-11-26T00:00:00Z"))).toBe("ok");
  });

  it.each<[string, RawRecord, string]>([
    ["high ниже close", candle("2026-11-20", "100", { high: "99" }), "invalid_ohlc"],
    ["low выше open", candle("2026-11-20", "100", { low: "101", high: "102" }), "invalid_ohlc"],
    ["отрицательный объём", candle("2026-11-20", "100", { volume: "-1" }), "invalid_ohlc"],
    ["число вместо строки", candle("2026-11-20", "100", { close: 100 as unknown as string }), "invalid_number"],
    ["нет поля объёма", candle("2026-11-20", "100", { volume: undefined as unknown as string }), "invalid_number"],
    ["вне окна", candle("2026-11-15", "100"), "out_of_window"],
    ["несуществующая дата", candle("2026-02-30", "100"), "invalid_record"],
    ["чужой тип записи", observation("2026-11-20", "1", NOW), "invalid_record"],
    ["публикация до закрытия", candle("2026-11-20", "100", { availableAt: at("2026-11-20T12:00:00Z") }), "available_too_early"],
  ])("отклоняет: %s", (_name, raw, expected) => expect(code(raw)).toBe(expected));

  it("политика source требует момент публикации", () => {
    expect(code(observation("2026-11-20", "1"), macro)).toBe("available_at_missing");
    expect(code(observation("2026-11-20", "1", at("2026-11-21T13:30:00Z")), macro)).toBe("ok");
  });

  it("явное отсутствие значения сохраняется с качеством missing", () => {
    const r = normalizeRecord(macro, crypto, observation("2026-11-20", null, at("2026-11-21T00:00:00Z")), WINDOW, NOW);
    expect(r).toMatchObject({ quality: "missing", values: { value: null } });
    expect(code({ ...observation("2026-11-20", null, at("2026-11-21T00:00:00Z")), quality: "verified" }, macro)).toBe("invalid_record");
  });
});

describe("resolveAvailability", () => {
  const rec = (claimedAt: Date | null = null) =>
    ({ period: crypto.session("2026-11-20")!, values: {}, quality: "verified", sourceRef: null, claimedAt }) satisfies NormalizedRecord;
  const lagged = syntheticSeries({ id: "L", publicationLagMs: 3_600_000 });

  it("derived — конец периода плюс задержка", () => {
    expect(resolveAvailability(lagged, rec(), NOW, false)).toEqual({ at: at("2026-11-21T01:00:00Z"), basis: "derived" });
  });

  it("открытый пропуск отменяет расчётное время: данные опоздали", () => {
    expect(resolveAvailability(lagged, rec(), NOW, true)).toEqual({ at: NOW, basis: "received" });
  });

  it("политика received — время получения", () => {
    expect(resolveAvailability({ ...lagged, availabilityPolicy: "received" }, rec(), NOW, false)).toEqual({ at: NOW, basis: "received" });
  });

  it("момент источника важнее; названный в будущем — раз получили, значит уже доступно", () => {
    const claimed = at("2026-11-22T00:00:00Z");
    expect(resolveAvailability(lagged, rec(claimed), NOW, true)).toEqual({ at: claimed, basis: "source" });
    expect(resolveAvailability(lagged, rec(at("2026-11-26T00:00:00Z")), NOW, false)).toEqual({ at: NOW, basis: "received" });
  });
});

describe("decide", () => {
  const T = (day: number) => at(`2026-11-${day}T00:00:00Z`);
  const v = (revision: number, content: string, day: number, basis: Version["basis"] = "source"): Version => ({
    revision,
    content,
    availableAt: T(day),
    basis,
    receivedAt: T(day),
  });
  const inserted = (d: ReturnType<typeof decide>) => (d.action === "insert" ? [d.version.revision, d.version.availableAt.getUTCDate(), d.version.basis] : d.action);

  it("первая версия получает revision 0", () => {
    expect(inserted(decide([], { content: "A", at: T(10), basis: "derived" }, T(20)))).toEqual([0, 10, "derived"]);
  });

  it("изменение без даты пересмотра известно только с момента получения", () => {
    expect(inserted(decide([v(0, "A", 10, "derived")], { content: "B", at: T(10), basis: "derived" }, T(20)))).toEqual([1, 20, "received"]);
  });

  it("возврат к прежнему значению — тоже пересмотр", () => {
    expect(inserted(decide([v(0, "A", 10), v(1, "B", 12, "received")], { content: "A", at: T(10), basis: "derived" }, T(20)))).toEqual([2, 20, "received"]);
  });

  it("винтажи источника встают на своё время в любом порядке прихода", () => {
    const later = [v(0, "B", 15)];
    expect(inserted(decide(later, { content: "A", at: T(10), basis: "source" }, T(20)))).toEqual([1, 10, "source"]);
    expect(inserted(decide([v(0, "A", 10)], { content: "B", at: T(15), basis: "source" }, T(20)))).toEqual([1, 15, "source"]);
  });

  it("винтаж с прежним значением — дубль", () => {
    expect(decide([v(0, "A", 10)], { content: "A", at: T(15), basis: "source" }, T(20)).action).toBe("duplicate");
  });

  it("молча переписанный последний винтаж действует с получения, и повтор его не плодит", () => {
    const existing = [v(0, "A", 10)];
    const d = decide(existing, { content: "B", at: T(10), basis: "source" }, T(20));
    expect(inserted(d)).toEqual([1, 20, "received"]);
    const after = [...existing, ...(d.action === "insert" ? [d.version] : [])];
    expect(decide(after, { content: "B", at: T(10), basis: "source" }, T(21)).action).toBe("duplicate");
  });

  it("переписанный старый винтаж не вытесняет новый", () => {
    expect(decide([v(0, "A", 10), v(1, "B", 15)], { content: "C", at: T(10), basis: "source" }, T(20)).action).toBe("conflict");
  });
});
