import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { renderView, viewData } from "../src/research/validation/index.js";

/**
 * Экран результатов: собирает view.html из готового отчёта и открывает его в браузере.
 *   npm run research:view                   — последний прогон на настоящих файлах
 *   npm run research:view -- --synthetic    — тестовый режим: прогон на синтетике, с пометкой на экране
 * Только чтение: ни сервера, ни базы, ни сети.
 */
const { values } = parseArgs({ options: { synthetic: { type: "boolean", default: false }, dir: { type: "string" }, "no-open": { type: "boolean", default: false } } });
const dir = path.resolve(values.dir ?? `experiments/market-validation/reports/validation/${values.synthetic ? "synthetic" : "real"}`);
const data = await viewData(dir);
await mkdir(dir, { recursive: true });
const file = path.join(dir, "view.html");
await writeFile(file, renderView(await readFile("research/view.html", "utf8"), data));
process.stdout.write(`${data.report ? `точек: ${data.rows.length}` : "отчёта ещё нет: экран откроется пустым"}\n${file}\n`);
if (!values["no-open"]) {
  const [command, ...args] = process.platform === "darwin" ? ["open", file] : process.platform === "win32" ? ["cmd", "/c", "start", "", file] : ["xdg-open", file];
  spawn(command!, args, { detached: true, stdio: "ignore" })
    .on("error", () => process.stdout.write("Откройте файл в браузере вручную.\n"))
    .unref();
}
