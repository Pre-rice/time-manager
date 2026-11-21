CREATE TABLE "agent_execution_output" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"execution_id" uuid NOT NULL,
	"stream" text NOT NULL,
	"offset" bigint NOT NULL,
	"data" text NOT NULL,
	"byte_length" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_agent_execution_output" CHECK ("agent_execution_output"."stream" in ('stdout','stderr') and "agent_execution_output"."offset" >= 0 and "agent_execution_output"."byte_length" between 1 and 32768)
);
--> statement-breakpoint
ALTER TABLE "agent_executions" DROP CONSTRAINT "ck_agent_execution_spec";--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "model_state" jsonb;--> statement-breakpoint
ALTER TABLE "agent_execution_output" ADD CONSTRAINT "agent_execution_output_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_execution_output" ADD CONSTRAINT "agent_execution_output_execution_id_agent_executions_id_fk" FOREIGN KEY ("execution_id") REFERENCES "public"."agent_executions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_execution_output_cursor" ON "agent_execution_output" USING btree ("execution_id","stream","offset");--> statement-breakpoint
CREATE INDEX "idx_agent_execution_output_user" ON "agent_execution_output" USING btree ("user_id","execution_id");--> statement-breakpoint
ALTER TABLE "agent_executions" ADD CONSTRAINT "ck_agent_execution_spec" CHECK (jsonb_typeof("agent_executions"."spec") = 'object' and "agent_executions"."spec"->>'kind' in ('inspect_environment','local_tool'));