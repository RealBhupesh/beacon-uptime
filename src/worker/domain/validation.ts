import { z } from "zod";
import { checkIntervalSchema, labelsSchema } from "./organize";
import { MAX_REGIONS_PER_SITE, REGION_CODES, type Region } from "./regions";
import { normalizePublicUrl } from "./targets";

export const siteInputSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(80),
  primaryUrl: z.string().min(1, "URL is required"),
  certificateWarningDays: z.number().int().min(1).max(90).default(14),
  sandboxHosts: z
    .array(z.string().trim().regex(/^[a-z0-9.-]+$/i, "Sandbox hosts must be bare hostnames").max(253))
    .max(20)
    .default([]),
  discoveryEnabled: z.boolean().default(true),
  // Left out means unchanged when editing, and the database default for a new site.
  slowFactor: z
    .number()
    .int()
    .max(20, "Choose a factor up to 20")
    .refine((value) => value === 0 || value >= 2, "Slowdown alerts need a factor of at least 2")
    .optional(),
  domainMonitoring: z.boolean().optional(),
  dnsAddresses: z.boolean().optional(),
  regions: z
    .array(z.enum(REGION_CODES, "Unknown region"))
    .max(MAX_REGIONS_PER_SITE, `Choose at most ${MAX_REGIONS_PER_SITE} regions`)
    .transform((regions) => [...new Set(regions)])
    .optional(),
  labels: labelsSchema.optional(),
  checkIntervalMinutes: checkIntervalSchema.optional(),
  uptimeTarget: z
    .number("Enter an uptime target")
    .min(50, "Choose an uptime target between 50 and 100")
    .max(100, "Choose an uptime target between 50 and 100")
    .refine((value) => Math.abs(value * 1000 - Math.round(value * 1000)) < 1e-6, "Uptime targets can have at most three decimals")
    .optional(),
});

export type SiteInput = z.input<typeof siteInputSchema>;
export interface ValidatedSiteInput {
  name: string;
  primaryUrl: string;
  certificateWarningDays: number;
  sandboxHosts: string[];
  discoveryEnabled: boolean;
  slowFactor?: number;
  domainMonitoring?: boolean;
  dnsAddresses?: boolean;
  regions?: Region[];
  labels?: string[];
  checkIntervalMinutes?: number;
  uptimeTarget?: number;
}

export function validateSiteInput(input: SiteInput): ValidatedSiteInput {
  const parsed = siteInputSchema.parse(input);
  const primaryUrl = normalizePublicUrl(parsed.primaryUrl);
  const primaryHost = new URL(primaryUrl).hostname;
  const sandboxHosts = [...new Set(parsed.sandboxHosts.map((host) => host.toLowerCase()))];
  if (sandboxHosts.some((host) => host === primaryHost && !/sandbox|test|staging|dev/i.test(host))) {
    throw new Error("Production primary hosts cannot be added as sandbox hosts");
  }
  return { ...parsed, primaryUrl, sandboxHosts };
}

export function validationFields(error: unknown): Record<string, string[]> {
  if (!(error instanceof z.ZodError)) return { form: [error instanceof Error ? error.message : "Invalid input"] };
  const flattened = z.flattenError(error);
  return Object.fromEntries(
    Object.entries(flattened.fieldErrors).map(([key, messages]) => [
      key,
      Array.isArray(messages) ? messages.map(String) : [],
    ]),
  );
}
