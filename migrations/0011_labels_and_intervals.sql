-- Short labels for finding sites, and how often each site is checked. Existing sites stay at one minute.
ALTER TABLE `sites` ADD COLUMN `labels_json` text DEFAULT '[]' NOT NULL;
ALTER TABLE `sites` ADD COLUMN `check_interval_minutes` integer DEFAULT 1 NOT NULL;
