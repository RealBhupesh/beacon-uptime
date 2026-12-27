import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as schema from "../src/worker/db/schema";

const requiredTables = [
  "sites",
  "httpChecks",
  "httpCheckSecrets",
  "httpCheckResults",
  "discoveryRuns",
  "discoveryCandidates",
  "siteIncidents",
  "incidentEvents",
  "incidentChecks",
  "journeys",
  "journeySteps",
  "journeySecrets",
  "journeyResults",
  "notifications",
  "operationalWarnings",
  "alertChannels",
  "heartbeats",
  "heartbeatEvents",
];

describe("site-centered schema", () => {
  it("exports every persistence boundary", () => {
    for (const table of requiredTables) {
      expect(schema).toHaveProperty(table);
    }
  });

  it("migrates legacy monitors into sites and primary HTTP checks", () => {
    const migration = readFileSync("migrations/0001_sites_and_checks.sql", "utf8");
    expect(migration).toContain("INSERT INTO `sites`");
    expect(migration).toContain("FROM `monitors`");
    expect(migration).toContain("INSERT INTO `http_checks`");
    expect(migration).toContain("'primary'");
  });

  it("enforces unique scheduled run keys and one open incident per site", () => {
    const migration = readFileSync("migrations/0001_sites_and_checks.sql", "utf8");
    expect(migration).toContain("UNIQUE (`run_key`)");
    expect(migration).toContain("site_incidents_one_open_idx");
    expect(migration).toContain("WHERE `closed_at` IS NULL");
  });
});

