CREATE TABLE "agent_automation_rules" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"family_id" uuid NOT NULL,
	"previous_id" uuid,
	"version" integer NOT NULL,
	"conversation_id" uuid NOT NULL,
	"definition" jsonb NOT NULL,
	"target" jsonb NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_agent_automation_version" CHECK ("agent_automation_rules"."version" > 0),
	CONSTRAINT "ck_agent_automation_definition" CHECK (jsonb_typeof("agent_automation_rules"."definition") = 'object' and "agent_automation_rules"."definition"->>'allowedAction' = 'prepare_local' and ("agent_automation_rules"."definition"->>'modelSteps')::numeric > 0),
	CONSTRAINT "ck_agent_automation_target" CHECK (jsonb_typeof("agent_automation_rules"."target") = 'object')
);
--> statement-breakpoint
CREATE TABLE "agent_automation_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"rule_id" uuid NOT NULL,
	"target_key" text NOT NULL,
	"status" text DEFAULT 'waiting' NOT NULL,
	"reason" text,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_agent_automation_run_status" CHECK ("agent_automation_runs"."status" in ('waiting','starting','running','finished','interrupted','expired','revoked','stop_requested'))
);
--> statement-breakpoint
ALTER TABLE "agent_automation_rules" ADD CONSTRAINT "agent_automation_rules_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_automation_rules" ADD CONSTRAINT "agent_automation_rules_previous_id_agent_automation_rules_id_fk" FOREIGN KEY ("previous_id") REFERENCES "public"."agent_automation_rules"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_automation_rules" ADD CONSTRAINT "agent_automation_rules_conversation_id_agent_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."agent_conversations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_automation_runs" ADD CONSTRAINT "agent_automation_runs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_automation_runs" ADD CONSTRAINT "agent_automation_runs_rule_id_agent_automation_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."agent_automation_rules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_agent_automation_user" ON "agent_automation_rules" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_automation_version" ON "agent_automation_rules" USING btree ("user_id","family_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_automation_active" ON "agent_automation_rules" USING btree ("user_id","family_id") WHERE "agent_automation_rules"."revoked_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_automation_target" ON "agent_automation_runs" USING btree ("rule_id","target_key");--> statement-breakpoint
CREATE INDEX "idx_agent_automation_due" ON "agent_automation_runs" USING btree ("status","checked_at");--> statement-breakpoint
CREATE INDEX "idx_agent_automation_run_user" ON "agent_automation_runs" USING btree ("user_id","rule_id");
--> statement-breakpoint
CREATE TRIGGER trg_agent_automation_rules_updated_at BEFORE UPDATE ON agent_automation_rules FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
CREATE TRIGGER trg_agent_automation_runs_updated_at BEFORE UPDATE ON agent_automation_runs FOR EACH ROW EXECUTE FUNCTION set_updated_at();
