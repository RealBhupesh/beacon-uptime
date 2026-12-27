import { z } from "zod";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export const timeZoneSchema = z.string().max(64).refine((zone) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}, "Choose a valid time zone");

export interface Schedule {
  /** Wall-clock start in `timeZone`, as YYYY-MM-DDTHH:mm. */
  startLocal: string;
  timeZone: string;
  repeat: "none" | "daily" | "weekly";
}

/** Creating a formatter is far slower than using one, and reports walk through a year of repeats. */
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

/** Wall-clock time in a zone, expressed as if it were UTC so it can be calculated with. */
export function wallClock(timeZone: string, at: Date): number {
  const parts = Object.fromEntries(
    formatterFor(timeZone)
      .formatToParts(at)
      .map((part) => [part.type, Number(part.value)]),
  );
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

function toUtc(timeZone: string, wall: number): number {
  const offset = (at: number) => wallClock(timeZone, new Date(at)) - at;
  // The second pass corrects times close to a daylight saving change.
  return wall - offset(wall - offset(wall));
}

const parseLocal = (value: string) => Date.parse(`${value}:00.000Z`);

/** The most recent start at or before `now`, or null when the schedule has not begun. */
export function latestStart(schedule: Schedule, now: Date): Date | null {
  const first = parseLocal(schedule.startLocal);
  if (schedule.repeat === "none") {
    const start = toUtc(schedule.timeZone, first);
    return start <= now.getTime() ? new Date(start) : null;
  }
  const step = schedule.repeat === "daily" ? DAY : 7 * DAY;
  let index = Math.floor((wallClock(schedule.timeZone, now) - first) / step) + 1;
  for (; index >= 0; index -= 1) {
    const start = toUtc(schedule.timeZone, first + index * step);
    if (start <= now.getTime()) return new Date(start);
  }
  return null;
}

export function nextStart(schedule: Schedule, now: Date): Date | null {
  const first = parseLocal(schedule.startLocal);
  const step = schedule.repeat === "daily" ? DAY : 7 * DAY;
  let index = schedule.repeat === "none" ? 0 : Math.max(0, Math.floor((wallClock(schedule.timeZone, now) - first) / step) - 1);
  for (;;) {
    const start = toUtc(schedule.timeZone, first + index * step);
    if (start > now.getTime()) return new Date(start);
    if (schedule.repeat === "none") return null;
    index += 1;
  }
}

export interface QuietHours {
  start: string;
  end: string;
  timeZone: string;
}

export function isQuiet(quiet: QuietHours | null | undefined, now: Date): boolean {
  if (!quiet) return false;
  const time = new Date(wallClock(quiet.timeZone, now)).toISOString().slice(11, 16);
  return quiet.start <= quiet.end
    ? time >= quiet.start && time < quiet.end
    : time >= quiet.start || time < quiet.end;
}
