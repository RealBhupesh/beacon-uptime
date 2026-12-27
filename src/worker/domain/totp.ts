/** Codes from authenticator apps: RFC 6238 with the settings every app supports (SHA-1, 6 digits, 30 s). */
const STEP_SECONDS = 30;
const DIGITS = 6;
/** One step either way covers a phone clock that is slightly off. */
const DRIFT_STEPS = 1;
const RECOVERY_CODES = 10;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function toBase32(bytes: Uint8Array): string {
  const bits = Array.from(bytes, (byte) => byte.toString(2).padStart(8, "0")).join("");
  return (bits.match(/.{1,5}/g) ?? []).map((group) => ALPHABET[parseInt(group.padEnd(5, "0"), 2)]).join("");
}

export function fromBase32(text: string): Uint8Array {
  const bits = Array.from(text, (character) => ALPHABET.indexOf(character).toString(2).padStart(5, "0")).join("");
  return Uint8Array.from(bits.match(/.{8}/g) ?? [], (byte) => parseInt(byte, 2));
}

/** 160 bits, the length RFC 4226 recommends. */
export const createTotpSecret = () => toBase32(crypto.getRandomValues(new Uint8Array(20)));

export const stepAt = (date: Date) => Math.floor(date.getTime() / 1000 / STEP_SECONDS);

export async function totpCode(secret: string, step: number, digits = DIGITS): Promise<string> {
  const counter = new DataView(new ArrayBuffer(8));
  counter.setBigUint64(0, BigInt(step));
  const key = await crypto.subtle.importKey("raw", fromBase32(secret) as BufferSource, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const digest = new DataView(await crypto.subtle.sign("HMAC", key, counter));
  const offset = digest.getUint8(19) & 0xf;
  return String((digest.getUint32(offset) & 0x7fffffff) % 10 ** digits).padStart(digits, "0");
}

/** The time step a code belongs to, or null. Steps up to lastStep were used before and no longer count. */
export async function matchTotp(secret: string, code: string, lastStep: number, now = new Date()): Promise<number | null> {
  const current = stepAt(now);
  let match: number | null = null;
  for (let step = current - DRIFT_STEPS; step <= current + DRIFT_STEPS; step += 1) {
    if ((await totpCode(secret, step)) === code && step > lastStep && match === null) match = step;
  }
  return match;
}

/** What the QR code contains. The host tells several Beacon installations apart in the app. */
export function totpUri(secret: string, username: string, host: string): string {
  return `otpauth://totp/Beacon:${encodeURIComponent(`${username}@${host}`)}?secret=${secret}&issuer=Beacon`;
}

/** 80 random bits each, so they need neither a slow hash nor a limit on attempts. */
export function createRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODES }, () =>
    toBase32(crypto.getRandomValues(new Uint8Array(10))).toLowerCase().match(/.{4}/g)!.join("-"),
  );
}

export type SignInCode = { kind: "totp" | "recovery"; value: string };

/** Tells the two kinds apart and forgives spaces, dashes and capitals. null means it cannot be either. */
export function parseSignInCode(input: unknown): SignInCode | null {
  if (typeof input !== "string" || input.length > 100) return null;
  const value = input.replace(/[\s-]/g, "").toUpperCase();
  if (/^\d{6}$/.test(value)) return { kind: "totp", value };
  return /^[A-Z2-7]{16}$/.test(value) ? { kind: "recovery", value } : null;
}

/** Bound to the account, so equal hashes in two rows would say nothing. */
export async function hashRecoveryCode(account: string, code: string): Promise<string> {
  const value = parseSignInCode(code)?.value ?? "";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${account}:${value}`));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
