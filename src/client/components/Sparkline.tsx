import type { HealthState } from "../lib/api";

const WIDTH = 480;
const HEIGHT = 86;

/** Response time of the most recent scheduled checks. Plain SVG so the dashboard needs no chart library. */
export function Sparkline({ values, status }: { values: number[]; status: HealthState }) {
  if (values.length < 2) return <div className="sparkline sparkline-empty">Collecting response times…</div>;
  const max = Math.max(...values, 1);
  const points = values.map((value, index) => [
    (index / (values.length - 1)) * WIDTH,
    HEIGHT - 4 - (value / max) * (HEIGHT - 12),
  ]);
  const line = points.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  return (
    <svg
      className={`sparkline sparkline-${status}`}
      viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={`Last ${values.length} response times, between ${Math.min(...values)} and ${max} ms`}
    >
      <polygon points={`0,${HEIGHT} ${line} ${WIDTH},${HEIGHT}`} />
      <polyline points={line} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
