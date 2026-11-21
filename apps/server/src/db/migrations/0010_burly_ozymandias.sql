CREATE TABLE "agent_tasks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"status" text NOT NULL,
	"mode" text NOT NULL,
	"messages" jsonb NOT NULL,
	"plan" jsonb,
	"changes" jsonb,
	"result" jsonb,
	"error" text,
	"run_token" uuid,
	"run_expires_at" timestamp with time zone,
	"stop_requested_at" timestamp with time zone,
	"committed_at" timestamp with time zone,
	"undone_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_agent_tasks_status" CHECK ("agent_tasks"."status" in ('running','needs_input','preview','verified','verification_pending','failed','stopped','interrupted','undone')),
	CONSTRAINT "ck_agent_tasks_mode" CHECK ("agent_tasks"."mode" in ('preview','execute'))
);
--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_agent_tasks_user" ON "agent_tasks" USING btree ("user_id");
--> statement-breakpoint
CREATE TRIGGER trg_agent_tasks_updated_at BEFORE UPDATE ON agent_tasks FOR EACH ROW EXECUTE FUNCTION set_updated_at();
