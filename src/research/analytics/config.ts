import { AnalyticsInputError } from "./types.js";

export interface RegimeConfig {
  readonly trendWindow: number;
  /** |ход за окно| / (σ·√окно), начиная с которого это тренд. */
  readonly trendThreshold: number;
  readonly volatilityWindow: number;
  /** С каким числом прошлых значений сравнивать текущую волатильность. */
  readonly volatilityLookback: number;
  readonly volatilityMinHistory: number;
  readonly lowPercentile: number;
  readonly highPercentile: number;
}

export interface AnalogConfig {
  /** Ключи признаков, по которым считается расстояние. */
  readonly features: readonly string[];
  /** Горизонт исхода в календарных днях; не действует, если задан horizonSessions. */
  readonly horizonDays: number;
  /**
   * Горизонт в сессиях календаря цели: ровно столько закрытий после опорного. Окна аналогов
   * тогда разводятся по сессиям, и minSeparationDays не используется.
   */
  readonly horizonSessions?: number;
  /** Минимум календарных дней между эпизодами и до текущего момента; не меньше горизонта. */
  readonly minSeparationDays: number;
  readonly minAnalogs: number;
  readonly maxAnalogs: number;
  readonly maxDistance: number;
  readonly minScalingSample: number;
  /** Доля аналогов в том же режиме, ниже которой — отказ. 0 отключает проверку. */
  readonly minRegimeMatchShare: number;
  readonly quantiles: readonly number[];
}

export interface AnalyticsConfig {
  readonly benchmarks: readonly string[];
  /** Все окна и горизонты признаков — в сессиях, горизонт исхода — в календарных днях. */
  readonly returnHorizons: readonly number[];
  readonly volatilityWindows: readonly number[];
  readonly drawdownWindow: number;
  readonly volumeWindow: number;
  readonly relativeStrengthHorizons: readonly number[];
  readonly correlationWindows: readonly number[];
  /** Доля окна, которая должна быть заполнена. */
  readonly minWindowCoverage: number;
  /** Насколько последняя цена может отставать от последней завершённой сессии. */
  readonly maxStaleSessions: number;
  readonly regime: RegimeConfig;
  readonly analogs: AnalogConfig;
}

export type AnalyticsConfigOverrides = Partial<Omit<AnalyticsConfig, "regime" | "analogs">> & {
  readonly regime?: Partial<RegimeConfig>;
  readonly analogs?: Partial<AnalogConfig>;
};

/** Исходные допущения, а не подобранные значения: на реальных данных пороги не проверялись. */
export const DEFAULT_CONFIG: AnalyticsConfig = {
  benchmarks: [],
  returnHorizons: [1, 5, 20, 60],
  volatilityWindows: [5, 20],
  drawdownWindow: 60,
  volumeWindow: 20,
  relativeStrengthHorizons: [5, 20, 60],
  correlationWindows: [20, 60, 120],
  minWindowCoverage: 0.8,
  maxStaleSessions: 1,
  regime: {
    trendWindow: 60,
    trendThreshold: 1,
    volatilityWindow: 20,
    volatilityLookback: 252,
    volatilityMinHistory: 120,
    lowPercentile: 1 / 3,
    highPercentile: 2 / 3,
  },
  analogs: {
    features: ["return:5", "return:20", "return:60", "vol:5", "vol:20", "drawdown:60"],
    horizonDays: 7,
    minSeparationDays: 7,
    minAnalogs: 20,
    maxAnalogs: 50,
    maxDistance: 1,
    minScalingSample: 120,
    minRegimeMatchShare: 0.5,
    quantiles: [0.1, 0.25, 0.5, 0.75, 0.9],
  },
};

export function resolveConfig(overrides: AnalyticsConfigOverrides = {}): AnalyticsConfig {
  const c: AnalyticsConfig = {
    ...DEFAULT_CONFIG,
    ...overrides,
    regime: { ...DEFAULT_CONFIG.regime, ...overrides.regime },
    analogs: { ...DEFAULT_CONFIG.analogs, ...overrides.analogs },
  };
  const { regime: r, analogs: a } = c;
  const check = (ok: boolean, message: string) => {
    if (!ok) throw new AnalyticsInputError(`настройки: ${message}`);
  };
  const int = (name: string, min: number, ...values: number[]) =>
    check(values.every((v) => Number.isInteger(v) && v >= min), `${name}: нужны целые числа от ${min}`);
  const share = (name: string, ...values: number[]) => check(values.every((v) => v >= 0 && v <= 1), `${name}: нужны доли от 0 до 1`);

  int("returnHorizons", 1, ...c.returnHorizons);
  int("volatilityWindows", 2, ...c.volatilityWindows);
  int("drawdownWindow", 2, c.drawdownWindow);
  int("volumeWindow", 1, c.volumeWindow);
  int("relativeStrengthHorizons", 1, ...c.relativeStrengthHorizons);
  int("correlationWindows", 3, ...c.correlationWindows);
  int("maxStaleSessions", 0, c.maxStaleSessions);
  check(c.minWindowCoverage > 0 && c.minWindowCoverage <= 1, "minWindowCoverage: нужна доля больше 0 и не больше 1");
  check(new Set(c.benchmarks).size === c.benchmarks.length, "benchmarks: есть повторы");

  int("regime: окна", 2, r.trendWindow, r.volatilityWindow);
  int("regime.volatilityMinHistory", 1, r.volatilityMinHistory);
  int("regime.volatilityLookback", r.volatilityMinHistory, r.volatilityLookback);
  check(r.trendThreshold > 0 && Number.isFinite(r.trendThreshold), "regime.trendThreshold должен быть больше 0");
  share("regime: перцентили", r.lowPercentile, r.highPercentile);
  check(r.lowPercentile < r.highPercentile, "regime.lowPercentile должен быть меньше highPercentile");

  check(a.features.length > 0 && new Set(a.features).size === a.features.length, "analogs.features: нужен непустой список без повторов");
  int("analogs.horizonDays", 1, a.horizonDays);
  int("analogs.minSeparationDays (не меньше горизонта, иначе исходы перекроются)", a.horizonDays, a.minSeparationDays);
  if (a.horizonSessions !== undefined) int("analogs.horizonSessions", 1, a.horizonSessions);
  int("analogs.minAnalogs", 1, a.minAnalogs);
  int("analogs.maxAnalogs", a.minAnalogs, a.maxAnalogs);
  int("analogs.minScalingSample", 2, a.minScalingSample);
  check(a.maxDistance > 0, "analogs.maxDistance должен быть больше 0");
  share("analogs.minRegimeMatchShare", a.minRegimeMatchShare);
  share("analogs.quantiles", ...a.quantiles);
  return c;
}
