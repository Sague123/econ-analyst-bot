import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { parseManifest } from "./export.js";

/** Запуск стенда experiments/market-validation с мостом в роли внешнего предиктора. */

export interface LabRun {
  /** Каталог с файлами writeDataset. */
  readonly dataDir: string;
  readonly outDir: string;
  readonly ledger: string;
  readonly instruments: readonly string[];
  /** Начало holdout, YYYY-MM-DD. Обязательно: вычисленная из доли граница едет вместе с данными. */
  readonly holdoutStart: string;
  /** Открывать holdout отсюда можно только на синтетике. */
  readonly openHoldout: boolean;
  /** Параметры EvalConfig стенда, файл JSON. */
  readonly configFile: string;
}

export const LAB_DIR = path.resolve("experiments/market-validation");
const BRIDGE = path.resolve("dist/research/pipeline/bridge-main.js");

/** Аргументы стенда. Пути — относительно его каталога: они входят в хеш конфигурации и не должны зависеть от машины. */
export async function labArgs(run: LabRun): Promise<string[]> {
  const manifest = parseManifest(JSON.parse(await readFile(path.join(run.dataDir, "manifest.json"), "utf8")));
  if (run.openHoldout && !manifest.synthetic) {
    throw new Error("holdout на настоящих данных отсюда не открывается: это разовое решение человека, см. README стенда");
  }
  const rel = (p: string) => path.relative(LAB_DIR, path.resolve(p)).replaceAll("\\", "/");
  const input = (file: string) => rel(path.join(run.dataDir, file));
  return [
    "-m",
    "mvlab",
    "run",
    "--data",
    input("observations.csv"),
    "--sessions",
    input("sessions.csv"),
    "--instruments",
    run.instruments.join(","),
    "--out",
    rel(run.outDir),
    "--config",
    rel(run.configFile),
    "--holdout-start",
    run.holdoutStart,
    "--ledger",
    rel(run.ledger),
    "--predictor-cmd",
    `node "${rel(BRIDGE)}" --manifest "${input("manifest.json")}"`,
    ...(run.openHoldout ? ["--final-holdout"] : []),
  ];
}

export async function runLab(run: LabRun): Promise<string> {
  const python = process.env.PYTHON || (process.platform === "win32" ? "py" : "python3");
  const { stdout } = await promisify(execFile)(python, await labArgs(run), {
    cwd: LAB_DIR,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, PYTHONUTF8: "1" },
  });
  return stdout;
}
