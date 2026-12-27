import { describe, expect, it } from "vitest";
import type { SiteDetailData } from "../src/client/lib/api";
import { checkToForm, emptyCheckForm, formToPayload } from "../src/client/lib/check-form";
import { splitSeconds, formatSeconds } from "../src/client/lib/format";
import { emptyStep, journeyToSteps, stepsToPayload } from "../src/client/lib/journey-form";

const check = {
  name: "Orders", url: "https://shop.example/orders", method: "POST", body: "a=1", bodyType: "form",
  headersJson: '[{"name":"accept","value":"text/html"}]', credentialsConfigured: true,
  assertionsJson: JSON.stringify([
    { type: "json", path: "ok", value: true, critical: true },
    { type: "status", min: 201, max: 201, critical: false },
    { type: "latency", maxMs: 900, critical: true },
  ]),
} as SiteDetailData["checks"][number];

describe("API test form", () => {
  it("round-trips a test without losing settings the form cannot show", () => {
    const payload = formToPayload(checkToForm(check), check);
    expect(payload).toMatchObject({
      name: "Orders", method: "POST", body: "a=1", bodyType: "form", headers: [{ name: "accept", value: "text/html" }],
    });
    expect([...payload.assertions].sort((a, b) => a.type.localeCompare(b.type))).toEqual(
      [...JSON.parse(check.assertionsJson)].sort((a, b) => a.type.localeCompare(b.type)),
    );
    // Absent, not empty: empty credentials would delete the saved ones.
    expect(payload).not.toHaveProperty("auth");
    expect(payload).not.toHaveProperty("secretHeaders");
  });

  it("sends credentials when they are replaced or removed", () => {
    const form = checkToForm(check);
    expect(formToPayload({ ...form, authType: "none" }, check)).toMatchObject({ auth: { type: "none" }, secretHeaders: [] });
    expect(formToPayload({ ...emptyCheckForm, authType: "bearer", token: "t" })).toMatchObject({ auth: { type: "bearer", token: "t" } });
  });
});

describe("journey form", () => {
  it("keeps saved secrets attached to their step when steps are removed or added", () => {
    const journey = {
      steps: [
        { type: "navigate", url: "https://sandbox.example.com/" },
        { type: "fill", locator: { strategy: "label", value: "User" }, secretKey: "step_1" },
        { type: "fill", locator: { strategy: "role", value: "textbox", name: "Card" }, secretKey: "step_2" },
      ].map((step) => ({ configJson: JSON.stringify(step) })),
    } as SiteDetailData["journeys"][number];
    const drafts = journeyToSteps(journey);
    expect(stepsToPayload(drafts)).toEqual({ steps: journey.steps.map((step) => JSON.parse(step.configJson)), secrets: {} });

    const added = { ...emptyStep(), type: "fill", locatorValue: "New", secret: true, secretValue: "fresh" };
    // The new step lands on index 2, whose name still belongs to the card value.
    const { steps, secrets } = stepsToPayload([drafts[0], drafts[2], added]);
    expect(steps[1]).toMatchObject({ secretKey: "step_2" });
    expect(steps[2]).toMatchObject({ secretKey: "step_3" });
    expect(secrets).toEqual({ step_3: "fresh" });
  });
});

describe("durations", () => {
  it("uses the largest exact unit", () => {
    expect(splitSeconds(5400)).toEqual({ amount: 90, size: 60 });
    expect([60, 7200, 604_800].map(formatSeconds)).toEqual(["1 minute", "2 hours", "7 days"]);
  });
});
