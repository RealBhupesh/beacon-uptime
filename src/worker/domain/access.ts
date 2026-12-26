import { z } from "zod";

export type Role = "admin" | "viewer";

/** Whoever is making a request: the owner, a team member or an API key. */
export interface Principal {
  kind: "owner" | "user" | "key";
  id: number | null;
  name: string;
  role: Role;
}

export const MAX_USERS = 20;
export const MAX_API_KEYS = 20;

const role = z.enum(["admin", "viewer"], "Choose a role");
export const passwordSchema = z.string("Enter a password").min(12, "Passwords need at least 12 characters").max(1024);

export const userSchema = z.object({
  username: z
    .string("Enter a username")
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9][a-z0-9._-]{1,39}$/, "Usernames need 2 to 40 letters, digits, dots, dashes or underscores")
    .refine((value) => value !== "owner", "That username is reserved"),
  name: z.string("Enter a name").trim().min(1, "Name is required").max(80, "Name must be at most 80 characters"),
  role,
  password: passwordSchema,
});

export const userUpdateSchema = z.object({
  name: userSchema.shape.name.optional(),
  role: role.optional(),
  enabled: z.boolean().optional(),
  password: passwordSchema.optional(),
});

export const apiKeySchema = z.object({
  name: z.string("Enter a name").trim().min(1, "Name is required").max(80, "Name must be at most 80 characters"),
  role,
});

export function createApiKey(): string {
  const random = crypto.getRandomValues(new Uint8Array(24));
  return `bcn_${Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** The key has 192 random bits, so a plain hash is enough; there is nothing to guess. */
export async function hashApiKey(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
