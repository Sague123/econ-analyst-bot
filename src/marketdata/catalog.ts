import type { Pool, PoolClient } from "../common/db.js";
import { PgHealth } from "../common/health.js";
import { isIsoDate, TradingCalendar } from "./calendar.js";
import { transaction, withClient } from "./store.js";
import {
  MarketDataError,
  type CalendarDef,
  type CalendarException,
  type CalendarRule,
  type InstrumentDef,
  type MarketSourceDef,
  type Series,
  type SeriesDef,
} from "./types.js";

/**
 * Справочники: источники с условиями, календари, инструменты, ряды.
 * Повторная регистрация обновляет описание. То, что меняет смысл уже сохранённых
 * чисел (единица, источник, частота), у ряда не меняется: это новый ряд.
 */

type Db = Pool | PoolClient;

const immutable = (what: string) =>
  new MarketDataError("immutable_definition", `${what}: определение меняет смысл уже сохранённых данных — заведите новый id`);

export async function registerSource(pool: Pool, def: MarketSourceDef): Promise<void> {
  const synthetic = def.synthetic ?? false;
  if (synthetic !== def.id.startsWith("synthetic_")) {
    throw new MarketDataError("invalid_definition", `${def.id}: префикс synthetic_ и признак synthetic бывают только вместе`);
  }
  const granted = [def.storage, def.redistribution, def.commercialUse].includes("allowed");
  if (granted && !synthetic && !(def.termsUrl && def.checkedOn)) {
    throw new MarketDataError("invalid_definition", `${def.id}: разрешение без ссылки на условия и даты проверки`);
  }
  await new PgHealth(pool).register([def]);
  await pool.query(
    `insert into md_source_terms (source_id, storage, redistribution, commercial_use, attribution, terms_url, checked_on, synthetic)
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (source_id) do update set
       storage = excluded.storage, redistribution = excluded.redistribution, commercial_use = excluded.commercial_use,
       attribution = excluded.attribution, terms_url = excluded.terms_url, checked_on = excluded.checked_on`,
    [def.id, def.storage, def.redistribution, def.commercialUse, def.attribution ?? null, def.termsUrl ?? null, def.checkedOn ?? null, synthetic],
  );
}

