# Запуск на Mac

Решение Максима: первый настоящий импорт, обучение и walk-forward идут на его MacBook M3 Pro, 18 ГБ. Стек прежний: Node, Python без пакетов и PostgreSQL.

Все команды — в Terminal, из папки проекта. Папку держите вне iCloud Drive, например `~/dev/econ-analyst-bot`: иначе файлы Binance уедут в облако, а условия это ограничивают. «Рабочий стол» и «Документы» тоже могут синхронизироваться с iCloud.

## 1. Программы

Нужны Homebrew, Node 22.12+, Python 3.10+ и PostgreSQL 16.

```bash
brew install node@22 python@3.12
```

```bash
export PATH="$(brew --prefix node@22)/bin:$PATH"
```

`node@22` не попадает в PATH сам: строку с `export` добавьте в `~/.zprofile`. Если Node уже стоит и он не старше 22.12, шаг можно пропустить.

```bash
npm ci
```

```bash
cp .env.example .env
```

## 2. База: один вариант из двух

### Вариант А. Docker — рекомендуем

Та же версия PostgreSQL, что в проекте, и удаляется без следов. Нужен запущенный Docker Desktop.

Придумайте пароль:

```bash
openssl rand -hex 24
```

В `.env` впишите его в три места вместо `ПАРОЛЬ`:

```
ANALYST_DB_PASSWORD=ПАРОЛЬ
DATABASE_URL=postgres://analyst:ПАРОЛЬ@127.0.0.1:5433/analyst
TEST_DATABASE_URL=postgres://analyst:ПАРОЛЬ@127.0.0.1:5433/postgres
```

```bash
docker compose up -d --wait analyst-db
```

### Вариант Б. Без Docker

```bash
brew install postgresql@16
```

```bash
brew services start postgresql@16
```

```bash
"$(brew --prefix postgresql@16)/bin/createdb" analyst
```

В `.env`, где `ИМЯ` — вывод команды `whoami`:

```
DATABASE_URL=postgres://ИМЯ@127.0.0.1:5432/analyst
TEST_DATABASE_URL=postgres://ИМЯ@127.0.0.1:5432/postgres
```

## 3. Проверка окружения

```bash
npm run research:doctor
```

Команда проверяет Node, Python, пакеты, базу, диск и то, что `data/` и `.env` не попадут в Git. «Схема базы» до следующего шага не готова — это нормально.

```bash
npm run research:data -- setup
```

## 4. Репетиция на придуманных файлах

Сначала весь путь без настоящих данных: своя временная база, те же форматы и размер.

```bash
npm run research:validate -- --synthetic
```

```bash
npm run research:view -- --synthetic
```

Откроется экран с красной пометкой «Тестовый режим». Если он открылся, техника готова.

## 5. Настоящие файлы

Перед каждым источником прочитайте его условия: [DATA-SOURCES.md](DATA-SOURCES.md). Параметр `--accept-terms` — это ваше согласие, он сохраняется в базе вместе с датой.

**BTC.** Команда сама скачает архив Binance Vision и сверит хеши:

```bash
npm run research:data -- download btc --accept-terms binance-vision-1.1
```

```bash
npm run research:data -- import btc data/inbox/binance_vision --accept-terms binance-vision-1.1
```

**Реальная ставка.** Скачайте файлы Treasury за 2010–2024 годы:

```bash
mkdir -p data/inbox/treasury && for y in $(seq 2010 2024); do curl -fsS -o "data/inbox/treasury/real-$y.csv" "https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/$y/all?type=daily_treasury_real_yield_curve&field_tdr_date_value=$y&page&_format=csv"; sleep 1; done
```

```bash
npm run research:data -- import real10y data/inbox/treasury --accept-terms us-treasury-public-data
```

**S&P 500.** CSV по SPY с 04.01.2010 от поставщика, чьи условия вам подходят. Нужны колонки `date,open,high,low,close,volume` с ценами **без поправок**; лишние колонки не мешают. Вместо `РЕДАКЦИЯ` и `ССЫЛКА` укажите название с датой условий и их адрес:

```bash
npm run research:data -- import spx data/inbox/spy.csv --accept-terms "РЕДАКЦИЯ" --terms-url "ССЫЛКА"
```

Проверить, что загрузилось:

```bash
npm run research:data -- status
```

