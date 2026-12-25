import { z } from "zod";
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
});

export type SiteInput = z.input<typeof siteInputSchema>;
export interface ValidatedSiteInput {
  name: string;
  primaryUrl: string;
  certificateWarningDays: number;
  sandboxHosts: string[];
  discoveryEnabled: boolean;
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
