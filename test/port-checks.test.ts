import { connect as openSocket, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { portFormToPayload, portToForm } from "../src/client/lib/port-form";
import { app } from "../src/worker";
import { D1Repository } from "../src/worker/db/repository";
import { createPasswordHash } from "../src/worker/domain/auth";
import { parsePortUrl, validatePortCheckInput } from "../src/worker/domain/port-checks";
import { executeDueChecks } from "../src/worker/services/check-executor";
import { HttpCheckRunner, type ExecutableHttpCheck } from "../src/worker/services/http-check-runner";
import { probePort, type PortConnect, type PortSocket } from "../src/worker/services/port-probe";
import type { Env } from "../src/worker/types";
import { createDatabase } from "./support/database";

const valid = { name: "Mail", host: "mail.example.com", port: 465, tls: true, expectText: "220" };

describe("port check input", () => {
  it("stores the target and the expected greeting", () => {
    const stored = validatePortCheckInput({ ...valid, host: " Mail.Example.com. " });
    expect(stored).toEqual({
      name: "Mail", url: "tls://mail.example.com:465", method: "TCP", assertionsJson: '[{"type":"text","value":"220","critical":true}]',
    });
    expect(validatePortCheckInput({ name: "DB", host: "93.184.216.34", port: 5432, expectText: " " })).toMatchObject({ url: "tcp://93.184.216.34:5432", assertionsJson: "[]" });
    const ipv6 = validatePortCheckInput({ ...valid, host: "2606:2800::1" });
    expect(parsePortUrl(ipv6.url)).toEqual({ host: "[2606:2800::1]", port: 465, tls: true });
    expect(portFormToPayload(portToForm(stored))).toEqual(valid);
  });

  it.each(["localhost", "db.internal", "127.0.0.1", "127.1", "0x7f000001", "2130706433", "10.0.0.5", "169.254.169.254", "::1", "[::ffff:10.0.0.1]"])(
    "refuses the private host %s",
    (host) => expect(() => validatePortCheckInput({ ...valid, host })).toThrow("Private and local addresses"),
  );

  it.each(["https://mail.example.com", "mail.example.com:465", "mail.example.com/x", "user@mail.example.com", "mail%2eexample.com", "a b"])(
    "asks for a bare host instead of %s",
    (host) => expect(() => validatePortCheckInput({ ...valid, host })).toThrow("Enter only a host name"),
  );

  it("refuses ports that cannot work", () => {
    expect(() => validatePortCheckInput({ ...valid, port: 25 })).toThrow("Cloudflare blocks port 25");
    for (const port of [0, 65_536, 1.5, "465", undefined]) expect(() => validatePortCheckInput({ ...valid, port })).toThrow("from 1 to 65535");
  });
});

/** Real connections, in the shape the Workers socket API has. */
const viaNode = (port: number, opened: Socket[] = []): PortConnect => () => {
  const socket = openSocket({ host: "127.0.0.1", port });
  opened.push(socket);
  const closed = new Promise<void>((resolve, reject) => socket.once("close", () => resolve()).once("error", reject));
  return {
    opened: new Promise((resolve, reject) => socket.once("connect", resolve).once("error", reject)),
    closed,
    readable: Readable.toWeb(socket) as unknown as ReadableStream<Uint8Array>,
    close: async () => void socket.destroy(),
  };
};

describe("port probe", () => {
  const servers: Server[] = [];
  const serve = async (onConnect: (socket: Socket) => void) => {
    const server = createServer((socket) => {
      socket.on("error", () => undefined);
      onConnect(socket);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
  };
  afterEach(() => servers.splice(0).forEach((server) => server.close()));
  const target = { host: "mail.example.com", port: 465, tls: false };

  it("connects without reading and closes the socket", async () => {
    const opened: Socket[] = [];
    const port = await serve(() => undefined);
    expect(await probePort(target, null, { timeoutMs: 1000, connect: viaNode(port, opened) })).toMatchObject({ state: "healthy", message: "Connected", greeting: null });
    expect(opened[0].destroyed).toBe(true);
  });

  it("finds a greeting that arrives in pieces", async () => {
    const port = await serve((socket) => {
      socket.write("22");
      setTimeout(() => socket.write("0 ready\r\n"), 30);
    });
    expect(await probePort(target, "220 ready", { timeoutMs: 1000, connect: viaNode(port) })).toMatchObject({ state: "healthy", greeting: "220 ready\r\n" });
  });

  it("reports a different, a missing and an endless greeting", async () => {
    const opened: Socket[] = [];
    const wrong = await serve((socket) => socket.end("554 no\r\n"));
    expect(await probePort(target, "220", { timeoutMs: 1000, connect: viaNode(wrong, opened) })).toMatchObject({
      state: "down", reason: "assertion_failed", message: "Connected, but the greeting does not contain the expected text", greeting: "554 no\r\n",
    });
    const silent = await serve(() => undefined);
    expect(await probePort(target, "220", { timeoutMs: 80, connect: viaNode(silent, opened) })).toMatchObject({ state: "down", message: "Connected, but the server sent no greeting" });
    const endless = await serve((socket) => socket.write("x".repeat(100_000)));
    const result = await probePort(target, "220", { timeoutMs: 1000, connect: viaNode(endless, opened) });
    expect(result.greeting).toHaveLength(8192);
    expect(opened.every((socket) => socket.destroyed)).toBe(true);
  });

  it("explains refused and hanging connections, and closes them", async () => {
    const close = vi.fn(async () => undefined);
    const fake = (opened: Promise<unknown>): PortSocket => ({ opened, closed: opened, readable: new ReadableStream(), close });
    const refused = () => fake(Promise.reject(new Error("proxy request failed, cannot connect to the specified address")));
    expect(await probePort(target, null, { timeoutMs: 50, connect: refused })).toMatchObject({ state: "down", reason: "network_error", message: expect.stringContaining("Could not connect to mail.example.com:465. The port may be closed") });
    expect((await probePort({ ...target, tls: true }, null, { timeoutMs: 50, connect: refused })).message).toContain("TLS certificate");
    expect(await probePort(target, null, { timeoutMs: 20, connect: () => fake(new Promise(() => undefined)) })).toMatchObject({ reason: "timeout" });
    expect(close).toHaveBeenCalledTimes(3);
  });
});

/** Answers each connection with the next outcome: a greeting, or null for a refused connection. */
const scripted = (outcomes: Array<string | null>): PortConnect => () => {
  const outcome = outcomes.length > 1 ? outcomes.shift()! : outcomes[0];
  const opened = outcome === null ? Promise.reject(new Error("refused")) : Promise.resolve();
  return { opened, closed: opened, readable: new Response(outcome).body!, close: async () => undefined };
};

describe("port checks in the pipeline", () => {
  const password = "correct horse battery staple";
  const start = Date.parse("2026-06-13T10:05:00.000Z");
  let env: Env;
  let dispose: () => Promise<void>;
  let repository: D1Repository;
  let cookie: string;

  beforeAll(async () => {
    const created = await createDatabase();
    dispose = created.dispose;
    repository = new D1Repository(created.database);
    env = {
      ADMIN_PASSWORD_HASH: await createPasswordHash(password, new Uint8Array(16).fill(9)),
      SESSION_SECRET: "a-secret-long-enough-for-test-signatures",
      ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
      DB: created.database,
    } as Env;
  });
  afterAll(() => dispose());
  beforeEach(async () => {
    await env.DB.batch(["sites", "notifications", "audit_log", "users", "system_state"].map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("ok")));
    cookie = await login({ password });
  });

  const send = (path: string, method = "GET", body?: unknown, as = cookie) =>
    app.request(`https://beacon.test${path}`, { method, headers: { "content-type": "application/json", cookie: as }, body: body === undefined ? undefined : JSON.stringify(body) }, env);
  const login = async (body: object) => (await send("/api/auth/login", "POST", body, "")).headers.get("set-cookie")!.split(";")[0];
  const rows = async <T>(sql: string) => (await env.DB.prepare(sql).all<T>()).results;
  const site = () => repository.createSite({ name: "Shop", primaryUrl: "https://shop.example/" });
  const addPort = async (siteId: number, body: object = valid) =>
    (await (await send(`/api/sites/${siteId}/ports`, "POST", body)).json<{ check: { id: number } }>()).check.id;
  const run = async (offset: number, connect: PortConnect, maintenance?: Set<number>) =>
    executeDueChecks(repository, await repository.listDueHttpChecks(), new Date(start + offset * 60_000), {
      fetch: async () => new Response("ok"), confirmationDelayMs: 0, connect, maintenance,
    });

  it("opens an incident with evidence after a confirmed failure and closes it on recovery", async () => {
    const { id } = await site();
    const checkId = await addPort(id);
    await run(0, scripted([null, "220 ready"]));
    expect(await rows("SELECT id FROM site_incidents")).toEqual([]);
    await run(1, scripted(["554 token=abc\u0000 no"]));
    expect((await repository.getSite(id))?.currentStatus).toBe("down");
    const failed = await env.DB.prepare("SELECT id FROM http_check_results WHERE check_id = ?1 AND state = 'down'").bind(checkId).first<number>("id");
    expect(await (await send(`/api/sites/${id}/results/${failed}`)).json()).toMatchObject({
      method: "TCP", url: "tls://mail.example.com:465", statusCode: null, excerpt: "554 token=[REDACTED] no",
      assertionsJson: JSON.stringify([{ type: "text", critical: true, passed: false, message: 'Greeting contains "220"' }]),
    });
    await run(2, scripted(["220 ready"]));
    expect(await rows("SELECT kind FROM notifications ORDER BY id")).toEqual([{ kind: "down" }, { kind: "recovery" }]);
    expect(await rows(`SELECT total, up FROM check_daily_stats WHERE check_id = ${checkId}`)).toEqual([{ total: 3, up: 2 }]);
    expect(await rows("SELECT excerpt FROM http_check_results WHERE state = 'healthy' AND excerpt IS NOT NULL")).toEqual([]);
  });

  it("stays quiet during maintenance", async () => {
    const { id } = await site();
    const checkId = await addPort(id);
    await run(0, scripted([null]), new Set([id]));
    expect(await rows("SELECT id FROM site_incidents")).toEqual([]);
    expect(await rows(`SELECT * FROM check_daily_stats WHERE check_id = ${checkId}`)).toEqual([]);
  });

  it("confirms an outage from other regions like an HTTP check", async () => {
    const check: ExecutableHttpCheck = {
      id: 1, siteId: 1, name: "DB", url: "tcp://db.example.com:5432", method: "TCP", headers: [], secretHeaders: [], auth: { type: "none" }, body: null, bodyType: null, assertions: [], regions: ["weur"],
    };
    const confirmFrom = vi.fn(async () => ({ state: "healthy" as const, message: "Connected" }));
    const runner = new HttpCheckRunner({ recordHttpCheckResult: async () => true }, { fetch: vi.fn(), connect: scripted([null]), confirmFrom }, { confirmationDelayMs: 0 });
    expect(await runner.runOne(check, { checkedAt: new Date(start), runKey: "x" })).toMatchObject({ state: "degraded", reason: "regional" });
    expect(confirmFrom).toHaveBeenCalledWith(check, "weur");
  });

  it("validates, edits, pauses and deletes through the API, and records it", async () => {
    const { id } = await site();
    expect((await send(`/api/sites/${id}/ports`, "POST", { ...valid, host: "10.0.0.1" })).status).toBe(400);
    expect((await send("/api/sites/999/ports", "POST", valid)).status).toBe(404);
    const checkId = await addPort(id);
    const [primary] = await repository.getPrimaryCheck(id);
    expect((await send(`/api/sites/${id}/ports/${primary.check.id}`, "PUT", valid)).status).toBe(404);
    expect((await send(`/api/sites/${id + 1}/ports/${checkId}`, "PUT", valid)).status).toBe(404);
    expect((await send(`/api/sites/${id}/checks/${checkId}`, "PUT", { name: "X", url: "https://shop.example/" })).status).toBe(404);
    expect((await send(`/api/sites/${id}/ports/${checkId}`, "PUT", { ...valid, port: 993, expectText: null })).status).toBe(200);
    expect(await repository.getHttpCheck(checkId)).toMatchObject({ kind: "port", url: "tls://mail.example.com:993", assertionsJson: "[]" });
    expect((await send(`/api/sites/${id}/checks/${checkId}/enabled`, "PATCH", { enabled: false })).status).toBe(200);
    expect((await send(`/api/sites/${id}/checks/${checkId}`, "DELETE")).status).toBe(204);
    expect(await rows("SELECT action, target FROM audit_log WHERE action LIKE '%check%' ORDER BY id")).toEqual([
      { action: "Added port check", target: "Mail" }, { action: "Changed port check", target: "Mail" },
      { action: "Paused check", target: "Mail" }, { action: "Deleted check", target: "Mail" },
    ]);
  });

  it("refuses viewers and counts toward the check limit", async () => {
    const { id } = await site();
    await send("/api/access/users", "POST", { name: "Vera", username: "vera", password: "a long enough password", role: "viewer" });
    const viewer = await login({ username: "vera", password: "a long enough password" });
    expect((await send(`/api/sites/${id}/ports`, "POST", valid, viewer)).status).toBe(403);
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 109)
       INSERT INTO http_checks (site_id, kind, name, url, method, created_at, updated_at) SELECT ?1, 'port', 'P' || i, 'tcp://db.example.com:' || (1000 + i), 'TCP', '', '' FROM n`,
    ).bind(id).run();
    expect((await send(`/api/sites/${id}/ports`, "POST", valid)).status).toBe(409);
  });

  it("moves with an export, and refuses private hosts from a file", async () => {
    const { id } = await site();
    await addPort(id);
    await addPort(id, { name: "DB", host: "db.example.com", port: 5432 });
    await env.DB.prepare("UPDATE http_checks SET enabled = 0 WHERE name = 'DB'").run();
    const backup = await (await send("/api/export", "POST", {})).json<{ sites: Array<{ checks: Array<Record<string, unknown>> }> }>();
    backup.sites[0].checks.push({ kind: "port", name: "Bad", url: "tcp://127.0.0.1:22", assertions: [] });
    await env.DB.prepare("DELETE FROM sites").run();
    const report = await (await send("/api/import", "POST", { backup })).json<{ created: { checks: number }; notes: string[] }>();
    expect(report.created.checks).toBe(2);
    expect(report.notes.join()).toContain('"Bad" was not imported');
    expect(await rows("SELECT name, url, method, enabled, assertions_json AS a FROM http_checks WHERE kind = 'port' ORDER BY id")).toEqual([
      { name: "Mail", url: "tls://mail.example.com:465", method: "TCP", enabled: 1, a: '[{"type":"text","value":"220","critical":true}]' },
      { name: "DB", url: "tcp://db.example.com:5432", method: "TCP", enabled: 0, a: "[]" },
    ]);
  });
});
