import { Hono, type Context } from "hono";
import type { AppContext } from "../context";
import { AccessStore } from "../db/access-store";
import { accountOfPrincipal, TwoFactorStore, type Account } from "../db/two-factor-store";
import { verifyPassword } from "../domain/auth";
import { encryptionConfigured } from "../domain/config";
import { createRecoveryCodes, createTotpSecret, hashRecoveryCode, matchTotp, parseSignInCode, totpUri } from "../domain/totp";
import { openTotpSecret, sealTotpSecret, spendSignInCode, type CodeFailure } from "../services/second-factor";

type Ctx = Context<AppContext>;
interface SessionTools {
  startSession(context: Ctx, user: { uid?: number; ver?: number }): Promise<void>;
  tooManyAttempts(context: Ctx, client: string): Promise<Response | null>;
}

const ALREADY_ON = "Two-factor sign-in is already on";
const NEEDS_KEY = "Two-factor sign-in needs ENCRYPTION_KEY, because the secret is stored encrypted. Set it on the Worker to a random value of at least 32 characters";

export function codeFailure(context: Ctx, { error, status, retryAfter }: CodeFailure): Response {
  if (retryAfter) context.header("retry-after", String(retryAfter));
  return context.json({ error }, status);
}

/** A person's own second factor and sessions. Viewers manage theirs too; API keys have none. */
export function createTwoFactorRoutes({ startSession, tooManyAttempts }: SessionTools) {
  const routes = new Hono<AppContext>();
  const store = (context: Ctx) => new TwoFactorStore(context.env.DB);
  const account = (context: Ctx): Account => accountOfPrincipal(context.var.principal)!;

  /** A session left open on a shared computer must not be enough to change how someone signs in. */
  async function wrongPassword(context: Ctx, password: unknown): Promise<Response | null> {
    const { id } = context.var.principal;
    const attempts = `password:${id ?? "owner"}`;
    const blocked = await tooManyAttempts(context, attempts);
    if (blocked) return blocked;
    const stored = id === null ? context.env.ADMIN_PASSWORD_HASH : (await new AccessStore(context.env.DB).getUser(id))?.passwordHash;
    if (typeof password !== "string" || password.length > 1024 || !stored || !(await verifyPassword(password, stored))) {
      return context.json({ error: "The current password is wrong" }, 400);
    }
    await context.var.repository.clearLoginAttempts(attempts);
    return null;
  }

  async function signOutOthers(context: Ctx) {
    const { id } = context.var.principal;
    const ver = await store(context).revokeSessions(account(context));
    await startSession(context, id === null ? { ver } : { uid: id, ver });
  }

  async function newRecoveryCodes(context: Ctx) {
    const codes = createRecoveryCodes();
    return { codes, hashes: await Promise.all(codes.map((code) => hashRecoveryCode(account(context), code))) };
  }

  const body = async (context: Ctx) =>
    (await context.req.json<{ password?: unknown; code?: unknown } | null>()) ?? {};

  routes.use("*", async (context, next) => {
    if (context.var.principal.kind === "key") return context.json({ error: "API keys cannot do this. Sign in instead" }, 403);
    return next();
  });

  routes.get("/two-factor", async (context) => {
    const factor = await store(context).get(account(context));
    const enabled = Boolean(factor?.enabledAt);
    return context.json({
      enabled,
      available: encryptionConfigured(context.env),
      recoveryCodesLeft: enabled ? factor!.recoveryHashes.split(" ").length - 1 : 0,
      // The secret can no longer be read after ENCRYPTION_KEY changed; only recovery codes still work.
      readable: !enabled || (await openTotpSecret(context.env, factor!.secretJson)) !== null,
    });
  });

  routes.post("/two-factor/setup", async (context) => {
    if (!encryptionConfigured(context.env)) return context.json({ error: NEEDS_KEY }, 409);
    const { password } = await body(context);
    const refused = await wrongPassword(context, password);
    if (refused) return refused;
    const secret = createTotpSecret();
    const { id } = context.var.principal;
    const username = id === null ? "owner" : (await new AccessStore(context.env.DB).getUser(id))!.username;
    if (!(await store(context).startSetup(account(context), id, await sealTotpSecret(context.env, secret)))) {
      return context.json({ error: ALREADY_ON }, 409);
    }
    return context.json({ secret, uri: totpUri(secret, username, new URL(context.req.url).host) });
  });

  routes.post("/two-factor/enable", async (context) => {
    const { password, code } = await body(context);
    const refused = await wrongPassword(context, password);
    if (refused) return refused;
    const factor = await store(context).get(account(context));
    if (factor?.enabledAt) return context.json({ error: ALREADY_ON }, 409);
    const secret = factor && (await openTotpSecret(context.env, factor.secretJson));
    if (!factor || !secret) return context.json({ error: "Start the setup again" }, 409);
    const parsed = parseSignInCode(code);
    const step = parsed?.kind === "totp" ? await matchTotp(secret, parsed.value, 0) : null;
    if (step === null) {
      return context.json({ error: "That code does not match. Check that your phone sets its clock automatically, then enter the current code" }, 400);
    }
    const { codes, hashes } = await newRecoveryCodes(context);
    if (!(await store(context).enable(account(context), factor.secretJson, step, hashes))) {
      return context.json({ error: "Start the setup again" }, 409);
    }
    // Sessions that were opened with only a password end here; this one continues.
    await signOutOthers(context);
    return context.json({ enabled: true, recoveryCodes: codes });
  });

  routes.post("/two-factor/disable", async (context) => {
    const { password, code } = await body(context);
    const refused = await wrongPassword(context, password);
    if (refused) return refused;
    const spent = await spendSignInCode(context.env, context.var.repository, account(context), code);
    if ("failure" in spent) return codeFailure(context, spent.failure);
    await store(context).remove(account(context));
    await context.var.repository.clearLoginAttempts(`code:${account(context)}`);
    return context.json({ enabled: false });
  });

  // Asks for a code as well: otherwise new recovery codes would be a way around the code needed to turn it off.
  routes.post("/two-factor/recovery-codes", async (context) => {
    const { password, code } = await body(context);
    const refused = await wrongPassword(context, password);
    if (refused) return refused;
    const spent = await spendSignInCode(context.env, context.var.repository, account(context), code);
    if ("failure" in spent) return codeFailure(context, spent.failure);
    const { codes, hashes } = await newRecoveryCodes(context);
    if (!(await store(context).replaceRecoveryCodes(account(context), hashes))) {
      return context.json({ error: "Two-factor sign-in is off" }, 409);
    }
    return context.json({ recoveryCodes: codes });
  });

  routes.post("/sessions/revoke", async (context) => {
    await signOutOthers(context);
    return context.json({ revoked: true });
  });

  return routes;
}
