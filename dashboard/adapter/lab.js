// Преобразование файлов стенда mvlab в контракт econ-dashboard/1. Чистые функции: без файлов и сети.
// Правило закрытия holdout и отбор p_up живут здесь, на сервере: браузер этих чисел не получает.

export const CONTRACT = "econ-dashboard/1";
export const LAB_CONTRACT_VERSION = "1";
export const BASELINE_MODELS = ["zero", "historical_median", "unconditional", "price_ridge"];
export const SEGMENTS = ["crypto", "tech", "bonds", "commodities"];
export const DATA_CLASSES = ["synthetic", "reconstructed", "verified_pit", "unverified"];

export class AdapterError extends Error {}

const fail = (message) => {
  throw new AdapterError(message);
};

const ms = (value, what) => {
  const t = typeof value === "string" && /(Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
  return Number.isNaN(t) ? fail(`${what}: не момент с часовым поясом: ${String(value)}`) : t;
};

const finite = (value, what) => (Number.isFinite(value) ? value : fail(`${what}: не число`));

export function parseJsonl(text, what) {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, i) => {
      try {
        return JSON.parse(line);
      } catch {
        return fail(`${what}: строка ${i + 1} не разбирается как JSON`);
      }
    });
}

/** Класс данных. Повысить его sidecar-файлом нельзя, кроме явного подтверждения для записанной истории. */
export function dataClass(report, sidecar) {
  const data = report.data ?? {};
  if (data.kind === "synthetic") return { dataClass: "synthetic", note: "стенд пометил набор как синтетический" };
  const sources = Object.values(data.series ?? {}).flatMap((s) => s.sources ?? []);
  if (sources.some((s) => String(s).endsWith(":reconstructed"))) {
    return { dataClass: "reconstructed", note: "часть моментов публикации восстановлена расчётом" };
  }
  if (sidecar.dataClass === "verified_pit" && sidecar.verification) {
    return { dataClass: "verified_pit", note: String(sidecar.verification) };
  }
  return { dataClass: "unverified", note: "происхождение point-in-time не подтверждено" };
}

function horizonOf(config) {
  if (Number.isInteger(config?.horizon_sessions)) return { value: config.horizon_sessions, unit: "sessions" };
  if (Number.isInteger(config?.horizon_days)) return { value: config.horizon_days, unit: "days" };
  return fail("report.json: в config нет горизонта (horizon_sessions или horizon_days)");
}

function forecastOf(raw, calibrated, where) {
  const meta = raw.meta ?? null;
  if (raw.abstain_reason !== undefined && raw.abstain_reason !== null) {
    if (raw.point !== undefined || raw.p_up !== undefined) fail(`${where}: отказ содержит числа`);
    return { status: "refused", reason: String(raw.abstain_reason), meta };
  }
  const intervals = (raw.intervals ?? []).map((i) => ({
    level: finite(i.level, where),
    low: finite(i.low, where),
    high: finite(i.high, where),
  }));
  const out = { status: "ok", point: finite(raw.point, `${where}: point`), intervals, meta };
  if (calibrated) out.pUp = finite(raw.p_up, `${where}: p_up`);
  return out;
}

function ledgerSummary(entries, dataSha) {
  if (!entries) return null;
  const same = entries.filter((e) => e.data_sha256 === dataSha);
  return {
    entries: same.length,
    distinctConfigs: new Set(same.map((e) => e.config_hash)).size,
    holdoutOpenings: new Set(same.filter((e) => e.stage === "holdout").map((e) => e.config_hash)).size,
  };
}

/**
 * Один прогон стенда → один эксперимент.
 * @param {{id: string, report: any, forecasts: any[], ledger?: any[] | null, sidecar?: any}} input
 */
