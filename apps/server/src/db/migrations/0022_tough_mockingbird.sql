ALTER TABLE "agent_artifacts" DROP CONSTRAINT "ck_agent_artifact_source";--> statement-breakpoint
ALTER TABLE "agent_artifacts" ADD COLUMN "upload" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_artifacts" ADD COLUMN "upload_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_artifacts" ADD CONSTRAINT "ck_agent_artifact_source" CHECK (num_nonnulls("agent_artifacts"."material_id", "agent_artifacts"."execution_id") + ("agent_artifacts"."upload")::int = 1);