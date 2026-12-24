import { HttpClient, SourceRequestError, type HttpClientOptions } from "../../common/http.js";
import { monthsBetween, type SourceFile } from "../../marketdata/index.js";
import { addDays } from "../../marketdata/calendar.js";

/**
 * Скачивание архива Binance Data Vision. Только файлы архива: к торговому API Binance бот не ходит.
 * Запускается на машине человека после согласия с условиями.
 */

export const BINANCE_VISION_URL = "https://data.binance.vision";

export class BinanceVisionClient {
  private readonly http: HttpClient;
  constructor(
    options: Omit<HttpClientOptions, "sourceId">,
    private readonly baseUrl = BINANCE_VISION_URL,
  ) {
    this.http = new HttpClient({ ...options, sourceId: "binance_vision" });
  }

  /**
   * Файл вместе с опубликованным хешем. null — такого файла в архиве нет. Хеш читается первым:
   * если have уже отвечает за этот хеш, сам файл повторно не качается.
   */
  async file(symbol: string, period: string, have: (name: string, checksum: string) => Promise<Buffer | null> = async () => null): Promise<SourceFile | null> {
    const kind = period.length === 7 ? "monthly" : "daily";
    const name = `${symbol}-1d-${period}.zip`;
    const url = `${this.baseUrl}/data/spot/${kind}/klines/${symbol}/1d/${name}`;
    try {
      const checksum = (await this.http.get(`${url}.CHECKSUM`)).text();
      return { name, data: (await have(name, checksum)) ?? (await this.http.get(url)).body, checksum };
    } catch (err) {
      if (err instanceof SourceRequestError && err.status === 404) return null;
      throw err;
    }
  }
}

/** Месячные файлы за закончившиеся месяцы, дневные — за остаток. Обе границы включены. */
export function archivePeriods(from: string, to: string, today: string): string[] {
  const last = to < addDays(today, -1) ? to : addDays(today, -1);
  return monthsBetween(from, last).flatMap((month) => {
    if (monthEnd(month) <= last) return [month];
    const days: string[] = [];
    for (let d = `${month}-01`; d <= last && d.startsWith(month); d = addDays(d, 1)) if (d >= from) days.push(d);
    return days;
  });
}

const monthEnd = (month: string) => addDays(`${addDays(`${month}-01`, 32).slice(0, 7)}-01`, -1);
