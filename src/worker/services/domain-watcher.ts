import type { DomainRow, DomainState } from "../db/insight-store";
import type { AlertEvent } from "../domain/alert-channels";
import {
  compareRecords,
  DNS_TYPES,
  expiryMessage,
  expiryThreshold,
  normalizeRecord,
  type DnsRecords,
  type DnsType,
} from "../domain/domains";
import { readLimitedBody } from "../domain/http";

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;
interface DnsAnswer {
  Status: number;
  Answer?: Array<{ name: string; type: number; data: string }>;
  Authority?: Array<{ name: string; type: number; data: string }>;
}

const RDAP_BOOTSTRAP = "https://data.iana.org/rdap/dns.json";
const RESOLVER = "https://cloudflare-dns.com/dns-query";
const TIMEOUT_MS = 8_000;
const SOA = 6;
const DAY = 24 * 60 * 60_000;

const describe = (error: unknown) => (error instanceof Error ? error.message : "Lookup failed").slice(0, 300);

/** Looks up when a domain lapses and what its DNS records are, and reports what changed. */
export class DomainWatcher {
  private bootstrap?: Promise<Array<[string[], string[]]>>;

  constructor(private readonly fetcher: Fetcher = (input, init) => fetch(input, init)) {}

  async inspect(row: DomainRow, now: Date): Promise<{ state: DomainState; alerts: AlertEvent[] }> {
    const host = new URL(row.siteUrl).hostname;
    const fresh = row.host !== host;
    const state: DomainState = {
      siteId: row.siteId,
      host,
      zone: fresh ? null : row.zone,
      expiresAt: fresh ? null : row.expiresAt,
      expiryCheckedAt: fresh ? null : row.expiryCheckedAt,
      expiryError: fresh ? null : row.expiryError,
      alertedThreshold: fresh ? null : row.alertedThreshold,
      recordsJson: fresh ? "{}" : (row.recordsJson ?? "{}"),
      pendingJson: fresh ? "{}" : (row.pendingJson ?? "{}"),
      dnsCheckedAt: now.toISOString(),
      dnsError: null,
    };
    if (/^[\d.]+$/.test(host) || host.includes(":")) {
      const reason = "The site uses an IP address, not a domain";
      return { state: { ...state, expiryCheckedAt: now.toISOString(), expiryError: reason, dnsError: reason }, alerts: [] };
    }
    const event = (kind: "domain" | "dns", message: string): AlertEvent => ({
      kind, name: row.siteName, url: row.siteUrl, message, occurredAt: now.toISOString(),
    });
    const alerts: AlertEvent[] = [];

    try {
      const zone = await this.findZone(host);
      const seen = await this.records(host, zone, Boolean(row.dnsAddresses));
      const comparison = compareRecords(
        JSON.parse(state.recordsJson!) as DnsRecords,
        JSON.parse(state.pendingJson!) as DnsRecords,
        seen,
      );
      state.recordsJson = JSON.stringify(comparison.records);
      state.pendingJson = JSON.stringify(comparison.pending);
      if (comparison.changes.length > 0) {
        alerts.push(event("dns", `DNS records changed.\n${comparison.changes.join("\n")}\nIf nobody on your team did this, check your DNS provider.`));
      }
      state.zone ??= zone;
    } catch (error) {
      state.dnsError = describe(error);
    }

    if (!state.expiryCheckedAt || now.getTime() - Date.parse(state.expiryCheckedAt) >= DAY) {
      state.expiryCheckedAt = now.toISOString();
      try {
        const registration = await this.registration(state.zone ?? host);
        state.zone = registration.domain;
        state.expiresAt = registration.expiresAt;
        state.expiryError = null;
      } catch (error) {
        // The last known date still counts, so a registry outage cannot hide an approaching expiry.
        state.expiryError = describe(error);
      }
    }
    if (state.expiresAt) {
      const threshold = expiryThreshold(state.expiresAt, now);
      if (threshold !== null && (state.alertedThreshold === null || threshold < state.alertedThreshold)) {
        alerts.push(event("domain", expiryMessage(state.zone ?? host, state.expiresAt, now)));
      }
      state.alertedThreshold = threshold;
    }
    return { state, alerts };
  }

