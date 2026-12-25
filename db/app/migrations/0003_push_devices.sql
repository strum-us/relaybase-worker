CREATE TABLE `push_devices` (
	`id` text PRIMARY KEY NOT NULL,
	`identity_key` text NOT NULL,
	`email` text,
	`device_id` text NOT NULL,
	`platform` text NOT NULL,
	`name` text,
	`relay` text NOT NULL,
	`handle` text NOT NULL,
	`enc_key` text NOT NULL,
	`muted_json` text DEFAULT '[]' NOT NULL,
	`created_at` text NOT NULL,
	`seen_at` text NOT NULL,
	`last_push_at` text,
	`last_error` text
);
--> statement-breakpoint
CREATE INDEX `push_devices_identity_idx` ON `push_devices` (`identity_key`);