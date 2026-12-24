# Контракты панели

Браузер получает один документ `econ-dashboard/1` из `GET /api/bundle`. Его собирает адаптер
(`adapter/lab.js`) из файлов стенда. Меняется смысл поля — меняется версия.

```
<каталог прогона>/
  report.json, forecasts.jsonl       или lab/report.json, lab/forecasts.jsonl (research:demo)
  ledger.jsonl                       необязательно
  dashboard.json                     необязательно: разметка, которой нет в стенде
  market.json, events.json           необязательно
```

## Вход: стенд, `contract_version` "1"

Контракт стенда — [README стенда](../experiments/market-validation/README.md) и
[RESEARCH-PIPELINE.md](../docs/RESEARCH-PIPELINE.md). Адаптер читает:

| Файл | Поля |
| --- | --- |
| `report.json` | `run.*`, `data.{kind,sha256,series.*.sources}`, `config.{horizon_sessions\|horizon_days,seed}`, `models.*.version`, `final_holdout_opened`, `instruments.*.{holdout_start,stages.development.models.*.n_total}` |
| `forecasts.jsonl` | `stage`, `instrument`, `as_of`, `fold_cutoff`, `target`, `label_known_at`, `forecasts.<модель>.{point,p_up,intervals,abstain_reason,meta}` |
| `ledger.jsonl` | `data_sha256`, `config_hash`, `stage` |

Прогон отклоняется целиком, если: другая версия контракта; нет `holdout_start`; число точек разработки
не совпадает с `n_total` (файлы разных прогонов); повтор точки; отказ с числом.

`p_up` передаётся в браузер только калиброванной модели. «Калиброван» нельзя вывести из отчёта стенда:
нужна явная запись с той же версией модели.

Класс данных: `synthetic` (так пометил стенд) → `reconstructed` (есть источники `…:reconstructed`) →
`verified_pit` (только при явном подтверждении) → иначе `unverified`.

## `dashboard.json`

```json
{
  "title": "Недельный горизонт",
  "segments": { "BTCUSDT": "crypto" },
  "calibrated": { "имя_модели": { "version": "1", "method": "как проверено" } },
  "dataClass": "verified_pit",
  "verification": "кем и чем подтверждена point-in-time история"
}
```

Сегменты: `crypto`, `tech`, `bonds`, `commodities`.

## `econ-dashboard-market/1` — `market.json`

```json
{
  "contract": "econ-dashboard-market/1",
  "dataClass": "reconstructed",
  "holdoutStart": "2025-11-01T00:00:00Z",
  "assets": [{ "id": "BTCUSDT", "segment": "crypto", "closes": [["2025-10-30", 100.0], ["2025-10-31", null]] }]
}
```

`closes` — дата сессии и закрытие; `null` — значения нет. Пропущенную сессию передавайте строкой с
`null`: ось сегмента строится из дат его активов. Цены — с поправкой на сплиты; уровни доходностей
облигаций сюда не подходят (нужны цены). `holdoutStart` обязателен для несинтетических данных.

**Ограничение point-in-time:** ряд один, без версий. Для `verified_pit` экспортёр должен отдавать первую
опубликованную версию каждого закрытия.

## `econ-dashboard-events/1` — `events.json`

Контракт для будущего модуля новостей. Загрузки и разбора здесь нет.

```json
{
  "contract": "econ-dashboard-events/1",
  "dataClass": "unverified",
  "holdoutStart": "2025-11-01T00:00:00Z",
  "items": [{
    "id": "src:123",
    "publishedAt": "2025-04-02T20:00:00Z",
    "firstSeenAt": "2025-04-02T20:04:00Z",
    "source": "код источника из реестра",
    "url": null,
    "title": "заголовок",
    "shockType": "geopolitics",
    "segments": ["tech"]
  }]
}
```

`shockType`: `macro`, `policy`, `geopolitics`, `regulatory`, `earnings`, `other`. `publishedAt` — время
публикации у источника, не загрузки. Порядок относительно эпизода считается по UTC-суткам его начала;
внутри этих суток он помечается неизвестным.

## Что нужно от ветки с настоящими данными

Без этого панель работает, но показывает «недоступно».

1. `market.json` по сегментам (экраны «Аномалии» и «События»).
2. `dashboard.json` с разметкой инструментов по сегментам.
3. Горизонты 1/5/20 **сессий**: `config.horizon_sessions` в отчёте. Сейчас стенд знает только
   `horizon_days`; панель покажет его как календарные дни и не выдаст за сессии.
4. Желательно: режим рынка и хеш прогона в `forecasts.jsonl`. Сейчас режим есть только в `meta` моста,
   а принадлежность файлов одному прогону проверяется лишь по числу точек.

Ядро, импортеры, схема БД и стенд этой веткой не менялись.
