import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { resolveConfig, type AnalyticsConfig, type AnalyticsConfigOverrides } from "../analytics/index.js";
import { vintageKind, type ResearchDataset } from "./dataset.js";
import { canonicalJson, sha256 } from "./hash.js";

/**
 * Файлы для стенда: observations.csv и sessions.csv читает Python, manifest.json — мост.
 * В манифесте нет ни одной цены: только расписание сессий, настройки и ссылки на версии.
 * Поэтому мост не может подсмотреть будущее в собственном файле — аудит стенда такое не ловит.
 */

const instant = z.iso.datetime();
const manifestSchema = z.object({
  format: z.literal("econ-research-manifest/1"),
  from: z.string(),
  asOf: instant,
  receivedBy: instant,
  synthetic: z.boolean(),
  datasetSha256: z.string(),
  calendarsSha256: z.string(),
  configSha256: z.string(),
  /** Полная конфигурация ядра после подстановки значений по умолчанию. */
  config: z.unknown(),
  instruments: z.record(
    z.string(),
    z.object({
      changeMode: z.enum(["relative", "absolute"]),
      calendarId: z.string(),
      sessionsPerYear: z.number(),
      sessions: z.array(z.tuple([z.string(), instant])),
    }),
  ),
  /** Ряд → закрытие периода → ссылки версий по порядку действия. */
  refs: z.record(z.string(), z.record(z.string(), z.array(z.string()))),
});
export type Manifest = Omit<z.infer<typeof manifestSchema>, "config"> & { config: AnalyticsConfig };

export function parseManifest(json: unknown): Manifest {
  const m = manifestSchema.parse(json);
  const config = resolveConfig(m.config as AnalyticsConfigOverrides);
  if (sha256(canonicalJson(config)) !== m.configSha256) throw new Error("манифест: конфигурация не совпадает со своим хешем");
  return { ...m, config };
}

export const observationsCsv = (d: ResearchDataset): string => {
  const lines = ["series_id,observed_at,available_at,value,volume,source,revision"];
  for (const s of d.series) {
    for (const v of s.versions) {
      // Происхождение версии видно и в отчёте стенда: он перечисляет источники каждого ряда.
      const source = `${s.sourceId}:${vintageKind(v.basis)}`;
      lines.push([s.id, v.observationAt.toISOString(), v.availableAt.toISOString(), v.value ?? "withdrawn", v.volume ?? "", source, v.order].map(cell).join(","));
    }
  }
  return `${lines.join("\n")}\n`;
};

export const sessionsCsv = (d: ResearchDataset): string =>
  `${["series_id,close_at", ...Object.entries(d.instruments).flatMap(([id, i]) => i.calendar.sessions.map((s) => `${cell(id)},${s.closeAt.toISOString()}`))].join("\n")}\n`;

const cell = (v: string | number): string => {
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};

export function buildManifest(d: ResearchDataset, overrides: AnalyticsConfigOverrides): Manifest {
  const config = resolveConfig(overrides);
  const instruments = Object.fromEntries(
    Object.entries(d.instruments).map(([id, { calendar, changeMode }]) => [
      id,
      {
        changeMode,
        calendarId: calendar.id,
        sessionsPerYear: calendar.sessionsPerYear,
        sessions: calendar.sessions.map((s): [string, string] => [s.date, s.closeAt.toISOString()]),
      },
    ]),
  );
  const refs: Manifest["refs"] = {};
  for (const s of d.series) {
    const byPeriod: Record<string, string[]> = (refs[s.id] = {});
    for (const v of s.versions) (byPeriod[v.observationAt.toISOString()] ??= [])[v.order] = v.ref;
  }
  return {
    format: "econ-research-manifest/1",
    from: d.from,
    asOf: d.asOf.toISOString(),
    receivedBy: d.receivedBy.toISOString(),
    synthetic: d.synthetic,
    datasetSha256: sha256(observationsCsv(d) + sessionsCsv(d)),
    calendarsSha256: sha256(canonicalJson(instruments)),
    configSha256: sha256(canonicalJson(config)),
    config,
    instruments,
    refs,
  };
}

export async function writeDataset(dir: string, d: ResearchDataset, overrides: AnalyticsConfigOverrides): Promise<Manifest> {
  const manifest = buildManifest(d, overrides);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "observations.csv"), observationsCsv(d));
  await writeFile(path.join(dir, "sessions.csv"), sessionsCsv(d));
  await writeFile(path.join(dir, "manifest.json"), `${JSON.stringify(manifest)}\n`);
  return manifest;
}