/** Сохранить календарь целиком: правила и праздники заменяются. */
export async function saveCalendar(pool: Pool, def: CalendarDef): Promise<void> {
  new TradingCalendar(def); // проверка до записи
  await withClient(pool, (client) =>
    transaction(client, async () => {
      const { rowCount } = await client.query(
        `insert into md_calendars (id, name, tz, covered_from, covered_to) values ($1, $2, $3, $4, $5)
         on conflict (id) do update set name = excluded.name, covered_from = excluded.covered_from, covered_to = excluded.covered_to
         where md_calendars.tz = excluded.tz`,
        [def.id, def.name, def.tz, def.coveredFrom, def.coveredTo ?? null],
      );
      if (rowCount === 0) throw immutable(`календарь ${def.id}`);
      await client.query("delete from md_calendar_rules where calendar_id = $1", [def.id]);
      await client.query("delete from md_calendar_exceptions where calendar_id = $1", [def.id]);
      for (const r of def.rules) {
        await client.query(
          `insert into md_calendar_rules (calendar_id, iso_weekday, valid_from, valid_to, open_time, open_day_offset, close_time, close_day_offset)
           select $1, d, $3, $4, $5, $6, $7, $8 from unnest($2::smallint[]) d`,
          [def.id, r.isoWeekdays, r.validFrom, r.validTo ?? null, r.open, r.openDayOffset ?? 0, r.close, r.closeDayOffset ?? 0],
        );
      }
      for (const e of def.exceptions) {
        await client.query(
          `insert into md_calendar_exceptions (calendar_id, session_date, closed, open_time, open_day_offset, close_time, close_day_offset, reason)
           values ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [def.id, e.date, e.hours === null, e.hours?.open ?? null, e.hours?.openDayOffset ?? 0, e.hours?.close ?? null, e.hours?.closeDayOffset ?? 0, e.reason],
        );
      }
    }),
  );
}

export async function loadCalendar(db: Db, id: string): Promise<TradingCalendar> {
  const head = await db.query<{ name: string; tz: string; covered_from: string; covered_to: string | null }>(
    "select name, tz, covered_from::text, covered_to::text from md_calendars where id = $1",
    [id],
  );
  const c = head.rows[0];
  if (!c) throw new MarketDataError("unknown_calendar", `нет календаря ${id}`);
  const rules = await db.query<{ iso_weekday: number; valid_from: string; valid_to: string | null; open: string; od: -1 | 0; close: string; cd: 0 | 1 }>(
    `select iso_weekday, valid_from::text, valid_to::text, to_char(open_time, 'HH24:MI') as open, open_day_offset as od,
            to_char(close_time, 'HH24:MI') as close, close_day_offset as cd
       from md_calendar_rules where calendar_id = $1 order by iso_weekday, valid_from`,
    [id],
  );
  const exceptions = await db.query<{ date: string; closed: boolean; open: string; od: -1 | 0; close: string; cd: 0 | 1; reason: string }>(
    `select session_date::text as date, closed, to_char(open_time, 'HH24:MI') as open, open_day_offset as od,
            to_char(close_time, 'HH24:MI') as close, close_day_offset as cd, reason
       from md_calendar_exceptions where calendar_id = $1 order by session_date`,
    [id],
  );
  return new TradingCalendar({
    id,
    name: c.name,
    tz: c.tz,
    coveredFrom: c.covered_from,
    ...(c.covered_to ? { coveredTo: c.covered_to } : {}),
    rules: rules.rows.map(
      (r): CalendarRule => ({
        isoWeekdays: [r.iso_weekday],
        validFrom: r.valid_from,
        ...(r.valid_to ? { validTo: r.valid_to } : {}),
        open: r.open,
        openDayOffset: r.od,
        close: r.close,
        closeDayOffset: r.cd,
      }),
    ),
    exceptions: exceptions.rows.map(
      (e): CalendarException => ({
        date: e.date,
        hours: e.closed ? null : { open: e.open, openDayOffset: e.od, close: e.close, closeDayOffset: e.cd },
        reason: e.reason,
      }),
    ),
  });
}

export async function registerInstrument(db: Db, def: InstrumentDef): Promise<void> {
  const { rowCount } = await db.query(
    `insert into md_instruments (id, name, asset_class, kind, underlying, quote, venue, calendar_id) values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (id) do update set name = excluded.name, asset_class = excluded.asset_class
     where (md_instruments.kind, md_instruments.underlying, md_instruments.quote, md_instruments.venue, md_instruments.calendar_id)
           is not distinct from (excluded.kind, excluded.underlying, excluded.quote, excluded.venue, excluded.calendar_id)`,
    [def.id, def.name, def.assetClass, def.kind, def.underlying, def.quote, def.venue ?? null, def.calendarId],
  );
  if (rowCount === 0) throw immutable(`инструмент ${def.id}`);
}

export async function registerSeries(db: Db, def: SeriesDef): Promise<void> {
  if (!isIsoDate(def.historyFrom)) throw new MarketDataError("invalid_definition", `ряд ${def.id}: неверная дата начала истории ${def.historyFrom}`);
  // Начало истории можно сдвинуть, только если от него не отсчитываются периоды.
  const { rowCount } = await db.query(
    `insert into md_series as s (id, kind, source_id, source_symbol, instrument_id, name, unit, volume_unit, adjustment, frequency, calendar_id,
                                 history_from, publication_lag, availability_policy, recheck_periods, storage, terms_note)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, make_interval(secs => $13), $14, $15, $16, $17)
     on conflict (id) do update set
       name = excluded.name, history_from = excluded.history_from, publication_lag = excluded.publication_lag,
       availability_policy = excluded.availability_policy, recheck_periods = excluded.recheck_periods,
       storage = excluded.storage, terms_note = excluded.terms_note
     where (s.kind, s.source_id, s.source_symbol, s.instrument_id, s.unit, s.volume_unit, s.adjustment, s.frequency, s.calendar_id)
           is not distinct from (excluded.kind, excluded.source_id, excluded.source_symbol, excluded.instrument_id, excluded.unit,
                                 excluded.volume_unit, excluded.adjustment, excluded.frequency, excluded.calendar_id)
       and (s.history_from = excluded.history_from or s.frequency in ('session', 'irregular'))`,
    [
      def.id,
      def.kind,
      def.sourceId,
      def.sourceSymbol,
      def.instrumentId ?? null,
      def.name,
      def.unit,
      def.volumeUnit ?? null,
      def.adjustment ?? "none",
      def.frequency,
      def.calendarId,
      def.historyFrom,
      def.publicationLagMs / 1000,
      def.availabilityPolicy,
      def.recheckPeriods ?? 5,
      def.storage,
      def.termsNote ?? null,
    ],
  );
  if (rowCount === 0) throw immutable(`ряд ${def.id}`);
}

interface SeriesRow {
  id: string;
  kind: Series["kind"];
  source_id: string;
  source_symbol: string;
  instrument_id: string | null;
  name: string;
  unit: string;
  volume_unit: string | null;
  adjustment: Series["adjustment"];
  frequency: Series["frequency"];
  calendar_id: string;
  history_from: string;
  lag_ms: string;
  availability_policy: Series["availabilityPolicy"];
  recheck_periods: number;
  storage: Series["storage"];
  terms_note: string | null;
  source_storage: Series["sourceStorage"];
  synthetic: boolean;
}

export async function loadSeries(db: Db, id: string): Promise<Series> {
  const { rows } = await db.query<SeriesRow>(
    `select s.id, s.kind, s.source_id, s.source_symbol, s.instrument_id, s.name, s.unit, s.volume_unit, s.adjustment, s.frequency,
            s.calendar_id, s.history_from::text, (extract(epoch from s.publication_lag) * 1000)::bigint::text as lag_ms,
            s.availability_policy, s.recheck_periods, s.storage, s.terms_note, t.storage as source_storage, t.synthetic
       from md_series s join md_source_terms t using (source_id) where s.id = $1`,
    [id],
  );
  const r = rows[0];
  if (!r) throw new MarketDataError("unknown_series", `нет ряда ${id}`);
  return {
    id: r.id,
    kind: r.kind,
    sourceId: r.source_id,
    sourceSymbol: r.source_symbol,
    ...(r.instrument_id ? { instrumentId: r.instrument_id } : {}),
    name: r.name,
    unit: r.unit,
    ...(r.volume_unit ? { volumeUnit: r.volume_unit } : {}),
    adjustment: r.adjustment,
    frequency: r.frequency,
    calendarId: r.calendar_id,
    historyFrom: r.history_from,
    publicationLagMs: Number(r.lag_ms),
    availabilityPolicy: r.availability_policy,
    recheckPeriods: r.recheck_periods,
    storage: r.storage,
    ...(r.terms_note ? { termsNote: r.terms_note } : {}),
    sourceStorage: r.source_storage,
    synthetic: r.synthetic,
  };
}
