import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Образец для ECO-02. Он не должен расходиться с docs/REPORT-CONTRACT.md и форматом, который пишет прогон.
const DIR = "docs/report-sample";
const json = (name: string) => JSON.parse(readFileSync(`${DIR}/${name}`, "utf8"));

describe("образец отчёта", () => {
  const report = json("report.json");
  const rows = readFileSync(`${DIR}/${report.forecasts.synthetic.file}`, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));

  it("формат тот же, что пишет прогон и описывает контракт", () => {
    const text = (...files: string[]) => files.map((f) => readFileSync(f, "utf8")).join("\n");
    const writer = text("src/research/validation/run.ts", "src/research/validation/report.ts");
    const contract = text("docs/REPORT-CONTRACT.md");
    for (const format of [report.format, json("manifest.json").format]) {
      expect(contract).toContain(format);
      expect(writer).toContain(format);
    }
  });

  it("помечен синтетикой, holdout закрыт", () => {
    expect(report).toMatchObject({ dataClass: "synthetic", holdout: { opened: false } });
    expect(rows).toHaveLength(report.forecasts.synthetic.rows);
    for (const r of rows) {
      expect(r.evidence).toBe("synthetic");
      expect(Date.parse(r.label_known_at)).toBeLessThanOrEqual(Date.parse(report.holdout.start));
    }
  });

  it("у отказа нет чисел, у ядра нет вероятности", () => {
    const core = rows.map((r) => r.forecasts.ts_analogs);
    const refused = core.filter((f) => "abstain_reason" in f);
    expect(refused.length).toBeGreaterThan(0);
    expect(refused.length).toBeLessThan(core.length);
    for (const f of refused) expect([f.point ?? null, f.p_up ?? null, f.intervals ?? null, f.raw_frequency ?? null]).toEqual([null, null, null, null]);
    for (const f of core.filter((x) => !refused.includes(x))) expect(f).toMatchObject({ p_up: null, raw_frequency: { calibrated: false } });
  });
});
