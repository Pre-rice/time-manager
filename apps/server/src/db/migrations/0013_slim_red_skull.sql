CREATE TABLE "agent_artifacts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"material_id" uuid NOT NULL,
	"file_id" text NOT NULL,
	"name" text NOT NULL,
	"content_type" text NOT NULL,
	"size" integer NOT NULL,
	"sha256" text,
	"state" text NOT NULL,
	"error" text,
	"run_token" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_agent_artifact_state" CHECK ("agent_artifacts"."state" in ('pending','saved','failed','deleted')),
	CONSTRAINT "ck_agent_artifact_size" CHECK ("agent_artifacts"."size" >= 0 and "agent_artifacts"."size" <= 20971520),
	CONSTRAINT "ck_agent_artifact_saved" CHECK ("agent_artifacts"."state" <> 'saved' or ("agent_artifacts"."sha256" is not null and "agent_artifacts"."sha256" ~ '^[a-f0-9]{64}$'))
);
--> statement-breakpoint
CREATE TABLE "agent_materials" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"source_id" text NOT NULL,
	"detail" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "agent_artifacts" ADD CONSTRAINT "agent_artifacts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_artifacts" ADD CONSTRAINT "agent_artifacts_material_id_agent_materials_id_fk" FOREIGN KEY ("material_id") REFERENCES "public"."agent_materials"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_materials" ADD CONSTRAINT "agent_materials_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_materials" ADD CONSTRAINT "agent_materials_task_id_agent_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_artifact_material_file" ON "agent_artifacts" USING btree ("material_id","file_id");--> statement-breakpoint
CREATE INDEX "idx_agent_artifact_user" ON "agent_artifacts" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_material_task_source" ON "agent_materials" USING btree ("task_id","source_id");--> statement-breakpoint
CREATE INDEX "idx_agent_material_user" ON "agent_materials" USING btree ("user_id");