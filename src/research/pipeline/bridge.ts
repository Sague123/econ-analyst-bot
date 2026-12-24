import { z } from "zod";
import { findAnalogs, type AnalyticsConfig, type InstrumentSpec, type Observation, type TradingCalendar } from "../analytics/index.js";
import type { Manifest } from "./export.js";

/**
 * Предиктор проверочного стенда: протокол версии 1 из experiments/market-validation/mvlab/external.py
 * поверх аналитического ядра.
 *
 * - Цены берутся только из сообщений стенда. В манифесте — расписание, настройки и ссылки.
 * - Аналоги — только из обучающей части: исход эпизода известен не позже последнего исхода в fit.
 *   Иначе ядро доучивалось бы внутри embargo и holdout.
 * - Отказ ядра остаётся отказом с причиной, без единого числа.
 * - Точка и интервалы — медиана и квантили исходов отобранных аналогов.
 * - raw_frequency — доля выросших среди аналогов вместе с размером выборки, без сглаживания. Это
 *   описание прошлого, а не вероятность. Калибровки у ядра нет, поэтому p_up всегда null и Brier
 *   по ядру не считается.
 * - Макроряды контекста в расчёт не входят: у ядра нет для них признака. В основаниях прогноза
 *   записано, какие их значения были известны на этот момент.
 */

export const BRIDGE_VERSION = "2";
export const PREDICTOR_NAME = "ts_analogs";
const CONTRACT_VERSION = "1";
const DAY_MS = 86_400_000;
/** Уровень интервала → квантили исходов. */
const INTERVALS = [
  { level: 0.5, low: 0.25, high: 0.75 },
  { level: 0.8, low: 0.1, high: 0.9 },
  { level: 0.9, low: 0.05, high: 0.95 },
] as const;
/** При меньшем числе аналогов 5-й процентиль лежал бы за крайним наблюдением. */
const MIN_ANALOGS = 20;
export const REQUIRED_QUANTILES = [0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95] as const;

const instant = z.string().transform((s, ctx) => {
  const ms = /(Z|[+-]\d{2}:\d{2})$/.test(s) ? Date.parse(s) : NaN;
  if (Number.isNaN(ms)) ctx.addIssue({ code: "custom", message: `не момент с поясом: ${s}` });
  return ms;
});
const versionSchema = z.object({
  series_id: z.string(),
  observed_at: instant,
  available_at: instant,
  value: z.number().nullable(),
  volume: z.number().nullable(),
  revision: z.number().int().min(0),
});
const valued = versionSchema.extend({ value: z.number() });
const messageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), contract_version: z.string(), seed: z.number(), history_limit: z.number() }),
  z.object({
    type: z.literal("fit"),
    observations: z.array(valued),
    vintages: z.array(versionSchema).default([]),
    examples: z.array(z.object({ instrument: z.string(), as_of: instant, target: z.number(), label_known_at: instant })).min(1),
  }),
  z.object({
    type: z.literal("predict"),
    snapshot: z.object({
      instrument: z.string(),
      as_of: instant,
      history: z.array(valued),
      context: z.record(z.string(), z.array(valued)),
      vintages: z.array(versionSchema).default([]),
    }),
  }),
]);
type Message = z.infer<typeof messageSchema>;
type Fit = Extract<Message, { type: "fit" }>;
type Predict = Extract<Message, { type: "predict" }>;
type WireVersion = z.infer<typeof versionSchema>;

interface Stored {
  readonly revision: number;
  readonly ref: string;
  readonly observation: Observation;
}

interface Trained {
  readonly instrument: string;
  readonly from: number;
  readonly outcomesKnownBy: number;
  lastAsOf: number;
}

export class BridgeError extends Error {
  override name = "BridgeError";
}

export class AnalogsBridge {
  private readonly config: AnalyticsConfig;
  private readonly instruments: Readonly<Record<string, InstrumentSpec & { readonly calendar: TradingCalendar }>>;
  /** Ряд → закрытие периода → версии по порядку действия. */
  private readonly store = new Map<string, Map<number, Stored[]>>();
  private greeted = false;
  private trained: Trained | null = null;

  constructor(private readonly manifest: Manifest) {
    this.config = manifest.config;
    const { minAnalogs, quantiles } = this.config.analogs;
    if (minAnalogs < MIN_ANALOGS) throw new BridgeError(`analogs.minAnalogs ${minAnalogs}: для интервала 0.9 нужно не меньше ${MIN_ANALOGS} аналогов`);
    const absent = REQUIRED_QUANTILES.filter((p) => !quantiles.includes(p));
    if (absent.length) throw new BridgeError(`analogs.quantiles: нет ${absent.join(", ")}`);
    this.instruments = Object.fromEntries(
      Object.entries(manifest.instruments).map(([id, i]) => [
        id,
        {
          changeMode: i.changeMode,
          calendar: { id: i.calendarId, sessionsPerYear: i.sessionsPerYear, sessions: i.sessions.map(([date, closeAt]) => ({ date, closeAt: new Date(closeAt) })) },
        },
      ]),
    );
  }

