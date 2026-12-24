-- Adds the climate, fan, vacuum and scene kinds. The rebuild is safe: no table references
-- `ha_control_command`, so dropping the old copy cascades into nothing, and its rows live 30 seconds.
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_ha_control_command` (
	`id` text PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL,
	`asset_id` text,
	`entity_registry_id` text NOT NULL,
	`entity_id_snapshot` text NOT NULL,
	`domain` text NOT NULL,
	`command_json` text NOT NULL,
	`state` text DEFAULT 'queued' NOT NULL,
	`requested_by` text NOT NULL,
	`created_at_ms` integer NOT NULL,
	`expires_at_ms` integer NOT NULL,
	`sending_at_ms` integer,
	`finished_at_ms` integer,
	`last_error` text,
	FOREIGN KEY (`asset_id`) REFERENCES `asset`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`entity_registry_id`) REFERENCES `ha_entity`(`registry_id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`requested_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "ck_ha_control_command_state" CHECK(state IN ('queued', 'sending', 'sent', 'failed', 'expired')),
	CONSTRAINT "ck_ha_control_command_domain" CHECK(domain IN ('light', 'switch', 'climate', 'fan', 'vacuum', 'scene')),
	CONSTRAINT "ck_ha_control_command_target" CHECK((domain = 'scene') = (asset_id IS NULL)),
	CONSTRAINT "ck_ha_control_command_expiry" CHECK(expires_at_ms > created_at_ms)
);
--> statement-breakpoint
INSERT INTO `__new_ha_control_command`("id", "request_id", "asset_id", "entity_registry_id", "entity_id_snapshot", "domain", "command_json", "state", "requested_by", "created_at_ms", "expires_at_ms", "sending_at_ms", "finished_at_ms", "last_error") SELECT "id", "request_id", "asset_id", "entity_registry_id", "entity_id_snapshot", "domain", "command_json", "state", "requested_by", "created_at_ms", "expires_at_ms", "sending_at_ms", "finished_at_ms", "last_error" FROM `ha_control_command`;--> statement-breakpoint
DROP TABLE `ha_control_command`;--> statement-breakpoint
ALTER TABLE `__new_ha_control_command` RENAME TO `ha_control_command`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `ux_ha_control_command_request` ON `ha_control_command` (`requested_by`,`request_id`);--> statement-breakpoint
CREATE INDEX `ix_ha_control_command_ready` ON `ha_control_command` (`state`,`expires_at_ms`,`created_at_ms`);--> statement-breakpoint
CREATE INDEX `ix_ha_control_command_asset` ON `ha_control_command` (`asset_id`,`created_at_ms`);