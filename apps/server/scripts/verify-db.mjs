/**
 * 数据库连通性自检 —— 用于验收 P0「迁移可从空库跑到最新」这一项。
 *
 * 它做三件事：
 *   1. 列出 public schema 下的表，确认迁移真的建出了表
 *   2. 验证 **CHECK 约束真的生效** —— 这是最关键的一条：
 *      旧项目的 CHECK 只保证「不同时挂两个父」，管不住「标记为准备却没有父」，
 *      于是孤立准备日程能写进库。我们要证明新 schema 挡住了它。
 *   3. 验证部分唯一索引与结束时刻表达式可用
 *
 * 用真实的 Neon 连接（走 pooler，与运行时一致）。
 * 用法：node --env-file=../../.env scripts/verify-db.mjs
 */
import { neon } from '@neondatabase/serverless'

const sql = neon(process.env.DATABASE_URL)

function ok(msg) {
  console.log(`  ✔ ${msg}`)
}
function fail(msg) {
  console.log(`  ✘ ${msg}`)
  process.exitCode = 1
}

console.log('=== 1. public schema 下的表 ===')
const tables = await sql`
  select table_name from information_schema.tables
  where table_schema = 'public' and table_type = 'BASE TABLE'
  order by table_name
`
const names = tables.map((r) => r.table_name)
console.log(`  共 ${names.length} 张：${names.join(', ')}`)

const expected = [
  'users', 'sessions', 'events', 'tasks', 'goals', 'calendar_markers',
  'credentials', 'job_runs', 'ingest_failures', 'pending_items',
]
for (const t of expected) {
  if (names.includes(t)) ok(`表存在：${t}`)
  else fail(`缺表：${t}`)
}

console.log('\n=== 2. updated_at 触发器 ===')
const triggers = await sql`
  select event_object_table as tbl, trigger_name
  from information_schema.triggers
  where trigger_schema = 'public' and trigger_name like 'trg_%_updated_at'
  order by event_object_table
`
console.log(`  共 ${triggers.length} 个`)
for (const t of triggers) console.log(`  - ${t.tbl}: ${t.trigger_name}`)
if (triggers.length >= 7) ok('触发器数量符合预期（7 张带 updated_at 的表）')
else fail(`触发器偏少：只有 ${triggers.length} 个`)

console.log('\n=== 3. 关键约束验证（准备时段）===')

// 先建一个用户，作为外键目标
const userRows = await sql`
  insert into users (username, password_hash)
  values ('__verify__', 'not-a-real-hash')
  returning id
`
const userId = userRows[0].id
ok(`建了临时用户 ${userId}`)

/** 尝试一次写入，返回是否被拒绝及错误信息 */
async function tryInsert(label, fn, { shouldFail }) {
  try {
    const r = await fn()
    if (shouldFail) fail(`${label}：**本应被拒绝，但写进去了**（id=${r[0]?.id}）`)
    else ok(`${label}：按预期写入`)
  } catch (error) {
    const msg = String(error.message ?? error).split('\n')[0]
    if (shouldFail) ok(`${label}：按预期被拒绝 —— ${msg}`)
    else fail(`${label}：**本应成功，却被拒绝** —— ${msg}`)
  }
}

// 3.1 准备时段必须有父（旧项目漏掉的那条）
await tryInsert(
  '「准备时段但没有父」应被拒绝',
  () =>
    sql`
      insert into events (user_id, type, title, start_at, duration_min)
      values (${userId}, 'preparation', '孤儿准备时段', now(), 60)
      returning id
    `,
  { shouldFail: true },
)

// 3.2 非准备时段不得挂父
await tryInsert(
  '「普通日程却挂了父」应被拒绝',
  async () => {
    const p = await sql`
      insert into events (user_id, type, title, start_at, duration_min)
      values (${userId}, 'event', '父日程', now(), 60) returning id
    `
    return sql`
      insert into events (user_id, type, title, start_at, duration_min, parent_event_id)
      values (${userId}, 'event', '普通日程却带父', now(), 60, ${p[0].id})
      returning id
    `
  },
  { shouldFail: true },
)

