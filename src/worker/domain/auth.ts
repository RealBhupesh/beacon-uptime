const encoder = new TextEncoder();
// The deployed Workers runtime rejects PBKDF2 above 100,000 iterations (local workerd does not).
export const PBKDF2_ITERATIONS = 100_000;

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function derivePassword(password: string, salt: Uint8Array): Promise<Uint8Array> {
  const material = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: salt as BufferSource,
      iterations: PBKDF2_ITERATIONS,
    },
    material,
    256,
  );
  return new Uint8Array(bits);
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left[index] ^ right[index];
  return difference === 0;
}

export async function createPasswordHash(password: string, salt = crypto.getRandomValues(new Uint8Array(16))): Promise<string> {
  const hash = await derivePassword(password, salt);
  // ":" rather than the customary "$", which .env files and shells expand as a variable.
  return `pbkdf2-sha256:${PBKDF2_ITERATIONS}:${toBase64Url(salt)}:${toBase64Url(hash)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algorithm, iterations, encodedSalt, encodedHash] = stored.split(/[:$]/);
  if (algorithm !== "pbkdf2-sha256" || Number(iterations) !== PBKDF2_ITERATIONS || !encodedSalt || !encodedHash) {
    return false;
  }

  const actual = await derivePassword(password, fromBase64Url(encodedSalt));
  return constantTimeEqual(actual, fromBase64Url(encodedHash));
}

async function sign(payload: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload))));
}

export interface SessionClaims {
  exp: number;
  /** Absent for the owner, who signs in with the configured admin password. */
  uid?: number;
  /** Matches the account's session version; raising that signs it out everywhere. Older owner sessions have none. */
  ver?: number;
}

export async function createSessionToken(
  secret: string,
  now = new Date(),
  ttlSeconds = 60 * 60 * 24 * 7,
  user: { uid?: number; ver?: number } = {},
): Promise<string> {
  const claims: SessionClaims = { exp: Math.floor(now.getTime() / 1000) + ttlSeconds, ...user };
  const payload = toBase64Url(encoder.encode(JSON.stringify(claims)));
  return `${payload}.${await sign(payload, secret)}`;
}

export async function readSessionToken(token: string, secret: string, now = new Date()): Promise<SessionClaims | null> {
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const expected = await sign(payload, secret);
  if (!constantTimeEqual(encoder.encode(signature), encoder.encode(expected))) return null;

  try {
    const decoded = JSON.parse(new TextDecoder().decode(fromBase64Url(payload))) as SessionClaims;
    return Number.isFinite(decoded.exp) && decoded.exp > Math.floor(now.getTime() / 1000) ? decoded : null;
  } catch {
    return null;
  }
}

export async function verifySessionToken(token: string, secret: string, now = new Date()): Promise<boolean> {
  return (await readSessionToken(token, secret, now)) !== null;
}
