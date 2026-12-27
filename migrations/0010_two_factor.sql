-- One row per account that uses, or is setting up, sign-in codes. The owner has no row in users,
-- so accounts are named: 'owner' or 'user:<id>'.
CREATE TABLE `two_factor` (
  `account` text PRIMARY KEY NOT NULL,
  `user_id` integer,
  `secret_json` text NOT NULL,
  `enabled_at` text,
  `last_step` integer DEFAULT 0 NOT NULL,
  `recovery_hashes` text DEFAULT '' NOT NULL,
  `created_at` text NOT NULL,
  FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade
);
CREATE INDEX `two_factor_user_idx` ON `two_factor` (`user_id`);
