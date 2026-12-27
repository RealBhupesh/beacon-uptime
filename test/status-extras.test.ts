import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { badgeSnippets } from "../src/client/lib/badges";
import { app } from "../src/worker";
import { D1Repository } from "../src/worker/db/repository";
import { describeActivity } from "../src/worker/domain/activity";
import { createPasswordHash } from "../src/worker/domain/auth";
import { renderBadge } from "../src/worker/domain/status-badge";
import { stableUuid } from "../src/worker/domain/status-feed";
import { escapeXml } from "../src/worker/domain/xml";
import { forgetStatusPage, publicStatus } from "../src/worker/services/status-page";
import type { Env } from "../src/worker/types";
import { applyMigration, createDatabase, migrationFiles } from "./support/database";

const MIGRATION = "0009_status_page_extras.sql";
const password = "correct horse battery staple";
let env: Env;
let dispose: () => Promise<void>;
let cookie: string;

function send(path: string, method = "GET", body?: unknown, headers: Record<string, string> = { cookie }) {
  return app.request(
    `https://beacon.test${path}`,
    { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) },
    env,
  );
}
/** As a visitor of another site: no session. */
const visit = (path: string) => send(path, "GET", undefined, {});
const site = (name: string) => new D1Repository(env.DB).createSite({ name, primaryUrl: `https://secret-${name.length}.example/` });
const publish = (siteIds: number[], enabled = true, title = "Acme status") =>
  send("/api/settings/status-page", "PUT", { enabled, title, description: "", siteIds });
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const badgeKey = (id: number) => env.DB.prepare("SELECT status_key FROM sites WHERE id = ?1").bind(id).first<string>("status_key");
const announce = async (patch: object = {}) =>
  (await send("/api/announcements", "POST", { name: "Payments delayed", body: "We are on it", severity: "warning", endsAt: null, ...patch })).json<{ id: number }>();
const entries = (xml: string) => xml.split("<entry>").slice(1);
const field = (xml: string, name: string) => xml.match(new RegExp(`<${name}[^>]*>([^<]*)</${name}>`))?.[1];

