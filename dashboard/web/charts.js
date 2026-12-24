import { h, s, tooltip, ret, day } from "./dom.js";

const M = { left: 46, right: 10, top: 8, bottom: 20 };

function scales(width, height, n, low, high) {
  const x = (i) => M.left + (n === 1 ? 0.5 : i / (n - 1)) * (width - M.left - M.right);
  const y = (v) => M.top + ((high - v) / (high - low || 1)) * (height - M.top - M.bottom);
  return { x, y };
}

function axes(width, height, y, low, high, dates, x, format) {
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((q) => low + q * (high - low));
  const marks = [...new Set([0, Math.floor((dates.length - 1) / 3), Math.floor(((dates.length - 1) * 2) / 3), dates.length - 1])];
  return [
    ticks.map((v) => [
      s("line", { x1: M.left, x2: width - M.right, y1: y(v), y2: y(v), stroke: "var(--grid)" }),
      s("text", { x: M.left - 6, y: y(v) + 3, "text-anchor": "end" }, format(v)),
    ]),
    low < 0 && high > 0 ? s("line", { x1: M.left, x2: width - M.right, y1: y(0), y2: y(0), stroke: "var(--axis)" }) : null,
    marks.map((i, k) =>
      s("text", { x: x(i), y: height - 5, "text-anchor": k === 0 ? "start" : k === marks.length - 1 ? "end" : "middle" }, dates[i]),
    ),
  ];
}

/** Ширина берётся у контейнера, поэтому подписи не масштабируются вместе с графиком. */
function responsive(height, draw, label) {
  const box = h("div", {});
  let last = 0;
  new ResizeObserver(([entry]) => {
    const width = Math.round(entry.contentRect.width);
    if (width > 100 && width !== last) {
      last = width;
      box.replaceChildren(draw(width, height, label));
    }
  }).observe(box);
  box.style.minHeight = `${height}px`;
  return box;
}

/** Наведение и клавиатура: стрелки двигают указатель, Enter открывает точку. */
function interactive(svg, width, height, n, x, describe, open) {
  let current = n - 1;
  const cursor = s("line", { y1: M.top, y2: height - M.bottom, stroke: "var(--axis)", "stroke-dasharray": "3 3", visibility: "hidden" });
  const nearest = (e) => {
    const px = e.clientX - svg.getBoundingClientRect().left;
    current = Math.max(0, Math.min(n - 1, Math.round(((px - M.left) / (width - M.left - M.right)) * (n - 1))));
    return current;
  };
  const move = (i) => {
    cursor.setAttribute("x1", x(i));
    cursor.setAttribute("x2", x(i));
    cursor.setAttribute("visibility", "visible");
  };
  const hit = s("rect", { x: M.left, y: M.top, width: width - M.left - M.right, height: height - M.top - M.bottom, fill: "transparent", style: "cursor:pointer" });
  tooltip(hit, (e) => {
    move(nearest(e));
    return describe(current);
  });
  hit.addEventListener("click", (e) => open?.(nearest(e)));
  const spoken = h("span", { class: "skip", "aria-live": "polite" });
  svg.setAttribute("tabindex", "0");
  svg.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      current = Math.max(0, Math.min(n - 1, current + (e.key === "ArrowLeft" ? -1 : 1)));
      move(current);
      spoken.textContent = describe(current);
    }
    if (e.key === "Enter") {
      e.preventDefault(); // иначе тот же Enter нажмёт «Закрыть» в открывшемся окне
      open?.(current);
    }
  });
  svg.append(cursor, hit);
  return h("div", {}, svg, spoken);
}

const path = (points) => points.map((p, i) => (p === null ? "" : `${i === 0 || points[i - 1] === null ? "M" : "L"}${p[0]},${p[1]}`)).join("");

