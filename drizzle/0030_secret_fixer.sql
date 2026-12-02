CREATE TABLE `plan_file_citation` (
	`plan_id` text PRIMARY KEY NOT NULL,
	`attachment_id` text NOT NULL,
	`page` integer,
	FOREIGN KEY (`plan_id`) REFERENCES `maintenance_plan`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`attachment_id`) REFERENCES `attachment`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "ck_plan_file_page" CHECK(page IS NULL OR (typeof(page) = 'integer' AND page BETWEEN 1 AND 10000))
);
--> statement-breakpoint
CREATE INDEX `ix_plan_file_attachment` ON `plan_file_citation` (`attachment_id`);