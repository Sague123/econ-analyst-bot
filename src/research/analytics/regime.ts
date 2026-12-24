import { dailyStd, none, ok, stepsEnding, type Context } from "./features.js";
import { isDegenerate, percentileRank } from "./stats.js";
import type { Measure, Regime, TrendRegime, VolatilityRegime } from "./types.js";

/**
 * Режим = тренд × волатильность, оба правила в одну строку:
 * тренд — ход за окно в единицах его же случайного разброса σ·√окно;
 * волатильность — место текущей σ среди собственных прошлых значений инструмента.
 */
export function classifyRegime(ctx: Context): Regime {
  const r = ctx.cfg.regime;
  const trendScore = scoreTrend(ctx);
  const volatilityPercentile = rankVolatility(ctx);
  const s = trendScore.value;
  const p = volatilityPercentile.value;
  const trend: TrendRegime | null = s === null ? null : s >= r.trendThreshold ? "up" : s <= -r.trendThreshold ? "down" : "flat";
  const volatility: VolatilityRegime | null = p === null ? null : p < r.lowPercentile ? "low" : p > r.highPercentile ? "high" : "normal";
  return {
    label: trend && volatility ? `${trend}/${volatility}` : null,
    trend,
    volatility,
    trendScore,
    trendThreshold: r.trendThreshold,
    volatilityPercentile,
    lowPercentile: r.lowPercentile,
    highPercentile: r.highPercentile,
  };
}

function scoreTrend({ cfg, target, anchor }: Context): Measure {
  const w = cfg.regime.trendWindow;
  if (anchor === null) return none("no_recent_observation");
  if (anchor < w) return none("insufficient_history");
  const from = target.close(anchor - w);
  const to = target.close(anchor);
  if (from === undefined || to === undefined) return none("missing_endpoint");
  const relative = target.track.mode === "relative";
  if (relative && !(from > 0 && to > 0)) return none("non_positive_close");
  const std = dailyStd(stepsEnding(target, anchor, w), cfg.minWindowCoverage);
  if (std.value === null) return std;
  if (isDegenerate(std.value)) return none("zero_variance", std.n);
  const move = relative ? Math.log(to / from) : to - from;
  return ok(move / (std.value * Math.sqrt(w)), std.n);
}

function rankVolatility({ cfg, target, anchor }: Context): Measure {
  const { volatilityWindow: w, volatilityLookback, volatilityMinHistory } = cfg.regime;
  if (anchor === null) return none("no_recent_observation");
  if (anchor < w) return none("insufficient_history");
  // Окна, целиком лежащие в календаре: последнее — текущее, остальные — история.
  const count = Math.min(volatilityLookback, anchor - w) + 1;
  const steps = stepsEnding(target, anchor, count + w - 1);
  const std = (k: number) => dailyStd(steps.slice(k, k + w), cfg.minWindowCoverage);
  const current = std(count - 1);
  if (current.value === null) return current;
  const history: number[] = [];
  for (let k = 0; k < count - 1; k++) {
    const { value } = std(k);
    if (value !== null) history.push(value);
  }
  if (history.length < volatilityMinHistory) return none("insufficient_history", history.length);
  return ok(percentileRank(history, current.value), history.length);
}

