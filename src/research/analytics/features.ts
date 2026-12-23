import type { AnalyticsConfig } from "./config.js";
import { PairView, SeriesView, type Panel } from "./panel.js";
import { covariance, isDegenerate, mean, sampleStd } from "./stats.js";
import type { ChangeMode, InstrumentQuality, Measure, UnavailableReason } from "./types.js";

/** Всё, что видно в момент t. Одинаково для текущей ситуации и для эпизода из прошлого. */
export interface Context {
  readonly cfg: AnalyticsConfig;
  readonly target: SeriesView;
  readonly anchor: number | null;
  readonly pairs: ReadonlyMap<string, { readonly view: PairView; readonly anchor: number | null }>;
}

export function contextAt(panel: Panel, cfg: AnalyticsConfig, t: number): Context {
  const target = new SeriesView(panel.target, t);
  const pairs = new Map(
    [...panel.pairs].map(([id, pair]) => {
      const view = new PairView(pair, t);
      return [id, { view, anchor: view.anchor(cfg.maxStaleSessions) }] as const;
    }),
  );
  return { cfg, target, anchor: target.anchor(cfg.maxStaleSessions), pairs };
}

export const ok = (value: number, n: number): Measure => ({ value, n });
export const none = (reason: UnavailableReason, n = 0): Measure => ({ value: null, n, reason });

/** Изменение за горизонт: простая доходность цены либо разность уровней. */
export function horizonChange(from: number | undefined, to: number | undefined, mode: ChangeMode): Measure {
  if (from === undefined || to === undefined) return none("missing_endpoint");
  if (mode === "absolute") return ok(to - from, 2);
  return from > 0 && to > 0 ? ok(to / from - 1, 2) : none("non_positive_close", 2);
}

/** Изменение за одну сессию для волатильности и связей: логарифм цены либо разность. */
function stepChange(from: number | undefined, to: number | undefined, mode: ChangeMode): number | undefined {
  if (from === undefined || to === undefined) return undefined;
  if (mode === "absolute") return to - from;
  return from > 0 && to > 0 ? Math.log(to / from) : undefined;
}

/** Дневные изменения, заканчивающиеся сессиями i − count + 1 … i. Через пропуск изменение не считается. */
export function stepsEnding(view: SeriesView, i: number, count: number): (number | undefined)[] {
  return Array.from({ length: count }, (_, k) => {
    const j = i - count + 1 + k;
    return stepChange(view.close(j - 1), view.close(j), view.track.mode);
  });
}

const needed = (window: number, coverage: number, min = 2) => Math.max(min, Math.ceil(window * coverage - 1e-9));

/** σ дневных изменений, без перевода в годовые. */
export function dailyStd(steps: readonly (number | undefined)[], coverage: number): Measure {
  const xs = steps.filter((x) => x !== undefined);
  return xs.length < needed(steps.length, coverage) ? none("insufficient_coverage", xs.length) : ok(sampleStd(xs), xs.length);
}

type Feature = (ctx: Context) => Measure;

const onTarget = (lookback: number, f: (ctx: Context, i: number) => Measure): Feature => (ctx) => {
  if (ctx.anchor === null) return none("no_recent_observation");
  return ctx.anchor < lookback ? none("insufficient_history") : f(ctx, ctx.anchor);
};

const returnOver = (h: number): Feature =>
  onTarget(h, ({ target }, i) => horizonChange(target.close(i - h), target.close(i), target.track.mode));

const volatility = (w: number): Feature =>
  onTarget(w, ({ target, cfg }, i) => {
    const s = dailyStd(stepsEnding(target, i, w), cfg.minWindowCoverage);
    return s.value === null ? s : ok(s.value * Math.sqrt(target.track.calendar.sessionsPerYear), s.n);
  });

const drawdown = (w: number): Feature =>
  onTarget(w - 1, ({ target, cfg }, i) => {
    if (target.track.mode === "absolute") return none("not_applicable");
    const closes = Array.from({ length: w }, (_, k) => target.close(i - k)).filter((x) => x !== undefined);
    if (closes.length < needed(w, cfg.minWindowCoverage)) return none("insufficient_coverage", closes.length);
    if (closes.some((x) => x <= 0)) return none("non_positive_close", closes.length);
    return ok(closes[0]! / Math.max(...closes) - 1, closes.length);
  });

