import { CircleAlert, Info, TriangleAlert } from "lucide-react";
import type { Announcement } from "./api";

export const severities = {
  info: { label: "Information", tone: "unknown", icon: Info },
  warning: { label: "Warning", tone: "degraded", icon: TriangleAlert },
  outage: { label: "Outage", tone: "down", icon: CircleAlert },
} satisfies Record<Announcement["severity"], object>;
