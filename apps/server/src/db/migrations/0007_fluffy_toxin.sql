ALTER TABLE "events" DROP CONSTRAINT "ck_events_source";--> statement-breakpoint
ALTER TABLE "tasks" DROP CONSTRAINT "ck_tasks_source";--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "ck_events_source" CHECK ("events"."source" in ('manual','fudan','elearning','feishu'));--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "ck_tasks_source" CHECK ("tasks"."source" in ('manual','fudan','elearning','feishu'));