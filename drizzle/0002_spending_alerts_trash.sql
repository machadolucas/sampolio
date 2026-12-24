CREATE TABLE `alert_log` (
	`userId` text NOT NULL,
	`id` text NOT NULL,
	`data` text NOT NULL,
	PRIMARY KEY(`userId`, `id`)
);
--> statement-breakpoint
CREATE TABLE `merchant_rule` (
	`userId` text NOT NULL,
	`id` text NOT NULL,
	`data` text NOT NULL,
	PRIMARY KEY(`userId`, `id`)
);
--> statement-breakpoint
CREATE TABLE `transaction_category` (
	`userId` text NOT NULL,
	`linkedAccountId` text NOT NULL,
	`id` text NOT NULL,
	`data` text NOT NULL,
	PRIMARY KEY(`userId`, `linkedAccountId`, `id`)
);
--> statement-breakpoint
CREATE TABLE `trash` (
	`userId` text NOT NULL,
	`id` text NOT NULL,
	`data` text NOT NULL,
	PRIMARY KEY(`userId`, `id`)
);
