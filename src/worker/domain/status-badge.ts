import { escapeXml } from "./xml";

export type PublicStatus = "operational" | "degraded" | "outage" | "maintenance" | "unknown";

export interface BadgeSubject {
  label: string;
  status: PublicStatus;
  uptime30d: number | null;
}

const STATES: Record<PublicStatus, { text: string; color: string }> = {
  operational: { text: "operational", color: "#14766a" },
  degraded: { text: "degraded", color: "#8a5a1c" },
  outage: { text: "outage", color: "#c4174f" },
  maintenance: { text: "maintenance", color: "#4434d4" },
  unknown: { text: "no data yet", color: "#5b6b80" },
};

const MAX_LABEL = 40;

/** Estimated, because a Worker cannot measure text. textLength then makes the text fit exactly. */
function textWidth(text: string): number {
  return Math.ceil([...text].reduce((width, character) => width + (character.codePointAt(0)! >= 0x1100 ? 11.5 : 6.6), 0));
}

function reading({ status, uptime30d }: BadgeSubject, show: "status" | "uptime") {
  if (show === "status") return STATES[status];
  if (uptime30d === null) return STATES.unknown;
  return {
    // Never rounds an imperfect record up to 100.
    text: `${(Math.floor(uptime30d * 100) / 100).toFixed(2)}%`,
    color: STATES[uptime30d >= 99.9 ? "operational" : uptime30d >= 99 ? "degraded" : "outage"].color,
  };
}

export function renderBadge(subject: BadgeSubject, show: "status" | "uptime"): string {
  const characters = [...subject.label];
  const name = characters.length > MAX_LABEL ? `${characters.slice(0, MAX_LABEL - 1).join("")}…` : subject.label;
  const label = show === "uptime" ? `${name} uptime 30d` : name;
  const { text, color } = reading(subject, show);
  const [left, right] = [textWidth(label), textWidth(text)];
  const [split, width] = [left + 16, left + right + 32];
  const description = escapeXml(`${label}: ${text}`);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="20" viewBox="0 0 ${width} 20" role="img" aria-label="${description}">`,
    `<title>${description}</title>`,
    `<rect width="${width}" height="20" rx="4" fill="#273951"/>`,
    `<path d="M${split} 0H${width - 4}a4 4 0 0 1 4 4V16a4 4 0 0 1-4 4H${split}z" fill="${color}"/>`,
    `<g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11">`,
    `<text x="8" y="14" textLength="${left}" lengthAdjust="spacingAndGlyphs">${escapeXml(label)}</text>`,
    `<text x="${split + 8}" y="14" textLength="${right}" lengthAdjust="spacingAndGlyphs">${escapeXml(text)}</text>`,
    `</g></svg>`,
  ].join("");
}