Повторять импорт безопасно. Исправленный файл с тем же именем создаёт новые версии, старые остаются.

## 6. Расчёт и экран

```bash
caffeinate -i npm run research:validate
```

```bash
npm run research:view
```

`caffeinate` не даёт Mac уснуть. По умолчанию считается до трёх пар «актив × горизонт» сразу; меньше — `-- --jobs 1`. Holdout с 01.07.2024 этой командой не открывается.

## 7. Диагностика

После расчёта, без базы и сети:

```bash
npm run research:diagnose
```

В папке прогона появятся `diagnostics.md` — одна страница с выводом — и `diagnostics.json` для экрана. Отчёт v1 не меняется, модели заново не считаются.

## Где что лежит

| Путь | Что | В Git |
| --- | --- | --- |
| `data/inbox/` | скачанные файлы | нет |
| `data/raw/` | неизменяемый архив по хешам | нет |
| `.env` | пароль базы | нет |
| `experiments/market-validation/reports/` | отчёты и экран | нет |
| том Docker `analyst-db` или база Homebrew | ряды и версии | нет |

Перенести на другой компьютер: код из Git, папка `data/` и копия базы. Момент получения хранится в базе, поэтому импорт с нуля даст те же цены, но другие моменты у правок.

```bash
docker compose exec -T analyst-db pg_dump -U analyst -Fc analyst > data/analyst.dump
```

## Сколько нужно ресурсов

Замер на Linux, 4 ядра и 15 ГБ, синтетика настоящего размера: 2509 дней BTC, 3646 сессий SPY и столько же значений ставки.

| | |
| --- | --- |
| Весь протокол, по одной паре | 7 мин 50 с |
| Весь протокол, по две пары | 4 мин 43 с, числа те же |
| Память самого большого процесса | около 630 МБ |
| Папка отчёта | около 150 МБ, из них экран 20 МБ |

Файлы источников занимают единицы мегабайт. M3 Pro с 18 ГБ хватает с запасом, но на нём замера ещё не было.

## Colab и сервер

- **GPU не нужен.** Ядро, momentum и гребневая регрессия считаются на процессоре.
- **Colab** — только если появится эксперимент, который на Mac идёт дольше ночи, и только на данных с правом загрузки в облако: синтетика или Treasury после чтения условий. Файлы Binance и SPY в Colab не загружать. Стенд там запускается без установки пакетов: `experiments/market-validation/notebooks/market_validation.ipynb`.
- **Сервер 24/7** сейчас не арендуем. Он понадобится для ежедневного сбора после того, как проверка что-то покажет.

## Что нужно от Максима

| Что | Обязательно |
| --- | --- |
| Прочитать условия Binance Vision 1.1 и решить, согласен ли он | да, для BTC |
| Скачать CSV реальной ставки командой из шага 5 | желательно: без них не будет разреза по ставке |
| Выбрать поставщика SPY, на которого у него есть права, и сохранить CSV | да, для S&P 500 |
| Свободный порт 5433 или 5432 и 5 ГБ диска | да |

Ключи API, доступ к биржам, Velora и Flowscope не нужны. Файлы, `.env` и отчёты с ценами не присылайте в чат с ИИ: для Binance это ограничено условиями. Достаточно вердиктов и текста ошибки.

## Что проверено, а что нет

**На Linux, на придуманных файлах:** импорт, повторный импорт, исправление и отзыв; весь протокол дважды с одинаковым результатом; аудит утечек во всех шести парах; экран в Chromium — фильтры, клик, отказ, пустой период, телефон и тёмная тема; метрики экрана совпали с отчётом. База — PostgreSQL 16 без Docker.

**На Linux, на настоящих файлах:** только ставки Treasury за 2010–2023 — 14 файлов, 3502 значения, импорт и повтор.

**Не проверено нигде:** настоящие файлы Binance и SPY и сам расчёт на настоящих ценах. В облако их не загружали. Формат Binance взят из официального описания. Если файл отличается, импорт остановится с номером строки, а не загрузит половину.

**Docker** в облаке не запускался: команда для него взята из существующего `docker-compose.yml`.

**Проверить на Mac:** установку через Homebrew, оба варианта базы на ARM, загрузку архива Binance, импорт настоящих файлов, время расчёта, открытие экрана в Safari или Chrome. Ни один пункт на Mac ещё не запускался.
