import { readFile } from "node:fs/promises";
import path from "node:path";

/**
 * Данные для экрана результатов: только то, что уже лежит в report.json и журналах прогнозов.
 * Ничего не досчитывает и не заполняет: нет отчёта — экран говорит, что его нет.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- журнал и отчёт стенда — JSON без типов */

const LEVELS = [0.5, 0.8, 0.9];
/** Шесть значащих цифр, а не знаков после запятой: малый прогноз не должен стать нулём и потерять знак. */
const round = (v: number) => Number(v.toPrecision(6));

/** Прогноз — массив [точка, низ50, верх50, низ80, верх80, низ90, верх90, p], отказ — строка с причиной. */
function pack(f: any): unknown {
  if (f.abstain_reason) return f.abstain_reason;
  const band = LEVELS.flatMap((level) => {
    const i = f.intervals?.find((x: any) => x.level === level);
    return i ? [round(i.low), round(i.high)] : [null, null];
  });
  return [f.point === null ? null : round(f.point), ...band, f.p_up === null ? null : round(f.p_up)];
}

/** Ряд у ссылок аналогов тот же, что у опорной цены: без него файл вдвое меньше. */
const short = (ref: string) => ref.split(":").slice(-2).join(":");

function basis(f: any): unknown {
  const m = f?.meta;
  if (!m) return null;
  return {
    anchor: m.anchor_ref,
    regime: m.regime,
    eligible: m.eligible,
    until: m.outcomes_known_by,
    config: m.config_sha256?.slice(0, 16),
    context: m.context_not_used ?? {},
    ...(m.reasons ? { reasons: m.reasons } : {}),
    ...(m.analogs ? { analogs: m.analogs.map((a: any) => [short(a.from_ref), short(a.to_ref)]) } : {}),
    ...(f.raw_frequency ? { raw: [round(f.raw_frequency.share), f.raw_frequency.n] } : {}),
  };
}

export interface ViewData {
  readonly report: any;
  readonly models: readonly string[];
  readonly rows: readonly unknown[];
}

export async function viewData(dir: string): Promise<ViewData> {
  const text = await readFile(path.join(dir, "report.json"), "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (text === null) return { report: null, models: [], rows: [] };
  const full = JSON.parse(text);
  if (full.format !== "econ-validation-report/1") throw new Error(`${dir}: неизвестный формат отчёта`);
  if (full.holdout.opened !== false) throw new Error("отчёт с открытым holdout этот экран не показывает");
  const models: string[] = Object.keys(full.cells[0]?.models ?? {});
  const rows: unknown[] = [];
  for (const { file } of Object.values<any>(full.forecasts)) {
    for (const line of (await readFile(path.join(dir, file), "utf8")).split("\n")) {
      if (line === "") continue;
      const r = JSON.parse(line);
      if (r.stage !== "development" || r.as_of >= full.holdout.start) throw new Error(`${file}: точка ${r.as_of} вне периода разработки`);
      rows.push({
        i: r.instrument,
        h: r.horizon_sessions,
        t: r.as_of,
        known: r.label_known_at,
        e: r.evidence,
        r: r.regime,
        c: r.context_regime,
        y: round(r.target),
        f: models.map((m) => pack(r.forecasts[m])),
        b: basis(r.forecasts.ts_analogs),
      });
    }
  }
  const report = {
    dataClass: full.dataClass,
    run: full.run,
    protocol: full.protocol,
    holdout: full.holdout,
    receivedBy: full.receivedBy,
    blockers: full.blockers,
    datasets: full.datasets,
    cells: full.cells.map((c: any) => ({ name: c.name, instrument: c.instrument, h: c.horizonSessions, verdicts: c.verdicts, excluded: c.excluded, leakage: c.leakage_audit.passed })),
  };
  return { report, models, rows };
}

/** Один файл без внешних ссылок: открывается с диска, сеть ему не нужна. */
export function renderView(template: string, data: ViewData): string {
  const json = JSON.stringify(data).replaceAll("<", "\\u003c");
  if (!template.includes("__DATA__")) throw new Error("в шаблоне экрана нет места для данных");
  return template.replace("__DATA__", () => json);
}
