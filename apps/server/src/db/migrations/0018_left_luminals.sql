ALTER TABLE "agent_artifacts" DROP CONSTRAINT "ck_agent_artifact_size";--> statement-breakpoint
ALTER TABLE "agent_artifacts" ALTER COLUMN "material_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_artifacts" ADD COLUMN "execution_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_artifacts" ADD CONSTRAINT "agent_artifacts_execution_id_agent_executions_id_fk" FOREIGN KEY ("execution_id") REFERENCES "public"."agent_executions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_artifact_execution" ON "agent_artifacts" USING btree ("execution_id");--> statement-breakpoint
ALTER TABLE "agent_artifacts" ADD CONSTRAINT "ck_agent_artifact_source" CHECK (("agent_artifacts"."material_id" is not null) <> ("agent_artifacts"."execution_id" is not null));--> statement-breakpoint
ALTER TABLE "agent_artifacts" ADD CONSTRAINT "ck_agent_artifact_size" CHECK ("agent_artifacts"."size" >= 0);