export function adaptRun({ id, report, forecasts, ledger = null, sidecar = {} }) {
  const version = report?.run?.contract_version;
  if (version !== LAB_CONTRACT_VERSION) {
    fail(`контракт стенда ${String(version)}, адаптер знает ${LAB_CONTRACT_VERSION}`);
  }
  const instrumentIds = Object.keys(report.instruments ?? {});
  if (instrumentIds.length === 0) fail("report.json: нет инструментов");

  // Без границы holdout отсечь его нечем: такой отчёт не показывается вовсе.
  const holdoutStart = Object.fromEntries(
    instrumentIds.map((i) => [i, ms(report.instruments[i].holdout_start, `${i}: holdout_start`)]),
  );
  const sidecarCalibrated = sidecar.calibrated ?? {};
  const models = Object.entries(report.models ?? {}).map(([name, m]) => ({
    id: name,
    version: String(m.version),
    baseline: BASELINE_MODELS.includes(name),
    // Калибровку подтверждает только явная запись для этой же версии модели.
    calibrated: sidecarCalibrated[name]?.version === String(m.version),
  }));
  const calibrated = new Set(models.filter((m) => m.calibrated).map((m) => m.id));

  let droppedRows = 0;
  const seen = new Set();
  const rows = [];
  for (const raw of forecasts) {
    const where = `forecasts.jsonl ${raw.instrument} ${raw.as_of}`;
    const start = holdoutStart[raw.instrument];
    if (start === undefined) fail(`${where}: инструмента нет в report.json`);
    const asOf = ms(raw.as_of, where);
    const knownAt = raw.label_known_at ? ms(raw.label_known_at, where) : null;
    // Всё, что не «разработка до границы», закрыто: этап holdout, поздние даты и исходы за границей.
    if (raw.stage !== "development" || asOf >= start || (knownAt !== null && knownAt >= start)) {
      droppedRows++;
      continue;
    }
    const key = `${raw.instrument}|${asOf}`;
    if (seen.has(key)) fail(`${where}: повторная точка`);
    seen.add(key);
    rows.push({
      instrument: raw.instrument,
      asOf: new Date(asOf).toISOString(),
      knownAt: knownAt === null ? null : new Date(knownAt).toISOString(),
      foldCutoff: raw.fold_cutoff ?? null,
      actual: finite(raw.target, `${where}: target`),
      forecasts: Object.fromEntries(
        Object.entries(raw.forecasts ?? {}).map(([name, f]) => [name, forecastOf(f, calibrated.has(name), `${where} ${name}`)]),
      ),
    });
  }

  // forecasts.jsonl не несёт хеша прогона: сверяем число точек разработки с отчётом.
  for (const i of instrumentIds) {
    const stage = report.instruments[i].stages?.development;
    const expected = Object.values(stage?.models ?? {})[0]?.n_total;
    const got = forecasts.filter((r) => r.instrument === i && r.stage === "development").length;
    if (expected !== undefined && expected !== got) {
      fail(`${i}: в forecasts.jsonl ${got} точек разработки, в report.json ${expected} — файлы из разных прогонов`);
    }
  }

  rows.sort((a, b) => a.asOf.localeCompare(b.asOf) || a.instrument.localeCompare(b.instrument));
  const cls = dataClass(report, sidecar);
  const segments = sidecar.segments ?? {};
  return {
    id,
    title: String(sidecar.title ?? id),
    dataClass: cls.dataClass,
    dataClassNote: cls.note,
    horizon: horizonOf(report.config),
    run: {
      configHash: report.run.config_hash ?? null,
      dataSha256: report.data?.sha256 ?? null,
      generatedAt: report.run.generated_at ?? null,
      mvlabVersion: report.run.mvlab_version ?? null,
      contractVersion: version,
      seed: report.config?.seed ?? null,
    },
    holdout: {
      state: "closed",
      start: Object.fromEntries(Object.entries(holdoutStart).map(([i, t]) => [i, new Date(t).toISOString()])),
      droppedRows,
      openedInLab: Boolean(report.final_holdout_opened),
    },
    ledger: ledgerSummary(ledger, report.data?.sha256),
    models,
    instruments: instrumentIds.map((i) => ({
      id: i,
      segment: SEGMENTS.includes(segments[i]) ? segments[i] : null,
    })),
    rows,
  };
}

/**
 * Ряды для аномалий и события: общие правила класса данных и holdout.
 * Всё с датой не раньше holdoutStart отбрасывается; несинтетический набор без границы отклоняется.
 */
export function guardSupplement(doc, contract, earliestHoldout) {
  if (!doc) return null;
  if (doc.contract !== contract) fail(`ожидается контракт ${contract}, получен ${String(doc.contract)}`);
  if (!DATA_CLASSES.includes(doc.dataClass)) fail(`${contract}: неизвестный класс данных ${String(doc.dataClass)}`);
  const limits = [doc.holdoutStart ? ms(doc.holdoutStart, `${contract}: holdoutStart`) : null, earliestHoldout].filter(
    (x) => x !== null,
  );
  if (doc.dataClass !== "synthetic" && !doc.holdoutStart) fail(`${contract}: для настоящих данных нужен holdoutStart`);
  const limit = limits.length ? Math.min(...limits) : Infinity;
  if (contract === "econ-dashboard-market/1") {
    const day = limit === Infinity ? null : new Date(limit).toISOString().slice(0, 10);
    return {
      ...doc,
      assets: (doc.assets ?? []).map((a) => ({ ...a, closes: a.closes.filter(([d]) => day === null || d < day) })),
    };
  }
  return { ...doc, items: (doc.items ?? []).filter((e) => ms(e.publishedAt, `событие ${e.id}`) < limit) };
}

export function bundle(source, experiments, market = null, events = null, errors = []) {
  const starts = experiments.flatMap((e) => Object.values(e.holdout.start)).map((s) => Date.parse(s));
  const earliest = starts.length ? Math.min(...starts) : null;
  const guard = (doc, contract) => {
    try {
      return guardSupplement(doc, contract, earliest);
    } catch (err) {
      if (!(err instanceof AdapterError)) throw err;
      errors.push(err.message);
      return null;
    }
  };
  return {
    contract: CONTRACT,
    source,
    experiments,
    market: guard(market, "econ-dashboard-market/1"),
    events: guard(events, "econ-dashboard-events/1"),
    errors,
  };
}
