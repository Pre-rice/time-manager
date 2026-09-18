ALTER TABLE "events" DROP CONSTRAINT "ck_events_preparation_no_rrule";--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "series_id" uuid;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "recurrence_id" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "for_occurrence_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "occurrence_cancelled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_series_id_events_id_fk" FOREIGN KEY ("series_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_events_series" ON "events" USING btree ("series_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_events_series_recurrence" ON "events" USING btree ("series_id","recurrence_id") WHERE "events"."series_id" is not null and "events"."deleted_at" is null;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "ck_events_occurrence_rrule" CHECK ("events"."series_id" is null or "events"."rrule" is null);--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "ck_events_prep_anchor" CHECK ("events"."rrule" is null or "events"."for_occurrence_at" is null);--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "ck_events_for_occurrence_task" CHECK ("events"."parent_task_id" is null or "events"."for_occurrence_at" is null);