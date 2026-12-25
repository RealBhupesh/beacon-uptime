/** Never rounds an imperfect record up to 100. */
export function formatUptime(value: number): string {
  return (Math.floor(value * 100) / 100).toFixed(2);
}
