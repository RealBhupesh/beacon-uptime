const RETENTION_DAYS = 30;
/** 13 calendar months at their longest, so a month can always be compared with the same one last year. */
export const HISTORY_DAYS = 397;
const DAY = 24 * 60 * 60 * 1000;

/** Raw results and the details of closed incidents are deleted before this moment. */
export function retentionCutoff(now = new Date()): Date {
  return new Date(now.getTime() - RETENTION_DAYS * DAY);
}

/** First UTC day of the daily statistics and incident summaries that reports are made from. */
export function historyStart(now = new Date()): string {
  return new Date(now.getTime() - HISTORY_DAYS * DAY).toISOString().slice(0, 10);
}

/** The history limit that belongs to a raw-data cutoff. */
export function historyStartFor(cutoff: string): string {
  return historyStart(new Date(Date.parse(cutoff) + RETENTION_DAYS * DAY));
}
