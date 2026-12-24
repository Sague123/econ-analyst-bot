import { DAY_MS, lastClosedSession } from "./calendar.js";
import type { AnalyticsConfig } from "./config.js";
import { contextAt, featurePlan, horizonChange } from "./features.js";
import { SeriesView, type Panel } from "./panel.js";
import { classifyRegime } from "./regime.js";
import { distribution, isDegenerate, mean, sampleStd } from "./stats.js";
import {
  AnalyticsInputError,
  type Analog,
  type AnalogCoverage,
  type AnalogResult,
  type ExclusionReason,
  type MarketSnapshot,
  type Refusal,
  type RefusalCode,
  type RegimeLabel,
} from "./types.js";

interface Episode {
  readonly t: number;
  /** Номер опорной сессии в календаре цели. */
  readonly from: number;
  readonly features: readonly number[];
  /** Считается только для отобранных: это самая дорогая часть. */
  readonly regime: () => RegimeLabel | null;
  readonly outcome: number;
  readonly outcomeFrom: string;
  readonly outcomeTo: string;
}

export function searchAnalogs(panel: Panel, cfg: AnalyticsConfig, current: MarketSnapshot): AnalogResult {
  const a = cfg.analogs;
  const keys = a.features;
  const { episodes, excluded, eligible } = collectEpisodes(panel, cfg);

  const reasons: Refusal[] = [];
  const refuse = (code: RefusalCode, detail: string) => void reasons.push({ code, detail });
  const base = { targetId: current.targetId, asOf: current.asOf, horizonDays: a.horizonDays, ...(a.horizonSessions === undefined ? {} : { horizonSessions: a.horizonSessions }), current, predictiveValue: "not_established" } as const;
  const coverage = (withinMaxDistance = 0, selected: readonly Analog[] = []): AnalogCoverage => ({
    episodes,
    eligible: eligible.length,
    eligibleShare: episodes === 0 ? 0 : eligible.length / episodes,
    excluded,
    firstEligible: eligible[0] ? new Date(eligible[0].t) : null,
    lastEligible: eligible.length ? new Date(eligible.at(-1)!.t) : null,
    withinMaxDistance,
    selected: selected.length,
    regimeMatchShare: matchShare(selected, current),
  });

  // 1. Текущая ситуация: без полного набора признаков сравнивать не с чем.
  const missing = keys.flatMap((k) => {
    const f = current.features[k]!;
    return f.value === null ? [`${k} (${f.reason})`] : [];
  });
  if (current.anchorDate === null) refuse("no_recent_observation", `нет цены за последние ${cfg.maxStaleSessions + 1} завершённых сессий`);
  else if (missing.length) refuse("current_features_unavailable", missing.join(", "));
  if (current.anchorDate !== null && a.minRegimeMatchShare > 0 && current.regime.label === null) {
    refuse("current_regime_unknown", "режим сейчас не определён, сравнить режимы нельзя");
  }

  // 2. Масштаб — только по прошлым эпизодам, текущая ситуация в него не входит.
  const scale = keys.map((_, f) => {
    const xs = eligible.map((e) => e.features[f]!);
    return xs.length < 2 ? { mean: NaN, std: NaN } : { mean: mean(xs), std: sampleStd(xs) };
  });
  if (eligible.length < a.minScalingSample) {
    refuse("insufficient_scaling_sample", `пригодных эпизодов ${eligible.length}, нужно от ${a.minScalingSample}`);
  } else {
    const flat = keys.filter((_, f) => isDegenerate(scale[f]!.std, scale[f]!.mean));
    if (flat.length) refuse("degenerate_scaling", `в прошлой выборке не меняются: ${flat.join(", ")}`);
  }
  if (reasons.length) return { ...base, status: "refused", reasons, coverage: coverage() };

  // 3. Расстояния, затем жадный отбор ближайших с запретом на перекрытие окон исхода.
  const now = keys.map((k) => current.features[k]!.value!);
  const near = eligible
    .map((e) => {
      const diff = e.features.map((x, f) => (x - now[f]!) / scale[f]!.std);
      return { e, diff, distance: Math.sqrt(mean(diff.map((d) => d * d))) };
    })
    .filter((c) => c.distance <= a.maxDistance)
    .sort((x, y) => x.distance - y.distance || x.e.t - y.e.t);
  const picked: typeof near = [];
  const apart = (x: Episode, y: Episode) =>
    a.horizonSessions === undefined ? Math.abs(x.t - y.t) >= a.minSeparationDays * DAY_MS : Math.abs(x.from - y.from) >= a.horizonSessions;
  for (const c of near) {
    if (picked.length === a.maxAnalogs) break;
    if (picked.every((p) => apart(p.e, c.e))) picked.push(c);
  }
  const byKey = (xs: readonly number[]) => Object.fromEntries(keys.map((k, f) => [k, xs[f]!]));
  const analogs = picked.map(({ e, diff, distance }): Analog => {
    const regime = e.regime();
    return {
      asOf: new Date(e.t),
      outcomeFrom: e.outcomeFrom,
      outcomeTo: e.outcomeTo,
      outcome: e.outcome,
      distance,
      regime,
      sameRegime: regime !== null && regime === current.regime.label,
      features: byKey(e.features),
      differences: byKey(diff),
    };
  });

  // 4. Достаточно ли их и из того же ли они режима.
  const cov = coverage(near.length, analogs);
  if (analogs.length < a.minAnalogs) {
    refuse("insufficient_analogs", `неперекрывающихся аналогов в пределах ${a.maxDistance} σ: ${analogs.length}, нужно от ${a.minAnalogs}`);
  } else if (a.minRegimeMatchShare > 0 && cov.regimeMatchShare! < a.minRegimeMatchShare) {
    refuse("regime_mismatch", `в режиме ${current.regime.label} доля аналогов ${cov.regimeMatchShare!.toFixed(2)}, нужно от ${a.minRegimeMatchShare}`);
  }
  if (reasons.length) return { ...base, status: "refused", reasons, coverage: cov };

  return {
    ...base,
    status: "ok",
    coverage: cov,
    analogs,
    distances: distribution(analogs.map((x) => x.distance), a.quantiles),
    outcomes: distribution(analogs.map((x) => x.outcome), a.quantiles),
    baseline: distribution(eligible.map((x) => x.outcome), a.quantiles),
    scaling: { n: eligible.length, features: Object.fromEntries(keys.map((k, f) => [k, scale[f]!])) },
  };
}

