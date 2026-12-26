CREATE TABLE `phone_codes` (
	`id` text PRIMARY KEY NOT NULL,
	`code_hash` text NOT NULL,
	`expires_at` text NOT NULL,
	`used_at` text,
	`phone` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `phone_codes_code_hash_unique` ON `phone_codes` (`code_hash`);