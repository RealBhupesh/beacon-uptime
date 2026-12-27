/** Never rounds an imperfect record up to 100. */
export function formatUptime(value: number): string {
  return (Math.floor(value * 100) / 100).toFixed(2);
}

const UNITS = [{ size: 86_400, name: "day" }, { size: 3600, name: "hour" }, { size: 60, name: "minute" }];

/** The largest unit that represents the duration exactly. */
export function splitSeconds(seconds: number): { amount: number; size: number } {
  const size = UNITS.find((unit) => seconds % unit.size === 0)?.size ?? 60;
  return { amount: seconds / size, size };
}

export function formatSeconds(seconds: number): string {
  const { amount, size } = splitSeconds(seconds);
  return `${amount} ${UNITS.find((unit) => unit.size === size)?.name}${amount === 1 ? "" : "s"}`;
}
