import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Pool } from "../../common/db.js";
import { systemClock, type Clock } from "../../common/limiter.js";
import { loadDataset, provenanceOf, type ResearchDataset } from "../pipeline/dataset.js";
import { writeDataset } from "../pipeline/export.js";
import { runLab } from "../pipeline/lab.js";
import { coreConfig, labConfig, type Horizon, type Protocol, type ProtocolInstrument } from "./protocol.js";

/**
 * Прогон протокола: каждая пара «инструмент × горизонт» — отдельный запуск стенда на одном снимке.
 *
 * Holdout запечатан физически: снимок берётся с asOf = holdoutStart, поэтому в файлах стенда нет
 * ни одной цены, опубликованной после границы. Открыть его этим кодом нельзя.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- отчёт стенда приходит из Python без типов */

export const EVIDENCE = ["synthetic", "reconstructed", "recorded"] as const;

export interface ValidationOptions {
  readonly pool: Pool;
  readonly protocol: Protocol;
  readonly protocolFile: string;
  readonly outDir: string;
  /** Состояние базы, по которому считаем. Тот же момент — тот же набор данных. */
  readonly receivedBy: Date;
  /** Синтетические двойники рядов: имена с этой приставкой. */
  readonly synthetic?: boolean;
  readonly clock?: Clock;
  readonly step?: (text: string) => void;
  /** Сколько пар считать одновременно: каждая — отдельные процессы Python и Node. На числа не влияет. */
  readonly jobs?: number;
}

export interface Blocker {
  readonly series: string;
  readonly role: "instrument" | "context";
  readonly reason: string;
}

export async function runProtocol(opts: ValidationOptions): Promise<any> {
  const { pool, protocol, outDir, clock = systemClock, step = () => undefined } = opts;
  const id = (series: string) => (opts.synthetic ? `SYN.${series}` : series);
  const asOf = new Date(`${protocol.holdoutStart}T00:00:00Z`);
  const blockers: Blocker[] = [];
  const count = async (series: string) => {
    const { rows } = await pool.query<{ n: number }>(
      `select (select count(*) from md_candles where series_id = $1 and available_at <= $2 and received_at <= $3)::int
            + (select count(*) from md_observations where series_id = $1 and available_at <= $2 and received_at <= $3)::int as n`,
      [series, asOf, opts.receivedBy],
    );
    return rows[0]!.n;
  };
  const present = async (series: string, role: Blocker["role"]) => {
    if ((await count(id(series))) > 0) return true;
    blockers.push({ series: id(series), role, reason: "в базе нет ни одного значения до границы holdout: файлы не импортированы" });
    return false;
  };
  const context: string[] = [];
  for (const s of protocol.context) if (await present(s, "context")) context.push(id(s));
  const contextRegime = protocol.contextRegime !== null && context.includes(id(protocol.contextRegime)) ? id(protocol.contextRegime) : null;

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const ledger = path.join(outDir, "..", `ledger-${protocol.id}${opts.synthetic ? "-synthetic" : ""}.jsonl`);
  const work: (() => Promise<{ cell: any; rows: any[] }>)[] = [];
  const datasets: any[] = [];
  const journal = new Map<string, string[]>();
  for (const instrument of protocol.instruments) {
    const series = id(instrument.series);
    if (!(await present(instrument.series, "instrument"))) continue;
    const dataset = await loadDataset(
      pool,
      {
        instruments: { [series]: { changeMode: "relative", sessionsPerYear: instrument.sessionsPerYear } },
        context,
        from: instrument.from,
        asOf,
        receivedBy: opts.receivedBy,
        allowSynthetic: opts.synthetic ?? false,
      },
      clock,
    );
    assertSealed(dataset, asOf);
    datasets.push(await describe(pool, dataset, opts.receivedBy));
    for (const horizon of protocol.horizons) {
      work.push(async () => {
        const name = `${series}-h${horizon.sessions}`;
        step(`${name}: walk-forward`);
        const started = performance.now();
        const { manifest, report, rows } = await runCell(protocol, instrument, horizon, dataset, series, contextRegime, path.join(outDir, name), ledger);
        const seconds = Math.round((performance.now() - started) / 1000);
        step(`${name}: готово за ${seconds} с`);
        const cell = {
          name,
          instrument: series,
          horizonSessions: horizon.sessions,
          datasetSha256: manifest.datasetSha256,
          coreConfigSha256: manifest.configSha256,
          labConfigHash: report.run.config_hash,
          seconds,
          models: Object.fromEntries(Object.entries<any>(report.models).map(([n, m]) => [n, m.version])),
          python: report.run.python,
          comparisons: report.multiplicity.comparisons_in_run,
          ...report.instruments[series],
        };
        return { cell, rows: rows.map((row) => ({ horizon_sessions: horizon.sessions, ...row })) };
      });
    }
  }
  const results = await inParallel(work, opts.jobs ?? 1);
  for (const { rows } of results) {
    for (const row of rows) {
      const lines = journal.get(row.evidence) ?? [];
      journal.set(row.evidence, lines);
      lines.push(JSON.stringify(row));
    }
  }
  const forecasts: Record<string, { file: string; rows: number }> = {};
  for (const [kind, lines] of journal) {
    const file = `forecasts.${kind}.jsonl`;
    await writeFile(path.join(outDir, file), `${lines.join("\n")}\n`);
    forecasts[kind] = { file, rows: lines.length };
  }
  return {
    format: "econ-validation-report/1",
    dataClass: opts.synthetic ? "synthetic" : "real",
    protocol: { file: opts.protocolFile, id: protocol.id, sha256: protocol.sha256, frozenOn: protocol.frozenOn },
    holdout: { start: protocol.holdoutStart, opened: false, dataAsOf: asOf.toISOString() },
    receivedBy: opts.receivedBy.toISOString(),
    blockers,
    datasets,
    forecasts,
    cells: results.map((x) => x.cell),
  };
}

