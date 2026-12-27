import { Hono } from "hono";
import type { AppContext } from "../context";
import { AccessStore } from "../db/access-store";
import { accountOf, TwoFactorStore } from "../db/two-factor-store";
import { apiKeySchema, createApiKey, hashApiKey, userSchema, userUpdateSchema } from "../domain/access";
import { createPasswordHash } from "../domain/auth";
import { parseInput } from "../domain/settings";
import { parseId } from "./params";

/** People and keys. Mounted behind a check that the caller is a signed-in admin, never an API key. */
export function createAccessRoutes() {
  const routes = new Hono<AppContext>();
  const store = (context: { env: AppContext["Bindings"] }) => new AccessStore(context.env.DB);

  routes.get("/users", async (context) => {
    const [users, protectedAccounts] = await Promise.all([
      store(context).listUsers(),
      new TwoFactorStore(context.env.DB).enabledAccounts(),
    ]);
    return context.json({
      users: users.map((user) => ({ ...user, twoFactor: protectedAccounts.has(accountOf(user.id)) })),
      owner: { twoFactor: protectedAccounts.has("owner") },
    });
  });

  routes.post("/users", async (context) => {
    const { password, ...input } = parseInput(userSchema, await context.req.json());
    const user = await store(context).createUser({ ...input, passwordHash: await createPasswordHash(password) });
    return context.json(user, 201);
  });

  routes.put("/users/:id", async (context) => {
    const id = parseId(context.req.param("id"));
    const { password, ...input } = parseInput(userUpdateSchema, await context.req.json());
    const { principal } = context.var;
    if (principal.kind === "user" && principal.id === id && (input.enabled === false || input.role === "viewer")) {
      return context.json({ error: "You cannot take away your own access" }, 400);
    }
    if (Object.keys(input).length === 0 && !password) return context.json({ error: "Nothing to change" }, 400);
    const user = await store(context).updateUser(id, {
      ...input,
      ...(password ? { passwordHash: await createPasswordHash(password) } : {}),
    });
    if (!user) return context.json({ error: "Team member not found" }, 404);
    const { username, name, role, enabled } = user;
    return context.json({ id, username, name, role, enabled });
  });

  routes.delete("/users/:id", async (context) => {
    const id = parseId(context.req.param("id"));
    if (context.var.principal.kind === "user" && context.var.principal.id === id) {
      return context.json({ error: "You cannot delete your own account" }, 400);
    }
    await store(context).deleteUser(id);
    return context.body(null, 204);
  });

  /** For someone who lost their phone. The owner has no entry here, so nobody can do this to the owner remotely. */
  routes.delete("/users/:id/two-factor", async (context) => {
    const id = parseId(context.req.param("id"));
    if (context.var.principal.kind === "user" && context.var.principal.id === id) {
      return context.json({ error: "Turn off your own two-factor sign-in under Settings, with your password and a code" }, 400);
    }
    if (!(await store(context).getUser(id))) return context.json({ error: "Team member not found" }, 404);
    const factors = new TwoFactorStore(context.env.DB);
    const account = accountOf(id);
    await factors.remove(account);
    await context.var.repository.clearLoginAttempts(`code:${account}`);
    // The lost phone may still be signed in.
    await factors.revokeSessions(account);
    return context.body(null, 204);
  });

  routes.get("/keys", async (context) => context.json({ keys: await store(context).listKeys() }));

  routes.post("/keys", async (context) => {
    const input = parseInput(apiKeySchema, await context.req.json());
    const key = createApiKey();
    const stored = await store(context).createKey({
      ...input,
      prefix: key.slice(0, 10),
      keyHash: await hashApiKey(key),
      createdBy: context.var.principal.name,
    });
    return context.json({ ...stored, key }, 201);
  });

  routes.delete("/keys/:id", async (context) => {
    await store(context).deleteKey(parseId(context.req.param("id")));
    return context.body(null, 204);
  });

  routes.get("/activity", async (context) => {
    const before = context.req.query("before");
    return context.json({ entries: await store(context).listActivity(before ? parseId(before) : undefined) });
  });

  return routes;
}
