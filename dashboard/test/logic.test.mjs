import { test } from "node:test";
import assert from "node:assert/strict";
import { compare, filterRows, modelMetrics } from "../web/lib/metrics.js";
import { analyse, segmentDays, DEFAULTS } from "../web/lib/anomalies.js";
import { around } from "../web/lib/events.js";
import { syntheticMarket } from "../fixtures/synthetic.js";

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} != ${b}`);
const ok = (point, low, high) => ({ status: "ok", point, pUp: 0.75, intervals: [{ level: 0.8, low, high }] });
const no = { status: "refused", reason: "x" };
const row = (day, actual, forecasts) => ({ instrument: "A", asOf: `${day}T01:00:00.000Z`, actual, forecasts });
const experiment = {
  instruments: [{ id: "A", segment: "tech" }],
  models: [{ id: "base", baseline: true, calibrated: false }, { id: "m", baseline: false, calibrated: true }],
  rows: [
    row("2025-01-01", 0.02, { base: ok(0, -0.1, 0.1), m: ok(0.01, 0, 0.015) }),
    row("2025-01-02", -0.01, { base: ok(0, -0.1, 0.1), m: ok(0.01, -0.02, 0.02) }),
    row("2025-01-03", 0.05, { base: ok(0, -0.1, 0.1), m: no }),
  ],
};

test("метрики по ledger, посчитанные вручную", () => {
  const m = modelMetrics(experiment.rows, experiment.models[1]);
  assert.equal(m.n, 2);
  near(m.refusalRate, 1 / 3);
  near(m.mae, 0.015);
  near(m.direction, 0.5);
  near(m.coverage[0.8], 0.5);
  assert.equal(m.coverage[0.5], null, "интервала такого уровня нет — числа нет");
  near(m.brier, (0.25 ** 2 + 0.75 ** 2) / 2);
  const base = modelMetrics(experiment.rows, experiment.models[0]);
  assert.equal(base.direction, null, "у нулевого прогноза направления нет");
  assert.equal(base.brier, null, "не калиброван");
});

test("сравнение только на общих датах", () => {
  const c = compare(experiment.rows, experiment, "m");
  assert.equal(c.n, 2);
  near(c.table[0].mae, 0.015);
  near(c.table[0].skill, 0);
});

test("пустая выборка не даёт нулей вместо метрик", () => {
  const rows = filterRows(experiment, { from: "2030-01-01" });
  const m = modelMetrics(rows, experiment.models[1]);
  assert.deepEqual([m.mae, m.direction, m.brier, m.refusalRate, m.coverage[0.8]], [null, null, null, null, null]);
  assert.equal(filterRows(experiment, { segment: "bonds" }).length, 0);
});

/** Ровный шум ±0.1% и общий обвал на 100-й сессии с последующим возвратом на 103-й. */
function world(count = 4, { gap = 0 } = {}) {
  return Array.from({ length: count }, (_, k) => {
    let price = 100;
    const closes = Array.from({ length: 130 }, (_, i) => {
      const date = new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10);
      price *= Math.exp(i === 100 ? -0.05 : i === 103 ? 0.06 : (i % 2 ? 0.001 : -0.001));
      return [date, i >= 100 && k < gap ? null : price];
    });
    return { id: `a${k}`, segment: "tech", closes };
  });
}

test("эпизод: начало, breadth, восстановление", () => {
  const { episodes } = analyse({ assets: world() });
  assert.equal(episodes[0].start, "2025-04-11");
  assert.equal(episodes[0].direction, -1);
  assert.equal(episodes[0].breadth, 1);
  assert.equal(episodes[0].synchrony, 1);
  assert.deepEqual(episodes[0].recovery, { status: "recovered", sessions: 3 });
});

test("низкое покрытие и малый сегмент — недоступно, а не ноль", () => {
  const thin = analyse({ assets: world(4, { gap: 2 }) }).segments.tech;
  assert.equal(thin.days[100].available, false);
  assert.equal(thin.days[100].breadth, undefined);
  assert.deepEqual(thin.episodes, []);
  const small = analyse({ assets: world(2) }).segments.tech;
  assert.equal(small.status, "too_few_assets");
  assert.equal(analyse(null).segments.crypto.status, "too_few_assets");
});

test("оценка дня не зависит от будущего", () => {
  const market = syntheticMarket().assets.filter((a) => a.segment === "tech");
  const full = segmentDays(market, DEFAULTS);
  const cut = segmentDays(market.map((a) => ({ ...a, closes: a.closes.slice(0, 300) })), DEFAULTS);
  assert.deepEqual(cut, full.slice(0, 300));
});

test("fixture: заложенный общий шок найден и распространение отмечено", () => {
  const { episodes } = analyse(syntheticMarket());
  const tech = episodes.find((e) => e.segment === "tech" && e.start === "2024-08-05");
  assert.ok(tech.spread.some((s) => s.segment === "bonds" && s.lagDays === 1));
  assert.ok(tech.repeats.count >= 2);
});

test("события: порядок относительно начала, в день начала он неизвестен", () => {
  const episode = { start: "2025-03-10", segment: "tech" };
  const at = (publishedAt) => ({ publishedAt, segments: ["tech"] });
  const got = around(episode, [at("2025-03-09T22:00:00Z"), at("2025-03-10T15:00:00Z"), at("2025-03-11T03:00:00Z"), at("2025-04-01T00:00:00Z")], 5);
  assert.deepEqual(got.map((e) => [e.timing, e.hours]), [["before", 2], ["same_day", 0], ["after", 3]]);
  assert.deepEqual(around(episode, undefined), []);
});
