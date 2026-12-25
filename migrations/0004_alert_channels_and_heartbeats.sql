-- Slack, Discord and webhook destinations. Webhook URLs grant posting rights, so they are stored encrypted.
CREATE TABLE `alert_channels` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `kind` text NOT NULL,
  `name` text NOT NULL,
  `host` text NOT NULL,
  `enabled` integer DEFAULT true NOT NULL,
  `envelope_json` text NOT NULL,
  `last_delivered_at` text,
  `last_error` text,
  `created_at` text NOT NULL,
  `updated_at` text NOT NULL
);

-- One row per destination, so each is retried on its own. NULL means email.
ALTER TABLE `notifications` ADD COLUMN `channel_id` integer REFERENCES `alert_channels`(`id`) ON DELETE cascade;
CREATE INDEX `notifications_channel_idx` ON `notifications` (`channel_id`);

CREATE TABLE `heartbeats` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `name` text NOT NULL,
  `token` text NOT NULL UNIQUE,
  `period_seconds` integer NOT NULL,
  `grace_seconds` integer NOT NULL,
  `enabled` integer DEFAULT true NOT NULL,
  `current_status` text DEFAULT 'unknown' NOT NULL,
  `last_ping_at` text,
  `last_fail_at` text,
  `watched_since` text NOT NULL,
  `created_at` text NOT NULL,
  `updated_at` text NOT NULL
);

CREATE TABLE `heartbeat_events` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `heartbeat_id` integer NOT NULL,
  `kind` text NOT NULL,
  `occurred_at` text NOT NULL,
  `message` text NOT NULL,
  FOREIGN KEY (`heartbeat_id`) REFERENCES `heartbeats`(`id`) ON DELETE cascade
);
CREATE INDEX `heartbeat_events_time_idx` ON `heartbeat_events` (`heartbeat_id`,`occurred_at`);
