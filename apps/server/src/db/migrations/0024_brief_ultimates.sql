CREATE TABLE "agent_school_submissions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"definition" jsonb NOT NULL,
	"files" jsonb NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"error" text,
	"run_token" uuid,
	"approved_at" timestamp with time zone,
	"stop_requested_at" timestamp with time zone,
	"response_receipt" jsonb,
	"raw_response" jsonb,
	"verified_receipt" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_agent_school_submission_status" CHECK ("agent_school_submissions"."status" in ('draft','approved','preparing','uploading','uploaded','submitting','unknown','submitted','failed','stopped','invalidated')),
	CONSTRAINT "ck_agent_school_submission_files" CHECK (jsonb_typeof("agent_school_submissions"."files") = 'array' and jsonb_array_length("agent_school_submissions"."files") > 0),
	CONSTRAINT "ck_agent_school_submission_approval" CHECK ("agent_school_submissions"."status" not in ('approved','preparing','uploading','uploaded','submitting','unknown','submitted') or "agent_school_submissions"."approved_at" is not null),
	CONSTRAINT "ck_agent_school_submission_receipt" CHECK ("agent_school_submissions"."status" <> 'submitted' or ("agent_school_submissions"."response_receipt" is not null and "agent_school_submissions"."verified_receipt" is not null))
);
--> statement-breakpoint
ALTER TABLE "agent_school_submissions" ADD CONSTRAINT "agent_school_submissions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_school_submissions" ADD CONSTRAINT "agent_school_submissions_task_id_agent_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_agent_school_submission_user" ON "agent_school_submissions" USING btree ("user_id","task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_school_submission_active" ON "agent_school_submissions" USING btree ("user_id",("definition"->'source'->>'courseId'),("definition"->'source'->>'assignmentId')) WHERE "agent_school_submissions"."status" in ('approved','preparing','uploading','uploaded','submitting','unknown');
--> statement-breakpoint
CREATE TRIGGER trg_agent_school_submissions_updated_at BEFORE UPDATE ON agent_school_submissions FOR EACH ROW EXECUTE FUNCTION set_updated_at();
