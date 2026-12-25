import { Hono } from "hono";
import { DiscoveryService } from "../services/discovery-service";
import { HttpCheckRunner, type HttpCheckResult } from "../services/http-check-runner";
import { SiteIncidentService } from "../services/site-incident-service";
import {
  validateSiteInput,
  validationFields,
  type SiteInput,
  type ValidatedSiteInput,
} from "../domain/validation";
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
      (async (target: { id: number; name?: string; primaryUrl: string }) => {
        const detail = (await context.var.repository.getSiteDetail(target.id)) as
          | {
              site?: { id: number; name: string; primaryUrl: string };
              checks?: Array<{
                id: number;
                siteId: number;
                kind: string;
                name: string;
                url: string;
                method: string;
                headersJson: string;
                body: string | null;
                bodyType: string | null;
                assertionsJson: string;
              }>;
            }
          | null;
        const primary = detail?.checks?.find((check) => check.kind === "primary");
        if (!detail?.site || !primary) throw new Error("Primary check was not created");
        const runner = new HttpCheckRunner(context.var.repository as never, {
          fetch: (request, init) => fetch(request, init),
        });
        const checkedAt = new Date();
        const result = await runner.runOne(
          {
            id: primary.id,
            siteId: primary.siteId,
            name: primary.name,
            url: primary.url,
            method: primary.method as "GET",
            headers: JSON.parse(primary.headersJson),
            secretHeaders: [],
            auth: { type: "none" },
            body: primary.body,
            bodyType: primary.bodyType as null,
            assertions: JSON.parse(primary.assertionsJson),
          },
          {
            checkedAt,
            runKey: `initial:${primary.id}:${checkedAt.toISOString()}`,
            manual: false,
          },
        );
        await new SiteIncidentService(context.var.repository as never).apply({
          siteId: detail.site.id,
          siteName: detail.site.name,
          siteUrl: detail.site.primaryUrl,
          checkId: primary.id,
          checkName: primary.name,
          checkedAt: result.checkedAt,
          state: result.state,
          message: result.message,
        });
        return result satisfies HttpCheckResult;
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
    });
    return site ? context.json(site) : context.json({ error: "Site not found" }, 404);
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
