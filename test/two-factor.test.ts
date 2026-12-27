import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/worker";
import { describeActivity } from "../src/worker/domain/activity";
import { createPasswordHash, createSessionToken } from "../src/worker/domain/auth";
import { sessionSigningKey } from "../src/worker/domain/config";
import { createRecoveryCodes, fromBase32, matchTotp, parseSignInCode, stepAt, toBase32, totpCode, totpUri } from "../src/worker/domain/totp";
import type { Env } from "../src/worker/types";
import { applyMigration, createDatabase, migrationFiles } from "./support/database";

const ascii = (text: string) => new TextEncoder().encode(text);
const START = new Date("2026-06-12T12:00:00.000Z");
const STEP = 30_000;

describe("authenticator codes", () => {
  const secret = toBase32(ascii("12345678901234567890"));

  it("matches the SHA-1 test vectors of RFC 6238", async () => {
    const vectors: Array<[number, string]> = [
      [59, "94287082"], [1111111109, "07081804"], [1111111111, "14050471"],
      [1234567890, "89005924"], [2000000000, "69279037"], [20000000000, "65353130"],
    ];
    for (const [seconds, code] of vectors) {
      const step = stepAt(new Date(seconds * 1000));
      expect(await totpCode(secret, step, 8)).toBe(code);
      expect(await totpCode(secret, step)).toBe(code.slice(2));
    }
  });

  it("encodes base32 as RFC 4648 does and reads it back", () => {
    expect(["f", "fo", "foo", "foob", "fooba", "foobar"].map((text) => toBase32(ascii(text)))).toEqual([
      "MY", "MZXQ", "MZXW6", "MZXW6YQ", "MZXW6YTB", "MZXW6YTBOI",
    ]);
    expect(new TextDecoder().decode(fromBase32(secret))).toBe("12345678901234567890");
  });

  it("allows one step of drift either way and nothing used before", async () => {
    const now = stepAt(START);
    for (const drift of [-2, -1, 0, 1, 2]) {
      const match = await matchTotp(secret, await totpCode(secret, now + drift), 0, START);
      expect(match, `drift ${drift}`).toBe(Math.abs(drift) <= 1 ? now + drift : null);
    }
    expect(await matchTotp(secret, await totpCode(secret, now), now, START)).toBeNull();
    expect(await matchTotp(secret, await totpCode(secret, now - 1), now, START)).toBeNull();
    expect(await matchTotp(secret, await totpCode(secret, now + 1), now, START)).toBe(now + 1);
  });

  it("tells codes apart however they are typed", () => {
    expect(parseSignInCode(" 123 456 ")).toEqual({ kind: "totp", value: "123456" });
    const [code] = createRecoveryCodes();
    expect(code).toMatch(/^[a-z2-7]{4}(-[a-z2-7]{4}){3}$/);
    expect(parseSignInCode(code.toUpperCase().replaceAll("-", " "))).toEqual({ kind: "recovery", value: code.replaceAll("-", "").toUpperCase() });
    for (const input of ["", "12345", "1234567", 123456, null, "a".repeat(200)]) expect(parseSignInCode(input)).toBeNull();
    expect(new Set(createRecoveryCodes()).size).toBe(10);
  });

  it("builds an address that authenticator apps understand", () => {
    expect(totpUri("ABC", "owner", "up.example.com")).toBe("otpauth://totp/Beacon:owner%40up.example.com?secret=ABC&issuer=Beacon");
  });

  it("puts its changes into words", () => {
    expect(describeActivity("DELETE", "/api/access/users/3/two-factor")).toEqual({
      action: "Reset two-factor sign-in of team member", lookup: { table: "users", id: 3 },
    });
    expect(describeActivity("POST", "/api/auth/two-factor/setup")).toBeNull();
  });
});

