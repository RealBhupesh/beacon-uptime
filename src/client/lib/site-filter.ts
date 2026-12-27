import type { SiteSummary } from "./api";

export const STATUS_FILTERS = { all: "Any status", problems: "Problems", healthy: "Healthy", paused: "Paused", maintenance: "Maintenance" };
export const SORTS = { problems: "Problems first", name: "Name", slowest: "Slowest first" };
type StatusFilter = keyof typeof STATUS_FILTERS;
type Sort = keyof typeof SORTS;

export interface SiteFilter {
  search: string;
  label: string;
  status: StatusFilter;
  sort: Sort;
}

export function readFilter(params: URLSearchParams): SiteFilter {
  const status = params.get("status") ?? "";
  const sort = params.get("sort") ?? "";
  return {
    search: params.get("q") ?? "",
    label: params.get("label") ?? "",
    status: Object.hasOwn(STATUS_FILTERS, status) ? (status as StatusFilter) : "all",
    sort: Object.hasOwn(SORTS, sort) ? (sort as Sort) : "problems",
  };
}

/** Defaults stay out of the address, so an unfiltered dashboard is just "/". */
export function writeFilter(filter: SiteFilter): URLSearchParams {
  const params = new URLSearchParams();
  if (filter.search) params.set("q", filter.search);
  if (filter.label) params.set("label", filter.label);
  if (filter.status !== "all") params.set("status", filter.status);
  if (filter.sort !== "problems") params.set("sort", filter.sort);
  return params;
}

export function siteLabels(json: string | undefined): string[] {
  try {
    return JSON.parse(json ?? "[]") as string[];
  } catch {
    return [];
  }
}

export const parseLabels = (text: string) => text.split(",").map((label) => label.trim()).filter(Boolean);

/** Every label in use once, whatever its capitalisation. */
export function allLabels(sites: SiteSummary[]): string[] {
  const labels = new Map(sites.flatMap((site) => siteLabels(site.labels_json)).map((label) => [label.toLowerCase(), label]));
  return [...labels.values()].sort((left, right) => left.localeCompare(right));
}

/** Matches what the status pill on the card says. */
function statusOf(site: SiteSummary): StatusFilter | "unknown" {
  if (!site.enabled) return "paused";
  if (site.maintenance_until) return "maintenance";
  if (site.current_status === "down" || site.current_status === "degraded" || site.slow_since) return "problems";
  return site.current_status === "healthy" ? "healthy" : "unknown";
}

function urgency(site: SiteSummary): number {
  const status = statusOf(site);
  if (status === "problems") return site.current_status === "down" ? 0 : 1;
  return { unknown: 2, maintenance: 3, healthy: 4, paused: 5, all: 4 }[status];
}

/** A paused site's last response time says nothing about now. */
const latency = (site: SiteSummary) => (site.enabled ? (site.average_latency_ms ?? -1) : -2);

export function filterSites(sites: SiteSummary[], filter: SiteFilter): SiteSummary[] {
  const words = filter.search.toLowerCase().split(/\s+/).filter(Boolean);
  const label = filter.label.toLowerCase();
  const byName = (left: SiteSummary, right: SiteSummary) => left.name.localeCompare(right.name);
  const order = {
    name: byName,
    problems: (left: SiteSummary, right: SiteSummary) => urgency(left) - urgency(right) || byName(left, right),
    slowest: (left: SiteSummary, right: SiteSummary) => latency(right) - latency(left) || byName(left, right),
  }[filter.sort];
  return sites
    .filter((site) => {
      const text = `${site.name} ${site.primary_url}`.toLowerCase();
      return (
        words.every((word) => text.includes(word)) &&
        (!label || siteLabels(site.labels_json).some((entry) => entry.toLowerCase() === label)) &&
        (filter.status === "all" || statusOf(site) === filter.status)
      );
    })
    .sort(order);
}

export const intervalLabel = (minutes = 1) => (minutes === 1 ? "every minute" : minutes === 60 ? "every hour" : `every ${minutes} minutes`);
