import type { AlertRules } from "./api";

export const EVERYTHING: AlertRules = { siteIds: null, jobs: true, summary: true, quiet: null };

/** One line saying what a destination receives. */
export function describeRules(rules: AlertRules = EVERYTHING): string {
  const sites = rules.siteIds === null ? "All sites" : `${rules.siteIds.length} chosen ${rules.siteIds.length === 1 ? "site" : "sites"}`;
  return [sites, rules.jobs ? "jobs" : null, rules.summary ? "weekly summary" : null, rules.quiet ? `quiet ${rules.quiet.start}–${rules.quiet.end}` : null]
    .filter(Boolean)
    .join(" · ");
}
