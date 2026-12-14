DROP INDEX "uq_semesters_user";--> statement-breakpoint
ALTER TABLE "semesters" ADD COLUMN "school_snapshot" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_semesters_user_external" ON "semesters" USING btree ("user_id","external_id");