import { escapeXml } from "./xml";

export interface FeedEntry {
  uuid: string;
  title: string;
  category: string;
  published: string;
  updated: string;
  /** Plain text; line breaks are kept. */
  paragraphs: string[];
}

export interface StatusFeed {
  title: string;
  description: string;
  updated: string;
  entries: FeedEntry[];
}

export const feedTime = (value: string) => `${value.slice(0, 16).replace("T", " ")} UTC`;

/** The same source always gives the same id, and nobody can turn the id back into the source. */
export async function stableUuid(source: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source)));
  digest[6] = (digest[6] & 0x0f) | 0x80;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = [...digest.slice(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

function entryXml(entry: FeedEntry, page: string): string {
  const html = entry.paragraphs.map((text) => `<p>${escapeXml(text).replace(/\r?\n/g, "<br>")}</p>`).join("");
  return `  <entry>
    <id>urn:uuid:${entry.uuid}</id>
    <title>${escapeXml(entry.title)}</title>
    <link rel="alternate" type="text/html" href="${page}"/>
    <category term="${escapeXml(entry.category)}"/>
    <published>${entry.published}</published>
    <updated>${entry.updated}</updated>
    <content type="html">${escapeXml(html)}</content>
  </entry>
`;
}

export function renderFeed(feed: StatusFeed, origin: string): string {
  const page = escapeXml(`${origin}/status`);
  const self = escapeXml(`${origin}/api/status/feed.xml`);
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>${self}</id>
  <title>${escapeXml(feed.title)}</title>
${feed.description ? `  <subtitle>${escapeXml(feed.description)}</subtitle>\n` : ""}  <link rel="self" type="application/atom+xml" href="${self}"/>
  <link rel="alternate" type="text/html" href="${page}"/>
  <author><name>${escapeXml(feed.title)}</name></author>
  <updated>${feed.updated}</updated>
${feed.entries.map((entry) => entryXml(entry, page)).join("")}</feed>
`;
}
