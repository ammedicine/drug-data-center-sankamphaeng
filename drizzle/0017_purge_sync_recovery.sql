ALTER TABLE `agents` ADD `manual_sync_batch_ref` varchar(40);--> statement-breakpoint
ALTER TABLE `sync_batches` ADD `invalidated_reason` varchar(24);