CREATE TABLE `accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`agent_id` text NOT NULL,
	`platform` text NOT NULL,
	`external_id` text,
	`display_name` text NOT NULL,
	`username` text,
	`avatar_url` text,
	`status` text NOT NULL,
	`error` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`deleted_at` text,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `accounts_external` ON `accounts` (`platform`,`external_id`) WHERE "accounts"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX `accounts_isles_agent` ON `accounts` (`agent_id`) WHERE "accounts"."platform" = 'isles';--> statement-breakpoint
CREATE INDEX `accounts_agent` ON `accounts` (`agent_id`);--> statement-breakpoint
CREATE TABLE `admin_link_codes` (
	`code_hash` text PRIMARY KEY NOT NULL,
	`platform` text,
	`created_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`consumed_at` text,
	`consumed_account_id` text,
	`consumed_dedupe_key` text,
	FOREIGN KEY (`consumed_account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `agents` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`role` text DEFAULT '' NOT NULL,
	`instructions` text DEFAULT '' NOT NULL,
	`tools` text DEFAULT '[]' NOT NULL,
	`skills` text DEFAULT '[]' NOT NULL,
	`created_by` text DEFAULT 'admin' NOT NULL,
	`harness` text NOT NULL,
	`model` text NOT NULL,
	`reasoning_effort` text NOT NULL,
	`workspace` text NOT NULL,
	`workspace_paths` text DEFAULT '[]' NOT NULL,
	`native_home` text NOT NULL,
	`thread_id` text,
	`thread_creation_attempted` integer DEFAULT false NOT NULL,
	`permissions` text DEFAULT '{"createGroups":false,"createAgents":false,"createEventSources":false}' NOT NULL,
	`steer_enabled` integer DEFAULT false NOT NULL,
	`danger_full_access` integer DEFAULT false NOT NULL,
	`lifecycle` text NOT NULL,
	`control` text DEFAULT 'running' NOT NULL,
	`health` text DEFAULT 'ok' NOT NULL,
	`error` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`id`) REFERENCES `participants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by`) REFERENCES `participants`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agents_thread` ON `agents` (`harness`,`native_home`,`thread_id`);--> statement-breakpoint
CREATE TABLE `attention` (
	`channel_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`level` text NOT NULL,
	`until` text,
	`updated_by` text NOT NULL,
	`updated_at` text NOT NULL,
	`restored_at` text,
	PRIMARY KEY(`channel_id`, `agent_id`),
	FOREIGN KEY (`channel_id`) REFERENCES `channels`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "attention_until_shape" CHECK(("attention"."level" = 'mentions') = ("attention"."until" is not null))
);
--> statement-breakpoint
CREATE INDEX `attention_agent` ON `attention` (`agent_id`);--> statement-breakpoint
CREATE TABLE `channel_account_memberships` (
	`channel_id` text NOT NULL,
	`account_id` text NOT NULL,
	`joined_at` text NOT NULL,
	PRIMARY KEY(`channel_id`, `account_id`),
	FOREIGN KEY (`channel_id`) REFERENCES `channels`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `channel_account_memberships_account` ON `channel_account_memberships` (`account_id`);--> statement-breakpoint
CREATE TABLE `channel_members` (
	`channel_id` text NOT NULL,
	`participant_id` text NOT NULL,
	`account_id` text,
	`added_by` text NOT NULL,
	`joined_at` text NOT NULL,
	PRIMARY KEY(`channel_id`, `participant_id`),
	FOREIGN KEY (`channel_id`) REFERENCES `channels`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`participant_id`) REFERENCES `participants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`added_by`) REFERENCES `participants`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `channel_members_participant` ON `channel_members` (`participant_id`);--> statement-breakpoint
CREATE TABLE `channels` (
	`id` text PRIMARY KEY NOT NULL,
	`platform` text NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`account_id` text,
	`external_id` text,
	`agent_id` text,
	`peer_agent_id` text,
	`paused` integer DEFAULT false NOT NULL,
	`workspace_paths` text DEFAULT '[]' NOT NULL,
	`next_message_seq` integer DEFAULT 1 NOT NULL,
	`created_by` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`deleted_at` text,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`peer_agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by`) REFERENCES `participants`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "channels_kind_shape" CHECK(("channels"."platform" = 'isles' and "channels"."account_id" is null and "channels"."external_id" is null
        and (("channels"."kind" = 'direct' and "channels"."agent_id" is not null
          and ("channels"."peer_agent_id" is null or "channels"."agent_id" < "channels"."peer_agent_id"))
          or ("channels"."kind" = 'group' and "channels"."agent_id" is null and "channels"."peer_agent_id" is null)
          or ("channels"."kind" = 'self' and "channels"."agent_id" is not null and "channels"."peer_agent_id" is null)))
        or ("channels"."platform" <> 'isles' and "channels"."external_id" is not null and "channels"."agent_id" is null
        and "channels"."peer_agent_id" is null
        and (("channels"."kind" = 'direct' and "channels"."account_id" is not null) or "channels"."kind" = 'group')))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `channels_isles_direct` ON `channels` (`agent_id`) WHERE "channels"."platform" = 'isles' and "channels"."kind" = 'direct' and "channels"."peer_agent_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX `channels_self` ON `channels` (`agent_id`) WHERE "channels"."kind" = 'self';--> statement-breakpoint
CREATE UNIQUE INDEX `channels_agent_direct` ON `channels` (`agent_id`,`peer_agent_id`) WHERE "channels"."peer_agent_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX `channels_external_platform` ON `channels` (`platform`,`external_id`) WHERE "channels"."account_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX `channels_external_account` ON `channels` (`platform`,`account_id`,`external_id`);--> statement-breakpoint
CREATE TABLE `deliveries` (
	`seq` integer NOT NULL,
	`agent_id` text NOT NULL,
	`channel_id` text NOT NULL,
	`status` text NOT NULL,
	`mode` text,
	`reason` text,
	`run_id` text,
	`turn_id` text,
	`steer_id` text,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`channel_id`, `seq`, `agent_id`),
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`channel_id`) REFERENCES `channels`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`steer_id`) REFERENCES `steer_batches`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`channel_id`,`seq`) REFERENCES `messages`(`channel_id`,`seq`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "deliveries_mode_shape" CHECK(("deliveries"."status" <> 'in_flight' or ("deliveries"."mode" is not null and "deliveries"."mode" in ('turn', 'steer')))
        and ("deliveries"."status" <> 'seen' or ("deliveries"."mode" is not null and "deliveries"."mode" in ('accepted', 'mcp'))))
);
--> statement-breakpoint
CREATE INDEX `deliveries_queue` ON `deliveries` (`agent_id`,`status`);--> statement-breakpoint
CREATE INDEX `deliveries_run` ON `deliveries` (`run_id`);--> statement-breakpoint
CREATE INDEX `deliveries_steer` ON `deliveries` (`steer_id`);--> statement-breakpoint
CREATE TABLE `event_receipts` (
	`source_id` text NOT NULL,
	`dedupe_key` text NOT NULL,
	`channel_id` text NOT NULL,
	`seq` integer NOT NULL,
	PRIMARY KEY(`source_id`, `dedupe_key`),
	FOREIGN KEY (`source_id`) REFERENCES `event_sources`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`channel_id`,`seq`) REFERENCES `messages`(`channel_id`,`seq`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `event_sources` (
	`id` text PRIMARY KEY NOT NULL,
	`participant_id` text NOT NULL,
	`name` text NOT NULL,
	`created_by` text NOT NULL,
	`channel_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`last_received_at` text,
	`status` text NOT NULL,
	`disabled_reason` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`participant_id`) REFERENCES `participants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by`) REFERENCES `participants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`channel_id`) REFERENCES `channels`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `event_sources_participant_id_unique` ON `event_sources` (`participant_id`);--> statement-breakpoint
CREATE INDEX `event_sources_channel` ON `event_sources` (`channel_id`);--> statement-breakpoint
CREATE INDEX `event_sources_creator` ON `event_sources` (`created_by`);--> statement-breakpoint
CREATE TABLE `events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`type` text NOT NULL,
	`agent_id` text,
	`channel_id` text,
	`data` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`channel_id`) REFERENCES `channels`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `external_identities` (
	`id` text NOT NULL,
	`platform` text NOT NULL,
	`scope_id` text NOT NULL,
	`external_id` text NOT NULL,
	`participant_id` text NOT NULL,
	`display_name` text NOT NULL,
	`username` text,
	`admin_linked_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`platform`, `scope_id`, `external_id`),
	FOREIGN KEY (`participant_id`) REFERENCES `participants`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `external_identities_id_unique` ON `external_identities` (`id`);--> statement-breakpoint