beforeAll(async () => {
  const created = await createDatabase();
  dispose = created.dispose;
  env = {
    ADMIN_PASSWORD_HASH: await createPasswordHash(password, new Uint8Array(16).fill(9)),
    SESSION_SECRET: "a-secret-long-enough-for-test-signatures",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
    DB: created.database,
    ASSETS: { fetch: async () => new Response("asset") } as unknown as Fetcher,
    RESEND_API_KEY: "", ALERT_EMAIL: "", ALERT_FROM: "",
  };
  const response = await send("/api/auth/login", "POST", { password }, {});
  cookie = response.headers.get("set-cookie")!.split(";")[0];
});
afterAll(() => dispose());
beforeEach(async () => {
  await env.DB.batch(["sites", "system_state", "status_announcements", "users", "audit_log"].map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  forgetStatusPage();
});

describe("migration", () => {
  it("gives existing sites distinct keys without changing them", async () => {
    const older = await createDatabase(migrationFiles.filter((name) => name < MIGRATION));
    try {
      const insert = older.database.prepare("INSERT INTO sites (name, primary_url, created_at, updated_at) VALUES (?1, 'https://a.example/', 'x', 'x')");
      await older.database.batch([insert.bind("A"), insert.bind("B")]);
      await applyMigration(older.database, MIGRATION);
      const { results } = await older.database.prepare("SELECT name, status_key FROM sites ORDER BY name").all<{ name: string; status_key: string }>();
      expect(results.map((row) => row.name)).toEqual(["A", "B"]);
      expect(results.every((row) => /^[0-9a-f]{16}$/.test(row.status_key))).toBe(true);
      expect(results[0].status_key).not.toBe(results[1].status_key);
    } finally {
      await older.dispose();
    }
  });
});

describe("announcements", () => {
  it("are posted, edited, ended, deleted and logged", async () => {
    await publish([(await site("Shop")).id]);
    const { id } = await announce();
    const shown = async () => (await visit("/api/status")).json<{ overall: string; announcements: Array<Record<string, unknown>> }>();
    expect((await shown()).announcements).toMatchObject([{ name: "Payments delayed", body: "We are on it", severity: "warning", endsAt: null }]);
    expect(Object.keys((await shown()).announcements[0]).sort()).toEqual(["body", "createdAt", "endsAt", "name", "severity", "updatedAt"]);

    expect((await send(`/api/announcements/${id}`, "PUT", { name: "Payments down", body: "Still on it", severity: "outage" })).status).toBe(200);
    expect((await shown()).announcements).toMatchObject([{ name: "Payments down" }]);
    expect((await send(`/api/announcements/${id}/end`, "POST")).status).toBe(200);
    expect((await shown()).announcements).toEqual([]);
    expect((await send(`/api/announcements/${id}/end`, "POST")).status).toBe(409);
    expect((await send(`/api/announcements/${id}`, "DELETE")).status).toBe(204);
    expect(await (await send("/api/announcements")).json()).toEqual({ announcements: [] });

    const { results } = await env.DB.prepare("SELECT action, target FROM audit_log WHERE action LIKE '%announcement' ORDER BY id").all();
    expect(results).toEqual([
      { action: "Added announcement", target: "Payments delayed" },
      { action: "Changed announcement", target: "Payments delayed" },
      { action: "Ended announcement", target: "Payments down" },
      { action: "Deleted announcement", target: "Payments down" },
    ]);
    expect(describeActivity("POST", "/api/announcements/3/end")?.action).toBe("Ended announcement");
  });

  it("change the headline only when they report an outage", async () => {
    const { id } = await site("Shop");
    await env.DB.prepare("UPDATE sites SET current_status = 'healthy'").run();
    await publish([id]);
    const overall = async () => (await (await visit("/api/status")).json<{ overall: string }>()).overall;
    await announce();
    expect(await overall()).toBe("operational");
    await announce({ severity: "outage" });
    const page = await (await visit("/api/status")).json<{ overall: string; sites: Array<{ status: string }>; announcements: Array<{ severity: string }> }>();
    expect(page.overall).toBe("outage");
    expect(page.sites[0].status).toBe("operational");
    expect(page.announcements.map((entry) => entry.severity)).toEqual(["outage", "warning"]);
    expect(await (await visit("/api/status/badge/overall.svg")).text()).toContain("Acme status: outage");
  });

  it("disappear at their planned end", async () => {
    await publish([]);
    await announce({ severity: "outage", endsAt: new Date(Date.now() + 3_600_000).toISOString() });
    const later = await publicStatus(env.DB, new Date(Date.now() + 2 * 3_600_000));
    expect(later?.page).toMatchObject({ overall: "unknown", announcements: [] });
    expect(later?.feed.entries[0].paragraphs[1]).toMatch(/^Ended .* UTC\.$/);
  });

  it("reject unusable input, but let an ended one be corrected", async () => {
    const attempt = async (patch: object) => {
      const response = await send("/api/announcements", "POST", { name: "A", body: "B", severity: "info", ...patch });
      return [response.status, (await response.json<{ error: string }>()).error];
    };
    expect(await attempt({ name: " " })).toEqual([400, "Enter a title"]);
    expect(await attempt({ body: "" })).toEqual([400, "Write the message"]);
    expect(await attempt({ severity: "panic" })).toEqual([400, "Choose info, warning or outage"]);
    expect(await attempt({ endsAt: "soon" })).toEqual([400, "Enter when the announcement ends, or leave it empty"]);
    expect(await attempt({ endsAt: hoursAgo(1) })).toEqual([400, "The end must be in the future"]);
    const { id } = await announce();
    const { endsAt } = await (await send(`/api/announcements/${id}/end`, "POST")).json<{ endsAt: string }>();
    expect((await send(`/api/announcements/${id}`, "PUT", { name: "Fixed", body: "B", severity: "info", endsAt })).status).toBe(200);
    expect((await send(`/api/announcements/${id}`, "PUT", { name: "Fixed", body: "B", severity: "info", endsAt: hoursAgo(1) })).status).toBe(400);
    expect((await send("/api/announcements/999", "PUT", { name: "A", body: "B", severity: "info" })).status).toBe(404);
  });

  it("can be read but not changed by viewers, and not at all by visitors", async () => {
    await announce();
    await send("/api/access/users", "POST", { name: "Vic", username: "vic", role: "viewer", password: "a long enough password" });
    const login = await send("/api/auth/login", "POST", { username: "vic", password: "a long enough password" }, {});
    const viewer = { cookie: login.headers.get("set-cookie")!.split(";")[0] };
    expect((await send("/api/announcements", "GET", undefined, viewer)).status).toBe(200);
    expect((await send("/api/announcements", "POST", { name: "A", body: "B", severity: "info" }, viewer)).status).toBe(403);
    expect((await visit("/api/announcements")).status).toBe(401);
  });

  it("stop at 50", async () => {
    const insert = env.DB.prepare("INSERT INTO status_announcements (uid, name, body, severity, created_at, updated_at) VALUES (?1, 'A', 'B', 'info', 'x', 'x')");
    await env.DB.batch(Array.from({ length: 50 }, (_, index) => insert.bind(String(index))));
    expect((await send("/api/announcements", "POST", { name: "A", body: "B", severity: "info" })).status).toBe(409);
  });
});

describe("public documents", () => {
  it("answer 404 until published, and for sites that are not on the page", async () => {
    const shown = await site("Shop");
    const hidden = await site("Internal");
    await publish([shown.id], false);
    const [shownKey, hiddenKey] = [await badgeKey(shown.id), await badgeKey(hidden.id)];
    const paths = ["/api/status", "/api/status/feed.xml", "/api/status/badge/overall.svg", `/api/status/badge/${shownKey}.svg`];
    for (const path of paths) expect((await visit(path)).status, path).toBe(404);
    await publish([shown.id]);
    for (const path of paths) expect((await visit(path)).status, path).toBe(200);
    for (const key of [hiddenKey, shown.id, "nothing"]) {
      const response = await visit(`/api/status/badge/${key}.svg`);
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("keep a site's key when it is taken off the page and renamed", async () => {
    const { id } = await site("Shop");
    await publish([id]);
    const key = await badgeKey(id);
    expect(key).toMatch(/^[0-9a-f]{16}$/);
    await publish([]);
    await publish([id]);
    expect(await badgeKey(id)).toBe(key);
  });

  it("let other sites embed badges and nothing else", async () => {
    await publish([(await site("Shop")).id]);
    const badge = await visit("/api/status/badge/overall.svg");
    expect(Object.fromEntries(badge.headers)).toMatchObject({
      "content-type": "image/svg+xml; charset=utf-8",
      "cross-origin-resource-policy": "cross-origin",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
      "cache-control": "public, max-age=60",
    });
    for (const path of ["/api/status", "/api/status/feed.xml", "/api/status/badge/nothing.svg", "/api/announcements"]) {
      expect((await send(path)).headers.get("cross-origin-resource-policy"), path).toBe("same-origin");
    }
  });

  it("describe incidents in the feed without revealing anything private", async () => {
    const shop = await site("Shop & <Co>");
    const hidden = await site("Internal");
    await publish([shop.id]);
    const opened = hoursAgo(5);
    const closed = hoursAgo(3);
    const note = hoursAgo(1);
    const incident = "INSERT INTO site_incidents (id, site_id, opened_at, latest_failure_at, closed_at, cause, opening_message) VALUES (?1, ?2, ?3, ?3, ?4, 'SECRETCAUSE', 'SECRETMESSAGE')";
    const addNote = "INSERT INTO incident_notes (incident_id, author, body, public, created_at) VALUES (?1, 'SECRETAUTHOR', ?2, ?3, ?4)";
    await env.DB.batch([
      env.DB.prepare(incident).bind(4711, shop.id, opened, closed),
      env.DB.prepare(incident).bind(4712, hidden.id, opened, null),
      env.DB.prepare(incident).bind(4713, shop.id, hoursAgo(24 * 20), hoursAgo(24 * 19)),
      env.DB.prepare(addNote).bind(4711, "Fixed <b>it</b>\u0007\nfor good", 1, note),
      env.DB.prepare(addNote).bind(4711, "SECRETNOTE", 0, hoursAgo(0.5)),
    ]);
    forgetStatusPage();
    const response = await visit("/api/status/feed.xml");
    const xml = await response.text();
    expect(response.headers.get("content-type")).toBe("application/atom+xml; charset=utf-8");
    expect(xml).not.toMatch(/SECRET|secret-|4711|Internal/);
    expect(xml).not.toContain("\u0007");
    expect(entries(xml)).toHaveLength(1);
    const [entry] = entries(xml);
    expect(field(entry, "title")).toBe("Shop &amp; &lt;Co&gt;: outage resolved");
    expect(field(entry, "published")).toBe(opened);
    // The private note is newer and must not even show in the time.
    expect(field(entry, "updated")).toBe(note);
    expect(field(entry, "content")).toContain("Fixed &amp;lt;b&amp;gt;it&amp;lt;/b&amp;gt;&lt;br&gt;for good");
    expect(xml).toContain('<link rel="self" type="application/atom+xml" href="https://beacon.test/api/status/feed.xml"/>');

    const id = field(entry, "id");
    expect(id).toMatch(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    await env.DB.prepare("UPDATE sites SET name = 'Renamed' WHERE id = ?1").bind(shop.id).run();
    forgetStatusPage();
    expect(field(entries(await (await visit("/api/status/feed.xml")).text())[0], "id")).toBe(id);
  });

  it("keep an announcement's feed id across changes, and move its time", async () => {
    await publish([]);
    const { id } = await announce();
    const read = async () => {
      const xml = await (await visit("/api/status/feed.xml")).text();
      return { feed: field(xml, "updated"), id: field(entries(xml)[0], "id"), updated: field(entries(xml)[0], "updated"), published: field(entries(xml)[0], "published") };
    };
    const before = await read();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await send(`/api/announcements/${id}/end`, "POST");
    const after = await read();
    expect(after.id).toBe(before.id);
    expect(after.published).toBe(before.published);
    expect(after.updated! > before.updated!).toBe(true);
    expect(after.feed).toBe(after.updated);
  });

  it("give an empty feed a time that stands still", async () => {
    await publish([]);
    const first = await (await visit("/api/status/feed.xml")).text();
    forgetStatusPage();
    expect(await (await visit("/api/status/feed.xml")).text()).toBe(first);
  });

  it("answer a crowd from one set of queries", async () => {
    const { id } = await site("Shop");
    await publish([id]);
    const key = await badgeKey(id);
    let queries = 0;
    const counted = new Proxy(env.DB, {
      get: (target, name) => {
        if (name === "prepare" || name === "batch") queries += 1;
        const value: unknown = Reflect.get(target, name);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const crowd = ["", "/feed.xml", "/badge/overall.svg", `/badge/${key}.svg`];
    const load = () => Promise.all(crowd.map((path) => app.request(`https://beacon.test/api/status${path}`, {}, { ...env, DB: counted })));
    forgetStatusPage();
    expect((await load()).map((response) => response.status)).toEqual([200, 200, 200, 200]);
    const once = queries;
    await load();
    expect(once).toBeGreaterThan(0);
    expect(queries).toBe(once);
  });
});

describe("rendering", () => {
  it("escapes markup and drops characters XML does not allow", () => {
    expect(escapeXml(`<a b="c">&'\u0000\u001b\ufffe\ud800x\t\n😀`)).toBe("&lt;a b=&quot;c&quot;&gt;&amp;&#39;x\t\n😀");
  });

  it("draws badges that never overstate the uptime or break out of the image", () => {
    const badge = renderBadge({ label: '<script>"x"</script>', status: "operational", uptime30d: 99.999 }, "uptime");
    expect(badge).toContain("99.99%");
    expect(badge).not.toContain("<script");
    expect(renderBadge({ label: "Shop", status: "unknown", uptime30d: null }, "uptime")).toContain("no data yet");
    expect(renderBadge({ label: "Shop", status: "operational", uptime30d: 100 }, "status")).toContain("Shop: operational");
    expect(renderBadge({ label: "😀".repeat(80), status: "degraded", uptime30d: 1 }, "status")).toContain(`${"😀".repeat(39)}…`);
  });

  it("derives the same feed id from the same incident only", async () => {
    expect(await stableUuid("a")).toBe(await stableUuid("a"));
    expect(await stableUuid("a")).not.toBe(await stableUuid("b"));
  });

  it("offers snippets that survive awkward names", () => {
    const { html, markdown } = badgeSnippets("https://b.test", "ab12", 'A "B" [c] <d>', "uptime");
    expect(html).toBe('<a href="https://b.test/status"><img src="https://b.test/api/status/badge/ab12.svg?show=uptime" alt="A &quot;B&quot; [c] &lt;d&gt;: uptime, last 30 days"></a>');
    expect(markdown).toBe('[![A "B" \\[c\\] \\<d\\>: uptime, last 30 days](https://b.test/api/status/badge/ab12.svg?show=uptime)](https://b.test/status)');
  });
});
