function forwardedOrigin(request: Request): string | null {
  const host = request.headers.get("x-forwarded-host");
  if (!host) return null;
  const protocol =
    request.headers.get("x-forwarded-proto") ??
    request.headers.get("origin")?.split("://")[0] ??
    new URL(request.url).protocol.replace(":", "");
  return `${protocol}://${host}`;
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

export function isAllowedMutationOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;

  const requestOrigin = new URL(request.url).origin;
  if (origin === requestOrigin || origin === forwardedOrigin(request)) return true;

  // Sandboxed frames and privacy redirects send the literal string "null".
  if (!URL.canParse(origin)) return false;
  const originUrl = new URL(origin);
  const requestUrl = new URL(request.url);
  return isLoopback(originUrl.hostname) && isLoopback(requestUrl.hostname);
}