  handle(raw: unknown): Record<string, unknown> {
    const message = messageSchema.parse(raw);
    if (message.type === "hello") return this.hello(message.contract_version);
    if (!this.greeted) throw new BridgeError("первым ожидается hello");
    return message.type === "fit" ? this.fit(message) : this.predict(message);
  }

  private hello(contract: string) {
    if (contract !== CONTRACT_VERSION) throw new BridgeError(`контракт стенда ${contract}, мост знает ${CONTRACT_VERSION}`);
    this.greeted = true;
    const m = this.manifest;
    return {
      name: PREDICTOR_NAME,
      // Другая конфигурация — другая версия: журнал стенда считает её отдельной попыткой.
      version: `${BRIDGE_VERSION}+${m.configSha256.slice(0, 12)}`,
      params: {
        dataset_as_of: m.asOf,
        dataset_received_by: m.receivedBy,
        dataset_sha256: m.datasetSha256,
        calendars_sha256: m.calendarsSha256,
        config_sha256: m.configSha256,
        config: this.config,
        p_up: null,
        raw_frequency: "k / n по исходам отобранных аналогов, не откалибрована",
      },
    };
  }

  private fit(m: Fit) {
    this.store.clear();
    const instrument = m.examples[0]!.instrument;
    if (m.examples.some((e) => e.instrument !== instrument)) throw new BridgeError("в fit примеры разных инструментов");
    const spec = this.instruments[instrument];
    if (!spec) throw new BridgeError(`${instrument}: нет среди инструментов манифеста`);
    if (spec.changeMode === "absolute") throw new BridgeError(`${instrument}: стенд оценивает лог-доходность, для уровня ставки её нет`);
    this.ingest([...m.observations, ...m.vintages]);
    const checked = this.checkLabels(m, spec.calendar);
    this.trained = {
      instrument,
      from: m.examples.reduce((x, e) => Math.min(x, e.as_of), Infinity),
      outcomesKnownBy: m.examples.reduce((x, e) => Math.max(x, e.label_known_at), -Infinity),
      lastAsOf: -Infinity,
    };
    return { ok: true, labels_checked: checked };
  }

  private predict({ snapshot }: Predict) {
    const t = this.trained;
    if (!t) throw new BridgeError("predict до fit");
    if (snapshot.instrument !== t.instrument) throw new BridgeError(`обучение на ${t.instrument}, а прогноз для ${snapshot.instrument}`);
    if (snapshot.as_of < t.lastAsOf || snapshot.as_of < t.outcomesKnownBy) throw new BridgeError("снимки должны идти по времени и после обучения");
    const versions = [...snapshot.history, ...Object.values(snapshot.context).flat(), ...snapshot.vintages];
    const future = versions.find((v) => v.available_at > snapshot.as_of);
    if (future) throw new BridgeError(`${future.series_id}: в снимке версия из будущего`);
    this.ingest(versions);
    t.lastAsOf = snapshot.as_of;

    const asOf = new Date(snapshot.as_of);
    const result = findAnalogs(
      {
        targetId: t.instrument,
        asOf,
        calendar: this.instruments[t.instrument]!.calendar,
        instruments: this.instruments,
        observations: [...this.store.values()].flatMap((s) => [...s.values()].flat().map((v) => v.observation)),
        episodes: { from: new Date(t.from), outcomesKnownBy: new Date(t.outcomesKnownBy) },
      },
      { ...this.config, benchmarks: this.config.benchmarks.filter((id) => id !== t.instrument) },
    );
    const anchor = result.current.anchorDate;
    const meta = {
      as_of: asOf.toISOString(),
      received_by: this.manifest.receivedBy,
      config_sha256: this.manifest.configSha256,
      outcomes_known_by: new Date(t.outcomesKnownBy).toISOString(),
      anchor_ref: anchor === null ? null : this.refAt(t.instrument, anchor, snapshot.as_of),
      regime: result.current.regime.label,
      eligible: result.coverage.eligible,
      context_not_used: Object.fromEntries(
        Object.entries(snapshot.context)
          .filter(([id]) => !(id in this.instruments))
          .map(([id, series]) => [id, this.contextRef(id, series.at(-1))]),
      ),
    };
    if (result.status === "refused") {
      return { abstain_reason: result.reasons.map((r) => r.code).join("+"), meta: { ...meta, reasons: result.reasons } };
    }
    const n = result.analogs.length;
    const ups = result.analogs.filter((a) => a.outcome > 0).length;
    // Ядро отдаёт простую доходность, стенд мерит логарифмическую; квантили при переводе сохраняются.
    const q = (p: number) => Math.log1p(result.outcomes.quantiles.find((x) => x.p === p)!.value);
    return {
      point: q(0.5),
      p_up: null,
      raw_frequency: { share: ups / n, n },
      intervals: INTERVALS.map(({ level, low, high }) => ({ level, low: q(low), high: q(high) })),
      meta: {
        ...meta,
        analogs: result.analogs.map((a) => ({
          as_of: a.asOf.toISOString(),
          from_ref: this.refAt(t.instrument, a.outcomeFrom, t.outcomesKnownBy),
          to_ref: this.refAt(t.instrument, a.outcomeTo, t.outcomesKnownBy),
        })),
      },
    };
  }

