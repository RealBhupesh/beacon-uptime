const escapeHtml = (value: string) =>
  value.replace(/[&<>"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[character]!);
const escapeMarkdown = (value: string) => value.replace(/\s+/g, " ").replace(/[\\[\]<>*_`&]/g, "\\$&");

/** Ready to paste into a website or a README. */
export function badgeSnippets(origin: string, key: string, name: string, show: "status" | "uptime") {
  const path = `/api/status/badge/${key}.svg${show === "uptime" ? "?show=uptime" : ""}`;
  const alt = `${name}: ${show === "status" ? "current status" : "uptime, last 30 days"}`;
  return {
    path,
    html: `<a href="${origin}/status"><img src="${origin}${path}" alt="${escapeHtml(alt)}"></a>`,
    markdown: `[![${escapeMarkdown(alt)}](${origin}${path})](${origin}/status)`,
  };
}
