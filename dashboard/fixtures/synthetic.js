// СИНТЕТИЧЕСКИЕ fixture. Все инструменты, цены, прогнозы и события выдуманы генератором и
// не описывают никакой рынок. Прогнозы выдаются в сыром формате стенда и проходят тот же адаптер.
import { adaptRun, bundle } from "../adapter/lab.js";

export const HOLDOUT_START = "2025-11-01";
const DAY = 86_400_000;

function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.normal = () => Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());
  return next;
}

const SEGMENT_ASSETS = {
  crypto: { prefix: "SYN-CR", count: 6, vol: 0.03, allDays: true },
  tech: { prefix: "SYN-TE", count: 6, vol: 0.016, allDays: false },
  bonds: { prefix: "SYN-BD", count: 4, vol: 0.004, allDays: false },
  commodities: { prefix: "SYN-CM", count: 5, vol: 0.012, allDays: false },
};

/** Заложенные шоки: дата начала, сегмент, дней, сдвиг в единицах волатильности, доля активов. */
const SHOCKS = [
  ["2024-03-11", "crypto", 3, -3.8, 1],
  ["2024-03-13", "tech", 2, -3.4, 0.9],
  ["2024-08-05", "tech", 2, -4.2, 1],
  ["2024-08-05", "crypto", 3, -3.5, 1],
  ["2024-08-06", "bonds", 2, 3.6, 1],
  ["2024-12-18", "commodities", 2, -3.4, 0.8],
  ["2025-04-03", "tech", 4, -3.9, 1],
  ["2025-04-04", "commodities", 3, -3.6, 1],
  ["2025-04-07", "crypto", 2, -3.2, 1],
  ["2025-09-15", "crypto", 2, 3.4, 0.85],
];

