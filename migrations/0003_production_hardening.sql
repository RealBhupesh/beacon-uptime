-- Pre-aggregated availability so dashboards never scan raw results.
CREATE TABLE `check_daily_stats` (
  `check_id` integer NOT NULL,
  `day` text NOT NULL,
  `total` integer DEFAULT 0 NOT NULL,
  `up` integer DEFAULT 0 NOT NULL,
  `latency_total_ms` integer DEFAULT 0 NOT NULL,
  PRIMARY KEY (`check_id`,`day`),
  FOREIGN KEY (`check_id`) REFERENCES `http_checks`(`id`) ON DELETE cascade
) WITHOUT ROWID;

INSERT INTO `check_daily_stats` (`check_id`, `day`, `total`, `up`, `latency_total_ms`)
SELECT `check_id`, substr(`checked_at`, 1, 10), COUNT(*),
  SUM(CASE WHEN `state` IN ('healthy','degraded') THEN 1 ELSE 0 END),
  SUM(`latency_ms`)
FROM `http_check_results`
WHERE `manual` = 0 AND `state` <> 'unknown'
GROUP BY `check_id`, substr(`checked_at`, 1, 10);

-- Small key/value store, currently the scheduler heartbeat used by /api/health.
CREATE TABLE `system_state` (
  `key` text PRIMARY KEY NOT NULL,
  `value` text NOT NULL
) WITHOUT ROWID;

CREATE TABLE `login_attempts` (
  `client` text PRIMARY KEY NOT NULL,
  `attempts` integer NOT NULL,
  `window_started_at` text NOT NULL
) WITHOUT ROWID;

ALTER TABLE `sites` ADD COLUMN `certificate_error` text;

-- At most ~110 rows are ever scanned here; the index only added a write to every check.
DROP INDEX `http_checks_due_idx`;

-- Warnings used to be appended every hour; keep only the most recent open one per kind.
UPDATE `operational_warnings` SET `resolved_at` = `occurred_at`
WHERE `resolved_at` IS NULL AND `id` NOT IN (
  SELECT MAX(`id`) FROM `operational_warnings`
  WHERE `resolved_at` IS NULL GROUP BY `site_id`, `kind`
);

-- Site URL edits previously never reached the check that is actually executed.
UPDATE `http_checks` SET `url` = (SELECT `primary_url` FROM `sites` WHERE `sites`.`id` = `http_checks`.`site_id`)
WHERE `kind` = 'primary';