export function forecastChart(rows, model, level, open) {
  const points = rows.map((r) => {
    const f = r.forecasts[model];
    const interval = f?.status === "ok" ? f.intervals.find((i) => i.level === level) : null;
    return { row: r, f, interval };
  });
  const values = points.flatMap((p) => [p.row.actual, p.interval?.low, p.interval?.high, p.f?.point]).filter(Number.isFinite);
  const low = Math.min(...values, 0);
  const high = Math.max(...values, 0);
  return responsive(230, (width, height) => {
    const { x, y } = scales(width, height, rows.length, low, high);
    // Интервал рвётся на отказах: пропуски не интерполируются.
    const bands = [];
    let run = [];
    for (let i = 0; i <= points.length; i++) {
      if (points[i]?.interval) run.push(i);
      else if (run.length) {
        const top = run.map((j) => `${x(j)},${y(points[j].interval.high)}`);
        const bottom = run.map((j) => `${x(j)},${y(points[j].interval.low)}`).reverse();
        bands.push(s("path", { d: `M${[...top, ...bottom].join("L")}Z`, fill: "var(--band)", stroke: "var(--band)" }));
        run = [];
      }
    }
    const svg = s(
      "svg",
      { height, role: "img", "aria-label": `Прогноз ${model} и фактический результат, ${rows.length} точек. Стрелки — по точкам, Enter — подробности.` },
      axes(width, height, y, low, high, rows.map((r) => day(r.asOf)), x, (v) => (v * 100).toFixed(1)),
      bands,
      s("path", { d: path(points.map((p, i) => [x(i), y(p.row.actual)])), fill: "none", stroke: "var(--actual)", "stroke-width": 1.5 }),
      s("path", { d: path(points.map((p, i) => (p.f?.status === "ok" ? [x(i), y(p.f.point)] : null))), fill: "none", stroke: "var(--predicted)", "stroke-width": 2 }),
      points.map((p, i) => (p.f?.status === "refused" ? s("rect", { x: x(i) - 1, y: height - M.bottom - 6, width: 2, height: 6, fill: "var(--warn)" }) : null)),
    );
    const describe = (i) => {
      const { row, f, interval } = points[i];
      if (f?.status !== "ok") return `${day(row.asOf)}\nфакт ${ret(row.actual)}\nотказ: ${f?.reason ?? "модель не считалась"}`;
      return `${day(row.asOf)}\nпрогноз ${ret(f.point)}\nфакт ${ret(row.actual)}\nинтервал ${level * 100}%: ${ret(interval?.low)} … ${ret(interval?.high)}`;
    };
    return interactive(svg, width, height, rows.length, x, describe, (i) => open(points[i].row));
  });
}

export function errorChart(rows, model, open) {
  const errors = rows.map((r) => (r.forecasts[model]?.status === "ok" ? Math.abs(r.forecasts[model].point - r.actual) : null));
  const high = Math.max(...errors.filter(Number.isFinite), 0.001);
  return responsive(90, (width, height) => {
    const { x, y } = scales(width, height, rows.length, 0, high);
    const w = Math.max(1, Math.min(8, (width - M.left - M.right) / rows.length - 1));
    const svg = s(
      "svg",
      { height, role: "img", "aria-label": `Абсолютная ошибка ${model} по точкам` },
      axes(width, height, y, 0, high, rows.map((r) => day(r.asOf)), x, (v) => (v * 100).toFixed(1)),
      errors.map((e, i) => (e === null ? null : s("rect", { x: x(i) - w / 2, y: y(e), width: w, height: y(0) - y(e), fill: "var(--muted)" }))),
    );
    const describe = (i) => `${day(rows[i].asOf)}\nошибка ${errors[i] === null ? "нет: отказ" : ret(errors[i], false)}`;
    return interactive(svg, width, height, rows.length, x, describe, (i) => open(rows[i]));
  });
}

export const heatLevel = (breadth) => (breadth === 0 ? 0 : Math.min(5, 1 + Math.floor(breadth * 4.999)));

