# Сквозной запуск исследовательского MVP

> **СИНТЕТИЧЕСКИЕ ДАННЫЕ**, случайное блуждание без сигнала. Отчёт показывает, что части работают вместе,
> и ничего не говорит о рынке. Это не прогноз и не рекомендация.

Снимок: `asOf` 2026-12-01T01:00:00.000Z, `receivedBy` 2026-12-01T01:00:00.000Z. Код: `8af8a4309c4e` с незакоммиченными правками.
Данные `66d70de153cec781`, календари `6db78830699d90f8`, настройки ядра `48f93e5004e30054`, конфигурация стенда `029b39d4f24bc2a3`.

## Данные

| ряд | частота | календарь | версий | записано источником | записано при получении | восстановлено расчётом | отзывов | пропуски |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| SYN_COIN | session | CRYPTO_24X7 | 1248 | 0 | 0 | 1248 | 0 | 2026-02-10 |
| SYN_STOCK | session | SYN_EXCHANGE | 886 | 0 | 0 | 886 | 0 | нет |
| SYN_INDEX | session | SYN_EXCHANGE | 888 | 0 | 2 | 886 | 1 | нет |
| SYN_YIELD | session | SYN_EXCHANGE | 885 | 885 | 0 | 0 | 0 | нет |
| SYN_CPI | monthly | CRYPTO_24X7 | 79 | 79 | 0 | 0 | 0 | нет |

«Восстановлено расчётом» — момент публикации посчитан по правилу «закрытие + задержка». Пересматривал ли источник
такие значения до первой загрузки, неизвестно: это реконструкция, а не записанная история.

## Отзыв и возврат значения

Ряд SYN_INDEX, сессия 2026-02-27.

| asOf = receivedBy | действующее значение | версия | повтор после всех загрузок |
| --- | --- | --- | --- |
| 2026-03-01T01:00:00.000Z | 99.406 | `md:SYN_INDEX:2026-02-27:r0` | совпал |
| 2026-03-03T01:00:00.000Z | нет значения | `md:SYN_INDEX:2026-02-27:r1` | совпал |
| 2026-03-06T01:00:00.000Z | 100.4001 | `md:SYN_INDEX:2026-02-27:r2` | совпал |

## Аналитика на момент снимка

### SYN_COIN

Опорная сессия 2026-11-30 (`md:SYN_COIN:2026-11-30:r0`), режим: flat/normal.

| признак | значение |
| --- | --- |
| `return:1` | -0.0041 |
| `return:5` | -0.0095 |
| `return:20` | -0.0580 |
| `return:60` | -0.1431 |
| `vol:5` | 0.6962 |
| `vol:20` | 0.5251 |
| `drawdown:60` | -0.2243 |
| `volume_ratio:20` | 1.0715 |
| `rs:5:SYN_STOCK` | -0.0321 |
| `rs:20:SYN_STOCK` | -0.0328 |
| `rs:60:SYN_STOCK` | 0.2764 |
| `corr:20:SYN_STOCK` | 0.1134 |
| `beta:20:SYN_STOCK` | 0.4712 |
| `corr:60:SYN_STOCK` | -0.0275 |
| `beta:60:SYN_STOCK` | -0.0872 |
| `corr:120:SYN_STOCK` | -0.0488 |
| `beta:120:SYN_STOCK` | -0.1622 |
| `rs:5:SYN_YIELD` | нет: not_applicable |
| `rs:20:SYN_YIELD` | нет: not_applicable |
| `rs:60:SYN_YIELD` | нет: not_applicable |
| `corr:20:SYN_YIELD` | -0.1085 |
| `beta:20:SYN_YIELD` | -0.0670 |
| `corr:60:SYN_YIELD` | -0.0567 |
| `beta:60:SYN_YIELD` | -0.0469 |
| `corr:120:SYN_YIELD` | 0.0461 |
| `beta:120:SYN_YIELD` | 0.0396 |

Аналоги: отказ — regime_mismatch: в режиме flat/normal доля аналогов 0.26, нужно от 0.5.

### SYN_INDEX

Опорная сессия 2026-11-30 (`md:SYN_INDEX:2026-11-30:r0`), режим: flat/high.

