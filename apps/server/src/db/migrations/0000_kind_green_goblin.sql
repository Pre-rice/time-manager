CREATE TABLE "calendar_markers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid,
	"date" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"label" text NOT NULL,
	"preset_version" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_markers_kind" CHECK ("calendar_markers"."kind" in ('holiday','adjusted_workday','custom')),
	CONSTRAINT "ck_markers_preset_version" CHECK (("calendar_markers"."user_id" is null and "calendar_markers"."preset_version" is not null)
          or ("calendar_markers"."user_id" is not null and "calendar_markers"."preset_version" is null))
);
--> statement-breakpoint
CREATE TABLE "credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"encrypted_payload" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_credentials_kind" CHECK ("credentials"."kind" in ('fudan','ai'))
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"type" text DEFAULT 'event' NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"is_all_day" boolean DEFAULT false NOT NULL,
	"start_at" timestamp with time zone,
	"duration_min" integer,
	"tzid" text DEFAULT 'Asia/Shanghai' NOT NULL,
	"rrule" text,
	"source" text DEFAULT 'manual' NOT NULL,
	"external_id" text,
	"user_modified" boolean DEFAULT false NOT NULL,
	"missing_from_source" boolean DEFAULT false NOT NULL,
	"deleted_at" timestamp with time zone,
	"parent_event_id" uuid,
	"parent_task_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_events_type" CHECK ("events"."type" in ('event','class','exam','preparation')),
	CONSTRAINT "ck_events_source" CHECK ("events"."source" in ('manual','fudan','feishu')),
	CONSTRAINT "ck_events_parent_mutex" CHECK ("events"."parent_event_id" is null or "events"."parent_task_id" is null),
	CONSTRAINT "ck_events_parent_required" CHECK (("events"."type" = 'preparation' and ("events"."parent_event_id" is not null or "events"."parent_task_id" is not null))
          or ("events"."type" <> 'preparation' and "events"."parent_event_id" is null and "events"."parent_task_id" is null)),
	CONSTRAINT "ck_events_preparation_no_rrule" CHECK ("events"."type" <> 'preparation' or "events"."rrule" is null),
	CONSTRAINT "ck_events_time_pair" CHECK (("events"."start_at" is null and "events"."duration_min" is null)
          or ("events"."start_at" is not null and "events"."duration_min" is not null and "events"."duration_min" > 0))
);
--> statement-breakpoint
CREATE TABLE "goals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"target_value" integer,
	"current_value" integer DEFAULT 0 NOT NULL,
	"unit" text,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ingest_failures" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_run_id" uuid,
	"source" text NOT NULL,
	"stage" text NOT NULL,
	"item_ref" text,
	"expected" text,
	"actual" text,
	"actual_full_length" integer,
	"message" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_failures_stage" CHECK ("ingest_failures"."stage" in ('fetch','auth','parse','validate','ai_generate')),
	CONSTRAINT "ck_failures_truncation_labeled" CHECK ("ingest_failures"."actual_full_length" is null or "ingest_failures"."actual_full_length" > 0)
);
--> statement-breakpoint
CREATE TABLE "job_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid,
	"kind" text NOT NULL,
	"trigger" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"status" text DEFAULT 'running' NOT NULL,
	"stats" jsonb,
	"error_summary" text,
	"detail" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_job_runs_status" CHECK ("job_runs"."status" in ('running','success','partial','failed','skipped')),
	CONSTRAINT "ck_job_runs_trigger" CHECK ("job_runs"."trigger" in ('cron','manual')),
	CONSTRAINT "ck_job_runs_kind" CHECK ("job_runs"."kind" in ('daily_sync','morning_push','feishu_poll'))
);
--> statement-breakpoint
CREATE TABLE "pending_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"item_type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"raw_text" text,
	"external_id" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_pending_item_type" CHECK ("pending_items"."item_type" in ('event','task')),
	CONSTRAINT "ck_pending_status" CHECK ("pending_items"."status" in ('pending','confirmed','rejected'))
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"deadline" timestamp with time zone,
	"is_important" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'todo' NOT NULL,
	"source" text DEFAULT 'manual' NOT NULL,
	"external_id" text,
	"user_modified" boolean DEFAULT false NOT NULL,
	"missing_from_source" boolean DEFAULT false NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_tasks_status" CHECK ("tasks"."status" in ('todo','in_progress','done','cancelled')),
	CONSTRAINT "ck_tasks_source" CHECK ("tasks"."source" in ('manual','fudan','feishu'))
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"username" text NOT NULL,
	"password_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "calendar_markers" ADD CONSTRAINT "calendar_markers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credentials" ADD CONSTRAINT "credentials_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_parent_event_id_events_id_fk" FOREIGN KEY ("parent_event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "goals" ADD CONSTRAINT "goals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingest_failures" ADD CONSTRAINT "ingest_failures_job_run_id_job_runs_id_fk" FOREIGN KEY ("job_run_id") REFERENCES "public"."job_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_runs" ADD CONSTRAINT "job_runs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_items" ADD CONSTRAINT "pending_items_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_markers_preset" ON "calendar_markers" USING btree ("date","kind") WHERE "calendar_markers"."user_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_markers_user" ON "calendar_markers" USING btree ("user_id","date","kind","label") WHERE "calendar_markers"."user_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_credentials_user_kind" ON "credentials" USING btree ("user_id","kind");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_events_external" ON "events" USING btree ("user_id","source","external_id") WHERE "events"."external_id" is not null;--> statement-breakpoint
CREATE INDEX "idx_events_user_start" ON "events" USING btree ("user_id","start_at");--> statement-breakpoint
CREATE INDEX "idx_events_user_end" ON "events" USING btree ("user_id","start_at" + "duration_min" * interval '1 minute');--> statement-breakpoint
CREATE INDEX "idx_events_user_alive" ON "events" USING btree ("user_id") WHERE "events"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "idx_events_parent_event" ON "events" USING btree ("parent_event_id");--> statement-breakpoint
CREATE INDEX "idx_events_parent_task" ON "events" USING btree ("parent_task_id");--> statement-breakpoint
CREATE INDEX "idx_goals_user_alive" ON "goals" USING btree ("user_id") WHERE "goals"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "idx_failures_job_run" ON "ingest_failures" USING btree ("job_run_id");--> statement-breakpoint
CREATE INDEX "idx_failures_source_created" ON "ingest_failures" USING btree ("source","created_at");--> statement-breakpoint
CREATE INDEX "idx_job_runs_kind_started" ON "job_runs" USING btree ("kind","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_job_runs_running" ON "job_runs" USING btree ("kind",coalesce("user_id", '00000000-0000-0000-0000-000000000000'::uuid)) WHERE "job_runs"."status" = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_pending_external" ON "pending_items" USING btree ("user_id","external_id") WHERE "pending_items"."external_id" is not null;--> statement-breakpoint
CREATE INDEX "idx_pending_user_status" ON "pending_items" USING btree ("user_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_sessions_token_hash" ON "sessions" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "idx_sessions_user" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_tasks_external" ON "tasks" USING btree ("user_id","source","external_id") WHERE "tasks"."external_id" is not null;--> statement-breakpoint
CREATE INDEX "idx_tasks_user_status" ON "tasks" USING btree ("user_id","status");--> statement-breakpoint
CREATE INDEX "idx_tasks_user_deadline" ON "tasks" USING btree ("user_id","deadline");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_users_username" ON "users" USING btree (lower("username"));