import { format } from "date-fns";
import { useState } from "react";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { SiteDetailData } from "../lib/api";

interface LatencyChartProps {
  checks: SiteDetailData["checks"];
  results: SiteDetailData["results"];
}

export function LatencyChart({ checks, results }: LatencyChartProps) {
  const [selected, setSelected] = useState<number | null>(null);
  const check = checks.find((entry) => entry.id === selected) ?? checks.find((entry) => entry.kind === "primary") ?? checks[0];
  // Mixing endpoints with different baselines in one line would be meaningless, so plot one at a time.
  const points = results
    .filter((result) => result.check_id === check?.id && !result.manual)
    .slice(0, 120)
    .reverse()
    .map((result) => ({
      at: format(new Date(result.checked_at), "MMM d, HH:mm"),
      latency: result.latency_ms,
      state: result.state,
    }));

  // Sparse checks span days, where a bare time of day would be ambiguous.
  const days = new Set(points.map((point) => point.at.split(", ")[0])).size > 2;

  return (
    <article className="chart-panel">
      <div className="panel-heading">
        <div>
          <p className="eyebrow">Response time (ms)</p>
          <label className="chart-select">
            <span className="sr-only">Check to plot</span>
            <select value={check?.id} onChange={(event) => setSelected(Number(event.target.value))}>
              {checks.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
            </select>
          </label>
        </div>
        <strong>{points.at(-1)?.latency ?? "—"} ms</strong>
      </div>
      {points.length === 0 ? <div className="chart-empty">No scheduled results yet</div> : (
        <div className="large-chart">
          <ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 760, height: 320 }}>
            <AreaChart data={points} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
              <defs><linearGradient id="latency-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#8e8cff" stopOpacity=".4" /><stop offset="1" stopColor="#8e8cff" stopOpacity="0" /></linearGradient></defs>
              <CartesianGrid vertical={false} stroke="#30366f" />
              <XAxis dataKey="at" tickFormatter={(value: string) => value.split(", ")[days ? 0 : 1]} tick={{ fill: "#aeb4dc", fontSize: 11 }} tickLine={false} axisLine={false} minTickGap={48} />
              <YAxis tick={{ fill: "#aeb4dc", fontSize: 11 }} tickLine={false} axisLine={false} width={48} />
              <Tooltip
                contentStyle={{ background: "#1c1e54", border: "1px solid #454b8f", borderRadius: "8px" }}
                itemStyle={{ color: "#fff" }}
                formatter={(value, _name, item) => [`${value} ms · ${(item.payload as { state: string }).state}`, "Response"]}
              />
              <Area
                dataKey="latency"
                type="linear"
                stroke="#a9adff"
                strokeWidth={2}
                fill="url(#latency-fill)"
                isAnimationActive={false}
                dot={({ cx, cy, index, payload }) => (
                  <circle key={index} cx={cx} cy={cy} r={payload.state === "down" ? 4 : 0} fill="#ff7aa2" stroke="#1c1e54" strokeWidth={2} />
                )}
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      )}
      {points.some((point) => point.state === "down") && <p className="chart-note"><i /> Failed check</p>}
    </article>
  );
}