| признак | значение |
| --- | --- |
| `return:1` | 0.0035 |
| `return:5` | -0.0327 |
| `return:20` | -0.0719 |
| `return:60` | -0.0311 |
| `vol:5` | 0.1458 |
| `vol:20` | 0.1668 |
| `drawdown:60` | -0.0898 |
| `volume_ratio:20` | нет: missing_volume |
| `rs:5:SYN_STOCK` | -0.0296 |
| `rs:20:SYN_STOCK` | -0.0263 |
| `rs:60:SYN_STOCK` | 0.0724 |
| `corr:20:SYN_STOCK` | 0.2571 |
| `beta:20:SYN_STOCK` | 0.3682 |
| `corr:60:SYN_STOCK` | 0.1969 |
| `beta:60:SYN_STOCK` | 0.1702 |
| `corr:120:SYN_STOCK` | 0.0486 |
| `beta:120:SYN_STOCK` | 0.0443 |
| `rs:5:SYN_YIELD` | нет: not_applicable |
| `rs:20:SYN_YIELD` | нет: not_applicable |
| `rs:60:SYN_YIELD` | нет: not_applicable |
| `corr:20:SYN_YIELD` | 0.3593 |
| `beta:20:SYN_YIELD` | 0.0839 |
| `corr:60:SYN_YIELD` | 0.0593 |
| `beta:60:SYN_YIELD` | 0.0136 |
| `corr:120:SYN_YIELD` | 0.0986 |
| `beta:120:SYN_YIELD` | 0.0230 |

Аналоги: отказ — regime_mismatch: в режиме flat/high доля аналогов 0.26, нужно от 0.5.

## Проверка на стенде

| инструмент | модель | метрика | вердикт | основание |
| --- | --- | --- | --- | --- |
| SYN_COIN | price_ridge | mae | `not_proven` | на holdout нет значимого преимущества над всеми эталонами |
| SYN_COIN | price_ridge | brier | `not_proven` | на holdout нет значимого преимущества над всеми эталонами |
| SYN_COIN | ts_analogs | mae | `insufficient_data` | неперекрывающихся исходов 9 < 52 |
| SYN_COIN | ts_analogs | brier | `not_applicable` | модель не даёт откалиброванной вероятности: сырая частота по Brier не оценивается |
| SYN_INDEX | price_ridge | mae | `not_proven` | на holdout нет значимого преимущества над всеми эталонами |
| SYN_INDEX | price_ridge | brier | `not_proven` | на holdout нет значимого преимущества над всеми эталонами |
| SYN_INDEX | ts_analogs | mae | `insufficient_data` | неперекрывающихся исходов 8 < 52 |
| SYN_INDEX | ts_analogs | brier | `not_applicable` | модель не даёт откалиброванной вероятности: сырая частота по Brier не оценивается |