/** rows: [{id, label, cells: [{key, breadth|null, text}]}] */
export function heatmap(rows, columns, open) {
  const rowH = 24;
  return responsive(rows.length * rowH + 20, (width, height) => {
    const left = 78;
    const w = (width - left) / Math.max(columns.length, 1);
    const hatch = s(
      "defs",
      {},
      s("pattern", { id: "na", width: 5, height: 5, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" }, s("line", { x1: 0, y1: 0, x2: 0, y2: 5, stroke: "var(--axis)", "stroke-width": 2 })),
    );
    const cells = rows.map((row, r) => [
      s("text", { x: 0, y: r * rowH + 15 }, row.label),
      row.cells.map((cell, c) => {
        const node = s("rect", {
          x: left + c * w,
          y: r * rowH + 1,
          width: Math.max(w - (w > 5 ? 2 : 0.5), 1),
          height: rowH - 3,
          rx: w > 8 ? 2 : 0,
          fill: cell.breadth === null ? "url(#na)" : `var(--heat-${heatLevel(cell.breadth)})`,
          style: "cursor:pointer",
        });
        node.addEventListener("click", () => open(row, cell));
        return tooltip(node, cell.text);
      }),
    ]);
    const step = Math.ceil(columns.length / Math.max(1, Math.floor((width - left) / 80)));
    return s(
      "svg",
      { height, role: "img", "aria-label": "Доля затронутых активов по сегментам и неделям. Те же эпизоды перечислены в таблице ниже." },
      hatch,
      cells,
      columns.map((label, c) => (c % step === 0 && left + c * w + 60 <= width ? s("text", { x: left + c * w, y: height - 5 }, label) : null)),
    );
  });
}

/** Накопленное движение сегмента вокруг эпизода и доля затронутых активов — два графика, две оси. */
export function episodeChart(days, episode) {
  const at = days.findIndex((d) => d.date === episode.start);
  const slice = days.slice(Math.max(0, at - 10), at + episode.sessions + 20);
  let level = 0;
  let base = 0;
  const levels = slice.map((d) => {
    if (!d.available) return null;
    level += d.ret;
    if (d.date < episode.start) base = level;
    return level;
  });
  const values = levels.map((v) => (v === null ? null : Math.expm1(v - base)));
  const finite = values.filter(Number.isFinite);
  const low = Math.min(...finite, 0);
  const high = Math.max(...finite, 0);
  const dates = slice.map((d) => d.date);
  const draw = (width, height) => {
    const { x, y } = scales(width, height, slice.length, low, high);
    const from = dates.indexOf(episode.start);
    const to = dates.indexOf(episode.end);
    return s(
      "svg",
      { height, role: "img", "aria-label": `Накопленное движение сегмента вокруг эпизода с ${episode.start}, проценты` },
      s("rect", { x: x(from) - 3, y: M.top, width: x(to) - x(from) + 6, height: height - M.top - M.bottom, fill: "var(--band)" }),
      axes(width, height, y, low, high, dates, x, (v) => `${(v * 100).toFixed(0)}%`),
      s("path", { d: path(values.map((v, i) => (v === null ? null : [x(i), y(v)]))), fill: "none", stroke: "var(--predicted)", "stroke-width": 2 }),
    );
  };
  const bars = (width, height) => {
    const { x, y } = scales(width, height, slice.length, 0, 1);
    const w = Math.max(2, (width - M.left - M.right) / slice.length - 2);
    return s(
      "svg",
      { height, role: "img", "aria-label": "Доля затронутых активов по сессиям" },
      axes(width, height, y, 0, 1, dates, x, (v) => `${(v * 100).toFixed(0)}%`),
      slice.map((d, i) =>
        d.available
          ? tooltip(s("rect", { x: x(i) - w / 2, y: y(d.breadth), width: w, height: y(0) - y(d.breadth), fill: d.anomalous ? "var(--predicted)" : "var(--axis)" }), `${d.date}\nдоля ${(d.breadth * 100).toFixed(0)}%`)
          : null,
      ),
    );
  };
  return h(
    "div",
    {},
    h("div", { class: "note" }, "Движение равновзвешенной корзины от уровня перед эпизодом (доступные активы)"),
    responsive(130, draw),
    h("div", { class: "note" }, "Доля затронутых активов; цветом — аномальные сессии"),
    responsive(90, bars),
  );
}
