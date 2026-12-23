/**
 * Аналитическое ядро: признаки, режим рынка и исторические аналоги.
 * Чистые функции: результат зависит только от аргументов, часы и сеть не читаются.
 */
import { searchAnalogs } from "./analogs.js";
import { resolveConfig, type AnalyticsConfig, type AnalyticsConfigOverrides } from "./config.js";
import { contextAt, featurePlan, qualityOf } from "./features.js";
import { buildPanel, SeriesView, type Panel } from "./panel.js";
import { classifyRegime } from "./regime.js";
import type { AnalogResult, AnalyticsInput, MarketSnapshot } from "./types.js";

/** Признаки и режим инструмента на asOf. */
export function computeSnapshot(input: AnalyticsInput, overrides?: AnalyticsConfigOverrides): MarketSnapshot {
  const cfg = resolveConfig(overrides);
  return snapshot(input, buildPanel(input, cfg.benchmarks), cfg);
}

/** Исторические аналоги текущей ситуации с исходами — или отказ с причинами. */
export function findAnalogs(input: AnalyticsInput, overrides?: AnalyticsConfigOverrides): AnalogResult {
  const cfg = resolveConfig(overrides);
  const panel = buildPanel(input, cfg.benchmarks);
  return searchAnalogs(panel, cfg, snapshot(input, panel, cfg));
}

function snapshot(input: AnalyticsInput, panel: Panel, cfg: AnalyticsConfig): MarketSnapshot {
  const ctx = contextAt(panel, cfg, panel.asOf);
  const views = [ctx.target, ...[...panel.pairs.values()].map((p) => new SeriesView(p.b, panel.asOf))];
  const quality = views.map((v) => qualityOf(v, cfg));
  return {
    targetId: input.targetId,
    asOf: input.asOf,
    anchorDate: quality[0]!.anchorDate,
    features: Object.fromEntries([...featurePlan(cfg)].map(([key, f]) => [key, f(ctx)])),
    regime: classifyRegime(ctx),
    quality,
  };
}

export { buildCryptoCalendar, buildDailyCalendar, type DailyCalendarSpec } from "./calendar.js";
export { DEFAULT_CONFIG, resolveConfig, type AnalogConfig, type AnalyticsConfig, type AnalyticsConfigOverrides, type RegimeConfig } from "./config.js";
export * from "./types.js";
