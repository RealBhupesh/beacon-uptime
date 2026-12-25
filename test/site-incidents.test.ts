import { describe, expect, it } from "vitest";
import { decideSiteIncident } from "../src/worker/domain/site-incidents";
import {
  SiteIncidentService,
  type SiteIncidentRepository,
} from "../src/worker/services/site-incident-service";

describe("site incident decisions", () => {
  it("opens on the first down result and joins later checks without another open", () => {
    expect(
      decideSiteIncident({ openIncidentId: null, activeCheckIds: [] }, { checkId: 1, state: "down" }),
    ).toEqual({ action: "open" });
    expect(
      decideSiteIncident({ openIncidentId: 7, activeCheckIds: [1] }, { checkId: 2, state: "down" }),
    ).toEqual({ action: "join", incidentId: 7 });
  });

  it("closes only after the last affected check recovers", () => {
    expect(
      decideSiteIncident({ openIncidentId: 7, activeCheckIds: [1, 2] }, { checkId: 1, state: "healthy" }),
    ).toEqual({ action: "recover", incidentId: 7, close: false });
    expect(
      decideSiteIncident({ openIncidentId: 7, activeCheckIds: [1] }, { checkId: 1, state: "healthy" }),
    ).toEqual({ action: "recover", incidentId: 7, close: true });
  });

  it("does not open incidents for degraded or unknown operational outcomes", () => {
    expect(
      decideSiteIncident({ openIncidentId: null, activeCheckIds: [] }, { checkId: 1, state: "degraded" }),
    ).toEqual({ action: "none" });
    expect(
      decideSiteIncident({ openIncidentId: null, activeCheckIds: [] }, { checkId: 1, state: "unknown" }),
    ).toEqual({ action: "none" });
  });
});

function incidentRepository(): SiteIncidentRepository & {
  openCount: number;
  notificationKinds: string[];
  active: Set<number>;
} {
  return {
    openCount: 0,
    notificationKinds: [],
    active: new Set(),
    async getOpenSiteIncident() {
      return this.openCount ? { id: 9, siteId: 1, openedAt: "now" } : null;
    },
    async listActiveIncidentCheckIds() {
      return [...this.active];
    },
    async openSiteIncident() {
      this.openCount += 1;
      return { id: 9 };
    },
    async joinIncidentCheck(_incidentId, checkId) {
      const joined = !this.active.has(checkId);
      this.active.add(checkId);
      return joined;
    },
    async recoverIncidentCheck(_incidentId, checkId) {
      this.active.delete(checkId);
    },
    async countActiveIncidentChecks() {
      return this.active.size;
    },
    async joinIncidentJourney() {
      return true;
    },
    async recoverIncidentJourney() {},
    async isIncidentJourneyActive() {
      return false;
    },
    async countActiveIncidentTargets() {
      return this.active.size;
    },
    async closeSiteIncident() {},
    async setSiteStatus() {},
    async enqueueIncidentNotification(input) {
      this.notificationKinds.push(input.kind);
    },
  };
}

describe("SiteIncidentService", () => {
  it("queues one down and one recovery notification for a grouped incident", async () => {
    const repository = incidentRepository();
    const service = new SiteIncidentService(repository);
    const base = {
      siteId: 1,
      siteName: "Shop",
      siteUrl: "https://shop.example",
      checkedAt: "2026-06-13T10:00:00.000Z",
      message: "HTTP 503",
    };

    await service.apply({ ...base, checkId: 1, checkName: "Home", state: "down" });
    await service.apply({ ...base, checkId: 2, checkName: "Checkout", state: "down" });
    await service.apply({ ...base, checkId: 1, checkName: "Home", state: "healthy" });
    await service.apply({ ...base, checkId: 2, checkName: "Checkout", state: "healthy" });

    expect(repository.notificationKinds).toEqual(["down", "recovery"]);
  });
});
