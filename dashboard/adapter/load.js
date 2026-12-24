// Чтение каталогов прогонов. Только чтение: ни одной операции записи в этой папке нет.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { adaptRun, AdapterError, bundle, parseJsonl } from "./lab.js";

async function optional(file) {
  try {
    return await readFile(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

const json = (text, what) => {
  try {
    return JSON.parse(text);
  } catch {
    throw new AdapterError(`${what}: не разбирается как JSON`);
  }
};

/** Каталог --out стенда или research:demo (тогда отчёт стенда лежит в lab/, журнал — рядом). */
async function readRun(dir) {
  const nested = await optional(path.join(dir, "lab", "report.json"));
  const labDir = nested === null ? dir : path.join(dir, "lab");
  const reportText = nested ?? (await optional(path.join(dir, "report.json")));
  const forecastsText = await optional(path.join(labDir, "forecasts.jsonl"));
  if (reportText === null || forecastsText === null) {
    throw new AdapterError(`${dir}: нужны report.json и forecasts.jsonl стенда`);
  }
  const ledgerText = (await optional(path.join(labDir, "ledger.jsonl"))) ?? (await optional(path.join(dir, "ledger.jsonl")));
  const read = async (name) => {
    const text = await optional(path.join(dir, name));
    return text === null ? null : json(text, name);
  };
  return {
    input: {
      id: path.basename(path.resolve(dir)),
      report: json(reportText, "report.json"),
      forecasts: parseJsonl(forecastsText, "forecasts.jsonl"),
      ledger: ledgerText === null ? null : parseJsonl(ledgerText, "ledger.jsonl"),
      sidecar: (await read("dashboard.json")) ?? {},
    },
    market: await read("market.json"),
    events: await read("events.json"),
  };
}

export async function loadRuns(dirs) {
  const experiments = [];
  const errors = [];
  let market = null;
  let events = null;
  for (const dir of dirs) {
    try {
      const run = await readRun(dir);
      experiments.push(adaptRun(run.input));
      market ??= run.market;
      events ??= run.events;
    } catch (err) {
      // Сломанный прогон виден как ошибка с причиной, а не как частично прочитанные числа.
      if (!(err instanceof AdapterError)) throw err;
      errors.push(err.message);
    }
  }
  return bundle("runs", experiments, market, events, errors);
}
