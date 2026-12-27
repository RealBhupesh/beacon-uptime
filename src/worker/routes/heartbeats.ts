import { Hono } from "hono";
import type { AppContext } from "../context";
import { createHeartbeatToken, evaluateHeartbeat, validateHeartbeatInput } from "../domain/heartbeats";
import { parseId, readEnabled } from "./params";

type RouteContext = AppContext;

/** Public: jobs authenticate with nothing but the unguessable token in the address. */
export function createPingRoutes() {
  const routes = new Hono<RouteContext>();

  routes.on(["GET", "POST"], ["/:token", "/:token/fail"], async (context) => {
    context.header("cache-control", "no-store");
    const token = context.req.param("token");
    const { repository } = context.var;
    const now = new Date();
    const heartbeat = /^[0-9a-f]{48}$/.test(token)
      ? await repository.pingHeartbeat(token, context.req.path.endsWith("/fail"), now.toISOString())
      : undefined;
    if (!heartbeat) return context.text("Unknown heartbeat\n", 404);
    try {
      const change = evaluateHeartbeat(heartbeat, now);
      if (change) await repository.transitionHeartbeat(heartbeat, change);
    } catch (error) {
      // The ping itself is stored, and the next scheduled run evaluates it again.
      console.error("Heartbeat evaluation failed", { heartbeatId: heartbeat.id, error: String(error) });
    }
    return context.text("OK\n");
  });

  return routes;
}

export function createHeartbeatsRoutes() {
  const routes = new Hono<RouteContext>();
  const notFound = { error: "Heartbeat not found" };

  function parse(body: unknown) {
    try {
      return { input: validateHeartbeatInput(body) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : "Invalid heartbeat" };
    }
  }

  routes.get("/", async (context) => {
    const heartbeats = await context.var.repository.listHeartbeats();
    // The address is a credential: whoever has it can report a job as fine.
    const canManage = context.var.principal.role === "admin";
    return context.json({ heartbeats: heartbeats.map((entry) => (canManage ? entry : { ...entry, token: null })) });
  });

  routes.post("/", async (context) => {
    const { input, error } = parse(await context.req.json());
    if (!input) return context.json({ error }, 400);
    return context.json(await context.var.repository.createHeartbeat({ ...input, token: createHeartbeatToken() }), 201);
  });

  routes.put("/:id", async (context) => {
    const id = parseId(context.req.param("id"));
    const { input, error } = parse(await context.req.json());
    if (!input) return context.json({ error }, 400);
    const heartbeat = await context.var.repository.updateHeartbeat(id, input);
    return heartbeat ? context.json(heartbeat) : context.json(notFound, 404);
  });

  routes.patch("/:id/enabled", async (context) => {
    const heartbeat = await context.var.repository.setHeartbeatEnabled(
      parseId(context.req.param("id")),
      await readEnabled(context.req),
    );
    return heartbeat ? context.json(heartbeat) : context.json(notFound, 404);
  });

  routes.delete("/:id", async (context) => {
    await context.var.repository.deleteHeartbeat(parseId(context.req.param("id")));
    return context.body(null, 204);
  });

  return routes;
}
