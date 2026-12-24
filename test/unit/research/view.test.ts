import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderView, viewData } from "../../../src/research/validation/index.js";

/** Экран результатов: данные придуманы. Настоящий браузер здесь не участвует. */

const intervals = [0.5, 0.8, 0.9].map((level) => ({ level, low: -level / 10, high: level / 10 }));
const point = (t: string, target: number, core: object) => ({
  horizon_sessions: 5,
  stage: "development",
  instrument: "SYN.X",
  as_of: t,
  evidence: "synthetic",
  regime: "trend_up/vol_low",
  context_regime: null,
  target,
  label_known_at: "2024-06-01T00:00:00+00:00",
  forecasts: { zero: { point: 0, p_up: 0.5, intervals }, ts_analogs: core },
});
const meta = { anchor_ref: "md:SYN.X:2024-05-01:r0", regime: "up/low", eligible: 10, outcomes_known_by: "2024-04-01T00:00:00Z", config_sha256: "a".repeat(64) };
const report = {
  format: "econ-validation-report/1",
  dataClass: "synthetic",
  holdout: { start: "2024-07-01", opened: false },
  protocol: { id: "v1" },
  forecasts: { synthetic: { file: "forecasts.synthetic.jsonl", rows: 3 } },
  cells: [{ name: "c", instrument: "SYN.X", horizonSessions: 5, models: { zero: "1", ts_analogs: "1" }, verdicts: {}, excluded: {}, leakage_audit: { passed: true } }],
};
const rows = [
  point("2024-05-02T01:00:00+00:00", 0.03, { point: 0.01, p_up: null, intervals, raw_frequency: { share: 0.6, n: 25 }, meta }),
  point("2024-05-03T01:00:00+00:00", -0.5, { point: 0.01, p_up: null, intervals, meta }),
  point("2024-05-04T01:00:00+00:00", 0.02, { abstain_reason: "regime_mismatch</script>", meta }),
];

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "view-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));
const write = async (r: object, lines: object[] = rows) => {
  await writeFile(path.join(dir, "report.json"), JSON.stringify(r));
  await writeFile(path.join(dir, "forecasts.synthetic.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
};

describe("экран результатов", () => {
  it("отказ остаётся причиной без чисел, частота не становится вероятностью", async () => {
    await write(report);
    const data = await viewData(dir);
    expect(data.rows).toHaveLength(3);
    expect(data.rows[0]).toMatchObject({ f: [[0, -0.05, 0.05, -0.08, 0.08, -0.09, 0.09, 0.5], [0.01, -0.05, 0.05, -0.08, 0.08, -0.09, 0.09, null]], b: { raw: [0.6, 25] } });
    expect((data.rows[2] as { f: unknown[] }).f[1]).toBe("regime_mismatch</script>");
  });

  it("нет отчёта — пустые данные, а не выдуманные", async () => {
    expect(await viewData(dir)).toEqual({ report: null, models: [], rows: [] });
  });

  it("открытый holdout и точка после границы — ошибка", async () => {
    await write({ ...report, holdout: { start: "2024-07-01", opened: true } });
    await expect(viewData(dir)).rejects.toThrow(/holdout/);
    await write(report, [point("2024-07-01T01:00:00+00:00", 0, { abstain_reason: "x" })]);
    await expect(viewData(dir)).rejects.toThrow(/вне периода разработки/);
  });

  it("страница самодостаточна, метрики на ней считаются по правилам стенда", async () => {
    await write(report);
    const html = renderView(await readFile("research/view.html", "utf8"), await viewData(dir));
    expect(html).not.toMatch(/(src|href)=|https?:|url\(/);
    // Текст из данных не может закрыть тег раньше времени.
    expect(html.match(/<\/script>/g)).toHaveLength(2);
    const source = /function score[\s\S]*?\n}\n/.exec(html)![0];
    const score = vm.runInNewContext(`const refused = (f) => typeof f === "string"; ${source}; score`) as (p: unknown, m: number) => Record<string, unknown>;
    const data = JSON.parse(/id="data">(.*)<\/script>/.exec(html)![1]!) as { rows: unknown[] };
    const core = score(data.rows, 1);
    expect(core).toMatchObject({ n: 2, total: 3, direction: 0.5, coverage: 0.5, reasons: { "regime_mismatch</script>": 1 } });
    expect(core.mae).toBeCloseTo((0.02 + 0.51) / 2, 12);
    expect(core.refused).toBeCloseTo(1 / 3, 12);
    expect(score(data.rows, 0)).toMatchObject({ n: 3, direction: null });
    expect(score([], 0)).toMatchObject({ mae: null, refused: null });
  });
});