| инструмент | этап | модель | прогнозов / точек | n эфф. | отказы | MAE | Brier | ECE | покр. 50 | покр. 80 | покр. 90 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| SYN_COIN | разработка | zero | 597 / 597 | 86 | 0.0% | 0.0644 | 0.2500 | 0.103 | 44.2% | 74.2% | 85.1% |
| SYN_COIN | разработка | historical_median | 597 / 597 | 86 | 0.0% | 0.0637 | 0.2467 | 0.058 | 43.0% | 75.5% | 84.9% |
| SYN_COIN | разработка | unconditional | 597 / 597 | 86 | 0.0% | 0.0636 | 0.2467 | 0.058 | 43.0% | 75.5% | 84.9% |
| SYN_COIN | разработка | momentum | 597 / 597 | 86 | 0.0% | 0.0644 | 0.2502 | 0.056 | 42.9% | 76.4% | 85.3% |
| SYN_COIN | разработка | price_ridge | 592 / 597 | 85 | 0.8% | 0.0665 | 0.2616 | 0.140 | 40.5% | 73.5% | 83.8% |
| SYN_COIN | разработка | ts_analogs | 7 / 597 | 2 | 98.8% | 0.0675 | — | — | 14.3% | 57.1% | 71.4% |
| SYN_COIN | holdout | zero | 373 / 373 | 54 | 0.0% | 0.0652 | 0.2500 | 0.066 | 49.9% | 78.3% | 88.5% |
| SYN_COIN | holdout | historical_median | 373 / 373 | 54 | 0.0% | 0.0642 | 0.2458 | 0.010 | 49.1% | 78.8% | 85.8% |
| SYN_COIN | holdout | unconditional | 373 / 373 | 54 | 0.0% | 0.0643 | 0.2458 | 0.010 | 49.1% | 78.8% | 85.8% |
| SYN_COIN | holdout | momentum | 373 / 373 | 54 | 0.0% | 0.0642 | 0.2453 | 0.012 | 50.1% | 79.4% | 86.3% |
| SYN_COIN | holdout | price_ridge | 373 / 373 | 54 | 0.0% | 0.0646 | 0.2482 | 0.018 | 49.6% | 78.8% | 85.8% |
| SYN_COIN | holdout | ts_analogs | 18 / 373 | 9 | 95.2% | 0.1312 | — | — | 16.7% | 33.3% | 33.3% |
| SYN_INDEX | разработка | zero | 351 / 351 | 71 | 0.0% | 0.0185 | 0.2500 | 0.044 | 43.3% | 73.5% | 86.3% |
| SYN_INDEX | разработка | historical_median | 351 / 351 | 71 | 0.0% | 0.0186 | 0.2528 | 0.052 | 41.3% | 74.1% | 84.6% |
| SYN_INDEX | разработка | unconditional | 351 / 351 | 71 | 0.0% | 0.0186 | 0.2528 | 0.052 | 41.3% | 74.1% | 84.6% |
| SYN_INDEX | разработка | momentum | 351 / 351 | 71 | 0.0% | 0.0187 | 0.2577 | 0.100 | 39.6% | 70.4% | 82.1% |
| SYN_INDEX | разработка | price_ridge | 351 / 351 | 71 | 0.0% | 0.0198 | 0.2833 | 0.148 | 37.3% | 68.7% | 80.3% |
| SYN_INDEX | разработка | ts_analogs | 7 / 351 | 5 | 98.0% | 0.0273 | — | — | 14.3% | 28.6% | 57.1% |
| SYN_INDEX | holdout | zero | 266 / 266 | 54 | 0.0% | 0.0189 | 0.2500 | 0.011 | 45.9% | 72.9% | 85.0% |
| SYN_INDEX | holdout | historical_median | 266 / 266 | 54 | 0.0% | 0.0189 | 0.2510 | 0.034 | 45.9% | 75.9% | 84.2% |
| SYN_INDEX | holdout | unconditional | 266 / 266 | 54 | 0.0% | 0.0189 | 0.2510 | 0.034 | 45.9% | 75.9% | 84.2% |
| SYN_INDEX | holdout | momentum | 266 / 266 | 54 | 0.0% | 0.0192 | 0.2550 | 0.051 | 44.0% | 75.6% | 85.0% |
| SYN_INDEX | holdout | price_ridge | 266 / 266 | 54 | 0.0% | 0.0192 | 0.2572 | 0.051 | 44.4% | 70.7% | 83.5% |
| SYN_INDEX | holdout | ts_analogs | 17 / 266 | 8 | 93.6% | 0.0158 | — | — | 47.1% | 70.6% | 88.2% |

`ts_analogs` — аналитическое ядро через мост, остальные — контрольные базовые модели. Вероятности у ядра нет,
поэтому Brier — прочерк; доля выросших аналогов лежит в журнале как `raw_frequency`.

- SYN_COIN: точек 1240, исключено {"missing_at_horizon":1,"unresolved":7}; аудит утечек пройден (моментов: 5). Отказы ядра: разработка — insufficient_analogs: 298, regime_mismatch: 292; holdout — current_features_unavailable: 6, current_features_unavailable+current_regime_unknown: 1, insufficient_analogs: 91, regime_mismatch: 257.
- SYN_INDEX: точек 881, исключено {"unresolved":5}; аудит утечек пройден (моментов: 5). Отказы ядра: разработка — insufficient_analogs: 209, regime_mismatch: 135; holdout — current_features_unavailable: 3, insufficient_analogs: 38, regime_mismatch: 208.

Каждый прогноз и отказ со ссылками на версии данных — в `lab/forecasts.jsonl`, полный отчёт стенда — `lab/report.md`.

## Как повторить

`npm run research:demo` — описание в docs/RESEARCH-PIPELINE.md. Node v22.24.0, Python 3.13.18, linux, 2026-12-24T09:51:00.778Z.