const volumeRatio = (w: number): Feature =>
  onTarget(w, ({ target, cfg }, i) => {
    const now = target.volume(i);
    if (now === undefined) return none("missing_volume");
    const past = Array.from({ length: w }, (_, k) => target.volume(i - 1 - k)).filter((x) => x !== undefined);
    if (past.length < needed(w, cfg.minWindowCoverage, 1)) return none("insufficient_coverage", past.length);
    const base = mean(past);
    return base > 0 ? ok(now / base, past.length) : none("missing_volume", past.length);
  });

const onPair = (id: string, lookback: number, f: (ctx: Context, view: PairView, j: number) => Measure): Feature => (ctx) => {
  const { view, anchor } = ctx.pairs.get(id)!;
  if (anchor === null) return none("no_recent_observation");
  return anchor < lookback ? none("insufficient_history") : f(ctx, view, anchor);
};

const relativeStrength = (id: string, h: number): Feature =>
  onPair(id, h, (_, view, j) => {
    const { a, b } = view.pair;
    // Разность процентов и пунктов ставки не имеет смысла.
    if (a.mode === "absolute" || b.mode === "absolute") return none("not_applicable");
    const from = view.closes(j - h);
    const to = view.closes(j);
    const ra = horizonChange(from?.[0], to?.[0], a.mode);
    const rb = horizonChange(from?.[1], to?.[1], b.mode);
    if (ra.value === null) return ra;
    return rb.value === null ? rb : ok(ra.value - rb.value, 2);
  });

const comovement = (id: string, w: number, kind: "corr" | "beta"): Feature =>
  onPair(id, w, ({ cfg }, view, j) => {
    const xs: number[] = [];
    const ys: number[] = [];
    for (let k = j - w + 1; k <= j; k++) {
      const from = view.closes(k - 1);
      const to = view.closes(k);
      const x = stepChange(from?.[0], to?.[0], view.pair.a.mode);
      const y = stepChange(from?.[1], to?.[1], view.pair.b.mode);
      if (x === undefined || y === undefined) continue;
      xs.push(x);
      ys.push(y);
    }
    if (xs.length < needed(w, cfg.minWindowCoverage, 3)) return none("insufficient_coverage", xs.length);
    const sx = sampleStd(xs);
    const sy = sampleStd(ys);
    if (isDegenerate(sy) || (kind === "corr" && isDegenerate(sx))) return none("zero_variance", xs.length);
    const cov = covariance(xs, ys);
    return ok(kind === "beta" ? cov / sy ** 2 : Math.max(-1, Math.min(1, cov / (sx * sy))), xs.length);
  });

/** Все признаки, которые даёт эта настройка, по ключам. */
export function featurePlan(cfg: AnalyticsConfig): ReadonlyMap<string, Feature> {
  const plan = new Map<string, Feature>();
  for (const h of cfg.returnHorizons) plan.set(`return:${h}`, returnOver(h));
  for (const w of cfg.volatilityWindows) plan.set(`vol:${w}`, volatility(w));
  plan.set(`drawdown:${cfg.drawdownWindow}`, drawdown(cfg.drawdownWindow));
  plan.set(`volume_ratio:${cfg.volumeWindow}`, volumeRatio(cfg.volumeWindow));
  for (const id of cfg.benchmarks) {
    for (const h of cfg.relativeStrengthHorizons) plan.set(`rs:${h}:${id}`, relativeStrength(id, h));
    for (const w of cfg.correlationWindows) {
      plan.set(`corr:${w}:${id}`, comovement(id, w, "corr"));
      plan.set(`beta:${w}:${id}`, comovement(id, w, "beta"));
    }
  }
  return plan;
}

export function qualityOf(view: SeriesView, cfg: AnalyticsConfig): InstrumentQuality {
  const { track, last } = view;
  const { sessions } = track.calendar;
  const anchor = view.anchor(cfg.maxStaleSessions);
  const window = Math.max(
    ...cfg.returnHorizons,
    ...cfg.volatilityWindows,
    ...cfg.relativeStrengthHorizons,
    ...cfg.correlationWindows,
    cfg.drawdownWindow,
    cfg.volumeWindow,
    cfg.regime.trendWindow,
    cfg.regime.volatilityWindow,
  );
  const missingSessions: string[] = [];
  for (let i = Math.max(0, last - window); i <= last; i++) if (view.close(i) === undefined) missingSessions.push(sessions[i]!.date);
  return {
    instrumentId: track.id,
    anchorDate: anchor === null ? null : sessions[anchor]!.date,
    staleSessions: anchor === null ? null : last - anchor,
    missingSessions,
    offCalendar: track.offCalendar,
  };
}
