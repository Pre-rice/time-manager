/**
 * 在独立测试库验证空库迁移后的结构与写入约束。
 *
 * 它做三件事：
 *   1. 列出 public schema 下的表，确认迁移真的建出了表
 *   2. 验证 **CHECK 约束真的生效** —— 这是最关键的一条：
 *      旧项目的 CHECK 只保证「不同时挂两个父」，管不住「标记为准备却没有父」，
 *      于是孤立准备日程能写进库。我们要证明新 schema 挡住了它。
 *   3. 验证部分唯一索引与结束时刻表达式可用
 *
 * 用法：配置 TEST_DATABASE_URL 后运行 pnpm --filter server db:verify。
 */
import { neon } from '@neondatabase/serverless'
import pg from 'pg'

const { TEST_DATABASE_DRIVER: DATABASE_DRIVER = 'postgres', TEST_DATABASE_URL: DATABASE_URL } =
  process.env
if (!DATABASE_URL) throw new Error('缺少 TEST_DATABASE_URL')
if (DATABASE_DRIVER !== 'neon' && DATABASE_DRIVER !== 'postgres') {
  throw new Error('TEST_DATABASE_DRIVER 必须为 neon 或 postgres')
}
const pool =
  DATABASE_DRIVER === 'postgres'
    ? new pg.Pool({
        connectionString: DATABASE_URL,
        connectionTimeoutMillis: 10_000,
        allowExitOnIdle: true,
      })
    : undefined
const sql = pool
  ? async (strings, ...values) => {
      const text = strings.reduce(
        (query, part, index) => query + (index ? `$${index}` : '') + part,
        '',
      )
      return (await pool.query(text, values)).rows
    }
  : neon(DATABASE_URL)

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
  'users',
  'sessions',
  'events',
  'tasks',
  'goals',
  'calendar_markers',
  'credentials',
  'job_runs',
  'ingest_failures',
  'pending_items',
  'semesters',
  'agent_tasks',
  'agent_materials',
  'agent_artifacts',
  'agent_conversations',
  'agent_work_items',
  'agent_memories',
  'agent_memory_revisions',
  'agent_devices',
  'agent_executions',
  'agent_execution_receipts',
  'agent_automation_rules',
  'agent_automation_runs',
  'agent_school_submissions',
  'agent_school_inventories',
  'agent_school_work_items',
  'feishu_authorizations',
  'feishu_inbox',
  'feishu_oauth_states',
  'feishu_subscriptions',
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
const timestamped = await sql`
  select table_name from information_schema.columns
  where table_schema = 'public' and column_name = 'updated_at'
`
for (const { table_name: table } of timestamped) {
  if (triggers.some((trigger) => trigger.tbl === table)) ok(`updated_at 触发器存在：${table}`)
  else fail(`缺少 updated_at 触发器：${table}`)
}

console.log('\n=== 3. 关键约束验证（准备时段）===')

