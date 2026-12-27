import { z } from "zod";
import { CHECK_INTERVALS, MAX_LABEL_LENGTH, MAX_LABELS } from "./site-options";

export const labelsSchema = z
  .array(
    z
      .string()
      .transform((label) => label.trim().replace(/\s+/g, " "))
      .pipe(
        z
          .string()
          .min(1, "Labels cannot be empty")
          .max(MAX_LABEL_LENGTH, `Keep each label to ${MAX_LABEL_LENGTH} characters`)
          .refine((label) => !label.includes(","), "Labels cannot contain commas"),
      ),
  )
  .transform((labels) => labels.filter((label, index) => labels.findIndex((other) => other.toLowerCase() === label.toLowerCase()) === index))
  .refine((labels) => labels.length <= MAX_LABELS, `Use at most ${MAX_LABELS} labels per site`);

export const checkIntervalSchema = z
  .number()
  .refine((minutes) => (CHECK_INTERVALS as readonly number[]).includes(minutes), `Check every ${CHECK_INTERVALS.slice(0, -1).join(", ")} or ${CHECK_INTERVALS.at(-1)} minutes`);

export const bulkEnabledSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1, "Choose at least one site").max(200),
  enabled: z.boolean("enabled must be true or false"),
});
