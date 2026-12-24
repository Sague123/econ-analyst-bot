import { readFile } from "node:fs/promises";
import { z } from "zod";
import { isIsoDate } from "../../marketdata/calendar.js";
import { resolveConfig, type AnalyticsConfigOverrides } from "../analytics/index.js";
import { canonicalJson, sha256 } from "../pipeline/hash.js";

/**
 * Протокол проверки: активы, горизонты, отбор аналогов, критерии отказа и граница holdout.
 * Записан до первого запуска на настоящих данных. Другой протокол — другой файл и другой хеш:
 * правка порогов после просмотра результата не останется незаметной.
 */

const date = z.string().refine(isIsoDate, "ожидается дата ГГГГ-ММ-ДД");
const schema = z.strictObject({
  format: z.literal("econ-validation-protocol/1"),
  id: z.string().min(1),
  frozenOn: date,
  holdoutStart: date,
  instruments: z
    .array(z.strictObject({ series: z.string(), from: date, sessionsPerYear: z.number().int().positive(), feeBps: z.number().min(0), slippageBps: z.number().min(0) }))
    .min(1),
  context: z.array(z.string()),
  /** Ряд контекста, по росту или падению которого за 20 значений режутся результаты. */
  contextRegime: z.string().nullable(),
  horizons: z
    .array(
      z.strictObject({
        sessions: z.number().int().min(1),
        embargoDays: z.number().int().min(0),
        blockDays: z.number().int().min(1),
        minEffectiveN: z.number().int().min(1),
      }),
    )
    .min(1),
  /** Остальные параметры EvalConfig стенда; проверяет их сам стенд. */
  lab: z.record(z.string(), z.union([z.number(), z.string(), z.null()])),
  core: z.unknown(),
});

export type Protocol = Omit<z.infer<typeof schema>, "core"> & { readonly core: AnalyticsConfigOverrides; readonly sha256: string };
export type Horizon = Protocol["horizons"][number];
export type ProtocolInstrument = Protocol["instruments"][number];

/** Кандидаты стенда с одной внешней моделью: price_ridge и она; по две метрики на каждого. */
export const COMPARISONS_PER_CELL = 4;
const RESERVED = ["horizon_days", "horizon_sessions", "embargo_days", "block_days", "min_effective_n", "holdout_start", "planned_comparisons", "fee_bps", "slippage_bps", "context_regime"];

export function parseProtocol(json: unknown): Protocol {
  const p = schema.parse(json);
  const core = p.core as AnalyticsConfigOverrides;
  for (const h of p.horizons) resolveConfig(coreConfig({ core }, h));
  const clash = RESERVED.filter((k) => k in p.lab);
  if (clash.length) throw new Error(`протокол: ${clash.join(", ")} задаются разделами instruments и horizons, а не lab`);
  if (p.contextRegime !== null && !p.context.includes(p.contextRegime)) throw new Error("протокол: contextRegime должен быть среди context");
  if (p.instruments.some((i) => i.from >= p.holdoutStart)) throw new Error("протокол: история инструмента начинается после границы holdout");
  return { ...p, core, sha256: sha256(canonicalJson(json)) };
}

export const readProtocol = async (file: string): Promise<Protocol> => parseProtocol(JSON.parse(await readFile(file, "utf8")));

export const coreConfig = (p: Pick<Protocol, "core">, h: Horizon): AnalyticsConfigOverrides => ({
  ...p.core,
  analogs: { ...p.core.analogs, horizonSessions: h.sessions },
});

/** Конфигурация стенда для одной клетки «инструмент × горизонт». Поправка — на все клетки протокола. */
export function labConfig(p: Protocol, i: ProtocolInstrument, h: Horizon, contextRegime: string | null): Record<string, unknown> {
  return {
    ...p.lab,
    horizon_sessions: h.sessions,
    embargo_days: h.embargoDays,
    block_days: h.blockDays,
    min_effective_n: h.minEffectiveN,
    planned_comparisons: p.instruments.length * p.horizons.length * COMPARISONS_PER_CELL,
    fee_bps: i.feeBps,
    slippage_bps: i.slippageBps,
    context_regime: contextRegime,
  };
}
