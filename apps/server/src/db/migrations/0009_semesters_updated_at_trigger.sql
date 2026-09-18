-- ───────────────────────────────────────────────────────────────────────────
-- `semesters.updated_at` 的自动维护
--
-- 与 0001 同一套做法、同一个理由：应用层写 `updated_at` 必然有地方漏写，
-- 而漏写不会报错，只会让「这份学期数据是什么时候同步下来的」永远停在第一次。
--
-- ⚠️ 为什么必须单独一条迁移：0001 是**逐表**建的触发器，新加的表不会自动带上。
-- 漏了这条不会报错 —— `semesters.updated_at` 会安静地停住，
-- 而契约里那个 `updatedAt` 正是给界面看的「数据新鲜度」。
-- ───────────────────────────────────────────────────────────────────────────

CREATE TRIGGER trg_semesters_updated_at
  BEFORE UPDATE ON "semesters"
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
