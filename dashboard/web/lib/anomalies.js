// Предварительное описание рыночных аномалий на уровне сегмента. Пороги не откалиброваны.
// Для дня t масштаб берётся только по предыдущим доходностям: будущее в оценку не входит.

export const DEFAULTS = {
  lookback: 60, // сессий для оценки обычной волатильности
  z: 2.5, // |доходность| / волатильность, с которой актив «затронут»
  breadth: 0.5, // доля затронутых активов
  synchrony: 0.7, // доля затронутых с движением в одну сторону
  minCoverage: 0.75, // доля активов сегмента с оценкой в этот день
  minAssets: 3,
  maxGap: 2, // сессий спокойствия внутри одного эпизода
  spreadDays: 5, // окно поиска начала в других сегментах, календарные дни
};
const DAY = 86_400_000;
const dayDiff = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

function zScores(axis, asset, lookback) {
  const price = new Map(asset.closes);
  // Доходность только между соседними сессиями сегмента: пропуск не перепрыгивается.
  const returns = axis.map((d, i) => {
    const a = price.get(axis[i - 1]);
    const b = price.get(d);
    return i > 0 && a > 0 && b > 0 ? Math.log(b / a) : null;
  });
  const need = Math.ceil(lookback * 0.8);
  return returns.map((r, t) => {
    if (r === null) return null;
    const past = returns.slice(Math.max(0, t - lookback), t).filter((x) => x !== null);
    if (past.length < need) return null;
    const m = past.reduce((a, b) => a + b, 0) / past.length;
    const sd = Math.sqrt(past.reduce((a, b) => a + (b - m) ** 2, 0) / (past.length - 1));
    return sd > 0 ? { z: r / sd, r } : null;
  });
}

export function segmentDays(assets, params = DEFAULTS) {
  const axis = [...new Set(assets.flatMap((a) => a.closes.map(([d]) => d)))].sort();
  const scores = assets.map((a) => zScores(axis, a, params.lookback));
  return axis.map((date, t) => {
    const seen = scores.map((s) => s[t]).filter(Boolean);
    const coverage = assets.length ? seen.length / assets.length : 0;
    const reason =
      assets.length < params.minAssets
        ? "too_few_assets"
        : seen.length < params.minAssets || coverage < params.minCoverage
          ? "low_coverage"
          : null;
    if (reason) return { date, available: false, reason, coverage };
    const hit = seen.filter((s) => Math.abs(s.z) >= params.z);
    const up = hit.filter((s) => s.z > 0).length;
    const breadth = hit.length / seen.length;
    const synchrony = hit.length ? Math.max(up, hit.length - up) / hit.length : null;
    return {
      date,
      available: true,
      coverage,
      breadth,
      synchrony,
      direction: hit.length ? (up * 2 >= hit.length ? 1 : -1) : 0,
      ret: seen.reduce((a, s) => a + s.r, 0) / seen.length, // равновзвешенная по доступным
      peakZ: Math.max(...seen.map((s) => Math.abs(s.z))),
      anomalous: hit.length > 0 && breadth >= params.breadth && synchrony >= params.synchrony,
    };
  });
}

function episodesOf(segment, days, params) {
  const groups = [];
  let last = null;
  days.forEach((d, i) => {
    if (!d.anomalous) return;
    // Эпизод — дни одного направления; разрыв с отсутствующими данными его завершает.
    const joined =
      last !== null &&
      i - last.end - 1 <= params.maxGap &&
      last.direction === d.direction &&
      days.slice(last.end + 1, i).every((x) => x.available);
    if (joined) last.end = i;
    else groups.push((last = { start: i, end: i, direction: d.direction }));
  });
  return groups.map(({ start, end, direction }) => {
    const span = days.slice(start, end + 1).filter((d) => d.available);
    let level = 0;
    let extreme = 0;
    for (const d of span) {
      level += d.ret;
      if (level * direction > extreme * direction) extreme = level;
    }
    // Восстановление: накопленное движение сегмента вернулось к уровню перед эпизодом.
    let recovery = { status: "open", sessions: null };
    for (let i = end + 1; i < days.length; i++) {
      if (!days[i].available) {
        recovery = { status: "unknown", sessions: null };
        break;
      }
      level += days[i].ret;
      if (level * direction <= 0) {
        recovery = { status: "recovered", sessions: i - end };
        break;
      }
    }
    return {
      id: `${segment}:${days[start].date}`,
      segment,
      start: days[start].date,
      end: days[end].date,
      sessions: end - start + 1,
      direction,
      breadth: Math.max(...span.map((d) => d.breadth)),
      synchrony: Math.max(...span.filter((d) => d.anomalous).map((d) => d.synchrony)),
      peakZ: Math.max(...span.map((d) => d.peakZ)),
      move: Math.expm1(extreme),
      recovery,
    };
  });
}

/** Расчёт по всей истории сразу; фильтр интервала применяется к результату, а не к входу. */
export function analyse(market, params = DEFAULTS) {
  const segments = {};
  for (const id of ["crypto", "tech", "bonds", "commodities"]) {
    const assets = (market?.assets ?? []).filter((a) => a.segment === id);
    const days = segmentDays(assets, params);
    const usable = days.filter((d) => d.available).length;
    const status = assets.length < params.minAssets ? "too_few_assets" : usable === 0 ? "low_coverage" : "ok";
    segments[id] = { id, assets: assets.length, days, usable, status, episodes: status === "ok" ? episodesOf(id, days, params) : [] };
  }
  const all = Object.values(segments).flatMap((s) => s.episodes).sort((a, b) => a.start.localeCompare(b.start));
  for (const e of all) {
    e.spread = all
      .filter((o) => o.segment !== e.segment && dayDiff(e.start, o.start) >= 0 && dayDiff(e.start, o.start) <= params.spreadDays)
      .map((o) => ({ segment: o.segment, lagDays: dayDiff(e.start, o.start), direction: o.direction }));
    const alike = all.filter((o) => o.segment === e.segment && o.direction === e.direction);
    const gaps = alike.slice(1).map((o, i) => dayDiff(alike[i].start, o.start)).sort((a, b) => a - b);
    const mid = Math.floor(gaps.length / 2);
    e.repeats = {
      count: alike.length,
      medianGapDays: gaps.length ? (gaps.length % 2 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2) : null,
    };
  }
  return { segments, episodes: all };
}
