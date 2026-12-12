CREATE TABLE `agent_diagnostics_requests` (
	`agent_id` varchar(30) NOT NULL,
	`request_id` char(32) NOT NULL,
	`requested_by` varchar(30) NOT NULL,
	`line_limit` int NOT NULL,
	`expires_at` timestamp(3) NOT NULL,
	`response_status` varchar(12),
	`encrypted_entries` mediumtext,
	CONSTRAINT `agent_diagnostics_requests_agent_id` PRIMARY KEY(`agent_id`)
) /*T![ttl] TTL = `expires_at` + INTERVAL 1 SECOND TTL_ENABLE = 'ON'*/;
--> statement-breakpoint
ALTER TABLE `agent_diagnostics_requests` ADD CONSTRAINT `agent_diagnostics_requests_agent_id_agents_id_fk` FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON DELETE cascade ON UPDATE no action;
