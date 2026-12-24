import { readFile } from "node:fs/promises";
import path from "node:path";
import { sha256 } from "../pipeline/hash.js";
import { readProtocol } from "../validation/protocol.js";
import { diagnose, DiagnosticsError, type Diagnostics } from "./analyze.js";

/** Читает папку прогона и протокол, по которому он посчитан. Ничего не пишет. */
export async function diagnoseDir(dir: string, protocolFile: string): Promise<Diagnostics> {
  const text = await readFile(path.join(dir, "report.json"), "utf8").catch((err: NodeJS.ErrnoException) => {
    throw err.code === "ENOENT" ? new DiagnosticsError(`в ${dir} нет report.json: сначала npm run research:validate`) : err;
  });
  const report = JSON.parse(text) as { forecasts?: Record<string, { file: string; rows: number }> };
  const rows: unknown[] = [];
  const forecastSha256: Record<string, string> = {};
  for (const { file, rows: expected } of Object.values(report.forecasts ?? {})) {
    if (path.basename(file) !== file) throw new DiagnosticsError(`журнал ${file} лежит вне папки прогона`);
    const body = await readFile(path.join(dir, file), "utf8");
    forecastSha256[file] = sha256(body);
    const before = rows.length;
    for (const line of body.split("\n")) if (line !== "") rows.push(JSON.parse(line));
    if (rows.length - before !== expected) throw new DiagnosticsError(`${file}: строк ${rows.length - before}, в отчёте ${expected}`);
  }
  return diagnose({ report, rows, protocol: await readProtocol(protocolFile), reportSha256: sha256(text), forecastSha256 });
}
