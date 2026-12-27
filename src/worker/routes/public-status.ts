import { Hono, type MiddlewareHandler } from "hono";
import type { AppContext } from "../context";
import { renderBadge } from "../domain/status-badge";
import { renderFeed } from "../domain/status-feed";
import { publicStatus } from "../services/status-page";

// Neither document needs to load or run anything, even if opened directly.
const INERT = "default-src 'none'; frame-ancestors 'none'; sandbox";

/** Badges are images on other people's pages. Every other response stays same-origin. */
export const allowEmbedding: MiddlewareHandler<AppContext> = async (context, next) => {
  await next();
  if (context.res.ok) context.res.headers.set("cross-origin-resource-policy", "cross-origin");
};

/** Unauthenticated on purpose, and answers only once the owner has published the page. */
export function createPublicStatusRoutes() {
  const routes = new Hono<AppContext>();
  const notFound = { error: "There is no public status page here" };

  routes.get("/", async (context) => {
    const status = await publicStatus(context.env.DB);
    if (!status) return context.json(notFound, 404);
    context.header("cache-control", "public, max-age=15");
    return context.json(status.page);
  });

  routes.get("/feed.xml", async (context) => {
    const status = await publicStatus(context.env.DB);
    if (!status) return context.json(notFound, 404);
    return context.body(renderFeed(status.feed, new URL(context.req.url).origin), 200, {
      "cache-control": "public, max-age=60",
      "content-security-policy": INERT,
      "content-type": "application/atom+xml; charset=utf-8",
    });
  });

  routes.get("/badge/:file{[a-z0-9]+\\.svg}", async (context) => {
    const status = await publicStatus(context.env.DB);
    const key = context.req.param("file").slice(0, -".svg".length);
    const subject = key === "overall" ? status?.overall : status?.sites.get(key);
    // An unpublished site gets the same answer as one that never existed.
    if (!subject) return context.json(notFound, 404);
    return context.body(renderBadge(subject, context.req.query("show") === "uptime" ? "uptime" : "status"), 200, {
      "cache-control": "public, max-age=60",
      "content-security-policy": INERT,
      "content-type": "image/svg+xml; charset=utf-8",
    });
  });

  return routes;
}
