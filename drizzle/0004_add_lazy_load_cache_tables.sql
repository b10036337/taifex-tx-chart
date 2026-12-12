CREATE TABLE `day_cache_meta` (
	`date` text PRIMARY KEY NOT NULL,
	`origin` text NOT NULL,
	`pending_push` integer DEFAULT 0 NOT NULL,
	`loaded_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `load_failures` (
	`date` text PRIMARY KEY NOT NULL,
	`stage` text NOT NULL,
	`reason` text NOT NULL,
	`attempted_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `load_state` (
	`date` text PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`detail` text NOT NULL,
	`updated_at` text NOT NULL
);