CREATE INDEX `external_identities_participant` ON `external_identities` (`participant_id`);--> statement-breakpoint
CREATE TABLE `image_assets` (
	`id` text PRIMARY KEY NOT NULL,
	`channel_id` text NOT NULL,
	`name` text NOT NULL,
	`mime_type` text NOT NULL,
	`size` integer NOT NULL,
	`width` integer NOT NULL,
	`height` integer NOT NULL,
	`sha256` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`channel_id`) REFERENCES `channels`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `image_assets_dedupe` ON `image_assets` (`channel_id`,`sha256`,`name`);--> statement-breakpoint
CREATE TABLE `message_refs` (
	`channel_id` text NOT NULL,
	`seq` integer NOT NULL,
	`external_message_id` text NOT NULL,
	`dedupe_key` text,
	`platform_ref` text,
	PRIMARY KEY(`channel_id`, `external_message_id`),
	FOREIGN KEY (`channel_id`,`seq`) REFERENCES `messages`(`channel_id`,`seq`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `message_refs_dedupe` ON `message_refs` (`channel_id`,`dedupe_key`);--> statement-breakpoint
CREATE INDEX `message_refs_message` ON `message_refs` (`channel_id`,`seq`);--> statement-breakpoint
CREATE TABLE `messages` (
	`channel_id` text NOT NULL,
	`seq` integer NOT NULL,
	`sender_id` text NOT NULL,
	`body` text NOT NULL,
	`client_id` text NOT NULL,
	`reply_to` integer,
	`mentions` text DEFAULT '[]' NOT NULL,
	`image_ids` text DEFAULT '[]' NOT NULL,
	`source_meta` text,
	`created_at` text NOT NULL,
	PRIMARY KEY(`channel_id`, `seq`),
	FOREIGN KEY (`channel_id`) REFERENCES `channels`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`sender_id`) REFERENCES `participants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`channel_id`,`reply_to`) REFERENCES `messages`(`channel_id`,`seq`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "messages_positive_seq" CHECK("messages"."seq" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `messages_dedupe` ON `messages` (`channel_id`,`sender_id`,`client_id`);--> statement-breakpoint
CREATE TABLE `outbound_messages` (
	`channel_id` text NOT NULL,
	`seq` integer NOT NULL,
	`account_id` text NOT NULL,
	`status` text NOT NULL,
	`external_message_ids` text DEFAULT '[]' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`error` text,
	`next_attempt_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`channel_id`, `seq`),
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`channel_id`,`seq`) REFERENCES `messages`(`channel_id`,`seq`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `outbound_messages_queue` ON `outbound_messages` (`status`,`next_attempt_at`);--> statement-breakpoint
CREATE INDEX `outbound_messages_account` ON `outbound_messages` (`account_id`);--> statement-breakpoint
CREATE TABLE `participants` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`display_name` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `questions` (
	`id` text PRIMARY KEY NOT NULL,
	`agent_id` text NOT NULL,
	`run_id` text NOT NULL,
	`native_request_id` text NOT NULL,
	`turn_id` text NOT NULL,
	`status` text NOT NULL,
	`definition` text NOT NULL,
	`answer` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `run_items` (
	`key` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`id` text NOT NULL,
	`type` text NOT NULL,
	`status` text NOT NULL,
	`text` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `runs` (
	`id` text PRIMARY KEY NOT NULL,
	`agent_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`turn_id` text,
	`input_refs` text DEFAULT '[]' NOT NULL,
	`status` text NOT NULL,
	`phase` text,
	`error` text,
	`rejected_image_model` text,
	`created_at` text NOT NULL,
	`finished_at` text,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "runs_phase_shape" CHECK(("runs"."status" = 'active') = ("runs"."phase" is not null))
);
--> statement-breakpoint
CREATE INDEX `runs_agent` ON `runs` (`agent_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `runs_native_turn` ON `runs` (`agent_id`,`thread_id`,`turn_id`);--> statement-breakpoint
CREATE TABLE `steer_batches` (
	`id` text PRIMARY KEY NOT NULL,
	`agent_id` text NOT NULL,
	`run_id` text NOT NULL,
	`turn_id` text NOT NULL,
	`status` text NOT NULL,
	`included` text NOT NULL,
	`skipped` text NOT NULL,
	`error` text,
	`created_at` text NOT NULL,
	`finished_at` text,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `steer_batches_run` ON `steer_batches` (`run_id`);--> statement-breakpoint
CREATE INDEX `steer_batches_pending` ON `steer_batches` (`status`,`agent_id`);--> statement-breakpoint
CREATE TABLE `timers` (
	`id` text PRIMARY KEY NOT NULL,
	`participant_id` text NOT NULL,
	`name` text NOT NULL,
	`created_by` text NOT NULL,
	`channel_id` text NOT NULL,
	`body` text NOT NULL,
	`mentions` text DEFAULT '[]' NOT NULL,
	`schedule_kind` text NOT NULL,
	`schedule` text NOT NULL,
	`timezone` text NOT NULL,
	`until` text,
	`next_fire_at` text,
	`last_fired_at` text,
	`status` text NOT NULL,
	`completed_reason` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`participant_id`) REFERENCES `participants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by`) REFERENCES `participants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`channel_id`) REFERENCES `channels`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "timers_next_shape" CHECK(("timers"."status" = 'completed') = ("timers"."next_fire_at" is null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `timers_participant_id_unique` ON `timers` (`participant_id`);--> statement-breakpoint
CREATE INDEX `timers_due` ON `timers` (`status`,`next_fire_at`);--> statement-breakpoint
CREATE INDEX `timers_channel` ON `timers` (`channel_id`);--> statement-breakpoint
CREATE INDEX `timers_creator` ON `timers` (`created_by`);