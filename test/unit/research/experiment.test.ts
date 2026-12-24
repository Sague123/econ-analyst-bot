import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { computeSnapshot, findAnalogs, type Observation } from "../../../src/research/analytics/index.js";
import { coreConfig, labConfig, readProtocol } from "../../../src/research/validation/index.js";
import { after, COIN, cryptoCalendar, series, walk } from "../../helpers/synthetic-market.js";

const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const [v1, v2] = await Promise.all(["research/protocol-v1.json", "research/protocol-v2-volume.json"].map(readProtocol));

describe("эксперимент v2-volume: регистрация", () => {
  it("от v1 отличается только именем и одним признаком", () => {
    const strip = (file: string) => {
      const p = json(file);
      const { features } = p.core.analogs;
      delete p.id;
      delete p.core.analogs.features;
      return { p, features };
    };
    const [a, b] = [strip("research/protocol-v1.json"), strip("research/protocol-v2-volume.json")];
    expect(b.p).toEqual(a.p);
    expect(b.features).toEqual([...a.features, "volume_ratio:20"]);
    for (const h of v1!.horizons) expect(labConfig(v2!, v2!.instruments[0]!, h, null)).toEqual(labConfig(v1!, v1!.instruments[0]!, h, null));
  });

  it("хеши записаны до расчёта", () => {
    const e = json("research/experiment-v2-volume.json");
    expect([e.baseline.sha256, e.candidate.sha256]).toEqual([v1!.sha256, v2!.sha256]);
    // Правка правила или протокола после результата — новый эксперимент с новым именем, а не новый хеш здесь.
    expect(v2!.sha256).toBe("9575bfcd2362f2e7355ef27b2b4dcb0ff987213e4dc85a93b51ee184258e244c");
    expect(e.familySize).toBe(36);
  });
});

describe("volume_ratio:20 на момент прогноза", () => {
  const N = 420;
  const calendar = cryptoCalendar("2023-01-01", "2024-12-31");
  const volumes: number[] = Array.from({ length: N }, (_, i) => 100 + ((i * 37) % 50));
  const all = series(COIN, calendar, walk(N, 3), { volumes });
  const cfg = coreConfig(v2!, v2!.horizons[0]!);
  const at = (i: number) => after(calendar, i);
  const ratio = (observations: readonly Observation[], asOf: Date) => computeSnapshot({ targetId: COIN, asOf, observations, calendar }, cfg).features["volume_ratio:20"]!;
  const expected = (i: number) => volumes[i]! / (volumes.slice(i - 20, i).reduce((s, x) => s + x, 0) / 20);

  it("текущая сессия к среднему 20 предыдущих; будущий объём ничего не меняет", () => {
    expect(ratio(all, at(300))).toEqual({ value: expect.closeTo(expected(300), 12), n: 20 });
    const spoiled = all.map((o) => (o.availableAt > at(300) ? { ...o, volume: 1e9 } : o));
    expect(ratio(spoiled, at(300))).toEqual(ratio(all, at(300)));
    const input = { targetId: COIN, asOf: at(300), calendar };
    expect(findAnalogs({ ...input, observations: spoiled }, cfg)).toEqual(findAnalogs({ ...input, observations: all }, cfg));
  });

  it("исправленный объём действует только с момента публикации", () => {
    const fixed = { ...all[300]!, volume: 5000, availableAt: at(303) };
    expect(ratio([...all, fixed], at(300))).toEqual(ratio(all, at(300)));
    expect(ratio([...all, fixed], at(303)).value).not.toBeCloseTo(expected(303), 6);
  });

  it("нет объёма сессии или нужной доли окна — причина, а не ноль", () => {
    const without = (...days: number[]) => all.map((o, i) => {
      const { volume, ...rest } = o;
      return days.includes(i) ? rest : { ...rest, volume: volume! };
    });
    expect(ratio(without(300), at(300))).toEqual({ value: null, n: 0, reason: "missing_volume" });
    expect(ratio(without(281, 282, 283, 284), at(300)).n).toBe(16);
    expect(ratio(without(281, 282, 283, 284, 285), at(300))).toEqual({ value: null, n: 15, reason: "insufficient_coverage" });
    expect(findAnalogs({ targetId: COIN, asOf: at(300), calendar, observations: without(300) }, cfg)).toMatchObject({
      status: "refused", reasons: [{ code: "current_features_unavailable", detail: expect.stringContaining("volume_ratio:20") }],
    });
  });
});
