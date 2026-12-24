import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { adaptRun, AdapterError, bundle, dataClass, guardSupplement, parseJsonl } from "../adapter/lab.js";
import { loadRuns } from "../adapter/load.js";
import { fixtureBundle, syntheticRun, HOLDOUT_START } from "../fixtures/synthetic.js";
import { createDashboard } from "../serve.mjs";

const limit = Date.parse(`${HOLDOUT_START}T00:00:00Z`);
const copy = (x) => structuredClone(x);

test("holdout не покидает адаптер: ни этап, ни поздняя дата, ни исход за границей", () => {
  const run = syntheticRun(5);
  assert.ok(run.forecasts.some((f) => f.stage === "holdout"), "fixture должен проверять отсечение");
  const late = run.forecasts.find((f) => f.stage === "holdout");
  const disguised = copy(run);
  // строка holdout, выданная за разработку, всё равно отсекается по дате
  disguised.forecasts.find((f) => f.instrument === late.instrument && f.as_of === late.as_of).stage = "development";
  disguised.report.instruments[late.instrument].stages.development.models.zero.n_total += 1;
  for (const input of [run, disguised]) {
    const e = adaptRun(input);
    assert.ok(e.rows.length > 0);
    assert.ok(e.rows.every((r) => Date.parse(r.asOf) < limit && Date.parse(r.knownAt) < limit));
    assert.equal(e.holdout.droppedRows, input.forecasts.length - e.rows.length);
  }
});

test("без границы holdout прогон не показывается", () => {
  const run = syntheticRun(5);
  delete run.report.instruments["SYN-CR-A"].holdout_start;
  assert.throws(() => adaptRun(run), AdapterError);
});

test("p_up отдаётся только калиброванной модели той же версии", () => {
  const run = syntheticRun(1);
  const has = (e, model) => e.rows.some((r) => r.forecasts[model].pUp !== undefined);
  const e = adaptRun(run);
  assert.equal(has(e, "demo_calibrated"), true);
  assert.equal(has(e, "demo_analogs"), false);
  run.sidecar.calibrated.demo_calibrated.version = "другая";
  assert.equal(has(adaptRun(run), "demo_calibrated"), false);
});

test("отказ не содержит чисел, отказ с числом — ошибка", () => {
  const run = syntheticRun(5);
  const refused = adaptRun(run).rows.flatMap((r) => Object.values(r.forecasts)).find((f) => f.status === "refused");
  assert.deepEqual(Object.keys(refused).sort(), ["meta", "reason", "status"]);
  const row = run.forecasts.find((f) => f.stage === "development" && f.forecasts.demo_analogs.abstain_reason);
  row.forecasts.demo_analogs.point = 0;
  assert.throws(() => adaptRun(run), /отказ содержит числа/);
});

test("чужая версия контракта, другой прогон и повтор точки отклоняются", () => {
  const version = syntheticRun(5);
  version.report.run.contract_version = "2";
  assert.throws(() => adaptRun(version), /контракт стенда 2/);
  const other = syntheticRun(5);
  other.forecasts.splice(0, 1);
  assert.throws(() => adaptRun(other), /разных прогонов/);
  const twice = syntheticRun(5);
  twice.forecasts.push(copy(twice.forecasts[0]));
  assert.throws(() => adaptRun(twice), /повторная точка/);
  assert.throws(() => parseJsonl("{}\nне json\n", "f"), /строка 2/);
});

test("класс данных не повышается sidecar-файлом", () => {
  const local = (sources) => ({ data: { kind: "local", series: { a: { sources } } } });
  const claim = { dataClass: "verified_pit", verification: "акт проверки" };
  assert.equal(dataClass({ data: { kind: "synthetic" } }, claim).dataClass, "synthetic");
  assert.equal(dataClass(local(["x:reconstructed"]), claim).dataClass, "reconstructed");
  assert.equal(dataClass(local(["x:received"]), {}).dataClass, "unverified");
  assert.equal(dataClass(local(["x:received"]), { dataClass: "verified_pit" }).dataClass, "unverified");
  assert.equal(dataClass(local(["x:received"]), claim).dataClass, "verified_pit");
});

