// Локальный запуск: node dashboard/serve.mjs [--run <каталог прогона>]... [--port 4173]
// Слушает только 127.0.0.1, принимает только GET, ничего не пишет и никуда не ходит.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadRuns } from "./adapter/load.js";
import { bundle } from "./adapter/lab.js";
import { fixtureBundle } from "./fixtures/synthetic.js";

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), "web");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const HEADERS = {
  "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
};

export function createDashboard(runs = []) {
  return createServer(async (req, res) => {
    const send = (status, type, body) => {
      res.writeHead(status, { ...HEADERS, "Content-Type": `${type}; charset=utf-8` });
      res.end(body);
    };
    try {
      // Чужой сайт не должен читать отчёт через подмену DNS.
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? "")) return send(403, "text/plain", "forbidden");
      if (req.method !== "GET") return send(405, "text/plain", "только чтение");
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/api/bundle") {
        const source = url.searchParams.get("source") ?? (runs.length ? "runs" : "fixture");
        const data =
          source === "runs" ? await loadRuns(runs) : source === "fixture" ? fixtureBundle() : bundle("empty", []);
        return send(200, "application/json", JSON.stringify({ ...data, hasRuns: runs.length > 0 }));
      }
      const file = path.join(WEB, url.pathname === "/" ? "index.html" : url.pathname);
      const type = TYPES[path.extname(file)];
      if (!file.startsWith(WEB + path.sep) || !type) return send(404, "text/plain", "не найдено");
      return send(200, type, await readFile(file));
    } catch (err) {
      if (err.code === "ENOENT") return send(404, "text/plain", "не найдено");
      process.stderr.write(`${err.stack}\n`);
      return send(500, "text/plain", "ошибка чтения, подробности в терминале");
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: { run: { type: "string", multiple: true, default: [] }, port: { type: "string", default: "4173" } },
  });
  createDashboard(values.run.map((r) => path.resolve(r))).listen(Number(values.port), "127.0.0.1", () => {
    process.stdout.write(`Research Dashboard: http://127.0.0.1:${values.port}\n`);
  });
}
