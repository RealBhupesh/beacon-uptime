import type { Region } from "../domain/regions";
import type { Env } from "../types";
import { HttpCheckRunner, type ExecutableHttpCheck, type HttpCheckResult } from "./http-check-runner";

const PROBE_TIMEOUT_MS = 15_000;

export type ProbeOutcome = Pick<HttpCheckResult, "state" | "message">;
export type ConfirmFrom = (check: ExecutableHttpCheck, region: Region) => Promise<ProbeOutcome>;

/**
 * Repeats one check from the place its instance was created in. It keeps no state, and is only
 * reachable through the Worker's own binding.
 */
export class RegionProbe {
  async fetch(request: Request): Promise<Response> {
    const check = await request.json<ExecutableHttpCheck>();
    const { state, message } = await new HttpCheckRunner(
      { recordHttpCheckResult: async () => true },
      { fetch: (input, init) => fetch(input, init) },
    ).probe(check);
    return Response.json({ state, message } satisfies ProbeOutcome);
  }
}

export function regionConfirmation(env: Env): ConfirmFrom | undefined {
  const namespace = env.REGION_PROBE;
  if (!namespace) return undefined;
  return async (check, region) => {
    // The hint only counts when an instance is first created, so the region is part of its name.
    const stub = namespace.get(namespace.idFromName(`probe:${region}`), { locationHint: region });
    const response = await stub.fetch("https://probe.internal/", {
      method: "POST",
      body: JSON.stringify(check),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Probe answered with HTTP ${response.status}`);
    return response.json<ProbeOutcome>();
  };
}
