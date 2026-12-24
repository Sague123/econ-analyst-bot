import { MarketDataError, type Decimal, type IsoDate, type Quality, type Series } from "./types.js";

/**
 * Адаптер источника: один запрос — одна страница. В базу не пишет, пропуски не
 * заполняет, время не додумывает.
 *
 * Адаптер настоящего источника ходит в сеть только через HttpClient из src/common/http.ts:
 * там лимитер, повторы, Retry-After и source_health. Своего fetch у адаптера быть не должно.
 */

interface RawBase {
  /** Торговая дата сессии или начало периода. */
  date: IsoDate;
  /** Когда опубликовал источник. Не знаете точно — не указывайте. Дату без времени переводите в конец суток источника. */
  availableAt?: Date;
  quality?: Quality;
  /** Файл или ссылка, без ключей и токенов. */
  sourceRef?: string;
}

export interface RawCandle extends RawBase {
  kind: "candle";
  /** Все четыре цены null — источник отозвал свечу. Часть цен null — ошибка. */
  open: Decimal | null;
  high: Decimal | null;
  low: Decimal | null;
  close: Decimal | null;
  /** null — источник не даёт объём. Ноль — торгов не было. */
  volume: Decimal | null;
}

export interface RawObservation extends RawBase {
  kind: "observation";
  /** null — источник явно сообщил, что значения нет. */
  value: Decimal | null;
}

export type RawRecord = RawCandle | RawObservation;

export interface PageRequest {
  series: Series;
  /** Даты периодов, обе границы включены. */
  from: IsoDate;
  to: IsoDate;
  /** null — первая страница. Иначе токен, который вернула предыдущая: он может прийти и после перезапуска процесса. */
  pageToken: string | null;
}

export interface Page {
  records: readonly RawRecord[];
  /** null — страница последняя. */
  nextPageToken: string | null;
}

export interface MarketDataAdapter {
  readonly sourceId: string;
  /** Устаревший токен — MarketDataError('page_token_expired'): загрузчик пройдёт окно с начала. */
  fetchPage(req: PageRequest): Promise<Page>;
}

/**
 * Заглушка: источник заведён, но не подключён. В сеть не ходит и данных не выдумывает.
 * Отвечает ошибкой, а не пустой страницей: пустая страница означала бы «данных нет»
 * и превратила бы всю историю в пропуски.
 */
export class StubAdapter implements MarketDataAdapter {
  constructor(readonly sourceId: string) {}

  async fetchPage(): Promise<Page> {
    throw new MarketDataError("adapter_not_connected", `${this.sourceId}: источник не подключён`);
  }
}
