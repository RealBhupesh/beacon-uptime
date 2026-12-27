import { Hono } from "hono";
import { z } from "zod";
import type { AppContext } from "../context";
import { InsightStore } from "../db/insight-store";
import { MaintenanceStore } from "../db/maintenance-store";
import { SettingsStore } from "../db/settings-store";
import { describeWindow, maintenanceSchema } from "../domain/maintenance";
import { alertSettingsSchema, parseInput, statusPageSchema } from "../domain/settings";
import { parseId, readEnabled } from "./params";

const acknowledgeSchema = z.object({ acknowledged: z.boolean() });
const causeSchema = z.object({ rootCause: z.string().trim().max(1000, "Causes can have at most 1,000 characters") });
const noteSchema = z.object({
  body: z.string().trim().min(1, "Write a note first").max(2000, "Notes can have at most 2,000 characters"),
  public: z.boolean().default(false),
});

export function createIncidentsRoutes() {
  const routes = new Hono<AppContext>();
  const notFound = { error: "Incident not found" };

  routes.use("/:id/*", async (context, next) => {
    const incident = await new InsightStore(context.env.DB).getIncident(parseId(context.req.param("id")));
    return incident ? next() : context.json(notFound, 404);
  });

  routes.post("/:id/acknowledge", async (context) => {
    const { acknowledged } = parseInput(acknowledgeSchema, await context.req.json());
    await new InsightStore(context.env.DB).acknowledge(
      parseId(context.req.param("id")),
      acknowledged ? context.var.principal.name : null,
    );
    return context.json({ acknowledged });
  });

  routes.put("/:id/cause", async (context) => {
    const { rootCause } = parseInput(causeSchema, await context.req.json());
    await new InsightStore(context.env.DB).setRootCause(parseId(context.req.param("id")), rootCause || null);
    return context.json({ rootCause: rootCause || null });
  });

  routes.post("/:id/notes", async (context) => {
    const note = parseInput(noteSchema, await context.req.json());
    await new InsightStore(context.env.DB).addNote(parseId(context.req.param("id")), {
      ...note,
      author: context.var.principal.name,
    });
    return context.json({ added: true }, 201);
  });

  routes.delete("/:id/notes/:noteId", async (context) => {
    await new InsightStore(context.env.DB).deleteNote(parseId(context.req.param("id")), parseId(context.req.param("noteId")));
    return context.body(null, 204);
  });

  return routes;
}

export function createMaintenanceRoutes() {
  const routes = new Hono<AppContext>();
  const notFound = { error: "Maintenance window not found" };

  routes.get("/", async (context) => {
    const now = new Date();
    const windows = await new MaintenanceStore(context.env.DB).list();
    return context.json({ windows: windows.map((window) => describeWindow(window, now)) });
  });

  routes.post("/", async (context) => {
    const input = parseInput(maintenanceSchema, await context.req.json());
    const window = await new MaintenanceStore(context.env.DB).create(input);
    return context.json(describeWindow(window, new Date()), 201);
  });

  routes.put("/:id", async (context) => {
    const input = parseInput(maintenanceSchema, await context.req.json());
    const window = await new MaintenanceStore(context.env.DB).update(parseId(context.req.param("id")), input);
    return window ? context.json(describeWindow(window, new Date())) : context.json(notFound, 404);
  });

  routes.patch("/:id/enabled", async (context) => {
    const window = await new MaintenanceStore(context.env.DB).setEnabled(
      parseId(context.req.param("id")),
      await readEnabled(context.req),
    );
    return window ? context.json(describeWindow(window, new Date())) : context.json(notFound, 404);
  });

  routes.delete("/:id", async (context) => {
    await new MaintenanceStore(context.env.DB).delete(parseId(context.req.param("id")));
    return context.body(null, 204);
  });

  return routes;
}

export function createSettingsRoutes() {
  const routes = new Hono<AppContext>();
  const statusInput = statusPageSchema.extend({ siteIds: z.array(z.number().int().positive()).max(100).default([]) });

  routes.get("/alerts", async (context) => {
    const { reminderMinutes, summary } = await new SettingsStore(context.env.DB).alerts();
    return context.json({ reminderMinutes, summary });
  });

  routes.put("/alerts", async (context) => {
    const settings = parseInput(alertSettingsSchema, await context.req.json());
    await new SettingsStore(context.env.DB).saveAlerts(settings);
    return context.json(settings);
  });

  routes.get("/status-page", async (context) => {
    const [settings, sites] = await Promise.all([
      new SettingsStore(context.env.DB).statusPage(),
      context.env.DB.prepare("SELECT id, name, status_visible AS visible, status_key AS badgeKey FROM sites ORDER BY name").all<{ id: number; name: string; visible: number; badgeKey: string | null }>(),
    ]);
    return context.json({ ...settings, sites: sites.results.map((site) => ({ ...site, visible: site.visible === 1 })) });
  });

  routes.put("/status-page", async (context) => {
    const { siteIds, ...settings } = parseInput(statusInput, await context.req.json());
    // The selection goes first, so publishing never briefly shows a site that was just taken off.
    await new InsightStore(context.env.DB).setPublishedSites(siteIds);
    await new SettingsStore(context.env.DB).saveStatusPage(settings);
    return context.json({ ...settings, siteIds });
  });

  return routes;
}
