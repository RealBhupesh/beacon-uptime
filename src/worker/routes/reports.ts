import { Hono } from "hono";
import { z } from "zod";
import type { AppContext } from "../context";
import { utcDay } from "../domain/report";
import { historyStart } from "../domain/retention";
import { parseInput } from "../domain/settings";
import { buildReport } from "../services/report";

const day = z
  .string("Choose a first and a last day")
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Write days as YYYY-MM-DD")
  // Rejects days such as 30 February, which would silently roll over into March.
  .refine((value) => !Number.isNaN(Date.parse(value)) && utcDay(Date.parse(value)) === value, "This day does not exist");

const periodSchema = z
  .object({ from: day, to: day })
  .refine(({ from, to }) => from <= to, "The first day must not be after the last day");

export function createReportsRoutes() {
  const routes = new Hono<AppContext>();

  /** For API keys and the Reports page. Viewers may read it: it holds nothing they cannot see elsewhere. */
  routes.get("/", async (context) => {
    const now = new Date();
    const schema = periodSchema
      .refine(({ to }) => to <= utcDay(now), "The last day must not be in the future (days are in UTC)")
      .refine(({ from }) => from >= historyStart(now), `Reports go back 13 months, to ${historyStart(now)}`);
    const period = parseInput(schema, { from: context.req.query("from"), to: context.req.query("to") });
    return context.json(await buildReport(context.env.DB, period, now));
  });

  return routes;
}
