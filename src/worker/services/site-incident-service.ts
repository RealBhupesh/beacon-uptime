import { decideSiteIncident, type SiteCheckState } from "../domain/site-incidents";

export interface SiteIncidentRepository {
  getOpenSiteIncident(siteId: number): Promise<{ id: number; siteId: number; openedAt: string } | null>;
  listActiveIncidentCheckIds(incidentId: number): Promise<number[]>;
  openSiteIncident(input: {
    siteId: number;
    openedAt: string;
    latestFailureAt: string;
    cause: string;
    openingMessage: string;
  }): Promise<{ id: number; created?: boolean }>;
  joinIncidentCheck(
    incidentId: number,
    checkId: number,
    failedAt: string,
    message: string,
  ): Promise<boolean>;
  recoverIncidentCheck(
    incidentId: number,
    checkId: number,
    recoveredAt: string,
    message: string,
  ): Promise<void>;
  countActiveIncidentChecks(incidentId: number): Promise<number>;
  joinIncidentJourney(
    incidentId: number,
    journeyId: number,
    failedAt: string,
    message: string,
  ): Promise<boolean>;
  recoverIncidentJourney(
    incidentId: number,
    journeyId: number,
    recoveredAt: string,
    message: string,
  ): Promise<void>;
  isIncidentJourneyActive(incidentId: number, journeyId: number): Promise<boolean>;
  countActiveIncidentTargets(incidentId: number): Promise<number>;
  closeSiteIncident(incidentId: number, closedAt: string, message: string): Promise<void>;
  setSiteStatus(siteId: number, status: "healthy" | "degraded" | "down" | "unknown"): Promise<void>;
  enqueueIncidentNotification(input: {
    siteId: number;
    incidentId: number;
    kind: "down" | "recovery";
    occurredAt: string;
    siteName: string;
    siteUrl: string;
    message: string;
  }): Promise<void>;
}

export interface SiteCheckEvent {
  siteId: number;
  siteName: string;
  siteUrl: string;
  checkId: number;
  checkName: string;
  checkedAt: string;
  state: SiteCheckState;
  message: string;
}

export class SiteIncidentService {
  constructor(private readonly repository: SiteIncidentRepository) {}

  async apply(event: SiteCheckEvent): Promise<void> {
    const open = await this.repository.getOpenSiteIncident(event.siteId);
    const activeCheckIds = open ? await this.repository.listActiveIncidentCheckIds(open.id) : [];
    const decision = decideSiteIncident(
      { openIncidentId: open?.id ?? null, activeCheckIds },
      { checkId: event.checkId, state: event.state },
    );

    if (decision.action === "open") {
      const incident = await this.repository.openSiteIncident({
        siteId: event.siteId,
        openedAt: event.checkedAt,
        latestFailureAt: event.checkedAt,
        cause: event.message,
        openingMessage: `${event.checkName}: ${event.message}`,
      });
      await this.repository.joinIncidentCheck(
        incident.id,
        event.checkId,
        event.checkedAt,
        event.message,
      );
      await this.repository.setSiteStatus(event.siteId, "down");
      // Another worker opened the same incident first and already queued the alert.
      if (incident.created === false) return;
      await this.repository.enqueueIncidentNotification({
        siteId: event.siteId,
        incidentId: incident.id,
        kind: "down",
        occurredAt: event.checkedAt,
        siteName: event.siteName,
        siteUrl: event.siteUrl,
        message: `${event.checkName}: ${event.message}`,
      });
      return;
    }

    if (decision.action === "join") {
      await this.repository.joinIncidentCheck(
        decision.incidentId,
        event.checkId,
        event.checkedAt,
        event.message,
      );
      await this.repository.setSiteStatus(event.siteId, "down");
      return;
    }

    if (decision.action === "recover") {
      await this.repository.recoverIncidentCheck(
        decision.incidentId,
        event.checkId,
        event.checkedAt,
        `${event.checkName} recovered`,
      );
      if ((await this.repository.countActiveIncidentTargets(decision.incidentId)) === 0) {
        await this.repository.closeSiteIncident(
          decision.incidentId,
          event.checkedAt,
          "All affected checks recovered",
        );
        await this.repository.setSiteStatus(event.siteId, "healthy");
        await this.repository.enqueueIncidentNotification({
          siteId: event.siteId,
          incidentId: decision.incidentId,
          kind: "recovery",
          occurredAt: event.checkedAt,
          siteName: event.siteName,
          siteUrl: event.siteUrl,
          message: "All affected checks recovered",
        });
      }
      return;
    }

    if (!open) await this.repository.setSiteStatus(event.siteId, event.state);
  }

  async applyJourney(event: Omit<SiteCheckEvent, "checkId" | "checkName"> & {
    journeyId: number;
    journeyName: string;
  }): Promise<void> {
    const open = await this.repository.getOpenSiteIncident(event.siteId);
    const active = open
      ? await this.repository.isIncidentJourneyActive(open.id, event.journeyId)
      : false;

    if (event.state === "down") {
      let incidentId = open?.id;
      if (!incidentId) {
        const incident = await this.repository.openSiteIncident({
          siteId: event.siteId,
          openedAt: event.checkedAt,
          latestFailureAt: event.checkedAt,
          cause: event.message,
          openingMessage: `${event.journeyName}: ${event.message}`,
        });
        incidentId = incident.id;
        if (incident.created !== false) {
          await this.repository.enqueueIncidentNotification({
            siteId: event.siteId,
            incidentId,
            kind: "down",
            occurredAt: event.checkedAt,
            siteName: event.siteName,
            siteUrl: event.siteUrl,
            message: `${event.journeyName}: ${event.message}`,
          });
        }
      }
      await this.repository.joinIncidentJourney(
        incidentId,
        event.journeyId,
        event.checkedAt,
        event.message,
      );
      await this.repository.setSiteStatus(event.siteId, "down");
      return;
    }

    if (open && active && event.state === "healthy") {
      await this.repository.recoverIncidentJourney(
        open.id,
        event.journeyId,
        event.checkedAt,
        `${event.journeyName} recovered`,
      );
      if ((await this.repository.countActiveIncidentTargets(open.id)) === 0) {
        await this.repository.closeSiteIncident(
          open.id,
          event.checkedAt,
          "All affected checks and journeys recovered",
        );
        await this.repository.setSiteStatus(event.siteId, "healthy");
        await this.repository.enqueueIncidentNotification({
          siteId: event.siteId,
          incidentId: open.id,
          kind: "recovery",
          occurredAt: event.checkedAt,
          siteName: event.siteName,
          siteUrl: event.siteUrl,
          message: "All affected checks and journeys recovered",
        });
      }
    }
  }
}