function dates(from, to, allDays) {
  const out = [];
  for (let t = Date.parse(from); t <= Date.parse(to); t += DAY) {
    const weekday = new Date(t).getUTCDay();
    if (allDays || (weekday !== 0 && weekday !== 6)) out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

export function syntheticMarket() {
  const assets = [];
  let seed = 100;
  for (const [segment, spec] of Object.entries(SEGMENT_ASSETS)) {
    const axis = dates("2023-09-01", "2025-10-31", spec.allDays);
    const common = rng(seed++);
    const shared = axis.map(() => common.normal());
    for (let k = 0; k < spec.count; k++) {
      const random = rng(seed++);
      let price = 100;
      let pending = 0;
      const closes = axis.map((date, i) => {
        let move = spec.vol * (0.6 * shared[i] + 0.8 * random.normal());
        for (const [start, seg, length, size, share] of SHOCKS) {
          const offset = Math.round((Date.parse(date) - Date.parse(start)) / DAY);
          if (seg === segment && offset >= 0 && offset < length && k < Math.round(share * spec.count)) {
            move += spec.vol * size * (offset === 0 ? 1 : 0.8);
            pending += move * 0.6;
          }
        }
        if (pending !== 0 && random() < 0.3) {
          const back = pending * 0.15;
          move -= back;
          pending -= back;
        }
        price *= Math.exp(move);
        // Намеренные дыры: проверяют отказ при низком покрытии.
        const gap =
          (segment === "commodities" && date >= "2024-06-03" && date <= "2024-06-21" && k >= 2) ||
          (segment === "bonds" && k === 3 && random() < 0.03);
        return [date, gap ? null : Number(price.toFixed(4))];
      });
      assets.push({ id: `${spec.prefix}-${"ABCDEF"[k]}`, segment, closes });
    }
  }
  return { contract: "econ-dashboard-market/1", dataClass: "synthetic", holdoutStart: `${HOLDOUT_START}T00:00:00Z`, assets };
}

export function syntheticEvents() {
  const event = (id, publishedAt, shockType, segments, title) => ({
    id,
    publishedAt,
    firstSeenAt: new Date(Date.parse(publishedAt) + 4 * 60_000).toISOString(),
    source: "synthetic-fixture",
    url: null,
    title: `СИНТЕТИКА · ${title}`,
    shockType,
    segments,
  });
  return {
    contract: "econ-dashboard-events/1",
    dataClass: "synthetic",
    holdoutStart: `${HOLDOUT_START}T00:00:00Z`,
    items: [
      event("e1", "2024-03-10T14:00:00Z", "regulatory", ["crypto"], "выдуманное сообщение о регуляторе"),
      event("e2", "2024-03-13T18:30:00Z", "earnings", ["tech"], "выдуманный слабый отчёт компании"),
      event("e3", "2024-08-02T12:30:00Z", "macro", ["tech", "bonds", "crypto"], "выдуманный выход статистики занятости"),
      event("e4", "2024-08-07T06:00:00Z", "policy", ["bonds"], "выдуманный комментарий центробанка"),
      event("e5", "2024-12-18T19:00:00Z", "policy", ["commodities"], "выдуманное решение по ставке"),
      event("e6", "2025-04-02T20:00:00Z", "geopolitics", ["tech", "commodities", "crypto"], "выдуманное объявление пошлин"),
      event("e7", "2025-04-09T17:00:00Z", "geopolitics", ["tech"], "выдуманная отсрочка пошлин"),
      event("e8", "2025-09-16T09:00:00Z", "other", ["crypto"], "выдуманная новость после начала движения"),
    ],
  };
}

const FORECAST_ASSETS = ["SYN-CR-A", "SYN-CR-B", "SYN-TE-A", "SYN-TE-B", "SYN-BD-A", "SYN-BD-B", "SYN-CM-A", "SYN-CM-B"];
const MODELS = {
  zero: { version: "fixture-1", skill: 0, spread: 1.0, refuse: 0 },
  historical_median: { version: "fixture-1", skill: 0.02, spread: 1.0, refuse: 0 },
  unconditional: { version: "fixture-1", skill: 0.01, spread: 1.05, refuse: 0 },
  price_ridge: { version: "fixture-1", skill: 0.08, spread: 0.95, refuse: 0.01 },
  demo_analogs: { version: "fixture-1", skill: 0.12, spread: 0.9, refuse: 0.22 },
  demo_calibrated: { version: "fixture-1", skill: 0.1, spread: 1.0, refuse: 0.05 },
};
const Z = { 0.5: 0.6745, 0.8: 1.2816, 0.9: 1.6449 };

/** Сырые report.json, forecasts.jsonl и ledger.jsonl выдуманного прогона с горизонтом в сессиях. */
export function syntheticRun(horizon, market = syntheticMarket()) {
  const random = rng(1000 + horizon);
  const forecasts = [];
  const holdout = Date.parse(`${HOLDOUT_START}T00:00:00Z`);
  for (const id of FORECAST_ASSETS) {
    const asset = market.assets.find((a) => a.id === id);
    const closes = asset.closes.filter(([, v]) => v !== null);
    const vol = SEGMENT_ASSETS[asset.segment].vol * Math.sqrt(horizon);
    for (let i = 0; i + horizon < closes.length; i++) {
      const [date, value] = closes[i];
      if (date < "2025-01-01") continue;
      const [endDate, endValue] = closes[i + horizon];
      const asOf = Date.parse(date) + DAY + 3_600_000;
      const knownAt = Date.parse(endDate) + DAY + 3_600_000;
      const target = Math.log(endValue / value);
      const byModel = {};
      for (const [name, m] of Object.entries(MODELS)) {
        if (random() < m.refuse) {
          const reason = random() < 0.6 ? "regime_mismatch" : "insufficient_analogs";
          byModel[name] = { abstain_reason: reason, meta: { as_of: new Date(asOf).toISOString(), synthetic: true } };
          continue;
        }
        const point = name === "zero" ? 0 : m.skill * target + vol * 0.15 * random.normal();
        const intervals = [0.5, 0.8, 0.9].map((level) => ({
          level,
          low: point - Z[level] * vol * m.spread,
          high: point + Z[level] * vol * m.spread,
        }));
        const meta = { as_of: new Date(asOf).toISOString(), synthetic: true, anchor_ref: `syn:${id}:${date}:r0` };
        if (name === "demo_analogs") {
          meta.regime = random() < 0.5 ? "flat/normal" : random() < 0.5 ? "up/low" : "down/high";
        }
        const pUp = Math.min(0.9, Math.max(0.1, 0.5 + point / (3 * vol)));
        byModel[name] = { point, p_up: pUp, intervals, meta };
      }
      forecasts.push({
        stage: knownAt < holdout ? "development" : "holdout", // как в стенде: исход разработки не заходит в holdout
        instrument: id,
        as_of: new Date(asOf).toISOString(),
        fold_cutoff: `${date.slice(0, 7)}-01T00:00:00.000Z`,
        target,
        label_known_at: new Date(knownAt).toISOString(),
        forecasts: byModel,
      });
    }
  }
  const sha = `synthetic-fixture-h${horizon}`;
  const report = {
    run: { contract_version: "1", config_hash: `fixture-config-h${horizon}`, generated_at: "2025-11-01T00:00:00Z", mvlab_version: "fixture" },
    data: { kind: "synthetic", sha256: sha, series: {} },
    config: { horizon_sessions: horizon, seed: 0 },
    models: Object.fromEntries(Object.entries(MODELS).map(([n, m]) => [n, { version: m.version }])),
    final_holdout_opened: false,
    instruments: Object.fromEntries(
      FORECAST_ASSETS.map((id) => [
        id,
        {
          holdout_start: `${HOLDOUT_START}T00:00:00+00:00`,
          stages: {
            development: {
              models: { zero: { n_total: forecasts.filter((f) => f.instrument === id && f.stage === "development").length } },
            },
          },
        },
      ]),
    ),
  };
  const ledger = [{ stage: "development", config_hash: report.run.config_hash, data_sha256: sha, data_kind: "synthetic" }];
  const sidecar = {
    title: `Синтетический пример · ${horizon} сесс.`,
    segments: Object.fromEntries(FORECAST_ASSETS.map((id) => [id, market.assets.find((a) => a.id === id).segment])),
    calibrated: { demo_calibrated: { version: "fixture-1", method: "выдуманная калибровка fixture" } },
  };
  return { id: `fixture-h${horizon}`, report, forecasts, ledger, sidecar };
}

export function fixtureBundle() {
  const market = syntheticMarket();
  return bundle("fixture", [1, 5, 20].map((h) => adaptRun(syntheticRun(h, market))), market, syntheticEvents());
}
