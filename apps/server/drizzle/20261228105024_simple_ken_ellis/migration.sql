DROP INDEX `previews_hostname_idx`;--> statement-breakpoint
CREATE UNIQUE INDEX `previews_hostname_live_uidx` ON `previews` (`hostname`) WHERE status NOT IN ('removed');--> statement-breakpoint
CREATE UNIQUE INDEX `repos_slug_uidx` ON `repos` (`slug`);