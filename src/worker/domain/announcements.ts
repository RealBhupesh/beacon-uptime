import { z } from "zod";

export const MAX_ANNOUNCEMENTS = 50;

export const announcementSchema = z.object({
  name: z.string("Enter a title").trim().min(1, "Enter a title").max(120, "The title can have at most 120 characters"),
  body: z.string("Write the message").trim().min(1, "Write the message").max(2000, "The message can have at most 2,000 characters"),
  severity: z.enum(["info", "warning", "outage"], "Choose info, warning or outage"),
  endsAt: z.iso
    .datetime({ offset: true, error: "Enter when the announcement ends, or leave it empty" })
    .transform((value) => new Date(value).toISOString())
    .nullable()
    .default(null),
});

export type AnnouncementInput = z.output<typeof announcementSchema>;

export interface Announcement extends AnnouncementInput {
  id: number;
  /** Identifies the announcement in the public feed. */
  uid: string;
  createdAt: string;
  updatedAt: string;
}

export function isActive(announcement: Pick<Announcement, "endsAt">, now: Date): boolean {
  return announcement.endsAt === null || Date.parse(announcement.endsAt) > now.getTime();
}
