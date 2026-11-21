ALTER TABLE "agent_automation_runs" DROP CONSTRAINT "ck_agent_automation_run_status";--> statement-breakpoint
ALTER TABLE "agent_automation_runs" ADD COLUMN "input_snapshot" jsonb;--> statement-breakpoint
ALTER TABLE "agent_automation_runs" ADD COLUMN "latest_snapshot" jsonb;--> statement-breakpoint
ALTER TABLE "agent_automation_runs" ADD CONSTRAINT "ck_agent_automation_run_status" CHECK ("agent_automation_runs"."status" in ('waiting','starting','running','finished','interrupted','expired','revoked','stop_requested','source_changed','not_needed'));