  private contextRef(id: string, last: WireVersion | undefined): string | null {
    return last ? (this.manifest.refs[id]?.[new Date(last.observed_at).toISOString()]?.[last.revision] ?? null) : null;
  }

  private ingest(versions: readonly WireVersion[]): void {
    for (const v of versions) {
      const at = new Date(v.observed_at);
      const ref = this.manifest.refs[v.series_id]?.[at.toISOString()]?.[v.revision];
      if (!ref) throw new BridgeError(`${v.series_id} ${at.toISOString()} r${v.revision}: версии нет в манифесте — данные и манифест из разных выгрузок`);
      if (!(v.series_id in this.instruments)) continue; // контекст стенда, ядру не нужен
      let periods = this.store.get(v.series_id);
      if (!periods) this.store.set(v.series_id, (periods = new Map()));
      let list = periods.get(v.observed_at);
      if (!list) periods.set(v.observed_at, (list = []));
      if (list.some((s) => s.revision === v.revision)) continue;
      list.push({
        revision: v.revision,
        ref,
        observation: {
          instrumentId: v.series_id,
          observationAt: at,
          availableAt: new Date(v.available_at),
          close: v.value,
          ...(v.volume === null ? {} : { volume: v.volume }),
        },
      });
      list.sort((a, b) => a.revision - b.revision);
    }
  }

  private effective(id: string, closeAt: number, t: number): Stored | undefined {
    return this.store.get(id)?.get(closeAt)?.findLast((s) => s.observation.availableAt.getTime() <= t);
  }

  private refAt(id: string, date: string, t: number): string | null {
    const session = this.instruments[id]!.calendar.sessions.find((s) => s.date === date);
    return (session && this.effective(id, session.closeAt.getTime(), t)?.ref) ?? null;
  }

  /**
   * Стенд и ядро обязаны одинаково понимать горизонт: исход каждого примера пересчитывается по
   * календарю ядра. Проверяются примеры, чей исход уже есть среди переданных наблюдений.
   */
  private checkLabels(m: Fit, calendar: TradingCalendar): number {
    const closes = calendar.sessions.map((s) => s.closeAt.getTime());
    const lastClosed = (t: number) => closes.findLastIndex((c) => c <= t);
    const { horizonDays, horizonSessions } = this.config.analogs;
    const days = horizonDays * DAY_MS;
    let checked = 0;
    for (const e of m.examples) {
      const at = new Date(e.as_of).toISOString();
      const start = lastClosed(e.as_of);
      const from = closes[start];
      const to = closes[horizonSessions === undefined ? lastClosed(e.as_of + days) : start + horizonSessions];
      if (e.label_known_at < (horizonSessions === undefined ? e.as_of + days : (to ?? Infinity))) throw new BridgeError(`${at}: исход известен раньше конца горизонта`);
      if (from === undefined || to === undefined || from === to) throw new BridgeError(`${at}: по календарю у примера нет исхода`);
      const versions = this.store.get(e.instrument)?.get(to);
      if (versions?.[0]?.revision !== 0) continue;
      const first = versions.find((v) => v.observation.close !== null)?.observation.close;
      const base = this.effective(e.instrument, from, e.label_known_at)?.observation.close;
      const expected = first && base ? Math.log(first / base) : NaN;
      if (!(Math.abs(expected - e.target) < 1e-9)) {
        throw new BridgeError(`${at}: исход стенда ${e.target}, по календарю ядра ${expected} — проверьте --sessions и горизонт`);
      }
      checked++;
    }
    return checked;
  }
}
