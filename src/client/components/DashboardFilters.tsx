import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Pause, Play } from "lucide-react";
import { useEffect, useRef } from "react";
import { api, type SiteSummary } from "../lib/api";
import { useSession } from "../lib/session";
import { allLabels, SORTS, STATUS_FILTERS, type SiteFilter } from "../lib/site-filter";

interface DashboardFiltersProps {
  sites: SiteSummary[];
  shown: SiteSummary[];
  filter: SiteFilter;
  onChange(filter: SiteFilter): void;
}

const count = (sites: number) => `${sites} ${sites === 1 ? "site" : "sites"}`;

export function DashboardFilters({ sites, shown, filter, onChange }: DashboardFiltersProps) {
  const { canEdit } = useSession();
  const queryClient = useQueryClient();
  const search = useRef<HTMLInputElement>(null);
  const bulk = useMutation({
    mutationFn: (input: { ids: number[]; enabled: boolean }) =>
      api<{ changed: unknown[] }>("/api/sites/enabled", { method: "PATCH", body: JSON.stringify(input) }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["dashboard"] }),
  });

  // The address owns the search text, but typing must not wait for the router.
  useEffect(() => {
    if (search.current && search.current !== document.activeElement) search.current.value = filter.search;
  }, [filter.search]);

  const labels = allLabels(sites);
  // A bookmark may name a label that is no longer used; showing it explains the empty list.
  const selected = labels.find((label) => label.toLowerCase() === filter.label.toLowerCase()) ?? filter.label;
  const options = selected && !labels.includes(selected) ? [...labels, selected] : labels;
  const running = shown.filter((site) => site.enabled);
  const paused = shown.filter((site) => !site.enabled);

  function setEnabled(targets: SiteSummary[], enabled: boolean) {
    const effect = enabled ? "They are checked again within a minute." : "They are not checked and send no alerts until you resume them.";
    if (!window.confirm(`${enabled ? "Resume" : "Pause"} ${count(targets.length)}?\n\n${targets.map((site) => site.name).join(", ")}\n\n${effect}`)) return;
    bulk.mutate({ ids: targets.map((site) => site.id), enabled });
  }

  return (
    <div className="site-filters">
      <div className="filter-fields" role="search" aria-label="Find sites">
        <label>Search<input ref={search} type="search" defaultValue={filter.search} placeholder="Name or address" onChange={(event) => onChange({ ...filter, search: event.target.value })} /></label>
        <label>Label<select value={selected} onChange={(event) => onChange({ ...filter, label: event.target.value })}>
          <option value="">Any label</option>
          {options.map((label) => <option key={label} value={label}>{label}</option>)}
        </select></label>
        <label>Status<select value={filter.status} onChange={(event) => onChange({ ...filter, status: event.target.value as SiteFilter["status"] })}>
          {Object.entries(STATUS_FILTERS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <label>Sort by<select value={filter.sort} onChange={(event) => onChange({ ...filter, sort: event.target.value as SiteFilter["sort"] })}>
          {Object.entries(SORTS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
      </div>
      <div className="filter-actions">
        <span role="status">{shown.length === sites.length ? `Showing all ${count(sites.length)}` : `Showing ${shown.length} of ${count(sites.length)}`}</span>
        {canEdit && running.length > 0 && <button className="button button-secondary" disabled={bulk.isPending} onClick={() => setEnabled(running, false)}><Pause size={14} /> Pause {count(running.length)}</button>}
        {canEdit && paused.length > 0 && <button className="button button-secondary" disabled={bulk.isPending} onClick={() => setEnabled(paused, true)}><Play size={14} /> Resume {count(paused.length)}</button>}
      </div>
      {bulk.error && <p className="form-error" role="alert">{bulk.error.message}</p>}
      {bulk.isSuccess && <p className="test-result" role="status">{bulk.variables.enabled ? "Resumed" : "Paused"} {count(bulk.data.changed.length)}.</p>}
    </div>
  );
}
