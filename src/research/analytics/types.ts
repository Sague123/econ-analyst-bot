/**
 * Типы аналитического ядра. Здесь нет ни базы, ни сети: вход — массив наблюдений,
 * выход — признаки, режим и аналоги. Формулы — docs/ANALYTICS-FORMULAS.md,
 * как подать данные — docs/ANALYTICS-CONTRACT.md.
 */

/** Нарушение контракта входа или настроек. Нехватка данных ошибкой не считается: у неё есть причина в результате. */
export class AnalyticsInputError extends Error {
  override name = "AnalyticsInputError";
}

export interface Observation {
  readonly instrumentId: string;
  /** Момент, к которому относится цена: ровно closeAt своей сессии в календаре. */
  readonly observationAt: Date;
  /** Когда это значение стало публично доступно. Не время загрузки в нашу базу. */
  readonly availableAt: Date;
  /** null — источник отозвал значение: с availableAt и до следующей версии цены за сессию нет. */
  readonly close: number | null;
  readonly volume?: number;
}

export interface Session {
  /** Торговая дата YYYY-MM-DD: по ней согласуются инструменты с разными часами закрытия. */
  readonly date: string;
  readonly closeAt: Date;
}

export interface TradingCalendar {
  readonly id: string;
  /** По возрастанию, без повторов. Должен заходить за asOf хотя бы на одну сессию. */
  readonly sessions: readonly Session[];
  /** Для годовой волатильности: 365 у крипто, 252 у бирж США. */
  readonly sessionsPerYear: number;
}

/**
 * relative — цена: доходность в долях. absolute — уровень (ставка, спред): разность в единицах ряда,
 * потому что «доходность» ставки, проходящей через ноль, не имеет смысла.
 */
export type ChangeMode = "relative" | "absolute";

export interface InstrumentSpec {
  readonly calendar?: TradingCalendar;
  readonly changeMode?: ChangeMode;
}

/**
 * Какие прошлые эпизоды годятся в аналоги. Нужно проверочному стенду: там модель учится только
 * на исходах, известных до начала теста, а без окна поиск взял бы и исходы внутри теста.
 */
export interface EpisodeWindow {
  readonly from: Date;
  /** Исход эпизода завершён и опубликован не позже; его цены — в версии на этот момент. */
  readonly outcomesKnownBy: Date;
}

export interface AnalyticsInput {
  readonly targetId: string;
  readonly asOf: Date;
  readonly observations: readonly Observation[];
  /** Календарь по умолчанию. */
  readonly calendar: TradingCalendar;
  /** Отличия отдельных инструментов: свой календарь, ставка вместо цены. */
  readonly instruments?: Readonly<Record<string, InstrumentSpec>>;
  /** Без него годятся все эпизоды, исход которых известен к asOf. */
  readonly episodes?: EpisodeWindow;
}

export type UnavailableReason =
  | "no_recent_observation"
  | "insufficient_history"
  | "insufficient_coverage"
  | "missing_endpoint"
  | "non_positive_close"
  | "zero_variance"
  | "missing_volume"
  | "not_applicable";

/** Значение либо причина, почему его нет. n — сколько наблюдений вошло в расчёт. */
export type Measure =
  | { readonly value: number; readonly n: number }
  | { readonly value: null; readonly n: number; readonly reason: UnavailableReason };

export type TrendRegime = "up" | "flat" | "down";
export type VolatilityRegime = "low" | "normal" | "high";
export type RegimeLabel = `${TrendRegime}/${VolatilityRegime}`;

/** Режим вместе с числами и порогами, из которых он получен. */
export interface Regime {
  readonly label: RegimeLabel | null;
  readonly trend: TrendRegime | null;
  readonly volatility: VolatilityRegime | null;
  readonly trendScore: Measure;
  readonly trendThreshold: number;
  readonly volatilityPercentile: Measure;
  readonly lowPercentile: number;
  readonly highPercentile: number;
}

