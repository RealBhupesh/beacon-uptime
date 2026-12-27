export const MIN_BASELINE_SAMPLES = 720;
export const MIN_RECENT_SAMPLES = 10;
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
  samples: number;
  factor: number;
  slow: boolean;
}): boolean | null {
  if (input.samples < MIN_BASELINE_SAMPLES || input.recent.length < MIN_RECENT_SAMPLES) return null;
  const limit = Math.max(input.normalMs * input.factor, input.normalMs + MIN_EXTRA_MS);
  const current = median(input.recent);
  if (!input.slow) return current > limit ? true : null;
  // Recovery needs a clear margin, so a site hovering at the limit does not alert back and forth.
  return current < limit * 0.8 ? false : null;
}
