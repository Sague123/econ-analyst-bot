// Метрики по строкам ledger. Ничего не подставляется: нет основания — null.

export const LEVELS = [0.5, 0.8, 0.9];
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export function filterRows(experiment, { segment = "all", instrument = "all", from = "", to = "" }) {
  const segmentOf = Object.fromEntries(experiment.instruments.map((i) => [i.id, i.segment]));
  return experiment.rows.filter((r) => {
    const day = r.asOf.slice(0, 10);
    return (
      (segment === "all" || segmentOf[r.instrument] === segment) &&
      (instrument === "all" || r.instrument === instrument) &&
      (!from || day >= from) &&
      (!to || day <= to)
    );
  });
}

export function modelMetrics(rows, model) {
  const points = rows.filter((r) => r.forecasts[model.id]);
  const done = points.filter((r) => r.forecasts[model.id].status === "ok");
  const reasons = {};
  for (const r of points) {
    const f = r.forecasts[model.id];
    if (f.status === "refused") reasons[f.reason] = (reasons[f.reason] ?? 0) + 1;
  }
  // Направление определено, только когда и прогноз, и исход не равны нулю.
  const directed = done.filter((r) => r.forecasts[model.id].point !== 0 && r.actual !== 0);
  const coverage = Object.fromEntries(
    LEVELS.map((level) => {
      const hits = done.flatMap((r) => {
        const i = r.forecasts[model.id].intervals.find((x) => x.level === level);
        return i ? [i.low <= r.actual && r.actual <= i.high ? 1 : 0] : [];
      });
      return [level, mean(hits)];
    }),
  );
  return {
    nTotal: points.length,
    n: done.length,
    refusalRate: points.length ? 1 - done.length / points.length : null,
    reasons,
    mae: mean(done.map((r) => Math.abs(r.forecasts[model.id].point - r.actual))),
    direction: mean(directed.map((r) => (Math.sign(r.forecasts[model.id].point) === Math.sign(r.actual) ? 1 : 0))),
    directionN: directed.length,
    coverage,
    brier: model.calibrated
      ? mean(done.map((r) => (r.forecasts[model.id].pUp - (r.actual > 0 ? 1 : 0)) ** 2))
      : null,
  };
}

/** Выбранная модель и все baseline на одних и тех же точках: где выдали прогноз все. */
export function compare(rows, experiment, selected) {
  const models = experiment.models.filter((m) => m.baseline || m.id === selected);
  const common = rows.filter((r) => models.every((m) => r.forecasts[m.id]?.status === "ok"));
  const table = models.map((m) => ({ model: m, ...modelMetrics(common, m) }));
  const chosen = table.find((t) => t.model.id === selected);
  for (const t of table) {
    t.skill = t.model.id !== selected && chosen?.mae != null && t.mae ? 1 - chosen.mae / t.mae : null;
  }
  return { n: common.length, table };
}
