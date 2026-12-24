import { describe, expect, it } from "vitest";
import { CRYPTO_24X7, expectedPeriods, periodFor, TradingCalendar } from "../../src/marketdata/calendar.js";
import type { CalendarDef } from "../../src/marketdata/types.js";
import { TEST_EXCHANGE } from "../helpers/marketdata.js";

const exchange = new TradingCalendar(TEST_EXCHANGE);
const crypto = new TradingCalendar(CRYPTO_24X7);
const dates = (ps: Array<{ date: string }>) => ps.map((p) => p.date);

describe("TradingCalendar", () => {
  it("круглосуточный календарь: сессия каждый день, сутки UTC", () => {
    const s = crypto.sessions("2026-11-20", "2026-11-23");
    expect(dates(s)).toEqual(["2026-11-20", "2026-11-21", "2026-11-22", "2026-11-23"]);
    expect(s[1]!.startAt.toISOString()).toBe("2026-11-21T00:00:00.000Z");
    expect(s[1]!.endAt.toISOString()).toBe("2026-11-22T00:00:00.000Z");
  });

  it("биржа: ни выходных, ни праздника", () => {
    expect(dates(exchange.sessions("2026-11-20", "2026-11-30"))).toEqual([
      "2026-11-20",
      "2026-11-23",
      "2026-11-24",
      "2026-11-25",
      "2026-11-27",
      "2026-11-30",
    ]);
  });

  it("короткий день закрывается раньше", () => {
    expect(exchange.session("2026-11-25")!.endAt.toISOString()).toBe("2026-11-25T21:00:00.000Z");
    expect(exchange.session("2026-11-27")!.endAt.toISOString()).toBe("2026-11-27T18:00:00.000Z");
  });

  it("перевод часов сдвигает закрытие в UTC", () => {
    expect(exchange.session("2026-10-30")!.endAt.toISOString()).toBe("2026-10-30T20:00:00.000Z");
    expect(exchange.session("2026-11-02")!.endAt.toISOString()).toBe("2026-11-02T21:00:00.000Z");
  });

  it("ночная сессия открывается накануне, но относится к торговой дате", () => {
    const futures = new TradingCalendar({
      ...TEST_EXCHANGE,
      id: "TEST_FUTURES",
      exceptions: [],
      rules: [{ isoWeekdays: [1, 2, 3, 4, 5], validFrom: "2026-01-01", open: "18:00", openDayOffset: -1, close: "17:00" }],
    });
    const monday = futures.session("2026-11-23")!;
    expect(monday.startAt.toISOString()).toBe("2026-11-22T23:00:00.000Z");
    expect(monday.endAt.toISOString()).toBe("2026-11-23T22:00:00.000Z");
    expect(futures.session("2026-11-22")).toBeNull();
  });

  it("смена часов торгов действует со своей даты", () => {
    const changed = new TradingCalendar({
      ...TEST_EXCHANGE,
      exceptions: [],
      rules: [
        { isoWeekdays: [1, 2, 3, 4, 5], validFrom: "2026-01-01", validTo: "2026-11-24", open: "09:30", close: "16:00" },
        { isoWeekdays: [1, 2, 3, 4, 5], validFrom: "2026-11-25", open: "09:30", close: "17:00" },
      ],
    });
    expect(changed.session("2026-11-24")!.endAt.toISOString()).toBe("2026-11-24T21:00:00.000Z");
    expect(changed.session("2026-11-25")!.endAt.toISOString()).toBe("2026-11-25T22:00:00.000Z");
  });

  it("вне покрытия — ошибка, а не «выходной»", () => {
    expect(() => exchange.sessions("2026-12-30", "2027-01-04")).toThrow(/не покрывает 2027-01-01/);
  });

  it.each<[string, Partial<CalendarDef>, RegExp]>([
    ["неизвестный пояс", { tz: "Mars/Olympus" }, /неизвестный пояс/],
    ["закрытие раньше открытия", { rules: [{ isoWeekdays: [1], validFrom: "2026-01-01", open: "16:00", close: "09:30" }] }, /закрытие не позже открытия/],
    ["несуществующая дата", { exceptions: [{ date: "2026-02-30", hours: null, reason: "x" }] }, /неверная дата/],
    [
      "пересекающиеся правила",
      { rules: [TEST_EXCHANGE.rules[0]!, { isoWeekdays: [5], validFrom: "2026-06-01", open: "09:30", close: "13:00" }] },
      /пересекаются/,
    ],
  ])("отклоняет календарь: %s", (_name, over, message) => {
    expect(() => new TradingCalendar({ ...TEST_EXCHANGE, ...over })).toThrow(message);
  });
});

describe("expectedPeriods", () => {
  it("месяцы и кварталы отсчитываются от начала истории", () => {
    const monthly = expectedPeriods({ frequency: "monthly", historyFrom: "2025-11-01" }, crypto, "2025-12-15", "2026-03-01");
    expect(dates(monthly)).toEqual(["2026-01-01", "2026-02-01", "2026-03-01"]);
    expect(monthly[1]!.endAt.toISOString()).toBe("2026-03-01T00:00:00.000Z");
    expect(dates(expectedPeriods({ frequency: "quarterly", historyFrom: "2025-10-01" }, crypto, "2025-01-01", "2026-06-30"))).toEqual([
      "2025-10-01",
      "2026-01-01",
      "2026-04-01",
    ]);
  });

  it("недели держат свой день", () => {
    expect(dates(expectedPeriods({ frequency: "weekly", historyFrom: "2026-11-06" }, crypto, "2026-11-07", "2026-11-20"))).toEqual(["2026-11-13", "2026-11-20"]);
  });

  it("у нерегулярного ряда ожиданий нет, но дата принимается любая", () => {
    const spec = { frequency: "irregular", historyFrom: "2026-01-01" } as const;
    expect(expectedPeriods(spec, crypto, "2026-01-01", "2026-12-01")).toEqual([]);
    expect(periodFor(spec, crypto, "2026-05-03")?.date).toBe("2026-05-03");
  });

  it("даты не из расписания периода не имеют", () => {
    expect(periodFor({ frequency: "session", historyFrom: "2026-01-01" }, exchange, "2026-11-21")).toBeNull();
    expect(periodFor({ frequency: "monthly", historyFrom: "2026-01-01" }, crypto, "2026-05-02")).toBeNull();
    expect(periodFor({ frequency: "session", historyFrom: "2026-11-20" }, exchange, "2026-11-19")).toBeNull();
  });
});
