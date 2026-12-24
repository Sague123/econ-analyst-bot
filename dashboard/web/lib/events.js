// Соотнесение событий с эпизодом по времени. Только порядок во времени: причинность не выводится.

const HOUR = 3_600_000;

/** Начало эпизода известно с точностью до сессии, поэтому внутри этих суток порядок не определён. */
export function around(episode, items, windowDays = 5) {
  const open = Date.parse(`${episode.start}T00:00:00Z`);
  const close = open + 24 * HOUR;
  return (items ?? [])
    .map((e) => {
      const at = Date.parse(e.publishedAt);
      const timing = at < open ? "before" : at < close ? "same_day" : "after";
      const hours = timing === "before" ? (open - at) / HOUR : timing === "after" ? (at - close) / HOUR : 0;
      return { ...e, timing, hours, sameSegment: e.segments.includes(episode.segment) };
    })
    .filter((e) => {
      const distance = (Date.parse(e.publishedAt) - open) / (24 * HOUR);
      return distance >= -windowDays && distance <= windowDays;
    })
    .sort((a, b) => a.publishedAt.localeCompare(b.publishedAt));
}