/** Результаты — в порядке задач, сколько бы их ни шло одновременно. */
async function inParallel<T>(tasks: readonly (() => Promise<T>)[], jobs: number): Promise<T[]> {
  const out = new Array<T>(tasks.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < tasks.length; i = next++) out[i] = await tasks[i]!();
  };
  await Promise.all(Array.from({ length: Math.min(jobs, tasks.length) }, worker));
  return out;
}

async function runCell(protocol: Protocol, i: ProtocolInstrument, h: Horizon, dataset: ResearchDataset, series: string, contextRegime: string | null, dir: string, ledger: string) {
  const dataDir = path.join(dir, "data");
  const outDir = path.join(dir, "lab");
  const configFile = path.join(dir, "lab-config.json");
  const manifest = await writeDataset(dataDir, dataset, coreConfig(protocol, h));
  await writeFile(configFile, `${JSON.stringify(labConfig(protocol, i, h, contextRegime), null, 2)}\n`);
  await runLab({ dataDir, outDir, configFile, ledger, instruments: [series], holdoutStart: protocol.holdoutStart, openHoldout: false });
  const report = JSON.parse(await readFile(path.join(outDir, "report.json"), "utf8"));
  const rows = (await readFile(path.join(outDir, "forecasts.jsonl"), "utf8")).trimEnd().split("\n").map((l) => JSON.parse(l));
  return { manifest, report, rows };
}

/** Последняя проверка перед записью файлов: ни одной версии после границы. */
export function assertSealed(dataset: ResearchDataset, boundary: Date): void {
  for (const s of dataset.series) {
    const leaked = s.versions.find((v) => v.availableAt > boundary || v.observationAt > boundary);
    if (leaked) throw new Error(`holdout: ${leaked.ref} известна с ${leaked.availableAt.toISOString()}, позже границы ${boundary.toISOString()}`);
  }
}

async function describe(pool: Pool, d: ResearchDataset, receivedBy: Date) {
  const series = [];
  for (const s of d.series) {
    const { rows: files } = await pool.query(
      `select f.file_name as name, f.sha256, f.checksum, f.terms_version as "termsVersion", f.received_at as "receivedAt"
         from md_file_imports i join md_source_files f using (sha256) where i.series_id = $1 and i.imported_at <= $2 order by f.received_at, f.file_name`,
      [s.id, receivedBy],
    );
    series.push({ id: s.id, role: s.role, source: s.sourceId, calendar: s.calendarId, frequency: s.frequency, status: s.status, ...provenanceOf(s), missing: s.missing, files });
  }
  return { from: d.from, series };
}
