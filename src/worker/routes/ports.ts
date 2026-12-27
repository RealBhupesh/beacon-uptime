import { Hono } from "hono";
import type { D1Repository } from "../db/repository";
import { validatePortCheckInput } from "../domain/port-checks";
import type { Env } from "../types";
import { parseId } from "./params";

/** Adding and editing only: pausing, deleting and testing work through the routes of every other check. */
export function createPortsRoutes() {
  const routes = new Hono<{ Bindings: Env; Variables: { repository: D1Repository } }>();

  routes.post("/", async (context) => {
    const siteId = parseId(context.req.param("siteId"));
    const input = validatePortCheckInput(await context.req.json());
    const { repository } = context.var;
    if (!(await repository.getSite(siteId))) return context.json({ error: "Site not found" }, 404);
    const now = new Date().toISOString();
    const check = await repository.createHttpCheck({ ...input, siteId, kind: "port", createdAt: now, updatedAt: now });
    return context.json({ check }, 201);
  });

  routes.put("/:checkId", async (context) => {
    const checkId = parseId(context.req.param("checkId"));
    const input = validatePortCheckInput(await context.req.json());
    const { repository } = context.var;
    const current = await repository.getHttpCheck(checkId);
    if (!current || current.siteId !== parseId(context.req.param("siteId")) || current.kind !== "port") {
      return context.json({ error: "Port check not found" }, 404);
    }
    return context.json({ check: await repository.updateHttpCheck(checkId, input) });
  });

  return routes;
}
