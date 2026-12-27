import type { D1Repository } from "../db/repository";
import { TwoFactorStore, type Account } from "../db/two-factor-store";
import { encryptionConfigured } from "../domain/config";
import { decryptSecretJson, encryptSecretJson, importEncryptionKey, type SecretEnvelope } from "../domain/crypto";
import { hashRecoveryCode, matchTotp, parseSignInCode } from "../domain/totp";
import type { Env } from "../types";

/** Per account, not per address: ten guesses a day at three valid codes in a million. */
const CODE_LIMIT = { limit: 10, windowMs: 24 * 60 * 60_000 };

export interface CodeFailure {
  error: string;
  status: 400 | 429 | 503;
  retryAfter?: number;
}

export async function sealTotpSecret(env: Env, secret: string): Promise<string> {
  return JSON.stringify(await encryptSecretJson({ secret }, await importEncryptionKey(env.ENCRYPTION_KEY!)));
}

/** null means ENCRYPTION_KEY is missing or is not the one the secret was saved with. */
export async function openTotpSecret(env: Env, secretJson: string): Promise<string | null> {
  if (!encryptionConfigured(env)) return null;
  try {
    const envelope = JSON.parse(secretJson) as SecretEnvelope;
    return (await decryptSecretJson<{ secret: string }>(envelope, await importEncryptionKey(env.ENCRYPTION_KEY!))).secret;
  } catch {
    return null;
  }
}

const wrong: CodeFailure = { error: "That code is wrong or was already used. Wait for the next one and try again", status: 400 };

/** Uses up a code of an account that has two-factor sign-in on. Returns why it was refused, or how it was accepted. */
export async function spendSignInCode(
  env: Env,
  repository: D1Repository,
  account: Account,
  input: unknown,
): Promise<{ accepted: "totp" | "recovery" } | { failure: CodeFailure }> {
  const store = new TwoFactorStore(env.DB);
  const code = parseSignInCode(input);
  if (!code) return { failure: { error: "Enter the 6 digits from your authenticator app, or a recovery code", status: 400 } };
  if (code.kind === "recovery") {
    // Not limited per account: nobody can guess 80 bits, and it must work while someone else uses up the attempts.
    const used = await store.useRecoveryCode(account, await hashRecoveryCode(account, code.value));
    return used ? { accepted: "recovery" } : { failure: { error: "That recovery code is wrong or was already used", status: 400 } };
  }

  const factor = await store.get(account);
  if (!factor?.enabledAt) return { failure: wrong };
  const secret = await openTotpSecret(env, factor.secretJson);
  if (secret === null) {
    console.error("A two-factor secret cannot be decrypted. Check ENCRYPTION_KEY", { account });
    const error =
      "Beacon cannot check authenticator codes because ENCRYPTION_KEY is missing or was changed. Use a recovery code, or see \"Locked out\" in the README";
    return { failure: { error, status: 503 } };
  }
  const attempts = `code:${account}`;
  const retryAfter = await repository.consumeLoginAttempt(attempts, CODE_LIMIT);
  if (retryAfter > 0) {
    const error = `Too many wrong codes. Use a recovery code, or try again in ${Math.ceil(retryAfter / 3600)} hour(s)`;
    return { failure: { error, status: 429, retryAfter } };
  }
  const step = await matchTotp(secret, code.value, factor.lastStep);
  if (step === null || !(await store.useStep(account, factor.secretJson, step))) return { failure: wrong };
  await store.refundAttempt(attempts);
  return { accepted: "totp" };
}