test("ряды и события обрезаются по holdout; настоящим нужна граница", () => {
  const market = {
    contract: "econ-dashboard-market/1",
    dataClass: "reconstructed",
    holdoutStart: "2025-11-01T00:00:00Z",
    assets: [{ id: "a", segment: "tech", closes: [["2025-10-31", 1], ["2025-11-01", 2], ["2025-11-03", 3]] }],
  };
  assert.deepEqual(guardSupplement(market, market.contract, null).assets[0].closes, [["2025-10-31", 1]]);
  // берётся более ранняя из двух границ
  assert.deepEqual(guardSupplement(market, market.contract, Date.parse("2025-10-01T00:00:00Z")).assets[0].closes, []);
  const open = { ...market, holdoutStart: undefined };
  assert.throws(() => guardSupplement(open, market.contract, null), /нужен holdoutStart/);
  const result = bundle("runs", [], open);
  assert.equal(result.market, null);
  assert.equal(result.errors.length, 1);
});

test("fixture весь помечен синтетическим", () => {
  const b = fixtureBundle();
  assert.deepEqual(b.experiments.map((e) => e.horizon), [1, 5, 20].map((value) => ({ value, unit: "sessions" })));
  assert.ok([...b.experiments, b.market, b.events].every((x) => x.dataClass === "synthetic"));
  assert.ok(b.events.items.every((e) => e.title.startsWith("СИНТЕТИКА")));
  assert.deepEqual(b.errors, []);
});

async function writeRun(dir, run) {
  await mkdir(path.join(dir, "lab"), { recursive: true });
  await writeFile(path.join(dir, "lab", "report.json"), JSON.stringify(run.report));
  await writeFile(path.join(dir, "lab", "forecasts.jsonl"), run.forecasts.map((f) => JSON.stringify(f)).join("\n"));
  await writeFile(path.join(dir, "ledger.jsonl"), run.ledger.map((f) => JSON.stringify(f)).join("\n"));
  await writeFile(path.join(dir, "report.json"), JSON.stringify({ kind: "сводка research:demo, не отчёт стенда" }));
}

test("каталог прогона читается без записи; сломанный виден ошибкой", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dash-"));
  try {
    await writeRun(dir, syntheticRun(5));
    const snapshot = async () =>
      Promise.all((await readdir(dir, { recursive: true, withFileTypes: true })).filter((f) => f.isFile()).map(async (f) => [f.name, await readFile(path.join(f.parentPath, f.name), "utf8")]));
    const before = await snapshot();
    const loaded = await loadRuns([dir, path.join(dir, "нет-такого")]);
    assert.equal(loaded.experiments.length, 1);
    assert.equal(loaded.experiments[0].ledger.entries, 1);
    assert.equal(loaded.market, null);
    assert.equal(loaded.errors.length, 1);
    assert.deepEqual(await snapshot(), before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("сервер: только GET, только локальное имя, без выхода из web/", async () => {
  const server = createDashboard().listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const { port } = server.address();
  const { request } = await import("node:http");
  const call = (p, { method = "GET", host = `127.0.0.1:${port}` } = {}) =>
    new Promise((resolve, reject) => {
      request({ port, host: "127.0.0.1", path: p, method, headers: { host } }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode, body }));
      }).on("error", reject).end();
    });
  try {
    assert.equal((await call("/")).status, 200);
    assert.equal(JSON.parse((await call("/api/bundle?source=empty")).body).experiments.length, 0);
    assert.equal((await call("/api/bundle", { method: "POST" })).status, 405);
    assert.equal((await call("/", { host: "evil.example" })).status, 403);
    assert.equal((await call("/../serve.mjs")).status, 404);
    assert.equal((await call("/%2e%2e%2fserve.mjs")).status, 404);
  } finally {
    server.close();
  }
});
