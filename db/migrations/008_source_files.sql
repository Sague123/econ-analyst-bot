-- 008_source_files: исходные файлы локального импорта и отзыв свечи.
-- Сам файл лежит в каталоге архива под именем своего SHA-256; здесь — чей он, когда получен и что из него загружено.
-- Контракт: src/marketdata/CONTRACT.md.

create table md_source_files (
  sha256        text primary key check (sha256 ~ '^[0-9a-f]{64}$'),
  source_id     text not null references md_source_terms (source_id),
  file_name     text not null,               -- имя у источника: новая версия файла приходит под тем же именем
  bytes         bigint not null check (bytes > 0),
  -- publisher — хеш сверен с опубликованным источником; none — источник хеш не публикует.
  checksum      text not null check (checksum in ('publisher', 'none')),
  terms_version text not null,               -- редакция условий, с которой согласился человек при импорте
  received_at   timestamptz not null
);
create index md_source_files_name_idx on md_source_files (source_id, file_name, received_at);

-- Какой файл уже загружен в какой ряд. Повторный импорт того же файла ничего не делает:
-- иначе старый файл, поданный после нового, вернул бы прежние значения.
create table md_file_imports (
  series_id   text not null references md_series (id),
  sha256      text not null references md_source_files (sha256),
  imported_at timestamptz not null,
  covers_from date not null,
  covers_to   date not null,
  records     int not null,
  inserted    int not null,
  revised     int not null,
  withdrawn   int not null,
  primary key (series_id, sha256),
  check (covers_to >= covers_from)
);

create trigger md_source_files_immutable before update on md_source_files for each row execute function md_reject_update();
create trigger md_file_imports_immutable before update on md_file_imports for each row execute function md_reject_update();

-- Отзыв свечи: источник убрал её из исправленного файла. Строка без цен и с качеством missing;
-- с её available_at и до следующей версии свечи нет.
alter table md_candles
  alter column open drop not null,
  alter column high drop not null,
  alter column low drop not null,
  alter column close drop not null,
  drop constraint md_candles_quality_check,
  add constraint md_candles_withdrawn_check check (
    num_nulls(open, high, low, close) = case when quality = 'missing' then 4 else 0 end
    and (quality <> 'missing' or volume is null)
  );
