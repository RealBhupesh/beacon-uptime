import { z } from "zod";
import { timeZoneSchema } from "./schedule";

const timeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Enter times as HH:MM");

export const alertRulesSchema = z.object({
  /** null means every site, including ones added later. */
  siteIds: z.array(z.number().int().positive()).max(100).nullable().default(null),
  jobs: z.boolean().default(true),
  summary: z.boolean().default(true),
  quiet: z
    .object({ start: timeOfDay, end: timeOfDay, timeZone: timeZoneSchema })
    .refine((quiet) => quiet.start !== quiet.end, "Quiet hours must start and end at different times")
    .nullable()
    .default(null),
});
export type AlertRules = z.output<typeof alertRulesSchema>;

export const alertSettingsSchema = z.object({
  reminderMinutes: z
    .number()
    .int()
    .max(7 * 24 * 60, "Reminders can be at most a week apart")
    .refine((minutes) => minutes === 0 || minutes >= 5, "Reminders must be at least 5 minutes apart")
    .default(0),
  summary: z
    .object({
      enabled: z.boolean(),
      weekday: z.number().int().min(0).max(6),
      hour: z.number().int().min(0).max(23),
      timeZone: timeZoneSchema,
    })
    .default({ enabled: false, weekday: 1, hour: 9, timeZone: "UTC" }),
});
export type AlertSettings = z.output<typeof alertSettingsSchema>;

export const statusPageSchema = z.object({
  enabled: z.boolean().default(false),
  title: z.string().trim().min(1, "Title is required").max(80, "Title must be at most 80 characters").default("Service status"),
  description: z.string().trim().max(300, "Description must be at most 300 characters").default(""),
});
export type StatusPageSettings = z.output<typeof statusPageSchema>;

/** The first problem as a sentence that can be shown to the user. */
export function parseInput<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new InputError(parsed.error.issues[0].message);
  return parsed.data;
}

export class InputError extends Error {}

export function parseRules(json: string | null | undefined): AlertRules {
  try {
    return alertRulesSchema.parse(JSON.parse(json ?? "{}"));
  } catch {
    // Unreadable rules must not silence anything.
    return alertRulesSchema.parse({});
  }
}
