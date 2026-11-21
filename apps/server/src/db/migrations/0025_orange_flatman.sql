CREATE TABLE "agent_school_inventories" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"term_id" text NOT NULL,
	"courses" jsonb NOT NULL,
	"assignments" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_automation_runs" ADD COLUMN "family_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_automation_runs" ADD COLUMN "source" jsonb;--> statement-breakpoint
ALTER TABLE "agent_automation_runs" ADD COLUMN "budget_period" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_school_inventories" ADD CONSTRAINT "agent_school_inventories_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_agent_school_inventory" ON "agent_school_inventories" USING btree ("user_id","term_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_automation_family_target" ON "agent_automation_runs" USING btree ("user_id","family_id","target_key");