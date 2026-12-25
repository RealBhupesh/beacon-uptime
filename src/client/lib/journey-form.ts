import type { SiteDetailData } from "./api";

type Journey = SiteDetailData["journeys"][number];

export type DraftStep = {
  type: string;
  value: string;
  locatorStrategy: string;
  locatorValue: string;
  locatorName: string;
  secret: boolean;
  secretValue: string;
  /** Name of the value already stored for this step; its content never reaches the browser. */
  savedKey?: string;
};

export const emptyStep = (): DraftStep => ({
  type: "navigate",
  value: "https://",
  locatorStrategy: "label",
  locatorValue: "",
  locatorName: "",
  secret: false,
  secretValue: "",
});

export function journeyToSteps(journey: Journey): DraftStep[] {
  return journey.steps.map(({ configJson }) => {
    const step = JSON.parse(configJson) as {
      type: string;
      url?: string;
      value?: string;
      secretKey?: string;
      locator?: { strategy: string; value: string; name?: string };
    };
    return {
      ...emptyStep(),
      type: step.type,
      value: step.url ?? step.value ?? "",
      locatorStrategy: step.locator?.strategy ?? "label",
      locatorValue: step.locator?.value ?? "",
      locatorName: step.locator?.name ?? "",
      secret: Boolean(step.secretKey),
      savedKey: step.secretKey,
    };
  });
}

export function stepsToPayload(steps: DraftStep[]) {
  const secrets: Record<string, string> = {};
  const taken = new Set(steps.map((step) => step.savedKey));
  const payload = steps.map((step, index) => {
    const locator = {
      strategy: step.locatorStrategy,
      value: step.locatorValue,
      ...(step.locatorStrategy === "role" && step.locatorName ? { name: step.locatorName } : {}),
    };
    switch (step.type) {
      case "navigate":
        return { type: step.type, url: step.value };
      case "click":
      case "waitFor":
      case "assertVisible":
        return { type: step.type, locator };
      case "select":
        return { type: step.type, locator, value: step.value };
      case "fill": {
        if (!step.secret) return { type: step.type, locator, value: step.value };
        let secretKey = step.savedKey;
        // Steps move when others are removed, so a position may already name another step's saved value.
        for (let suffix = index; !secretKey; suffix += 1) {
          if (!taken.has(`step_${suffix}`)) secretKey = `step_${suffix}`;
        }
        taken.add(secretKey);
        if (step.secretValue) secrets[secretKey] = step.secretValue;
        return { type: step.type, locator, secretKey };
      }
      default:
        return { type: step.type, value: step.value };
    }
  });
  return { steps: payload, secrets };
}
