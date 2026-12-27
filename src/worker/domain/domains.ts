export const DNS_TYPES = { NS: 2, CNAME: 5, MX: 15, A: 1, AAAA: 28 } as const;
export type DnsType = keyof typeof DNS_TYPES;
export type DnsRecords = Partial<Record<DnsType, string[]>>;

const THRESHOLDS = [0, 1, 7, 14, 30];
const DAY = 24 * 60 * 60_000;

/** The warning level a domain has reached, or null while expiry is more than 30 days away. */
export function expiryThreshold(expiresAt: string, now: Date): number | null {
  const days = (Date.parse(expiresAt) - now.getTime()) / DAY;
  return THRESHOLDS.find((threshold) => days <= threshold) ?? null;
}

export function expiryMessage(zone: string, expiresAt: string, now: Date): string {
  const day = expiresAt.slice(0, 10);
  const remaining = Math.ceil((Date.parse(expiresAt) - now.getTime()) / DAY);
  return remaining <= 0
    ? `The registration of ${zone} expired on ${day}. Renew it now to keep the domain.`
    : `The registration of ${zone} expires on ${day}, in ${remaining} day${remaining === 1 ? "" : "s"}.`;
}

export function normalizeRecord(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, "");
}

export interface DnsComparison {
  records: DnsRecords;
  pending: DnsRecords;
  changes: string[];
}

/** A difference counts once it is seen twice, because a single odd answer is usually a passing glitch. */
export function compareRecords(known: DnsRecords, pending: DnsRecords, seen: DnsRecords): DnsComparison {
  const result: DnsComparison = { records: { ...known }, pending: {}, changes: [] };
  for (const type of Object.keys(DNS_TYPES) as DnsType[]) {
    const current = seen[type];
    if (!current) continue;
    const before = known[type];
    const same = (left: string[] | undefined) => left !== undefined && left.join("\n") === current.join("\n");
    if (before === undefined) result.records[type] = current;
    else if (same(before)) continue;
    else if (same(pending[type])) {
      result.records[type] = current;
      result.changes.push(`${type}: ${before.join(", ") || "none"} → ${current.join(", ") || "none"}`);
    } else result.pending[type] = current;
  }
  return result;
}
