CREATE TABLE `sync_runs` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`ran_at` text NOT NULL,
	`added_json` text NOT NULL,
	`skipped_json` text NOT NULL,
	`failed_json` text NOT NULL,
	`error` text
);