// 先建一个用户，作为外键目标
const userRows = await sql`
  insert into users (username, password_hash)
  values (${'verify-' + crypto.randomUUID()}, 'not-a-real-hash')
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

// 3.3 准备时段**可以**自己重复了（2026-09-14 用户定案，原来那条
//     「准备时段不得带 rrule」的 CHECK 已拆掉）。
//     这里同时验证「新列与新 CHECK 都在」+「例外行不许带 rrule」。
await tryInsert(
  '「准备时段带 rrule」现在应当**通过**（准备可以自己重复）',
  async () => {
    const p = await sql`
      insert into events (user_id, type, title, start_at, duration_min)
      values (${userId}, 'event', '父日程2', now(), 60) returning id
    `
    return sql`
      insert into events (user_id, type, title, start_at, duration_min, rrule, parent_event_id)
      values (${userId}, 'preparation', '重复的准备时段', now(), 60, 'RRULE:FREQ=WEEKLY', ${p[0].id})
      returning id
    `
  },
  { shouldFail: false },
)

// 3.3·B5 **父是重复日程 + 准备自己带 rrule（不带锚点）** 应当通过 ——
//       这就是「每次都要准备」（`docs/视图与交互设计.md` §9.11 的 B5）。
//       数据库侧对它没有额外约束（服务端那条「锚点与自己的 rrule 至少要有一个」
//       是跨行判断，写不进 CHECK），所以这里只验「库不拦它」。
await tryInsert(
  '「父重复 + 准备自己带 rrule、不带锚点」应当**通过**（B5：每次都要准备）',
  async () => {
    const p = await sql`
      insert into events (user_id, type, title, start_at, duration_min, rrule)
      values (${userId}, 'event', 'B5 的父（每周）', now(), 60, 'RRULE:FREQ=WEEKLY;COUNT=4')
      returning id
    `
    return sql`
      insert into events (user_id, type, title, start_at, duration_min, rrule, parent_event_id)
      values (${userId}, 'preparation', 'B5 每次都要准备', now(), 30,
              'RRULE:FREQ=WEEKLY;BYDAY=SU;COUNT=4', ${p[0].id})
      returning id
    `
  },
  { shouldFail: false },
)

// 3.3a 例外行不许再带规则（防嵌套：例外行是「某一次的替身」，本身不再展开）
await tryInsert(
  '「例外行带 rrule」应被拒绝（ck_events_occurrence_rrule）',
  async () => {
    const s = await sql`
      insert into events (user_id, type, title, start_at, duration_min, rrule)
      values (${userId}, 'event', '系列', now(), 60, 'RRULE:FREQ=WEEKLY;COUNT=4') returning id
    `
    return sql`
      insert into events (user_id, type, title, start_at, duration_min, rrule, series_id, recurrence_id)
      values (${userId}, 'event', '例外行还带规则', now(), 60, 'RRULE:FREQ=DAILY',
              ${s[0].id}, now())
      returning id
    `
  },
  { shouldFail: true },
)

// 3.3b 「每次都要准备」与「只为某一次准备」互斥（ck_events_prep_anchor）
await tryInsert(
  '「准备时段同时带 rrule 与 for_occurrence_at」应被拒绝（ck_events_prep_anchor）',
  async () => {
    const p = await sql`
      insert into events (user_id, type, title, start_at, duration_min)
      values (${userId}, 'event', '父日程2b', now(), 60) returning id
    `
    return sql`
      insert into events (user_id, type, title, start_at, duration_min, rrule, for_occurrence_at, parent_event_id)
      values (${userId}, 'preparation', '又每次又那一次', now(), 60, 'RRULE:FREQ=WEEKLY', now(), ${p[0].id})
      returning id
    `
  },
  { shouldFail: true },
)

// 3.3c 父是待办时锚点必须为空（ck_events_for_occurrence_task）
await tryInsert(
  '「准备时段挂在待办下却带锚点」应被拒绝（ck_events_for_occurrence_task）',
  async () => {
    const t = await sql`
      insert into tasks (user_id, title) values (${userId}, '待办') returning id
    `
    return sql`
      insert into events (user_id, type, title, start_at, duration_min, for_occurrence_at, parent_task_id)
      values (${userId}, 'preparation', '给待办准备却带锚点', now(), 60, now(), ${t[0].id})
      returning id
    `
  },
  { shouldFail: true },
)

// 3.3d 同一次发生的两条例外行应被唯一索引挡住（那会让 applyExceptions 抛错）
await tryInsert(
  '「同一次发生挂两条例外行」应被拒绝（uq_events_series_recurrence）',
  async () => {
    const s = await sql`
      insert into events (user_id, type, title, start_at, duration_min, rrule)
      values (${userId}, 'event', '系列2', now(), 60, 'RRULE:FREQ=WEEKLY;COUNT=4') returning id
    `
    // ⚠️ 锚点必须是**同一个时刻**：两次 `now()` 是两个不同的瞬间
    // （每条语句各自一个事务），拿它们当锚点等于在比两条不同的记录 ——
    // 唯一索引当然不会拦。这不是索引没生效，是这条校验自己写错了。
    const anchor = new Date('2026-03-02T01:00:00.000Z')
    await sql`
      insert into events (user_id, type, title, start_at, duration_min, series_id, recurrence_id)
      values (${userId}, 'event', '例外行 A', now(), 60, ${s[0].id}, ${anchor})
    `
    return sql`
      insert into events (user_id, type, title, start_at, duration_min, series_id, recurrence_id)
      values (${userId}, 'event', '例外行 B', now(), 60, ${s[0].id}, ${anchor})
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

console.log('\n=== 3.6 单次修改与锚点的新列 ===')
const evCols = await sql`
  select column_name, is_nullable, data_type
  from information_schema.columns
  where table_schema = 'public' and table_name = 'events'
  order by column_name
`
for (const name of ['series_id', 'recurrence_id', 'for_occurrence_at', 'occurrence_cancelled']) {
  const col = evCols.find((r) => r.column_name === name)
  if (col === undefined) {
    fail(`缺列：events.${name}`)
    continue
  }
  // 前三列必须可空（普通日程 / 准备时段 / 例外行共用一张表）；
  // occurrence_cancelled 必须 NOT NULL DEFAULT false
  const wantNullable = name !== 'occurrence_cancelled'
  const actualNullable = col.is_nullable === 'YES'
  if (wantNullable === actualNullable) ok(`列存在且可空性正确：events.${name}（${col.data_type}）`)
  else fail(`events.${name} 的可空性不对：期望 ${wantNullable ? '可空' : 'NOT NULL'}`)
}

console.log('\n=== 3.7 旧 CHECK 已拆掉（准备可以自己重复）===')
const droppedCheck = await sql`
  select conname from pg_constraint
  where conrelid = 'public.events'::regclass and conname = 'ck_events_preparation_no_rrule'
`
if (droppedCheck.length === 0) ok('ck_events_preparation_no_rrule 已不存在')
else fail('ck_events_preparation_no_rrule 还在 —— 准备日程无法自己重复')
const newChecks = await sql`
  select conname from pg_constraint
  where conrelid = 'public.events'::regclass and conname like 'ck_events_%'
  order by conname
`
for (const name of [
  'ck_events_occurrence_rrule',
  'ck_events_prep_anchor',
  'ck_events_for_occurrence_task',
]) {
  if (newChecks.some((r) => r.conname === name)) ok(`CHECK 存在：${name}`)
  else fail(`缺 CHECK：${name}`)
}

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
  // 单次修改（例外行）用：自引用外键的索引 + 「同一次发生只许一条活着的例外行」
  'idx_events_series',
  'uq_events_series_recurrence',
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
await pool?.end()
