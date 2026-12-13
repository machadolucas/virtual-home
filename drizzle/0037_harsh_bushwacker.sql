ALTER TABLE `surface_color_override` ADD `finish_json` text;--> statement-breakpoint
ALTER TABLE `surface_color_override` ADD `use_model_color` integer DEFAULT false NOT NULL;