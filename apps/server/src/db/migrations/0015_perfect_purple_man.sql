ALTER TABLE "agent_memories" ADD CONSTRAINT "ck_agent_memory_scope" CHECK (jsonb_typeof("agent_memories"."scope") = 'object'
    and "agent_memories"."scope"->>'kind' in ('account','course','project','work')
    and jsonb_typeof("agent_memories"."scope"->'key') = 'string' and length("agent_memories"."scope"->>'key') <= 200
    and (("agent_memories"."scope"->>'kind' = 'account') = ("agent_memories"."scope"->>'key' = ''))
    and ("agent_memories"."scope"->>'kind' <> 'work' or "agent_memories"."scope"->>'key' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'));--> statement-breakpoint
ALTER TABLE "agent_memories" ADD CONSTRAINT "ck_agent_memory_source" CHECK (length("agent_memories"."topic") between 1 and 120 and length("agent_memories"."source_quote") between 1 and 8000);--> statement-breakpoint
ALTER TABLE "agent_memory_revisions" ADD CONSTRAINT "ck_agent_memory_revision" CHECK ("agent_memory_revisions"."version" > 0 and "agent_memory_revisions"."operation" in ('save','replace','forget')
    and length("agent_memory_revisions"."source_quote") between 1 and 8000
    and (("agent_memory_revisions"."operation" = 'forget' and "agent_memory_revisions"."content" is null)
      or ("agent_memory_revisions"."operation" <> 'forget' and length("agent_memory_revisions"."content") between 1 and 2000)));--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "ck_agent_tasks_work_revision" CHECK ("agent_tasks"."work_revision" > 0);--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "ck_agent_tasks_memory_versions" CHECK (jsonb_typeof("agent_tasks"."memory_versions") = 'array');--> statement-breakpoint
ALTER TABLE "agent_work_items" ADD CONSTRAINT "ck_agent_work_scopes" CHECK (jsonb_typeof("agent_work_items"."scopes") = 'array');