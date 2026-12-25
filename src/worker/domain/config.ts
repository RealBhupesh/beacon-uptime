import type { Env } from "../types";

const PLACEHOLDER = /^(?:replace-with|generate-with)/i;

function unusable(value: string | undefined, minimumLength: number): boolean {
  return !value || value.length < minimumLength || PLACEHOLDER.test(value);
}

/** Names (never values) of secrets that would make authentication unsafe or impossible. */
export function authConfigProblems(env: Env): string[] {
  const problems: string[] = [];
  if (unusable(env.SESSION_SECRET, 32)) problems.push("SESSION_SECRET must be at least 32 random characters");
  if (!/^pbkdf2-sha256[:$]100000[:$][\w-]+[:$][\w-]+$/.test(env.ADMIN_PASSWORD_HASH ?? "")) {
    problems.push("ADMIN_PASSWORD_HASH must be generated with `npm run password:hash`");
  }
  return problems;
}

export function emailConfigured(env: Env): boolean {
  return Boolean(env.RESEND_API_KEY && env.ALERT_EMAIL && env.ALERT_FROM);
}

export function encryptionConfigured(env: Env): boolean {
  return !unusable(env.ENCRYPTION_KEY, 32);
}

/** Sessions are bound to the password hash, so rotating the password signs every device out. */
export function sessionSigningKey(env: Env): string {
  return `${env.SESSION_SECRET}.${env.ADMIN_PASSWORD_HASH}`;
}
