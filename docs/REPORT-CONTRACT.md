# Контракт отчёта проверки

Для экрана ECO-02 и любого другого читателя. Пишет отчёт `npm run research:validate`, читатель ничего в папке не меняет.

- **Формат:** `econ-validation-report/1` и `econ-validation-manifest/1`. Другое значение `format` — показать ошибку, а не пытаться прочитать.
- **Совместимость:** новые поля могут появиться без смены номера; неизвестные поля пропускайте. Удаление поля или смена смысла — новый номер.
- **Образец:** [`docs/report-sample/`](report-sample/) — синтетика, 2 пары и по 60 точек журнала из полного прогона. Метрики в его `report.json` посчитаны по всем точкам, поэтому с усечённым журналом не сойдутся.

## Где лежит

`experiments/market-validation/reports/validation/`

| Путь | Что |
| --- | --- |
| `real/` | прогон на импортированных файлах; папки нет, пока его не запускали |
| `synthetic/` | прогон на придуманных файлах |
| `<папка>/report.json` | метрики и вердикты |
| `<папка>/manifest.json` | хеши, версии, файлы источников, без метрик |
| `<папка>/forecasts.<класс>.jsonl` | журнал: строка на точку; имена файлов брать из `report.json → forecasts` |
| `<папка>/<ряд>-h<горизонт>/` | внутренние файлы стенда, на них не опираться |
| `ledger-v1.jsonl`, `ledger-v1-synthetic.jsonl` | журнал запусков стенда, копится между прогонами |

Новый прогон полностью заменяет папку. Всё это исключено из Git: внутри могут быть цены с ограниченной лицензией.

## Синтетика и настоящие данные

Два независимых признака, показывать нужно оба.

| Поле | Значения | Смысл |
| --- | --- | --- |
| `report.dataClass` | `synthetic`, `real` | откуда весь прогон |
| `evidence` в строке журнала | `synthetic` | цены придуманы |
| | `reconstructed` | цены настоящие, момент публикации посчитан по правилу |
| | `recorded` | момент назвал источник или это время получения: verified point-in-time |

Класс точки — худший среди её цен. Настоящая история Binance, Treasury и SPY будет `reconstructed`. Имена синтетических рядов начинаются с `SYN.`

## report.json

| Поле | Тип | Смысл |
| --- | --- | --- |
| `protocol` | `{file, id, sha256, frozenOn}` | правила проверки |
| `holdout` | `{start, opened, dataAsOf}` | `opened` всегда `false`; данных с `start` в папке нет |
| `receivedBy` | время UTC | состояние базы |
| `blockers[]` | `{series, role, reason}` | чего не хватило; `role` — `instrument` или `context` |
| `datasets[].series[]` | объект | происхождение ряда, ниже |
| `forecasts` | `{<класс>: {file, rows}}` | файлы журнала; пустой объект — точек нет |
| `cells[]` | объект | пара «ряд × горизонт», ниже; пустой список — ни одного инструмента с данными |
| `run` | объект | время, команда, коммит, версии; меняется от запуска к запуску |

**Ряд в `datasets`:** `id`, `role`, `source`, `calendar`, `frequency`, `status` (`complete`, `partial`, `empty`, `unknown`), `periods`, `versions`, `recorded {source, received}`, `reconstructed`, `withdrawals`, `early`, `firstDate`, `lastDate`, `missing[] {date, reason}`, `files[] {name, sha256, checksum, termsVersion, receivedAt}`. Ряд контекста повторяется у каждого инструмента: убирайте дубли по `id`.

**Пара в `cells`:** `name`, `instrument`, `horizonSessions`, `models {имя: версия}`, `samples`, `excluded {причина: число}`, `leakage_audit.passed`, `verdicts[модель][mae|brier] {status, reason, p_threshold}`, `comparisons` (на сколько проверок поделён порог) и `stages.development`:

| Поле | Смысл |
| --- | --- |
| `period`, `folds` | границы и число окон walk-forward |
| `models[имя]` | метрики модели на её точках |
| `matched.ts_analogs` | `{n, n_effective, models}` — все модели на датах, где ответили все. Сравнивать модели только здесь |
| `comparisons[модель][эталон]` | `mae` или `brier`: `skill` (доля выигрыша) и `loss_reduction {mean, ci_low, ci_high, p_value}` |
| `stability[модель]` | `regime`, `context`, `year` → `{n, skill}`; описание, без проверки значимости |
| `simulation` | учебная симуляция издержек или `null`; не доходность стратегии |

