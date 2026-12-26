-- Per-site options for the status page, slowdown alerts, domain watching and regional confirmation.
ALTER TABLE `sites` ADD COLUMN `status_visible` integer DEFAULT false NOT NULL;
ALTER TABLE `sites` ADD COLUMN `slow_factor` integer DEFAULT 3 NOT NULL;
ALTER TABLE `sites` ADD COLUMN `slow_since` text;
ALTER TABLE `sites` ADD COLUMN `domain_monitoring` integer DEFAULT true NOT NULL;
ALTER TABLE `sites` ADD COLUMN `dns_addresses` integer DEFAULT false NOT NULL;
ALTER TABLE `sites` ADD COLUMN `regions_json` text DEFAULT '[]' NOT NULL;

-- Results during planned work are kept but never count towards uptime.
ALTER TABLE `http_check_results` ADD COLUMN `maintenance` integer DEFAULT false NOT NULL;

ALTER TABLE `site_incidents` ADD COLUMN `acknowledged_at` text;
ALTER TABLE `site_incidents` ADD COLUMN `acknowledged_by` text;
ALTER TABLE `site_incidents` ADD COLUMN `root_cause` text;
ALTER TABLE `site_incidents` ADD COLUMN `last_reminder_at` text;

-- Which sites a channel hears about, and when it must stay quiet. An empty object means everything.
ALTER TABLE `alert_channels` ADD COLUMN `rules_json` text DEFAULT '{}' NOT NULL;

CREATE TABLE `incident_notes` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `incident_id` integer NOT NULL,
  `author` text NOT NULL,
  `body` text NOT NULL,
  `public` integer DEFAULT false NOT NULL,
  `created_at` text NOT NULL,
  FOREIGN KEY (`incident_id`) REFERENCES `site_incidents`(`id`) ON DELETE cascade
);
CREATE INDEX `incident_notes_incident_idx` ON `incident_notes` (`incident_id`);

CREATE TABLE `maintenance_windows` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `name` text NOT NULL,
  `all_sites` integer DEFAULT false NOT NULL,
  `site_ids_json` text DEFAULT '[]' NOT NULL,
  `start_local` text NOT NULL,
  `time_zone` text NOT NULL,
  `duration_minutes` integer NOT NULL,
  `repeat` text DEFAULT 'none' NOT NULL,
  `announce` integer DEFAULT true NOT NULL,
  `enabled` integer DEFAULT true NOT NULL,
  `created_at` text NOT NULL,
  `updated_at` text NOT NULL
);

CREATE TABLE `journey_evidence` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `journey_id` integer NOT NULL,
  `run_key` text NOT NULL UNIQUE,
  `image_base64` text NOT NULL,
  `created_at` text NOT NULL,
  FOREIGN KEY (`journey_id`) REFERENCES `journeys`(`id`) ON DELETE cascade
);
CREATE INDEX `journey_evidence_journey_idx` ON `journey_evidence` (`journey_id`);

CREATE TABLE `site_domains` (
  `site_id` integer PRIMARY KEY NOT NULL,
  `host` text NOT NULL,
  `zone` text,
  `expires_at` text,
  `expiry_checked_at` text,
  `expiry_error` text,
  `alerted_threshold` integer,
  `records_json` text DEFAULT '{}' NOT NULL,
  `pending_json` text DEFAULT '{}' NOT NULL,
  `dns_checked_at` text,
  `dns_error` text,
  FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON DELETE cascade
);

CREATE TABLE `users` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `username` text NOT NULL UNIQUE,
  `name` text NOT NULL,
  `role` text NOT NULL,
  `password_hash` text NOT NULL,
  `enabled` integer DEFAULT true NOT NULL,
  `session_version` integer DEFAULT 1 NOT NULL,
  `last_login_at` text,
  `created_at` text NOT NULL
);

-- Only a hash is stored; the key itself is shown once.
CREATE TABLE `api_keys` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `name` text NOT NULL,
  `role` text NOT NULL,
  `prefix` text NOT NULL,
  `key_hash` text NOT NULL UNIQUE,
  `created_by` text NOT NULL,
  `last_used_at` text,
  `created_at` text NOT NULL
);

CREATE TABLE `audit_log` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `occurred_at` text NOT NULL,
  `actor` text NOT NULL,
  `action` text NOT NULL,
  `target` text
);
CREATE INDEX `audit_log_time_idx` ON `audit_log` (`occurred_at`);
