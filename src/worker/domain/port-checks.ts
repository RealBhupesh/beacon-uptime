import { z } from "zod";
import type { ApiAssertion } from "./api-checks";
import { InputError, parseInput } from "./settings";
import { normalizePublicUrl } from "./targets";

/** Marks a row of http_checks that opens a connection instead of sending a request. */
export const PORT_METHOD = "TCP";

const portCheckSchema = z.object({
  name: z.string().trim().min(1, "Check name is required").max(80, "Check name must be at most 80 characters"),
  host: z.string().trim().min(1, "Host is required").max(255, "Host is too long"),
  port: z
    .number("Port must be a number from 1 to 65535")
    .int("Port must be a number from 1 to 65535")
    .min(1, "Port must be a number from 1 to 65535")
    .max(65_535, "Port must be a number from 1 to 65535")
    .refine((port) => port !== 25, "Cloudflare blocks port 25. Use the mail server's port 465 (with TLS) or 587 instead"),
  tls: z.boolean().default(false),
  expectText: z.string().max(200, "The greeting text must be at most 200 characters").nullish(),
});

export interface PortTarget {
  /** IPv6 addresses keep their brackets. */
  host: string;
  port: number;
  tls: boolean;
}

function publicHost(input: string): string {
  const address = input.replace(/^\[(.*)\]$/, "$1");
  const ipv6 = /^[0-9a-f:.]+$/i.test(address) && address.split(":").length > 2;
  if (!ipv6 && /[\s/\\@?#:%[\]]/.test(input)) {
    throw new InputError("Enter only a host name or IP address, without https://, a port or a path");
  }
  let url: string;
  try {
    // The URL parser resolves shorthand such as 127.1 or 0x7f000001, which would hide a private address.
    url = normalizePublicUrl(`http://${ipv6 ? `[${address}]` : input}/`);
  } catch (error) {
    const invalid = error instanceof Error && error.message.includes("valid URL");
    throw new InputError(invalid ? "Enter a valid host name or IP address" : "The host must be publicly reachable. Private and local addresses are refused");
  }
  return new URL(url).hostname;
}

/** The columns a port check is stored in. It shares the table of the HTTP checks, and so their whole pipeline. */
export function validatePortCheckInput(raw: unknown): { name: string; url: string; method: typeof PORT_METHOD; assertionsJson: string } {
  const input = parseInput(portCheckSchema, raw);
  const assertions: ApiAssertion[] = input.expectText?.trim() ? [{ type: "text", value: input.expectText, critical: true }] : [];
  return {
    name: input.name,
    url: `${input.tls ? "tls" : "tcp"}://${publicHost(input.host)}:${input.port}`,
    method: PORT_METHOD,
    assertionsJson: JSON.stringify(assertions),
  };
}

export function parsePortUrl(url: string): PortTarget {
  const match = /^(tcp|tls):\/\/(.+):(\d+)$/.exec(url);
  if (!match) throw new InputError("Port checks need an address such as tcp://host:5432");
  return { tls: match[1] === "tls", host: match[2], port: Number(match[3]) };
}

export function expectedGreeting(assertions: ApiAssertion[]): string | null {
  return assertions.find((assertion) => assertion.type === "text")?.value ?? null;
}

/** Runs an exported check through the same validation as the form. */
export function validateStoredPortCheck(entry: { name?: unknown; url?: unknown; assertions?: unknown }) {
  return validatePortCheckInput({
    ...parsePortUrl(String(entry.url)),
    name: entry.name,
    expectText: Array.isArray(entry.assertions) ? expectedGreeting(entry.assertions as ApiAssertion[]) : null,
  });
}
