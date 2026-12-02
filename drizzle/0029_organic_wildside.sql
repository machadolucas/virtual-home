ALTER TABLE `procedure` ADD `source_asset_id` text REFERENCES asset(id) ON DELETE RESTRICT;--> statement-breakpoint
CREATE INDEX `ix_procedure_source_asset` ON `procedure` (`source_asset_id`);
