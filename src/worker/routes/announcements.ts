import { Hono } from "hono";
import type { AppContext } from "../context";
import { AnnouncementStore } from "../db/announcement-store";
import { announcementSchema, isActive, type Announcement } from "../domain/announcements";
import { InputError, parseInput } from "../domain/settings";
import { parseId } from "./params";

const describe = (announcement: Announcement) => ({
  ...announcement,
  active: isActive(announcement, new Date()),
});

export function createAnnouncementsRoutes() {
  const routes = new Hono<AppContext>();
  const notFound = { error: "Announcement not found" };

  function requireFutureEnd(endsAt: string | null) {
    if (!isActive({ endsAt }, new Date())) throw new InputError("The end must be in the future");
  }

  routes.get("/", async (context) => {
    const announcements = await new AnnouncementStore(context.env.DB).list();
    return context.json({ announcements: announcements.map(describe) });
  });

  routes.post("/", async (context) => {
    const input = parseInput(announcementSchema, await context.req.json());
    requireFutureEnd(input.endsAt);
    return context.json(describe(await new AnnouncementStore(context.env.DB).create(input)), 201);
  });

  routes.put("/:id", async (context) => {
    const store = new AnnouncementStore(context.env.DB);
    const existing = await store.get(parseId(context.req.param("id")));
    if (!existing) return context.json(notFound, 404);
    const input = parseInput(announcementSchema, await context.req.json());
    // An unchanged end may be over, so an ended announcement can be corrected without coming back.
    if (input.endsAt !== existing.endsAt) requireFutureEnd(input.endsAt);
    const saved = await store.update(existing.id, input);
    return saved ? context.json(describe(saved)) : context.json(notFound, 404);
  });

  routes.post("/:id/end", async (context) => {
    const store = new AnnouncementStore(context.env.DB);
    const now = new Date();
    const existing = await store.get(parseId(context.req.param("id")));
    if (!existing) return context.json(notFound, 404);
    if (!isActive(existing, now)) return context.json({ error: "This announcement has already ended" }, 409);
    const saved = await store.update(existing.id, { endsAt: now.toISOString() }, now);
    return saved ? context.json(describe(saved)) : context.json(notFound, 404);
  });

  routes.delete("/:id", async (context) => {
    await new AnnouncementStore(context.env.DB).delete(parseId(context.req.param("id")));
    return context.body(null, 204);
  });

  return routes;
}
