/** Places where Cloudflare actually runs Durable Objects; other hints are placed in one of these. */
export const REGIONS = {
  wnam: "Western North America",
  enam: "Eastern North America",
  weur: "Western Europe",
  eeur: "Eastern Europe",
  apac: "Asia-Pacific",
  oc: "Oceania",
} as const;

export type Region = keyof typeof REGIONS;
export const REGION_CODES = Object.keys(REGIONS) as [Region, ...Region[]];
export const MAX_REGIONS_PER_SITE = 3;

export function parseRegions(json: string | null | undefined): Region[] {
  try {
    const value: unknown = JSON.parse(json ?? "[]");
    return Array.isArray(value) ? value.filter((entry): entry is Region => typeof entry === "string" && Object.hasOwn(REGIONS, entry)) : [];
  } catch {
    return [];
  }
}