describe("two-factor sign-in", () => {
  const password = "correct horse battery staple";
  const member = { username: "ada", name: "Ada", role: "viewer", password: "a long enough password" };
  let env: Env;
  let dispose: () => Promise<void>;
  let address = 0;

  beforeAll(async () => {
    const created = await createDatabase();
    dispose = created.dispose;
    env = {
      ADMIN_PASSWORD_HASH: await createPasswordHash(password, new Uint8Array(16).fill(9)),
      SESSION_SECRET: "a-secret-long-enough-for-test-signatures",
      ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
      DB: created.database,
      ASSETS: {} as Fetcher,
      RESEND_API_KEY: "",
      ALERT_EMAIL: "",
      ALERT_FROM: "",
    };
  });
  afterAll(() => dispose());
  beforeEach(async () => {
    await env.DB.batch(["login_attempts", "system_state", "two_factor", "users", "api_keys", "audit_log"].map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
    vi.useFakeTimers({ toFake: ["Date"], now: START });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const send = (path: string, init: { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string> } = {}, target = env) =>
    app.request(`https://beacon.test${path}`, {
      method: init.method ?? "GET",
      headers: { "content-type": "application/json", ...(init.cookie ? { cookie: init.cookie } : {}), ...init.headers },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }, target);
  const post = (path: string, cookie: string, body: unknown = {}, target = env) => send(path, { method: "POST", cookie, body }, target);
  const json = async <T>(response: Response) => (await response.json()) as T;
  const cookieOf = (response: Response) => response.headers.get("set-cookie")?.split(";")[0];
  /** Each call comes from its own address unless one is given, so only limits per account apply. */
  const signIn = (body: Record<string, unknown>, target = env, ip = `10.0.0.${(address += 1)}`) =>
    send("/api/auth/login", { method: "POST", body: { password, ...body }, headers: { "cf-connecting-ip": ip } }, target);
  const works = async (cookie: string | undefined, target = env) => (await send("/api/auth/session", { cookie }, target)).status === 200;
  const later = (steps = 1) => vi.setSystemTime(Date.now() + steps * STEP);
  const codeFor = (secret: string) => totpCode(secret, stepAt(new Date()));
  const wrongCode = async (secret: string) => {
    const valid = await Promise.all([-1, 0, 1].map((drift) => totpCode(secret, stepAt(new Date()) + drift)));
    return ["000000", "111111", "222222", "333333"].find((code) => !valid.includes(code))!;
  };

  async function turnOn(cookie: string, secretPassword = password) {
    const { secret, uri } = await json<{ secret: string; uri: string }>(await post("/api/auth/two-factor/setup", cookie, { password: secretPassword }));
    const enabled = await post("/api/auth/two-factor/enable", cookie, { password: secretPassword, code: await codeFor(secret) });
    expect(enabled.status).toBe(200);
    const { recoveryCodes } = await json<{ recoveryCodes: string[] }>(enabled);
    later();
    return { secret, uri, recoveryCodes, cookie: cookieOf(enabled)! };
  }
  async function owner() {
    return cookieOf(await signIn({}))!;
  }
  async function addMember(cookie: string, input = member) {
    return (await json<{ id: number }>(await post("/api/access/users", cookie, input))).id;
  }

  it("asks for a code only after the right password, and creates no session until it is given", async () => {
    const { secret, uri } = await turnOn(await owner());
    expect(uri).toContain(`secret=${secret}`);
    const half = await signIn({});
    expect(half.status).toBe(200);
    expect(await json(half)).toEqual({ authenticated: false, codeRequired: true });
    expect(half.headers.get("set-cookie")).toBeNull();

    for (const code of [undefined, await codeFor(secret)]) {
      const wrong = await signIn({ password: "wrong", code });
      expect([wrong.status, await json(wrong)]).toEqual([401, { error: "Invalid password" }]);
    }
    const unknown = await signIn({ username: "nobody", password });
    expect([unknown.status, await json(unknown)]).toEqual([401, { error: "Invalid username or password" }]);

    const refused = await signIn({ code: await wrongCode(secret) });
    expect(refused.status).toBe(401);
    expect(await json(refused)).toMatchObject({ codeRequired: true });
    expect(refused.headers.get("set-cookie")).toBeNull();
    const accepted = await signIn({ code: await codeFor(secret) });
    expect(await json(accepted)).toEqual({ authenticated: true });
    expect(await works(cookieOf(accepted))).toBe(true);
  });

  it("accepts each code once, also when two requests race", async () => {
    const cookie = await owner();
    const { secret } = await json<{ secret: string }>(await post("/api/auth/two-factor/setup", cookie, { password }));
    const code = await codeFor(secret);
    await post("/api/auth/two-factor/enable", cookie, { password, code });
    expect((await signIn({ code })).status).toBe(401);
    later();
    const next = await codeFor(secret);
    const race = await Promise.all([signIn({ code: next }), signIn({ code: next }), signIn({ code: next })]);
    expect(race.map((response) => response.status).sort()).toEqual([200, 401, 401]);
  });

  it("allows for a clock that is one step off, but not two", async () => {
    const { secret } = await turnOn(await owner());
    later(5);
    const now = stepAt(new Date());
    expect((await signIn({ code: await totpCode(secret, now - 2) })).status).toBe(401);
    expect((await signIn({ code: await totpCode(secret, now + 2) })).status).toBe(401);
    expect((await signIn({ code: await totpCode(secret, now - 1) })).status).toBe(200);
    expect((await signIn({ code: await totpCode(secret, now + 1) })).status).toBe(200);
    // The current code is older than the last one used.
    expect((await signIn({ code: await totpCode(secret, now) })).status).toBe(401);
  });

  it("stops guessing per account, whatever the address, and still lets a recovery code in", async () => {
    const { secret, recoveryCodes } = await turnOn(await owner());
    const guess = await wrongCode(secret);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await signIn({ code: guess })).status).toBe(401);
      expect((await signIn({})).status).toBe(200);
    }
    const blocked = await signIn({ code: await codeFor(secret) });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(80_000);
    expect(await json(blocked)).toMatchObject({ error: expect.stringContaining("Use a recovery code") });
    expect((await signIn({ code: recoveryCodes[0] })).status).toBe(200);
    expect((await signIn({ code: await codeFor(secret) })).status).toBe(429);
    vi.setSystemTime(Date.now() + 25 * 60 * 60_000);
    expect((await signIn({ code: await codeFor(secret) })).status).toBe(200);
  });

  it("keeps counting wrong codes when the real person signs in between them", async () => {
    const { secret } = await turnOn(await owner());
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (attempt === 5) expect((await signIn({ code: await codeFor(secret) })).status).toBe(200);
      later();
      expect((await signIn({ code: await wrongCode(secret) })).status).toBe(401);
    }
    expect((await signIn({ code: await codeFor(secret) })).status).toBe(429);
  });

  it("does not let the password step reset the limit of an address", async () => {
    await turnOn(await owner());
    const statuses = [];
    for (let attempt = 0; attempt < 11; attempt += 1) statuses.push((await signIn({}, env, "10.9.9.9")).status);
    expect(statuses).toEqual([...Array(10).fill(200), 429]);
  });

  it("accepts each recovery code once and stores only hashes", async () => {
    const { cookie, secret, recoveryCodes } = await turnOn(await owner());
    expect(recoveryCodes).toHaveLength(10);
    const row = JSON.stringify(await env.DB.prepare("SELECT * FROM two_factor").first());
    for (const text of [secret, ...recoveryCodes, recoveryCodes[0].replaceAll("-", "").toUpperCase()]) expect(row).not.toContain(text);
    const status = await json<Record<string, unknown>>(await send("/api/auth/two-factor", { cookie }));
    expect(status).toEqual({ enabled: true, available: true, recoveryCodesLeft: 10, readable: true });

    expect((await signIn({ password: "wrong", code: recoveryCodes[3] })).status).toBe(401);
    const race = await Promise.all([signIn({ code: recoveryCodes[3] }), signIn({ code: recoveryCodes[3].toUpperCase() })]);
    expect(race.map((response) => response.status).sort()).toEqual([200, 401]);
    expect((await signIn({ code: recoveryCodes[4] })).status).toBe(200);
    expect(await json(await send("/api/auth/two-factor", { cookie }))).toMatchObject({ recoveryCodesLeft: 8 });

    expect((await post("/api/auth/two-factor/recovery-codes", cookie, { password })).status).toBe(400);
    expect((await post("/api/auth/two-factor/recovery-codes", cookie, { password: "wrong", code: await codeFor(secret) })).status).toBe(400);
    const replaced = await json<{ recoveryCodes: string[] }>(await post("/api/auth/two-factor/recovery-codes", cookie, { password, code: await codeFor(secret) }));
    expect((await signIn({ code: recoveryCodes[5] })).status).toBe(401);
    expect((await signIn({ code: replaced.recoveryCodes[0] })).status).toBe(200);
  });

  it("needs the password and a code to turn on or off", async () => {
    const cookie = await owner();
    expect((await post("/api/auth/two-factor/setup", cookie, { password: "wrong" })).status).toBe(400);
    expect((await post("/api/auth/two-factor/setup", cookie)).status).toBe(400);
    expect((await post("/api/auth/two-factor/enable", cookie, { password, code: "123456" })).status).toBe(409);
    const { secret } = await json<{ secret: string }>(await post("/api/auth/two-factor/setup", cookie, { password }));
    // An unfinished setup changes nothing about signing in.
    expect(await json(await signIn({}))).toEqual({ authenticated: true });
    expect((await post("/api/auth/two-factor/enable", cookie, { password, code: await wrongCode(secret) })).status).toBe(400);
    expect((await post("/api/auth/two-factor/enable", cookie, { password: "wrong", code: await codeFor(secret) })).status).toBe(400);
    const on = await turnOn(cookie);
    expect((await post("/api/auth/two-factor/setup", on.cookie, { password })).status).toBe(409);
    expect((await post("/api/auth/two-factor/disable", on.cookie, { password })).status).toBe(400);
    expect((await post("/api/auth/two-factor/disable", on.cookie, { password, code: await wrongCode(on.secret) })).status).toBe(400);
    expect((await post("/api/auth/two-factor/disable", on.cookie, { password: "wrong", code: await codeFor(on.secret) })).status).toBe(400);
    expect((await post("/api/auth/two-factor/disable", on.cookie, { password, code: await codeFor(on.secret) })).status).toBe(200);
    expect(await json(await signIn({}))).toEqual({ authenticated: true });

    const { entries } = await json<{ entries: Array<{ action: string }> }>(await send("/api/access/activity", { cookie: on.cookie }));
    expect(entries.map((entry) => entry.action)).toEqual(["Signed in", "Turned off two-factor sign-in", "Turned on two-factor sign-in", "Signed in", "Signed in"]);
  });

  it("limits password guesses in an open session", async () => {
    const cookie = await owner();
    for (let attempt = 0; attempt < 10; attempt += 1) expect((await post("/api/auth/two-factor/setup", cookie, { password: "wrong" })).status).toBe(400);
    expect((await post("/api/auth/two-factor/setup", cookie, { password })).status).toBe(429);
  });

  it("cannot be turned on without ENCRYPTION_KEY, and never opens up when the key changes", async () => {
    const cookie = await owner();
    const keyless = { ...env, ENCRYPTION_KEY: undefined };
    const refused = await post("/api/auth/two-factor/setup", cookie, { password }, keyless);
    expect(refused.status).toBe(409);
    expect(await json(refused)).toMatchObject({ error: expect.stringContaining("ENCRYPTION_KEY") });

    const on = await turnOn(cookie);
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const target of [keyless, { ...env, ENCRYPTION_KEY: "another-key-another-key-another-key" }]) {
      expect(await json(await signIn({}, target))).toEqual({ authenticated: false, codeRequired: true });
      const response = await signIn({ code: await codeFor(on.secret) }, target);
      expect(response.status).toBe(503);
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(await json(await send("/api/auth/two-factor", { cookie: on.cookie }, target))).toMatchObject({ enabled: true, readable: false });
    }
    // Recovery codes do not depend on the key, so they lead back in and out of it.
    const recovered = await signIn({ code: on.recoveryCodes[0] }, keyless);
    expect(recovered.status).toBe(200);
    expect((await post("/api/auth/two-factor/disable", cookieOf(recovered)!, { password, code: on.recoveryCodes[1] }, keyless)).status).toBe(200);
    expect(await json(await signIn({}, keyless))).toEqual({ authenticated: true });
  });

  it("lets the owner back in with the documented database command", async () => {
    await turnOn(await owner());
    await env.DB.prepare("DELETE FROM two_factor WHERE account = 'owner'").run();
    expect(await json(await signIn({}))).toEqual({ authenticated: true });
  });

  it("works for viewers, each for themselves, and not for API keys", async () => {
    const boss = await owner();
    const id = await addMember(boss);
    const ada = cookieOf(await signIn(member))!;
    const { secret } = await turnOn(ada, member.password);
    expect(await json(await signIn(member))).toMatchObject({ codeRequired: true });
    expect((await signIn({ ...member, code: await codeFor(secret) })).status).toBe(200);
    expect(await json(await signIn({}))).toEqual({ authenticated: true });
    const listed = await json<{ users: Array<{ id: number; twoFactor: boolean }>; owner: { twoFactor: boolean } }>(await send("/api/access/users", { cookie: boss }));
    expect(listed.users).toMatchObject([{ id, twoFactor: true }]);
    expect(listed.owner).toEqual({ twoFactor: false });
    expect(JSON.stringify(listed)).not.toContain("secret");

    const { key } = await json<{ key: string }>(await post("/api/access/keys", boss, { name: "CI", role: "admin" }));
    const headers = { authorization: `Bearer ${key}` };
    expect((await send("/api/sites", { headers })).status).toBe(200);
    for (const [method, path] of [["GET", "/api/auth/two-factor"], ["POST", "/api/auth/two-factor/setup"], ["POST", "/api/auth/sessions/revoke"], ["DELETE", `/api/access/users/${id}/two-factor`]]) {
      expect((await send(path, { method, headers, body: method === "POST" ? {} : undefined })).status, path).toBe(403);
    }
    // Nothing is left behind when someone is deleted.
    await send(`/api/access/users/${id}`, { method: "DELETE", cookie: boss });
    expect(await env.DB.prepare("SELECT count(*) AS n FROM two_factor").first("n")).toBe(0);
  });

  it("lets admins reset someone else, which signs that person out", async () => {
    const boss = await owner();
    const id = await addMember(boss, { ...member, role: "admin" });
    const other = await addMember(boss, { ...member, username: "vic", name: "Vic" });
    const ada = await turnOn(cookieOf(await signIn(member))!, member.password);
    const vic = cookieOf(await signIn({ ...member, username: "vic" }))!;
    const reset = (who: number, cookie: string) => send(`/api/access/users/${who}/two-factor`, { method: "DELETE", cookie });
    expect((await reset(id, vic)).status).toBe(403);
    expect((await reset(id, ada.cookie)).status).toBe(400);
    expect((await reset(999, boss)).status).toBe(404);
    for (let attempt = 0; attempt < 11; attempt += 1) await signIn({ ...member, code: await wrongCode(ada.secret) });
    expect((await reset(id, boss)).status).toBe(204);
    expect(await works(ada.cookie)).toBe(false);
    expect(await works(vic)).toBe(true);
    const again = cookieOf(await signIn(member))!;
    const renewed = await turnOn(again, member.password);
    expect((await signIn({ ...member, code: await codeFor(renewed.secret) })).status).toBe(200);
    expect((await reset(other, boss)).status).toBe(204);
    const { entries } = await json<{ entries: Array<{ actor: string; action: string; target: string | null }> }>(await send("/api/access/activity", { cookie: boss }));
    expect(entries).toContainEqual(expect.objectContaining({ actor: "Owner", action: "Reset two-factor sign-in of team member", target: "Ada" }));
  });

  it("signs out the other devices of one account, the owner's included", async () => {
    const [first, second] = [await owner(), await owner()];
    await addMember(first);
    const [ada, adaPhone] = [cookieOf(await signIn(member))!, cookieOf(await signIn(member))!];
    const revoked = await post("/api/auth/sessions/revoke", first);
    expect(revoked.status).toBe(200);
    const kept = cookieOf(revoked)!;
    expect([await works(kept), await works(first), await works(second), await works(ada)]).toEqual([true, false, false, true]);
    expect(await works(await owner())).toBe(true);
    const adaKept = cookieOf(await post("/api/auth/sessions/revoke", ada))!;
    expect([await works(adaKept), await works(ada), await works(adaPhone), await works(kept)]).toEqual([true, false, false, true]);
    expect(await works(cookieOf(await post("/api/auth/sessions/revoke", kept)))).toBe(true);
    expect(await works(kept)).toBe(false);
  });

  it("ends password-only sessions when it is turned on", async () => {
    const [first, second] = [await owner(), await owner()];
    const { cookie } = await turnOn(first);
    expect([await works(cookie), await works(second)]).toEqual([true, false]);
  });

  it("keeps owner sessions from before the upgrade until they are revoked", async () => {
    const legacy = `beacon_session=${await createSessionToken(sessionSigningKey(env), new Date())}`;
    expect(await works(legacy)).toBe(true);
    await post("/api/auth/sessions/revoke", await owner());
    expect(await works(legacy)).toBe(false);
  });
});

describe("migration 0010", () => {
  it("keeps existing people and sessions", async () => {
    const { database, dispose } = await createDatabase(migrationFiles.filter((name) => name < "0010"));
    try {
      await database.prepare("INSERT INTO users (username, name, role, password_hash, session_version, created_at) VALUES ('ada', 'Ada', 'admin', 'x', 4, 'now')").run();
      await applyMigration(database, "0010_two_factor.sql");
      expect(await database.prepare("SELECT name, session_version FROM users").first()).toEqual({ name: "Ada", session_version: 4 });
      expect(await database.prepare("SELECT count(*) AS n FROM two_factor").first("n")).toBe(0);
    } finally {
      await dispose();
    }
  });
});
