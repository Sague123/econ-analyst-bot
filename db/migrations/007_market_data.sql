-- 007_market_data: дневные свечи, макронаблюдения, водяные знаки, пропуски, журнал ошибок.
-- Три времени у каждой строки: observation_at — к чему относится, available_at — когда стало известно миру,
-- received_at — когда получили мы. Пересмотр — всегда новая строка.
-- Контракт: src/marketdata/CONTRACT.md.

-- Откуда взялось available_at:
--   source   — момент назвал источник;
--   derived  — конец периода + publication_lag ряда;
--   received — момент неизвестен, взято время получения.
create type md_available_basis as enum ('source', 'derived', 'received');

create table md_candles (
  series_id       text not null references md_series (id),
  period_date     date not null,             -- торговая дата сессии
  revision        int not null check (revision >= 0),  -- порядок поступления; 0 — первая полученная версия
  observation_at  timestamptz not null,      -- открытие сессии
  period_end      timestamptz not null,      -- закрытие сессии
  available_at    timestamptz not null,
  available_basis md_available_basis not null,
  received_at     timestamptz not null,
  quality         data_quality not null,
  source_ref      text,
  open            md_decimal not null,       -- цена бывает отрицательной: WTI, апрель 2020
  high            md_decimal not null,
  low             md_decimal not null,
  close           md_decimal not null,
  volume          md_decimal check (volume >= 0),  -- null: источник не даёт объём
  primary key (series_id, period_date, revision),
  constraint md_candles_ohlc_check check (high >= greatest(open, close, low) and low <= least(open, close)),
  constraint md_candles_period_check check (period_end > observation_at),
  constraint md_candles_available_check check (available_at >= period_end and available_at <= received_at),
  constraint md_candles_quality_check check (quality <> 'missing')  -- нет свечи — нет строки
);
create index md_candles_asof_idx on md_candles (series_id, period_date, available_at desc, revision desc);

create table md_observations (
  series_id       text not null references md_series (id),
  period_date     date not null,             -- начало периода, за который значение
  revision        int not null check (revision >= 0),
  observation_at  timestamptz not null,
  period_end      timestamptz not null,
  available_at    timestamptz not null,
  available_basis md_available_basis not null,
  received_at     timestamptz not null,
  quality         data_quality not null,
  source_ref      text,
  value           md_decimal,                -- null: источник явно сообщил, что значения нет
  primary key (series_id, period_date, revision),
  constraint md_observations_missing_check check ((value is null) = (quality = 'missing')),
  constraint md_observations_period_check check (period_end > observation_at),
  -- Предварительная оценка может выйти до конца периода, но не раньше его начала.
  constraint md_observations_available_check check (available_at >= observation_at and available_at <= received_at)
);
create index md_observations_asof_idx on md_observations (series_id, period_date, available_at desc, revision desc);

-- Полученная версия не переписывается: иначе исторический снимок нельзя воспроизвести.
create function md_reject_update() returns trigger language plpgsql as $$
begin
  raise exception '%: версии неизменяемы, пересмотр — новая строка', tg_table_name;
end $$;
create trigger md_candles_immutable before update on md_candles for each row execute function md_reject_update();
create trigger md_observations_immutable before update on md_observations for each row execute function md_reject_update();

-- Водяной знак ряда. loaded_through двигается, только когда окно пройдено целиком;
-- незаконченное окно хранит свои границы и страницу, с которой продолжать.
create table md_watermarks (
  series_id      text primary key references md_series (id),
  loaded_through date,
  window_from    date,
  window_to      date,
  page_token     text,                       -- null при открытом окне: первая страница
  pages_done     int not null default 0,
  updated_at     timestamptz not null,
  check ((window_from is null) = (window_to is null)),
  check (window_from is not null or (page_token is null and pages_done = 0)),
  check (window_to >= window_from)
);

-- Источник опрошен, срок публикации прошёл, а данных за период нет.
create table md_gaps (
  series_id       text not null references md_series (id),
  period_date     date not null,
  detected_at     timestamptz not null,
  last_checked_at timestamptz not null,
  resolved_at     timestamptz,
  primary key (series_id, period_date)
);
create index md_gaps_open_idx on md_gaps (series_id, period_date) where resolved_at is null;

-- Сбои запросов — по строке на случай (record_key пуст). Повтор одной и той же отклонённой записи — счётчик.
create table md_ingest_errors (
  id          bigserial primary key,
  series_id   text not null references md_series (id),
  stage       text not null check (stage in ('config', 'fetch', 'validate')),
  code        text not null,
  message     text not null,
  record_key  text,                          -- период отклонённой записи
  record      jsonb,                         -- сама отклонённая запись
  retry_at    timestamptz,
  occurrences int not null default 1,
  first_at    timestamptz not null,
  last_at     timestamptz not null,
  constraint md_ingest_errors_record_key unique (series_id, code, record_key)
);
create index md_ingest_errors_last_idx on md_ingest_errors (series_id, last_at desc);
