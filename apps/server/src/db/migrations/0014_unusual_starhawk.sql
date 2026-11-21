CREATE TABLE "agent_conversations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"is_main" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_memories" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"scope" jsonb NOT NULL,
	"scope_key" text NOT NULL,
	"topic" text NOT NULL,
	"content" text,
	"version" integer DEFAULT 1 NOT NULL,
	"deleted" boolean DEFAULT false NOT NULL,
	"source_task_id" uuid NOT NULL,
	"source_request_id" uuid NOT NULL,
	"source_quote" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_agent_memory_version" CHECK ("agent_memories"."version" > 0),
	CONSTRAINT "ck_agent_memory_content" CHECK (("agent_memories"."deleted" and "agent_memories"."content" is null) or (not "agent_memories"."deleted" and length("agent_memories"."content") between 1 and 2000))
);
--> statement-breakpoint
CREATE TABLE "agent_memory_revisions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"memory_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"content" text,
	"operation" text NOT NULL,
	"source_task_id" uuid NOT NULL,
	"source_request_id" uuid NOT NULL,
	"source_quote" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_work_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"goal" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"scopes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_agent_work_revision" CHECK ("agent_work_items"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "conversation_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "work_item_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "work_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "summary" text;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "memory_versions" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "superseded" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_conversations" ADD CONSTRAINT "agent_conversations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_memories" ADD CONSTRAINT "agent_memories_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_memories" ADD CONSTRAINT "agent_memories_source_task_id_agent_tasks_id_fk" FOREIGN KEY ("source_task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_memory_revisions" ADD CONSTRAINT "agent_memory_revisions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_memory_revisions" ADD CONSTRAINT "agent_memory_revisions_memory_id_agent_memories_id_fk" FOREIGN KEY ("memory_id") REFERENCES "public"."agent_memories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_memory_revisions" ADD CONSTRAINT "agent_memory_revisions_source_task_id_agent_tasks_id_fk" FOREIGN KEY ("source_task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_work_items" ADD CONSTRAINT "agent_work_items_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_work_items" ADD CONSTRAINT "agent_work_items_conversation_id_agent_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."agent_conversations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_conversation_main" ON "agent_conversations" USING btree ("user_id") WHERE "agent_conversations"."is_main" = true;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_memory_topic" ON "agent_memories" USING btree ("user_id","scope_key","topic");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_memory_revision" ON "agent_memory_revisions" USING btree ("memory_id","version");--> statement-breakpoint
CREATE INDEX "idx_agent_work_user" ON "agent_work_items" USING btree ("user_id","conversation_id");--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_conversation_id_agent_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."agent_conversations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_work_item_id_agent_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."agent_work_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_agent_tasks_work" ON "agent_tasks" USING btree ("user_id","work_item_id");
--> statement-breakpoint
CREATE TRIGGER trg_agent_work_items_updated_at BEFORE UPDATE ON agent_work_items FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
CREATE TRIGGER trg_agent_memories_updated_at BEFORE UPDATE ON agent_memories FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
-- 历史逐条保留，不能仅凭时间邻近猜测它们属于同一事项。
INSERT INTO agent_conversations(id, user_id, title, is_main)
SELECT gen_random_uuid(), user_id, '主对话', true FROM (SELECT DISTINCT user_id FROM agent_tasks) owners;
--> statement-breakpoint
INSERT INTO agent_work_items(id, user_id, conversation_id, goal, created_at)
SELECT t.id, t.user_id, c.id,
  (SELECT m->>'text' FROM jsonb_array_elements(t.messages) WITH ORDINALITY AS messages(m,n) WHERE m->>'role' = 'user' ORDER BY n LIMIT 1),
  t.created_at
FROM agent_tasks t JOIN agent_conversations c ON c.user_id = t.user_id AND c.is_main;
--> statement-breakpoint
UPDATE agent_tasks t SET conversation_id = w.conversation_id, work_item_id = w.id
FROM agent_work_items w WHERE w.id = t.id AND w.user_id = t.user_id;
