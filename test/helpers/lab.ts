import { execFile, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import { LAB_DIR } from "../../src/research/pipeline/index.js";

/** Мост стенд запускает как отдельный процесс, поэтому нужна свежая сборка dist. */
export function buildDist(): void {
  const tsc = path.join(path.dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin", "tsc");
  execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], { stdio: "inherit" });
}

/** Что стенд видит на заданные моменты: тот же PointInTimeView, что и в прогоне. */
const PROBE = `
import json, sys
from pathlib import Path
from mvlab.contracts import Withdrawal
from mvlab.data import PointInTimeView, parse_instant, read_csv
folder, series, *moments = sys.argv[1:]
data = read_csv([Path(folder) / "observations.csv"], Path(folder) / "sessions.csv")
out = []
for moment in moments:
    view = PointInTimeView(data.series[series], data.withdrawals.get(series, ()))
    view.advance(parse_instant(moment))
    out.append({
        "values": {o.observed_at.isoformat(): o.value for o in view.tail(100000)},
        "vintages": [[v.observed_at.isoformat(), None if isinstance(v, Withdrawal) else v.value] for v in view.vintages()],
    })
print(json.dumps(out))
`;

export interface LabView {
  values: Record<string, number>;
  vintages: [string, number | null][];
}

export async function labViews(dir: string, series: string, moments: readonly Date[]): Promise<LabView[]> {
  const python = process.env.PYTHON || (process.platform === "win32" ? "py" : "python3");
  const { stdout } = await promisify(execFile)(python, ["-c", PROBE, path.resolve(dir), series, ...moments.map((m) => m.toISOString())], { cwd: LAB_DIR, maxBuffer: 1 << 26 });
  return JSON.parse(stdout) as LabView[];
}

/** Ключ стенда для момента. */
export const pyInstant = (d: Date): string => d.toISOString().replace(".000Z", "+00:00");
