import { format, formatDistanceToNow } from "date-fns";
import type { SiteDetailData } from "../lib/api";

export function DomainPanel({ site, domain }: { site: SiteDetailData["site"]; domain: SiteDetailData["domain"] }) {
  const records = domain ? Object.entries(JSON.parse(domain.recordsJson) as Record<string, string[]>).filter(([, values]) => values.length > 0) : [];
  return (
    <section className="history-panel domain-panel">
      <div className="panel-heading"><div><p className="eyebrow">Domain</p><h2>{domain?.zone ?? new URL(site.primaryUrl).hostname}</h2></div>{domain?.dnsCheckedAt && <span>Checked {formatDistanceToNow(new Date(domain.dnsCheckedAt), { addSuffix: true })}</span>}</div>
      {site.domainMonitoring === false ? <p>Domain monitoring is off for this site.</p> : !domain ? <p>The first lookup happens within a few minutes.</p> : (
        <dl>
          <div><dt>Registration</dt><dd>{domain.expiresAt ? `Expires ${format(new Date(domain.expiresAt), "PPP")} (${formatDistanceToNow(new Date(domain.expiresAt), { addSuffix: true })})` : domain.expiryError ?? "Not known yet"}</dd></div>
          {records.map(([type, values]) => <div key={type}><dt>{type}</dt><dd>{values.join(", ")}</dd></div>)}
          {domain.dnsError && <div><dt>DNS</dt><dd>{domain.dnsError}</dd></div>}
        </dl>
      )}
    </section>
  );
}