export interface InstrumentQuality {
  readonly instrumentId: string;
  /** Последняя сессия с доступной ценой; null — свежей цены нет. */
  readonly anchorDate: string | null;
  /** Сколько завершённых сессий прошло после неё. */
  readonly staleSessions: number | null;
  /** Завершённые сессии без доступной цены в пределах самого длинного окна. */
  readonly missingSessions: readonly string[];
  /** Наблюдения вне календаря (например, «цена» биржи за субботу): в расчёт не вошли. */
  readonly offCalendar: readonly Date[];
}

export interface MarketSnapshot {
  readonly targetId: string;
  readonly asOf: Date;
  readonly anchorDate: string | null;
  /** Ключи: return:20, vol:20, drawdown:60, volume_ratio:20, rs:20:SPX, corr:60:SPX, beta:60:SPX. */
  readonly features: Readonly<Record<string, Measure>>;
  readonly regime: Regime;
  readonly quality: readonly InstrumentQuality[];
}

export interface Distribution {
  readonly n: number;
  readonly median: number;
  readonly quantiles: readonly { readonly p: number; readonly value: number }[];
  readonly min: number;
  readonly max: number;
}

export interface Analog {
  /** Момент, на который пересчитаны признаки эпизода. */
  readonly asOf: Date;
  readonly outcomeFrom: string;
  readonly outcomeTo: string;
  /** Изменение за горизонт: доля для цен, разность для уровней. */
  readonly outcome: number;
  /** Среднеквадратичное отличие признаков в σ прошлой выборки. */
  readonly distance: number;
  readonly regime: RegimeLabel | null;
  readonly sameRegime: boolean;
  readonly features: Readonly<Record<string, number>>;
  /** Отличие эпизода от текущей ситуации по каждому признаку, в σ. */
  readonly differences: Readonly<Record<string, number>>;
}

export type ExclusionReason = "features_unavailable" | "outcome_unavailable" | "no_session_in_horizon";

export interface AnalogCoverage {
  /** Все прошлые эпизоды, у которых горизонт уже закончился. */
  readonly episodes: number;
  /** Из них с полными признаками и известным исходом. */
  readonly eligible: number;
  readonly eligibleShare: number;
  readonly excluded: Readonly<Record<ExclusionReason, number>>;
  readonly firstEligible: Date | null;
  readonly lastEligible: Date | null;
  readonly withinMaxDistance: number;
  readonly selected: number;
  /** Среди отобранных; null, если отобранных нет или режим сейчас не определён. */
  readonly regimeMatchShare: number | null;
}

export type RefusalCode =
  | "no_recent_observation"
  | "current_features_unavailable"
  | "current_regime_unknown"
  | "insufficient_scaling_sample"
  | "degenerate_scaling"
  | "insufficient_analogs"
  | "regime_mismatch";

export interface Refusal {
  readonly code: RefusalCode;
  readonly detail: string;
}

interface AnalogResultBase {
  readonly targetId: string;
  readonly asOf: Date;
  readonly horizonDays: number;
  /** Задан — исходы посчитаны в сессиях, horizonDays не действует. */
  readonly horizonSessions?: number;
  readonly current: MarketSnapshot;
  readonly coverage: AnalogCoverage;
  /** Модуль описывает прошлое; прогнозная ценность не проверялась. */
  readonly predictiveValue: "not_established";
}

export interface AnalogsFound extends AnalogResultBase {
  readonly status: "ok";
  readonly analogs: readonly Analog[];
  readonly distances: Distribution;
  readonly outcomes: Distribution;
  /** Исходы всех пригодных эпизодов — фон для сравнения. Их окна перекрываются, независимых меньше n. */
  readonly baseline: Distribution;
  readonly scaling: {
    readonly n: number;
    readonly features: Readonly<Record<string, { readonly mean: number; readonly std: number }>>;
  };
}

/** Отказ: распределения исходов нет вовсе, есть причины и покрытие. */
export interface AnalogsRefused extends AnalogResultBase {
  readonly status: "refused";
  readonly reasons: readonly Refusal[];
}

export type AnalogResult = AnalogsFound | AnalogsRefused;