**Метрики модели:** `n` прогнозов из `n_total` точек, `n_effective` без перекрытий, `abstain_rate`, `abstain_reasons`, `mae`, `direction`, `coverage["0.5"|"0.8"|"0.9"].mean`, `brier`, `raw_frequency {mean_share, min_sample, calibrated: false}`, `regimes`. Поля нет, если его не из чего считать. Отсутствие — это не ноль.

**Вердикты:** `preliminary_dev_only`, `not_proven`, `insufficient_data`, `not_applicable`, `suspect_leakage`, `invalid_leakage`. «Доказано» при закрытом holdout не бывает.

## Строка журнала

| Поле | Смысл |
| --- | --- |
| `instrument`, `horizon_sessions` | ключ пары; вместе с `as_of` — ключ строки |
| `stage` | здесь только `development` |
| `as_of` | момент прогноза, UTC |
| `target`, `label_known_at` | факт и когда он стал известен |
| `evidence` | класс данных |
| `regime` | `trend_up`, `trend_down`, `trend_flat` / `vol_high`, `vol_low` или `unknown` |
| `context_regime` | ход реальной ставки: `rising`, `falling`, `flat`, `unknown`; `null` — ряда нет |
| `fold_cutoff` | начало тестового окна |
| `forecasts[модель]` | прогноз или отказ |

`target`, `point` и границы интервалов — **лог-доходность** за горизонт: 0.01 ≈ 1%. В проценты цены переводит `exp(x) − 1`.

**Прогноз:** `point`, `p_up`, `intervals[] {level, low, high}`; каждое может быть `null`. `raw_frequency {share, n, calibrated: false}` — доля выросших аналогов, вероятностью не называть.

**Отказ:** есть `abstain_reason`, чисел нет. Не рисовать нулём и не соединять линией. Причины ядра: `regime_mismatch`, `insufficient_analogs`, `insufficient_scaling_sample`, `insufficient_history` и другие коды ядра; несколько — через `+`. У `price_ridge` — `out_of_distribution`: текущие признаки вне обучающей выборки.

**`meta` у `ts_analogs`:** `anchor_ref` (опорная цена), `regime`, `eligible`, `outcomes_known_by`, `config_sha256`, `context_not_used {ряд: ссылка или null}`; у прогноза — `analogs[] {as_of, from_ref, to_ref}`, у отказа — `reasons[] {code, detail}`. Ссылка `md:<ряд>:<дата>:r<версия>` указывает на строку в базе.

**Модели:** `zero`, `historical_median`, `unconditional`, `momentum`, `price_ridge` — эталоны, `ts_analogs` — ядро.

## Журнал запусков

Строка на запуск: `run_at`, `stage`, `config_hash`, `data_sha256`, `data_kind`, `models[]`, `holdout`. `config_hash` совпадает с `cells[].labConfigHash`. При закрытом holdout поле `holdout` пустое.

## Как считать, чтобы числа сошлись

- MAE — среднее `|point − target|` по ответившим точкам.
- Верный знак — без точек, где `point` или `target` равен нулю. У `zero` его нет.
- Покрытие — границы интервала включены.
- Сравнение моделей — по пересечению дат, где не отказалась ни одна.

## Диагностика

`npm run research:diagnose` добавляет в папку прогона `diagnostics.json` и `diagnostics.md`: причины отказов, вывод по каждой паре, гипотезы v2. Формат — в [DIAGNOSTICS-CONTRACT.md](DIAGNOSTICS-CONTRACT.md).

## Готовый прототип

`npm run research:view -- --synthetic` собирает один файл из `research/view.html` и `src/research/validation/view.ts`. Он не развивается: ECO-02 может взять его за основу или заменить. Его метрики сверены с `report.json` по всем шести парам. Размеры полного прогона: 13 800 строк, журнал около 60 МБ, упакованные данные экрана — 20 МБ.