function matchShare(selected: readonly Analog[], current: MarketSnapshot): number | null {
  if (selected.length === 0 || current.regime.label === null) return null;
  return selected.filter((x) => x.sameRegime).length / selected.length;
}

/**
 * Прошлые эпизоды: те же признаки, пересчитанные на asOf − n суток по данным, доступным тогда.
 * На одну сессию — один эпизод, иначе пятница считалась бы трижды за выходные.
 */
function collectEpisodes(panel: Panel, cfg: AnalyticsConfig) {
  const { features: keys, horizonDays, horizonSessions } = cfg.analogs;
  const minSeparationDays = horizonSessions === undefined ? cfg.analogs.minSeparationDays : 1;
  const plan = featurePlan(cfg);
  const compute = keys.map((k) => {
    const f = plan.get(k);
    if (!f) throw new AnalyticsInputError(`analogs.features: признак ${k} не рассчитывается с этими настройками`);
    return f;
  });
  const { calendar, mode } = panel.target;
  const { from: earliest, outcomesKnownBy } = panel.episodes;
  const known = new SeriesView(panel.target, outcomesKnownBy);
  const excluded: Record<ExclusionReason, number> = { features_unavailable: 0, outcome_unavailable: 0, no_session_in_horizon: 0 };
  const eligible: Episode[] = [];
  let episodes = 0;

  const firstClose = calendar.sessions[0]!.closeAt.getTime();
  let previous = -1;
  for (let n = Math.floor((panel.asOf - firstClose) / DAY_MS); n >= minSeparationDays; n--) {
    const t = panel.asOf - n * DAY_MS;
    if (t < earliest) continue;
    if (horizonSessions === undefined && t + horizonDays * DAY_MS > outcomesKnownBy) break;
    const from = lastClosedSession(calendar, t);
    if (from === previous) continue;
    // Закрытие исхода не позже outcomesKnownBy ≤ asOf, поэтому и до текущей ситуации не меньше горизонта.
    if (horizonSessions !== undefined && (calendar.sessions[from + horizonSessions]?.closeAt.getTime() ?? Infinity) > outcomesKnownBy) break;
    previous = from;
    episodes++;

    const ctx = contextAt(panel, cfg, t);
    const features = compute.flatMap((f) => f(ctx).value ?? []);
    if (features.length < keys.length) {
      excluded.features_unavailable++;
      continue;
    }
    // t + горизонт ≤ outcomesKnownBy, но самой цены закрытия к этому моменту может ещё не быть.
    const to = horizonSessions === undefined ? lastClosedSession(calendar, t + horizonDays * DAY_MS) : from + horizonSessions;
    if (to === from) {
      excluded.no_session_in_horizon++;
      continue;
    }
    // Обе цены — в одной версии, на asOf или на конец обучения: иначе пересмотр ряда выглядел бы движением рынка.
    const outcome = horizonChange(known.close(from), known.close(to), mode);
    if (outcome.value === null) {
      excluded.outcome_unavailable++;
      continue;
    }
    eligible.push({
      t,
      from,
      features,
      regime: () => classifyRegime(ctx).label,
      outcome: outcome.value,
      outcomeFrom: calendar.sessions[from]!.date,
      outcomeTo: calendar.sessions[to]!.date,
    });
  }
  return { episodes, excluded, eligible };
}
