CREATE TABLE "agent_devices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"credential_hash" text NOT NULL,
	"capabilities" jsonb NOT NULL,
	"last_seen_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_agent_device_kind" CHECK ("agent_devices"."kind" in ('local','cloud')),
	CONSTRAINT "ck_agent_device_name" CHECK (length("agent_devices"."name") between 1 and 200),
	CONSTRAINT "ck_agent_device_capabilities" CHECK (jsonb_typeof("agent_devices"."capabilities") = 'object' and "agent_devices"."capabilities"->>'protocolVersion' = '1')
);
--> statement-breakpoint
CREATE TABLE "agent_execution_receipts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"execution_id" uuid NOT NULL,
	"payload" jsonb NOT NULL,
	"accepted" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_agent_execution_receipt" CHECK (jsonb_typeof("agent_execution_receipts"."payload") = 'object' and "agent_execution_receipts"."payload"->>'outcome' in ('succeeded','failed','stopped','unknown'))
);
--> statement-breakpoint
CREATE TABLE "agent_executions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL,
	"work_revision" integer NOT NULL,
	"memory_fingerprint" text NOT NULL,
	"device_id" uuid NOT NULL,
	"tool_call_id" text NOT NULL,
	"spec" jsonb NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"reason" text,
	"attempt_id" uuid,
	"lease_expires_at" timestamp with time zone,
	"sequence" integer DEFAULT 0 NOT NULL,
	"checkpoint" jsonb,
	"result" jsonb,
	"stop_requested_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_agent_execution_status" CHECK ("agent_executions"."status" in ('queued','running','stop_requested','stopped','succeeded','failed','unknown','invalidated')),
	CONSTRAINT "ck_agent_execution_spec" CHECK (jsonb_typeof("agent_executions"."spec") = 'object' and "agent_executions"."spec"->>'kind' = 'inspect_environment'),
	CONSTRAINT "ck_agent_execution_revision" CHECK ("agent_executions"."work_revision" > 0 and "agent_executions"."sequence" >= 0 and length("agent_executions"."tool_call_id") between 1 and 200),
	CONSTRAINT "ck_agent_execution_attempt" CHECK (("agent_executions"."attempt_id" is null) = ("agent_executions"."lease_expires_at" is null)
      and ("agent_executions"."status" not in ('running','stop_requested','succeeded','failed','unknown') or "agent_executions"."attempt_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "agent_devices" ADD CONSTRAINT "agent_devices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_execution_receipts" ADD CONSTRAINT "agent_execution_receipts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_execution_receipts" ADD CONSTRAINT "agent_execution_receipts_execution_id_agent_executions_id_fk" FOREIGN KEY ("execution_id") REFERENCES "public"."agent_executions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_executions" ADD CONSTRAINT "agent_executions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_executions" ADD CONSTRAINT "agent_executions_work_item_id_agent_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."agent_work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_executions" ADD CONSTRAINT "agent_executions_device_id_agent_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."agent_devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_agent_devices_user" ON "agent_devices" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_device_credential" ON "agent_devices" USING btree ("credential_hash");--> statement-breakpoint
CREATE INDEX "idx_agent_execution_receipts_execution" ON "agent_execution_receipts" USING btree ("user_id","execution_id");--> statement-breakpoint
CREATE INDEX "idx_agent_execution_user_work" ON "agent_executions" USING btree ("user_id","work_item_id");--> statement-breakpoint
CREATE INDEX "idx_agent_execution_device" ON "agent_executions" USING btree ("device_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_execution_tool" ON "agent_executions" USING btree ("user_id","work_item_id","work_revision","tool_call_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_execution_device_active" ON "agent_executions" USING btree ("device_id") WHERE "agent_executions"."status" in ('running','stop_requested','unknown') and "agent_executions"."ended_at" is null;
--> statement-breakpoint
CREATE TRIGGER trg_agent_devices_updated_at BEFORE UPDATE ON agent_devices FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
CREATE TRIGGER trg_agent_executions_updated_at BEFORE UPDATE ON agent_executions FOR EACH ROW EXECUTE FUNCTION set_updated_at();
