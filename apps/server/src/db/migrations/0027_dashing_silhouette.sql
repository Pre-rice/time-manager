CREATE TABLE "agent_school_work_items" (
	"user_id" uuid NOT NULL,
	"course_id" text NOT NULL,
	"assignment_id" text NOT NULL,
	"work_item_id" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_school_work_items" ADD CONSTRAINT "agent_school_work_items_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_school_work_items" ADD CONSTRAINT "agent_school_work_items_work_item_id_agent_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."agent_work_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_school_work_source" ON "agent_school_work_items" USING btree ("user_id","course_id","assignment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_school_work_item" ON "agent_school_work_items" USING btree ("work_item_id");