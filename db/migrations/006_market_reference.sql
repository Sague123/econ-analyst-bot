-- 006_market_reference: справочники рыночных рядов — условия источников, календари, инструменты, ряды.
-- Только новые таблицы с префиксом md_; facts, jobs и ingest_cursors не меняются.
-- Контракт: src/marketdata/CONTRACT.md.

-- Конечное десятичное число: numeric сам по себе принимает NaN и Infinity.
create domain md_decimal as numeric check (value not in ('NaN', 'Infinity', '-Infinity'));

-- 'unverified' — условия не прочитаны. Хранить можно только при 'allowed'.
create type md_permission as enum ('unverified', 'allowed', 'forbidden');

create table md_source_terms (
  source_id      text primary key references sources (id),
  storage        md_permission not null default 'unverified',   -- хранить у себя
  redistribution md_permission not null default 'unverified',   -- показывать сырые данные другим
  commercial_use md_permission not null default 'unverified',
  attribution    text,                       -- обязательная подпись при показе
  terms_url      text,
  checked_on     date,                       -- когда условия прочитал человек
  synthetic      boolean not null default false,
  -- Синтетику видно по самому имени источника, и наоборот.
  constraint md_source_terms_synthetic_check check (synthetic = starts_with(source_id, 'synthetic_')),
  -- Разрешение без ссылки на условия и даты проверки не принимается.
  constraint md_source_terms_evidence_check check (
    synthetic
    or 'allowed' not in (storage, redistribution, commercial_use)
    or (terms_url is not null and checked_on is not null)
  )
);

create table md_calendars (
  id           text primary key,             -- 'CRYPTO_24X7'
  name         text not null,
  tz           text not null,                -- пояс, в котором заданы часы торгов
  covered_from date not null,                -- вне покрытия праздники неизвестны, и пропуск не отличить от выходного
  covered_to   date,                         -- null: правила действуют бессрочно (24/7)
  check (covered_to is null or covered_to >= covered_from)
);

-- Недельный шаблон. Сессия относится к дате session_date; открыться она может накануне (фьючерсы), закрыться — назавтра.
create table md_calendar_rules (
  calendar_id      text not null references md_calendars (id) on delete cascade,
  iso_weekday      smallint not null check (iso_weekday between 1 and 7),
  valid_from       date not null,
  valid_to         date,
  open_time        time not null,            -- местное время
  open_day_offset  smallint not null default 0 check (open_day_offset between -1 and 0),
  close_time       time not null,
  close_day_offset smallint not null default 0 check (close_day_offset between 0 and 1),
  primary key (calendar_id, iso_weekday, valid_from),
  check (valid_to is null or valid_to >= valid_from),
  check (open_day_offset * interval '1 day' + open_time::interval < close_day_offset * interval '1 day' + close_time::interval)
);

-- Праздники и сокращённые дни.
create table md_calendar_exceptions (
  calendar_id      text not null references md_calendars (id) on delete cascade,
  session_date     date not null,
  closed           boolean not null,
  open_time        time,
  open_day_offset  smallint not null default 0 check (open_day_offset between -1 and 0),
  close_time       time,
  close_day_offset smallint not null default 0 check (close_day_offset between 0 and 1),
  reason           text not null,
  primary key (calendar_id, session_date),
  check (closed = (open_time is null) and closed = (close_time is null)),
  check (closed or open_day_offset * interval '1 day' + open_time::interval < close_day_offset * interval '1 day' + close_time::interval)
);

-- Инструмент на конкретной площадке; underlying связывает его с базовым активом.
create table md_instruments (
  id          text primary key,              -- 'BTCUSDT.SPOT.BINANCE'
  name        text not null,
  asset_class text not null check (asset_class in ('crypto', 'equity', 'index', 'fx', 'commodity', 'rate', 'volatility')),
  kind        text not null check (kind in ('spot', 'perpetual', 'future', 'index', 'etf', 'stock')),
  underlying  text not null,                 -- 'BTC', 'GOLD', 'SPX'
  quote       text not null,                 -- 'USDT', 'USD', 'points'
  venue       text,
  calendar_id text not null references md_calendars (id)
);

-- Ряд — единица загрузки: что, из какого источника и с какой частотой.
create table md_series (
  id                  text primary key,
  kind                text not null check (kind in ('candle', 'observation')),
  source_id           text not null references md_source_terms (source_id),
  source_symbol       text not null,         -- имя ряда у источника
  instrument_id       text references md_instruments (id),
  name                text not null,
  unit                text not null,         -- единица цены или значения
  volume_unit         text,
  adjustment          text not null default 'none' check (adjustment in ('none', 'split', 'total_return')),
  frequency           text not null check (frequency in ('session', 'weekly', 'monthly', 'quarterly', 'irregular')),
  calendar_id         text not null references md_calendars (id),
  history_from        date not null,         -- начало истории; для недель и месяцев — ещё и точка отсчёта периодов
  publication_lag     interval not null default '0',  -- через сколько после конца периода данные ожидаются
  availability_policy text not null check (availability_policy in ('source', 'derived', 'received')),
  recheck_periods     int not null default 5 check (recheck_periods between 0 and 1000),
  storage             md_permission not null default 'unverified',  -- права на отдельный ряд бывают строже, чем на источник
  terms_note          text,
  constraint md_series_candle_check check (kind = 'observation' or (instrument_id is not null and frequency = 'session')),
  constraint md_series_volume_check check (kind = 'candle' or volume_unit is null),
  constraint md_series_lag_check check (publication_lag >= interval '0'),
  constraint md_series_anchor_check check (frequency not in ('monthly', 'quarterly') or extract(day from history_from) <= 28)
);
create index md_series_source_idx on md_series (source_id);
create index md_series_instrument_idx on md_series (instrument_id);