// 3.3 准备时段不得重复（rrule 必须为空）
await tryInsert(
  '「准备时段带 rrule」应被拒绝',
  async () => {
    const p = await sql`
      insert into events (user_id, type, title, start_at, duration_min)
      values (${userId}, 'event', '父日程2', now(), 60) returning id
    `
    return sql`
      insert into events (user_id, type, title, start_at, duration_min, rrule, parent_event_id)
      values (${userId}, 'preparation', '重复的准备时段', now(), 60, 'FREQ=WEEKLY', ${p[0].id})
      returning id
    `
  },
  { shouldFail: true },
)

// 3.4 只有一个父的准备时段应当成功
await tryInsert(
  '「有父的准备时段」应成功',
  async () => {
    const p = await sql`
      insert into events (user_id, type, title, start_at, duration_min)
      values (${userId}, 'event', '父日程3', now(), 60) returning id
    `
    return sql`
      insert into events (user_id, type, title, start_at, duration_min, parent_event_id)
      values (${userId}, 'preparation', '复习', now(), 90, ${p[0].id})
      returning id
    `
  },
  { shouldFail: false },
)

// 3.5 时间成对：有开始时间就必须有时长
await tryInsert(
  '「有开始时间但无时长」应被拒绝',
  () =>
    sql`
      insert into events (user_id, type, title, start_at)
      values (${userId}, 'event', '缺时长', now())
      returning id
    `,
  { shouldFail: true },
)

console.log('\n=== 4. 结束时刻表达式 ===')
// 注意：这里只验证表达式**可用**，不验证它有索引。
// 原因（实测确认）：`timestamptz + interval` 在 Postgres 里是 **STABLE** 而非
// IMMUTABLE（结果依赖会话时区，DST 下 +1 day ≠ +24 hours），
// 因此**无法**为它建表达式索引 —— 这是 Postgres 的语义限制，不是写法问题。
// 重叠查询改用 `start_at < windowEnd`（走索引）+ 该表达式在堆上过滤。
const endAt = await sql`
  select (start_at + duration_min * interval '1 minute') as end_at
  from events where user_id = ${userId} and duration_min = 90 limit 1
`
if (endAt.length === 1) {
  ok(`表达式可用，算出 end_at = ${new Date(endAt[0].end_at).toISOString()}`)
} else {
  fail('结束时刻表达式没取到数据')
}

console.log('\n=== 4b. 事件表的索引 ===')
const evIdx = await sql`
  select indexname from pg_indexes
  where schemaname = 'public' and tablename = 'events' order by indexname
`
for (const r of evIdx) console.log(`  - ${r.indexname}`)
const needed = [
  'idx_events_user_start',
  'idx_events_user_alive',
  'idx_events_parent_event',
  'idx_events_parent_task',
  'uq_events_external',
]
for (const n of needed) {
  if (evIdx.some((r) => r.indexname === n)) ok(`索引存在：${n}`)
  else fail(`缺索引：${n}`)
}
if (evIdx.some((r) => r.indexname === 'idx_events_user_end')) {
  fail('不该存在的表达式索引 idx_events_user_end 仍在')
} else {
  ok('已移除无法建立的表达式索引 idx_events_user_end（Postgres 不允许 STABLE 表达式入索引）')
}

console.log('\n=== 5. 清理临时数据 ===')
await sql`delete from users where id = ${userId}`
const left = await sql`select count(*)::int as n from events where user_id = ${userId}`
if (left[0].n === 0) ok('级联删除生效：删用户后其日程也清掉了')
else fail(`级联删除没生效，还剩 ${left[0].n} 条日程`)

console.log('\n' + (process.exitCode === 1 ? '❌ 有校验未通过' : '✅ 全部校验通过'))
