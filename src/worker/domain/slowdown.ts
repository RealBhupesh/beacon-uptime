/** Minutes of history, whatever the interval: half a day. */
export const MIN_BASELINE_SAMPLES = 720;
export const MIN_RECENT_SAMPLES = 10;
/** An average of fewer checks than this says little, so long intervals need more than half a day. */
const MIN_BASELINE_CHECKS = 30;

/** Sparse checks each cover more time, so fewer of them prove that a slowdown lasts. */
export function recentWindow(intervalMinutes: number): { minutes: number; limit: number; needed: number } {
  if (intervalMinutes <= 1) return { minutes: 30, limit: 15, needed: MIN_RECENT_SAMPLES };
  return { minutes: 6 * intervalMinutes, limit: 5, needed: 3 };
}
/** Doubling from 20 ms to 40 ms is noise, whatever the factor says. */
const MIN_EXTRA_MS = 200;

export function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** null means "leave it as it is": too little data, or between the two limits. */
export function judgeSlowdown(input: {
  recent: number[];
  normalMs: number;
  /** Healthy minutes in the baseline. */
  samples: number;
  factor: number;
  slow: boolean;
  intervalMinutes?: number;
}): boolean | null {
  const interval = input.intervalMinutes ?? 1;
  if (input.samples < Math.max(MIN_BASELINE_SAMPLES, MIN_BASELINE_CHECKS * interval)) return null;
  if (input.recent.length < recentWindow(interval).needed) return null;
  const limit = Math.max(input.normalMs * input.factor, input.normalMs + MIN_EXTRA_MS);
  const current = median(input.recent);
  if (!input.slow) return current > limit ? true : null;
  // Recovery needs a clear margin, so a site hovering at the limit does not alert back and forth.
  return current < limit * 0.8 ? false : null;
}