  private async getJson<T>(url: string, accept: string): Promise<{ status: number; body: T | null }> {
    const response = await this.fetcher(url, {
      headers: { accept, "user-agent": "Beacon-Uptime/2.0" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await readLimitedBody(response);
    if (!response.ok) return { status: response.status, body: null };
    return { status: response.status, body: JSON.parse(text) as T };
  }

  private async query(name: string, type: number): Promise<DnsAnswer> {
    const { status, body } = await this.getJson<DnsAnswer>(
      `${RESOLVER}?name=${encodeURIComponent(name)}&type=${type}`,
      "application/dns-json",
    );
    if (!body) throw new Error(`The DNS resolver answered with HTTP ${status}`);
    // 3 is "does not exist", a real answer. Everything else is a failure of the lookup itself.
    if (body.Status !== 0 && body.Status !== 3) throw new Error(`The domain's DNS servers did not answer (code ${body.Status})`);
    return body;
  }

  /** The start-of-authority record names the zone, wherever in it the host sits. */
  private async findZone(host: string): Promise<string> {
    const answer = await this.query(host, SOA);
    const soa = [...(answer.Answer ?? []), ...(answer.Authority ?? [])]
      .filter((record) => record.type === SOA)
      .map((record) => normalizeRecord(record.name))
      .find((name) => host === name || host.endsWith(`.${name}`));
    // An alias pointing elsewhere answers with the other side's zone.
    return soa && soa.includes(".") ? soa : host.split(".").slice(-2).join(".");
  }

  private async records(host: string, zone: string, addresses: boolean): Promise<DnsRecords> {
    const wanted: Array<[DnsType, string]> = [["NS", zone], ["MX", zone]];
    if (host !== zone) wanted.push(["CNAME", host]);
    if (addresses) wanted.push(["A", host], ["AAAA", host]);
    const answers = await Promise.all(
      wanted.map(async ([type, name]) => {
        const answer = await this.query(name, DNS_TYPES[type]);
        const values = (answer.Answer ?? []).filter((record) => record.type === DNS_TYPES[type]).map((record) => normalizeRecord(record.data));
        return [type, [...new Set(values)].sort()] as const;
      }),
    );
    return Object.fromEntries(answers);
  }

  /** Asks the registry itself (RDAP), starting at the zone and moving up to the registered domain. */
  private async registration(zone: string): Promise<{ domain: string; expiresAt: string }> {
    const labels = zone.split(".");
    const tld = labels.at(-1)!;
    this.bootstrap ??= this.getJson<{ services: Array<[string[], string[]]> }>(RDAP_BOOTSTRAP, "application/json").then(({ status, body }) => {
      if (!body) throw new Error(`The registry list answered with HTTP ${status}`);
      return body.services;
    });
    const server = (await this.bootstrap).find(([tlds]) => tlds.includes(tld))?.[1].find((url) => url.startsWith("https://"));
    if (!server) throw new Error(`The .${tld} registry does not publish expiry dates`);
    for (let index = 0; index <= labels.length - 2; index += 1) {
      const domain = labels.slice(index).join(".");
      const { status, body } = await this.getJson<{ events?: Array<{ eventAction?: string; eventDate?: string }> }>(
        `${server.replace(/\/?$/, "/")}domain/${domain}`,
        "application/rdap+json",
      );
      if (status === 400 || status === 404) continue;
      if (!body) throw new Error(`The .${tld} registry answered with HTTP ${status}`);
      const date = Date.parse(body.events?.find((entry) => entry.eventAction === "expiration")?.eventDate ?? "");
      if (Number.isNaN(date)) throw new Error(`The .${tld} registry does not publish expiry dates`);
      return { domain, expiresAt: new Date(date).toISOString() };
    }
    throw new Error(`The .${tld} registry does not know this domain`);
  }
}
