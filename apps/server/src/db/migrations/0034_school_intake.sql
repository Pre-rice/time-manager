ALTER TABLE "agent_tasks" ADD COLUMN "school_intake" jsonb;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "school_intake" jsonb DEFAULT '[]'::jsonb NOT NULL;