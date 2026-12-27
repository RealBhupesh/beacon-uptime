-- The uptime a site is measured against in reports, in percent.
ALTER TABLE `sites` ADD COLUMN `uptime_target` real DEFAULT 99.9 NOT NULL;

-- Closed incidents are kept for 13 months now. Open ones are looked up every minute and expired
-- ones every hour, and neither may read the whole history.
CREATE INDEX `site_incidents_closed_idx` ON `site_incidents` (`closed_at`);
