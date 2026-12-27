import { Hono } from "hono";
import { DiscoveryService } from "../services/discovery-service";
import type { D1Repository } from "../db/repository";
import { checkOptions } from "../scheduled";
import { executeDueChecks } from "../services/check-executor";
import {
  validateSiteInput,
  validationFields,
  type SiteInput,
  type ValidatedSiteInput,
} from "../domain/validation";
import { bulkEnabledSchema } from "../domain/organize";
import { parseInput } from "../domain/settings";
import type { Env } from "../types";
import { parseId, readEnabled } from "./params";

export interface SitesRouteRepository {
  listSites(): Promise<unknown[]>;
  createSite(input: {
    name: string;
    primaryUrl: string;
    certificateWarningDays?: number;
    sandboxHosts?: string[];
    discoveryEnabled?: boolean;
  }): Promise<{ id: number; primaryUrl: string; [key: string]: unknown }>;
  getSiteDetail(id: number): Promise<unknown | null>;
  updateSite(id: number, input: Record<string, unknown>): Promise<unknown>;
  deleteSite(id: number): Promise<void>;
  updateHttpCheck(id: number, input: Record<string, unknown>): Promise<unknown>;
  deleteHttpCheck(id: number): Promise<void>;
  getCheckResult(siteId: number, resultId: number): Promise<unknown>;
  listDiscoveryCandidates(siteId: number): Promise<unknown[]>;
}

type RouteContext = {
  Bindings: Env;
  Variables: { repository: SitesRouteRepository };
};

interface Dependencies {
  discover?: (site: { id: number; primaryUrl: string }) => Promise<unknown>;
  checkPrimary?: (site: {
    id: number;
    name?: string;
    primaryUrl: string;
  }) => Promise<unknown>;
}

function parseSite(
  body: SiteInput,
): { input: ValidatedSiteInput; errors?: never } | { input?: never; errors: Record<string, string[]> } {
  try {
    return { input: validateSiteInput(body) };
  } catch (error) {
    return { errors: validationFields(error) };
  }
}

/** The site already exists at this point, so a failed first look must not be reported as a failed save. */
async function bestEffort<T>(stage: string, task: () => Promise<T>): Promise<T | null> {
  try {
    return await task();
  } catch (error) {
    console.error("Site setup stage failed", { stage, error: String(error) });
    return null;
  }
}

export function createSitesRoutes(dependencies: Dependencies = {}) {
  const routes = new Hono<RouteContext>();

  routes.get("/", async (context) => context.json({ sites: await context.var.repository.listSites() }));

  routes.post("/", async (context) => {
    const { input, errors } = parseSite(await context.req.json());
    if (!input) return context.json({ error: "Validation failed", fields: errors }, 400);
    const site = await context.var.repository.createSite(input);
    const checkPrimary =
      dependencies.checkPrimary ??
      (async (target: { id: number }) => {
        const repository = context.var.repository as unknown as D1Repository;
        const now = new Date();
        const rows = await repository.getPrimaryCheck(target.id);
        const [result] = await executeDueChecks(repository, rows, now, await checkOptions(context.env, now));
        if (!result) throw new Error("Primary check was not created");
        return result;
      });
    const firstCheck = await bestEffort("first check", () => checkPrimary(site));
    const discover =
      dependencies.discover ??
      ((target: { id: number; primaryUrl: string }) =>
        new DiscoveryService(
          context.var.repository as never,
          { fetch: (request, init) => fetch(request, init) },
        ).discover(target));
    const unreachable = (firstCheck as { state?: string } | null)?.state === "down";
    const discovery =
      input.discoveryEnabled && !unreachable
        ? await bestEffort("discovery", () => discover({ id: site.id, primaryUrl: site.primaryUrl }))
        : null;
    return context.json({ site, firstCheck, discovery }, 201);
  });

  routes.get("/:id", async (context) => {
    const detail = await context.var.repository.getSiteDetail(parseId(context.req.param("id")));
    return detail ? context.json(detail) : context.json({ error: "Site not found" }, 404);
  });

  routes.put("/:id", async (context) => {
    const { input, errors } = parseSite(await context.req.json());
    if (!input) return context.json({ error: "Validation failed", fields: errors }, 400);
    const site = await context.var.repository.updateSite(parseId(context.req.param("id")), {
      name: input.name,
      primaryUrl: input.primaryUrl,
      certificateWarningDays: input.certificateWarningDays,
      sandboxHostsJson: JSON.stringify(input.sandboxHosts),
      discoveryEnabled: input.discoveryEnabled,
      slowFactor: input.slowFactor,
      domainMonitoring: input.domainMonitoring,
      dnsAddresses: input.dnsAddresses,
      regionsJson: input.regions && JSON.stringify(input.regions),
      labelsJson: input.labels && JSON.stringify(input.labels),
      checkIntervalMinutes: input.checkIntervalMinutes,
      uptimeTarget: input.uptimeTarget,
    });
    return site ? context.json(site) : context.json({ error: "Site not found" }, 404);
  });

  routes.patch("/enabled", async (context) => {
    const { ids, enabled } = parseInput(bulkEnabledSchema, await context.req.json());
    const repository = context.var.repository as unknown as D1Repository;
    const changed = await repository.setSitesEnabled(ids, enabled);
    return changed
      ? context.json({ changed })
      : context.json({ error: "Nothing was changed because one of these sites no longer exists. Reload the page and try again" }, 404);
  });

  routes.patch("/:id/enabled", async (context) => {
    const enabled = await readEnabled(context.req);
    const site = await context.var.repository.updateSite(parseId(context.req.param("id")), {
      enabled,
    });
    return site ? context.json(site) : context.json({ error: "Site not found" }, 404);
  });

  routes.delete("/:id", async (context) => {
    await context.var.repository.deleteSite(parseId(context.req.param("id")));
    return context.body(null, 204);
  });

  routes.post("/:id/discovery", async (context) => {
    const siteId = parseId(context.req.param("id"));
    const detail = (await context.var.repository.getSiteDetail(siteId)) as
      | { site?: { id: number; primaryUrl: string } }
      | null;
    if (!detail?.site) return context.json({ error: "Site not found" }, 404);
    const discover =
      dependencies.discover ??
      ((target: { id: number; primaryUrl: string }) =>
        new DiscoveryService(
          context.var.repository as never,
          { fetch: (request, init) => fetch(request, init) },
        ).discover(target));
    return context.json(await discover(detail.site));
  });

  routes.get("/:id/results/:resultId", async (context) => {
    const result = await context.var.repository.getCheckResult(
      parseId(context.req.param("id")),
      parseId(context.req.param("resultId")),
    );
    return result ? context.json(result) : context.json({ error: "Result not found" }, 404);
  });

  routes.get("/:id/discovery", async (context) =>
    context.json({ candidates: await context.var.repository.listDiscoveryCandidates(parseId(context.req.param("id"))) }),
  );

  routes.patch("/:id/checks/:checkId/enabled", async (context) => {
    const enabled = await readEnabled(context.req);
    const check = await context.var.repository.updateHttpCheck(parseId(context.req.param("checkId")), {
      enabled,
    });
    return check ? context.json(check) : context.json({ error: "Check not found" }, 404);
  });

  routes.delete("/:id/checks/:checkId", async (context) => {
    await context.var.repository.deleteHttpCheck(parseId(context.req.param("checkId")));
    return context.body(null, 204);
  });

  return routes;
}
