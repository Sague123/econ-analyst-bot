import { assertCalendar, lastClosedSession, lastIndexAtOrBefore } from "./calendar.js";
import { AnalyticsInputError, type AnalyticsInput, type ChangeMode, type TradingCalendar } from "./types.js";

/**
 * Наблюдения, разложенные по сессиям, со всеми версиями. Цена всегда читается через
 * SeriesView с моментом t: видна последняя версия, доступная к t. Поэтому расчёт на
 * прошлую дату не может увидеть ни будущую цену, ни её поздний пересмотр.
 */

interface Version {
  readonly availableAt: number;
  /** undefined — отзыв значения. */
  readonly close: number | undefined;
  readonly volume: number | undefined;
}

export interface Track {
  readonly id: string;
  readonly calendar: TradingCalendar;
  readonly mode: ChangeMode;
  /** Индекс — номер сессии; версии по возрастанию availableAt. */
  readonly versions: readonly (readonly Version[] | undefined)[];
  readonly offCalendar: readonly Date[];
}

/** Дата, на которую сессия есть у обоих инструментов. */
interface CommonSession {
  readonly a: number;
  readonly b: number;
  readonly closedAt: number;
}

export interface Pair {
  readonly a: Track;
  readonly b: Track;
  readonly common: readonly CommonSession[];
}

export interface Panel {
  readonly asOf: number;
  readonly episodes: { readonly from: number; readonly outcomesKnownBy: number };
  readonly target: Track;
  readonly pairs: ReadonlyMap<string, Pair>;
}

export function buildPanel(input: AnalyticsInput, benchmarks: readonly string[]): Panel {
  const asOf = input.asOf.getTime();
  if (Number.isNaN(asOf)) throw new AnalyticsInputError("asOf: неверная дата");
  if (benchmarks.includes(input.targetId)) throw new AnalyticsInputError(`${input.targetId} сравнивается сам с собой`);
  const target = buildTrack(input, input.targetId, asOf);
  const pairs = new Map<string, Pair>();
  for (const id of benchmarks) {
    const b = buildTrack(input, id, asOf);
    pairs.set(id, { a: target, b, common: commonSessions(target.calendar, b.calendar) });
  }
  const from = input.episodes?.from.getTime() ?? -Infinity;
  const outcomesKnownBy = input.episodes?.outcomesKnownBy.getTime() ?? asOf;
  if (Number.isNaN(from) || Number.isNaN(outcomesKnownBy)) throw new AnalyticsInputError("episodes: неверная дата");
  if (outcomesKnownBy > asOf) throw new AnalyticsInputError("episodes.outcomesKnownBy позже asOf");
  return { asOf, episodes: { from, outcomesKnownBy }, target, pairs };
}

function buildTrack(input: AnalyticsInput, id: string, asOf: number): Track {
  const spec = input.instruments?.[id];
  const calendar = spec?.calendar ?? input.calendar;
  assertCalendar(calendar, input.asOf);
  const indexByClose = new Map(calendar.sessions.map((s, i) => [s.closeAt.getTime(), i]));
  const versions: (Version[] | undefined)[] = new Array(calendar.sessions.length).fill(undefined);
  const offCalendar = new Set<number>();

  for (const o of input.observations) {
    if (o.instrumentId !== id) continue;
    const observedAt = o.observationAt.getTime();
    const availableAt = o.availableAt.getTime();
    const fail = (m: string) => {
      throw new AnalyticsInputError(`${id}: ${m}`);
    };
    if (Number.isNaN(observedAt) || Number.isNaN(availableAt)) fail("неверная дата наблюдения");
    // Ещё недоступное отбрасывается до любых проверок: на результат оно не влияет никак.
    if (availableAt > asOf) continue;
    const at = o.observationAt.toISOString();
    if (availableAt < observedAt) fail(`${at}: значение доступно раньше, чем наблюдалось`);
    if (o.close !== null && !Number.isFinite(o.close)) fail(`${at}: close не число`);
    if (o.close === null && o.volume !== undefined) fail(`${at}: объём у отозванного значения`);
    if (o.volume !== undefined && !(Number.isFinite(o.volume) && o.volume >= 0)) fail(`${at}: неверный volume`);

    const index = indexByClose.get(observedAt);
    if (index === undefined) {
      offCalendar.add(observedAt);
      continue;
    }
    const list = (versions[index] ??= []);
    const same = list.find((v) => v.availableAt === availableAt);
    const close = o.close ?? undefined;
    if (!same) list.push({ availableAt, close, volume: o.volume });
    else if (same.close !== close || same.volume !== o.volume) fail(`${at}: две разные версии с одним availableAt`);
  }
  for (const list of versions) list?.sort((x, y) => x.availableAt - y.availableAt);
  return {
    id,
    calendar,
    mode: spec?.changeMode ?? "relative",
    versions,
    offCalendar: [...offCalendar].sort((x, y) => x - y).map((t) => new Date(t)),
  };
}

function commonSessions(a: TradingCalendar, b: TradingCalendar): CommonSession[] {
  const byDate = new Map(b.sessions.map((s, i) => [s.date, i]));
  return a.sessions.flatMap((s, i) => {
    const j = byDate.get(s.date);
    return j === undefined ? [] : [{ a: i, b: j, closedAt: Math.max(s.closeAt.getTime(), b.sessions[j]!.closeAt.getTime()) }];
  });
}

/** Ряд глазами наблюдателя в момент t. */
export class SeriesView {
  /** Последняя завершённая к t сессия; −1, если таких нет. */
  readonly last: number;

  constructor(
    readonly track: Track,
    private readonly t: number,
  ) {
    this.last = lastClosedSession(track.calendar, t);
  }

  close(i: number): number | undefined {
    return this.version(i)?.close;
  }

  volume(i: number): number | undefined {
    return this.version(i)?.volume;
  }

  /** Последняя сессия с доступной ценой, если она отстаёт не больше чем на maxStale. */
  anchor(maxStale: number): number | null {
    return findAnchor(this.last, maxStale, (i) => this.close(i) !== undefined);
  }

  private version(i: number): Version | undefined {
    const list = this.track.versions[i];
    return list?.[lastIndexAtOrBefore(list, (v) => v.availableAt, this.t)];
  }
}

/** Два ряда на общих датах. Индексы — по списку общих сессий, а не по календарю одного из них. */
export class PairView {
  readonly last: number;
  private readonly a: SeriesView;
  private readonly b: SeriesView;

  constructor(
    readonly pair: Pair,
    t: number,
  ) {
    this.a = new SeriesView(pair.a, t);
    this.b = new SeriesView(pair.b, t);
    this.last = lastIndexAtOrBefore(pair.common, (c) => c.closedAt, t);
  }

  closes(j: number): readonly [number, number] | undefined {
    const c = this.pair.common[j];
    if (!c) return undefined;
    const a = this.a.close(c.a);
    const b = this.b.close(c.b);
    return a === undefined || b === undefined ? undefined : [a, b];
  }

  anchor(maxStale: number): number | null {
    return findAnchor(this.last, maxStale, (j) => this.closes(j) !== undefined);
  }
}

function findAnchor(last: number, maxStale: number, has: (i: number) => boolean): number | null {
  for (let i = last; i >= 0 && i >= last - maxStale; i--) if (has(i)) return i;
  return null;
}
