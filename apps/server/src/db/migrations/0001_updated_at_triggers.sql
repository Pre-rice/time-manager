-- ───────────────────────────────────────────────────────────────────────────
-- updated_at 自动维护
--
-- 为什么用触发器而不是应用层写：应用层必然有地方漏写，而漏写不会报错，
-- 只会让版本号不再变化 —— 于是「乐观更新的冲突检测」静默失效。
-- 交给数据库，才有「不可能忘」的保证。
--
-- 覆盖所有带 updated_at 的表。与 schema.ts 中的 updatedAt 列一一对应。
-- ───────────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

CREATE TRIGGER trg_users_updated_at
  BEFORE UPDATE ON "users"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint

CREATE TRIGGER trg_events_updated_at
  BEFORE UPDATE ON "events"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint

CREATE TRIGGER trg_tasks_updated_at
  BEFORE UPDATE ON "tasks"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint

CREATE TRIGGER trg_goals_updated_at
  BEFORE UPDATE ON "goals"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint

CREATE TRIGGER trg_calendar_markers_updated_at
  BEFORE UPDATE ON "calendar_markers"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint

CREATE TRIGGER trg_credentials_updated_at
  BEFORE UPDATE ON "credentials"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint

CREATE TRIGGER trg_pending_items_updated_at
  BEFORE UPDATE ON "pending_items"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
