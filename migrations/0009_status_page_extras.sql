-- Names a site in badge addresses, so its internal id stays private. New sites get theirs when the status page is saved.
ALTER TABLE `sites` ADD `status_key` text;
UPDATE `sites` SET `status_key` = lower(hex(randomblob(8)));
CREATE UNIQUE INDEX `sites_status_key_idx` ON `sites` (`status_key`);

CREATE TABLE `status_announcements` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `uid` text NOT NULL UNIQUE,
  `name` text NOT NULL,
  `body` text NOT NULL,
  `severity` text NOT NULL,
  `ends_at` text,
  `created_at` text NOT NULL,
  `updated_at` text NOT NULL
);
