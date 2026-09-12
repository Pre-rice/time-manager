-- ───────────────────────────────────────────────────────────────────────────
-- 修正 events 的索引（实测后修订）
--
-- 背景：`0000` 原本想为「结束时刻」建表达式索引，但 Postgres 拒绝它：
--   ERROR: functions in index expression must be marked IMMUTABLE
-- 原因是 `timestamptz + interval`（timestamptz_pl_interval）是 **STABLE** 而非
-- IMMUTABLE —— 结果依赖会话时区（DST 下 `+1 day` ≠ `+24 hours`）。
-- 换 make_interval / interval '60 seconds' / 字符串转换等写法**同样不行**，
-- 根子在操作符本身的易变性。这是 Postgres 的语义限制，不是写法问题。
--
-- 所以：
--   * 去掉 idx_events_user_end（不可能建立）
--   * idx_events_user_start 扩为 (user_id, start_at, duration_min)，
--     让「与窗口相交」查询的索引侧条件 `start_at < windowEnd` 走索引，
--     结束时刻的表达式只在堆上过滤。
--
-- 用 IF EXISTS：0000 里那条 CREATE INDEX 因整个迁移事务回滚、从未真正建出该索引，
-- 直接 DROP 会报 "index does not exist"。写成幂等更稳。
-- ───────────────────────────────────────────────────────────────────────────

DROP INDEX IF EXISTS "idx_events_user_end";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_events_user_start";--> statement-breakpoint
CREATE INDEX "idx_events_user_start" ON "events" USING btree ("user_id","start_at","duration_min");
