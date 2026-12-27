import { z } from "zod";
import { latestStart, nextStart, timeZoneSchema, type Schedule } from "./schedule";

export const MAX_MAINTENANCE_WINDOWS = 50;

export interface MaintenanceWindow extends Schedule {
  id: number;
  name: string;
  allSites: boolean;
  siteIds: number[];
  durationMinutes: number;
  announce: boolean;
  enabled: boolean;
}

const LONGEST = { none: 30 * 24 * 60, daily: 23 * 60, weekly: 6 * 24 * 60 };

export const maintenanceSchema = z
  .object({
    name: z.string().trim().min(1, "Name is required").max(80, "Name must be at most 80 characters"),
    allSites: z.boolean().default(false),
    siteIds: z.array(z.number().int().positive()).max(100).default([]),
    startLocal: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, "Enter when the work starts")
      .refine((value) => !Number.isNaN(Date.parse(`${value}:00Z`)), "Enter when the work starts"),
    timeZone: timeZoneSchema,
    durationMinutes: z.number("Enter how long the work takes").int().min(1, "Enter how long the work takes"),
    repeat: z.enum(["none", "daily", "weekly"]).default("none"),
    announce: z.boolean().default(true),
  })
  .superRefine((value, context) => {
    if (!value.allSites && value.siteIds.length === 0) {
      context.addIssue({ code: "custom", message: "Choose at least one site" });
    }
    if (value.durationMinutes > LONGEST[value.repeat]) {
      context.addIssue({
        code: "custom",
        message: { none: "A window can last at most 30 days", daily: "A daily window can last at most 23 hours", weekly: "A weekly window can last at most 6 days" }[value.repeat],
      });
    }
  });

export type MaintenanceInput = z.output<typeof maintenanceSchema>;

export function activeUntil(window: MaintenanceWindow, now: Date): Date | null {
  if (!window.enabled) return null;
  const start = latestStart(window, now);
  if (!start) return null;
  const end = new Date(start.getTime() + window.durationMinutes * 60_000);
  return now < end ? end : null;
}

export function covers(window: MaintenanceWindow, siteId: number): boolean {
  return window.allSites || window.siteIds.includes(siteId);
}

/** The latest end of any window currently covering the site. */
export function maintenanceEnd(windows: MaintenanceWindow[], siteId: number, now: Date): Date | null {
  return windows
    .filter((window) => covers(window, siteId))
    .map((window) => activeUntil(window, now))
    .reduce<Date | null>((latest, end) => (end && (!latest || end > latest) ? end : latest), null);
}

export function describeWindow(window: MaintenanceWindow, now: Date) {
  const until = activeUntil(window, now);
  return {
    ...window,
    activeUntil: until?.toISOString() ?? null,
    nextStart: window.enabled ? (nextStart(window, now)?.toISOString() ?? null) : null,
  };
}
