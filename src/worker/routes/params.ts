import { HTTPException } from "hono/http-exception";

export function parseId(value: string | undefined): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new HTTPException(400, { message: "Invalid id" });
  return parsed;
}

export async function readEnabled(request: { json(): Promise<unknown> }): Promise<boolean> {
  const body = (await request.json()) as { enabled?: unknown } | null;
  if (typeof body?.enabled !== "boolean") {
    throw new HTTPException(400, { message: "enabled must be true or false" });
  }
  return body.enabled;
}
