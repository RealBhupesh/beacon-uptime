const PRIVATE_HOST_SUFFIXES = [".localhost", ".local", ".internal"];

function normalizedHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "").replace(/\.$/, "");
}

function parseIpv4(hostname: string): number[] | null {
  const parts = hostname.split(".");
  if (parts.length !== 4) return null;
  const numbers = parts.map((part) => Number(part));
  if (numbers.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return numbers;
}

export function isPrivateHostname(hostname: string): boolean {
  const host = normalizedHostname(hostname);
  if (
    host === "localhost" ||
    PRIVATE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    return true;
  }

  const ipv4 = parseIpv4(host);
  if (ipv4) {
    const [a, b] = ipv4;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }

  if (host.includes(":")) {
    const mapped = host.match(/^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mapped) {
      const high = parseInt(mapped[1], 16);
      const low = parseInt(mapped[2], 16);
      return isPrivateHostname(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
    }
    return (
      host === "::" ||
      host === "::1" ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      /^fe[89ab]/.test(host) ||
      host.startsWith("ff") ||
      host.startsWith("2001:db8:")
    );
  }

  return false;
}

export function normalizePublicUrl(input: string, base?: string): string {
  let url: URL;
  try {
    url = base ? new URL(input, base) : new URL(input);
  } catch {
    throw new Error("Target must be a valid URL");
  }

  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Target URL must use HTTP or HTTPS");
  }
  if (isPrivateHostname(url.hostname)) {
    throw new Error("Target URL must resolve to a public host");
  }

  url.username = "";
  url.password = "";
  url.hash = "";
  url.hostname = normalizedHostname(url.hostname);
  if ((url.protocol === "https:" && url.port === "443") || (url.protocol === "http:" && url.port === "80")) {
    url.port = "";
  }
  return url.toString();
}

export function sameOrigin(left: string, right: string): boolean {
  return new URL(normalizePublicUrl(left)).origin === new URL(normalizePublicUrl(right)).origin;
}

export function assertAllowedRedirect(
  from: string,
  location: string,
  options: { sameOriginOnly?: boolean } = {},
): string {
  const target = normalizePublicUrl(location, from);
  if (options.sameOriginOnly && !sameOrigin(from, target)) {
    throw new Error("Redirect must remain on the same origin");
  }
  return target;
}

