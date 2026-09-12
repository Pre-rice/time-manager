import { sql, type SQL } from 'drizzle-orm'
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core'

/**
 * 契约真相源 —— 全部业务表定义。
 *
 * 约定（见 docs/P0-契约与骨架设计.md 第五节）：
 *   - 每张业务表都有 `user_id`，且查询**必须**带租户条件。
 *   - 时间一律 `timestamptz` 存 UTC；结束时刻由 `endAtExpr` 算出，不存列。
 *   - `updated_at` 由数据库触发器维护（P0 后补），不靠应用层写。
 *   - 枚举用 text + CHECK，不用 pg enum —— 日程类型「后续可扩展」，
 *     加取值时 CHECK 改一行，pg enum 要 ALTER TYPE 且有事务限制。
 *   - 删除一律软删除（`deleted_at`）。
 */

/** 所有带 `updated_at` 的表共用：由数据库触发器维护，应用层写入会被覆盖 */
const updatedAt = timestamp('updated_at', { withTimezone: true, mode: 'date' })
  .notNull()
  .default(sql`now()`)

const createdAt = timestamp('created_at', { withTimezone: true, mode: 'date' })
  .notNull()
  .default(sql`now()`)

// ─────────────────────────────────────────────────────────────────────────────
// 用户与会话
// ─────────────────────────────────────────────────────────────────────────────

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    username: text('username').notNull(),
    passwordHash: text('password_hash').notNull(),
    createdAt,
    updatedAt,
  },
  (t) => [uniqueIndex('uq_users_username').on(sql`lower(${t.username})`)],
)

/**
 * 有状态会话（不用无状态 JWT）—— 为了「登出即失效」与「可撤销」。
 * `token_hash` 存哈希不存明文：数据库泄露时无法直接冒用。
 * 代价（已接受）：无法反查「这个 token 属于哪台设备」，故做不了「查看登录设备」。
 */
export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'date' }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    createdAt,
  },
  (t) => [
    uniqueIndex('uq_sessions_token_hash').on(t.tokenHash),
    index('idx_sessions_user').on(t.userId),
  ],
)

// ─────────────────────────────────────────────────────────────────────────────
// 日程（含准备时段）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 时间存储：`start_at` + `duration_min` 为真相源，**结束时刻由表达式算出**。
 *
 * - 用 duration 而非独立的 end 时刻作为真相源：重复日程每次发生要重算结束时刻，
 *   存时长可避免跨夏令时的结束时刻漂移（见 ARCHITECTURE.md 数据节）。
 * - 后果：界面上改结束时间 → 实际改的是 duration_min。
 * - 全天事件：`is_all_day = true`，`start_at` 为当天 00:00、`duration_min = 1440`。
 */
export const events = pgTable(
  'events',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),

    /** event | class | exam | preparation（可扩展，故用 text + CHECK） */
    type: text('type').notNull().default('event'),
    title: text('title').notNull(),
    description: text('description'),

    isAllDay: boolean('is_all_day').notNull().default(false),

    /**
     * 重点标记 —— 与 `tasks.is_important` **同构**（都是布尔值，不是优先级数字）。
     *
     * 为什么两处统一用布尔值而不是优先级数字：旧项目最初用 `priority`（0–3），
     * 后来在一次数据模型重构里**专门删掉了它**，换成 `is_important`
     * （见 `docs/架构复核.md`）。理由是多档优先级在实际使用中并不会被认真维护，
     * 而「重要 / 不重要」是真实会被用到的二元判断。日程这里沿用同一结论，
     * 避免出现「待办用布尔、日程用数字」这种无谓的不一致。
     */
    isImportant: boolean('is_important').notNull().default(false),

    /** 可空**仅**表示数据源明确没有时间；解析失败是错误，不入库（落 ingest_failures） */
    startAt: timestamp('start_at', { withTimezone: true, mode: 'date' }),
    durationMin: integer('duration_min'),

    /** IANA 时区标识，展开重复时用于还原本地墙钟时间 */
    tzid: text('tzid').notNull().default('Asia/Shanghai'),
    /** null = 不重复。准备时段必须为 null（约束保证） */
    rrule: text('rrule'),

    /** manual | fudan | feishu */
    source: text('source').notNull().default('manual'),
    /** 抓取数据的外部唯一标识；手动数据为 null */
    externalId: text('external_id'),
    /** 用户改过 → 抓取不再覆盖，记一条冲突 */
    userModified: boolean('user_modified').notNull().default(false),
    /** 用户在教务侧看不到这条了 → 标记而非删除 */
    missingFromSource: boolean('missing_from_source').notNull().default(false),

    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),

    // ── 准备时段的父引用（单父，已定案）──────────────────────────────────
    // 自引用外键必须用 AnyPgColumn 标注返回类型。
    // 写成 `(): typeof events.id => events.id` 会让 TS 报循环推断
    // （TS7022 / TS2577）—— 表类型引用自身的初始化器。这是 Drizzle 的已知陷阱，
    // 已实测确认（见 docs/P0-契约与骨架设计.md）。
    parentEventId: uuid('parent_event_id').references((): AnyPgColumn => events.id, {
      onDelete: 'cascade',
    }),
    parentTaskId: uuid('parent_task_id'),

    createdAt,
    updatedAt,
  },
  (t) => [
    check('ck_events_type', sql`${t.type} in ('event','class','exam','preparation')`),
    check('ck_events_source', sql`${t.source} in ('manual','fudan','feishu')`),

    // ① 互斥：不得同时挂两个父（旧项目只有这一条）
    check(
      'ck_events_parent_mutex',
      sql`${t.parentEventId} is null or ${t.parentTaskId} is null`,
    ),
    // ② 双向存在性：是准备时段就必有父；不是准备时段就必无父。
    //    旧项目缺这一条，于是「标记为准备却没有父」的孤儿记录可以写进库。
    check(
      'ck_events_parent_required',
      sql`(${t.type} = 'preparation' and (${t.parentEventId} is not null or ${t.parentTaskId} is not null))
          or (${t.type} <> 'preparation' and ${t.parentEventId} is null and ${t.parentTaskId} is null)`,
    ),
    // 准备时段是具体时刻，本身不重复
    check(
      'ck_events_preparation_no_rrule',
      sql`${t.type} <> 'preparation' or ${t.rrule} is null`,
    ),
    // 有时间就必须有时长（结束时刻由两者算出，缺一就算不出来）
    check(
      'ck_events_time_pair',
      sql`(${t.startAt} is null and ${t.durationMin} is null)
          or (${t.startAt} is not null and ${t.durationMin} is not null and ${t.durationMin} > 0)`,
    ),

    // 抓取数据的唯一键：建在数据库层，不用应用层「先查后插」（并发下必有竞态）
    uniqueIndex('uq_events_external')
      .on(t.userId, t.source, t.externalId)
      .where(sql`${t.externalId} is not null`),

    // ⚠️ 这里**不能**为结束时刻建表达式索引。
    //
    // 实测确认（见 docs/P0-契约与骨架设计.md §5.4 的修订）：
    // `timestamptz + interval` 在 Postgres 里是 **STABLE**，不是 IMMUTABLE ——
    // 结果依赖会话时区（DST 下 `+1 day` ≠ `+24 hours`）。
    // 因此 Postgres 拒绝把它放进索引表达式：
    //   ERROR: functions in index expression must be marked IMMUTABLE
    // 换成 `make_interval`、`interval '60 seconds'`、字符串拼接转换等写法**同样不行**，
    // 因为根子在 `timestamptz_pl_interval` 的易变性。这是 Postgres 的语义限制。
    //
    // 所以「与窗口相交」查询改为（见 docs/数据一致性与任务可靠性设计.md §八）：
    //   start_at < windowEnd                              -- 走这个索引
    //   and start_at + duration_min * interval '1 minute' > windowStart  -- 堆上过滤
    // 个人级数据量（几年几千条）下这是标准做法。
    index('idx_events_user_start').on(t.userId, t.startAt, t.durationMin),
    index('idx_events_user_alive').on(t.userId).where(sql`${t.deletedAt} is null`),
    // 父列必须建索引：PG 外键不自动建索引，缺了会让级联删除全表扫描
    index('idx_events_parent_event').on(t.parentEventId),
    index('idx_events_parent_task').on(t.parentTaskId),
  ],
)

/**
 * 事件的**结束时刻**表达式 —— 用于**查询与堆上过滤**，不用于建索引。
 *
 * 为什么不用 `end_at` 列（三种做法中已定案选第三种）：
 *   - **生成列**：Postgres 支持（`GENERATED ALWAYS AS (...) STORED`），
 *     但 **Drizzle 0.45.2 的 timestamp 列没有 `generatedAlwaysAs`** ——
 *     实测该 API 只存在于通用列 builder 与整数列。硬写会造成「类型上可写、
 *     数据库却拒绝写入」的不一致。
 *   - **普通列 + 触发器**：可行，但要维护一份冗余数据。
 *   - **不存该列、用表达式**（已选）：`end_at` 完全能由 `start_at` 与
 *     `duration_min` 算出，**存它就是存冗余**。能算出来的就不该另存一份 ——
 *     这与「禁止用估算值顶替真实数据」同源。
 *
 * ⚠️ **重要修订（实测得出）**：本表达式**不能**用于索引。
 * `timestamptz + interval` 是 STABLE 而非 IMMUTABLE（依赖会话时区，DST 下
 * `+1 day` ≠ `+24 hours`），Postgres 因此拒绝它入索引表达式：
 *   ERROR: functions in index expression must be marked IMMUTABLE
 * 换 `make_interval` 等写法无效 —— 根子在 `timestamptz_pl_interval`。
 * 所以重叠查询的索引侧条件用 `start_at < windowEnd`（走
 * `idx_events_user_start`），本表达式只在堆上过滤。
 */
export const endAtExpr: SQL = sql`${events.startAt} + ${events.durationMin} * interval '1 minute'`

// ─────────────────────────────────────────────────────────────────────────────
// 待办
// ─────────────────────────────────────────────────────────────────────────────

export const tasks = pgTable(
  'tasks',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),

    title: text('title').notNull(),
    description: text('description'),

    /** DDL 可选：没有 DDL 的不进日历，只出现在列表里 */
    deadline: timestamp('deadline', { withTimezone: true, mode: 'date' }),
    isImportant: boolean('is_important').notNull().default(false),
    /** todo | in_progress | done | cancelled */
    status: text('status').notNull().default('todo'),

    source: text('source').notNull().default('manual'),
    externalId: text('external_id'),
    userModified: boolean('user_modified').notNull().default(false),
    missingFromSource: boolean('missing_from_source').notNull().default(false),

    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),

    createdAt,
    updatedAt,
  },
  (t) => [
    check(
      'ck_tasks_status',
      sql`${t.status} in ('todo','in_progress','done','cancelled')`,
    ),
    check('ck_tasks_source', sql`${t.source} in ('manual','fudan','feishu')`),
    uniqueIndex('uq_tasks_external')
      .on(t.userId, t.source, t.externalId)
      .where(sql`${t.externalId} is not null`),
    index('idx_tasks_user_status').on(t.userId, t.status),
    index('idx_tasks_user_deadline').on(t.userId, t.deadline),
  ],
)

// ─────────────────────────────────────────────────────────────────────────────
// 长期目标
// ─────────────────────────────────────────────────────────────────────────────

export const goals = pgTable(
  'goals',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),

    title: text('title').notNull(),
    description: text('description'),
    targetValue: integer('target_value'),
    currentValue: integer('current_value').notNull().default(0),
    unit: text('unit'),

    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),

    createdAt,
    updatedAt,
  },
  (t) => [index('idx_goals_user_alive').on(t.userId).where(sql`${t.deletedAt} is null`)],
)

// ─────────────────────────────────────────────────────────────────────────────
// 日历标识（节日预设 + 自定义特殊日期）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `user_id` 为 null = **系统预设**（全局共享一份）；非空 = **用户自定义**。
 *
 * 这样一条规则同时表达两种，且结构性地解决了旧项目 `SpecialDate` 无 user_id
 * 导致的「隔离不彻底」——预设本来就不该有 user_id，自定义必须有。
 *
 * `kind = 'custom'` 时可能同一天多条，故自定义唯一键**必须包含 label**，
 * 否则「同一天两个自定义标识」会被唯一约束挡住。
 * 预设（holiday / adjusted_workday）同一天只会有一条，唯一键不含 label。
 */
export const calendarMarkers = pgTable(
  'calendar_markers',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    /** null = 系统预设 */
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),

    /** 只存日期，不存时刻 —— 用 date 语义的 timestamptz（当日 UTC 00:00） */
    date: timestamp('date', { withTimezone: true, mode: 'date' }).notNull(),
    /** holiday | adjusted_workday | custom */
    kind: text('kind').notNull(),
    label: text('label').notNull(),

    /** 预设数据集的版本号；自定义为 null */
    presetVersion: text('preset_version'),

    createdAt,
    updatedAt,
  },
  (t) => [
    check(
      'ck_markers_kind',
      sql`${t.kind} in ('holiday','adjusted_workday','custom')`,
    ),
    // 预设：全局唯一（同一天同类型只有一条）
    uniqueIndex('uq_markers_preset')
      .on(t.date, t.kind)
      .where(sql`${t.userId} is null`),
    // 自定义：按用户 + 日期 + 类型 + 名称唯一
    uniqueIndex('uq_markers_user')
      .on(t.userId, t.date, t.kind, t.label)
      .where(sql`${t.userId} is not null`),
    // 预设不该带版本以外的私有信息；版本号只有预设才有
    check(
      'ck_markers_preset_version',
      sql`(${t.userId} is null and ${t.presetVersion} is not null)
          or (${t.userId} is not null and ${t.presetVersion} is null)`,
    ),
  ],
)

// ─────────────────────────────────────────────────────────────────────────────
// 凭据（复旦密码、AI api_key）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 加密后的凭据。**只进不出**：接口只接受写入，任何接口都不返回内容。
 * 主密钥在环境变量里，绝不入库（数据库泄露时拿到的是解不开的密文）。
 */
export const credentials = pgTable(
  'credentials',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),

    /** fudan | ai */
    kind: text('kind').notNull(),
    /** 认证加密（AES-256-GCM），密文含 nonce 与 auth tag */
    encryptedPayload: text('encrypted_payload').notNull(),

    createdAt,
    updatedAt,
  },
  (t) => [
    check('ck_credentials_kind', sql`${t.kind} in ('fudan','ai')`),
    uniqueIndex('uq_credentials_user_kind').on(t.userId, t.kind),
  ],
)

// ─────────────────────────────────────────────────────────────────────────────
// 任务执行记录与失败条目
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 每次任务执行一条。cron 失败不重试、best effort 投递、Vercel 日志只留 1 小时，
 * 所以「失败可见性」必须由这张表承担（见 ARCHITECTURE.md 安全与数据完整性约定）。
 */
export const jobRuns = pgTable(
  'job_runs',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    /** null = 全局任务（如每日 cron）；非空 = 针对某用户的任务（如抓取） */
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),

    /** daily_sync | morning_push | feishu_poll */
    kind: text('kind').notNull(),
    /** cron | manual */
    trigger: text('trigger').notNull(),

    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`now()`),
    /** null = 运行中 */
    finishedAt: timestamp('finished_at', { withTimezone: true, mode: 'date' }),
    /** running | success | partial | failed | skipped */
    status: text('status').notNull().default('running'),

    /** 结构化统计，例如 { coursesCreated: 3, failures: 1 } */
    stats: jsonb('stats'),
    errorSummary: text('error_summary'),
    detail: jsonb('detail'),

    createdAt,
  },
  (t) => [
    check(
      'ck_job_runs_status',
      sql`${t.status} in ('running','success','partial','failed','skipped')`,
    ),
    check('ck_job_runs_trigger', sql`${t.trigger} in ('cron','manual')`),
    check('ck_job_runs_kind', sql`${t.kind} in ('daily_sync','morning_push','feishu_poll')`),
    index('idx_job_runs_kind_started').on(t.kind, t.startedAt),
    // 幂等锁的实现基础：同一 kind 同时只允许一次 running，租约靠 started_at 判过期
    uniqueIndex('uq_job_runs_running')
      .on(t.kind, sql`coalesce(${t.userId}, '00000000-0000-0000-0000-000000000000'::uuid)`)
      .where(sql`${t.status} = 'running'`),
  ],
)

/** 每条失败一条记录 —— 铁律要求「把原始出错内容交给人」，一句话摘要做不到 */
export const ingestFailures = pgTable(
  'ingest_failures',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    jobRunId: uuid('job_run_id').references(() => jobRuns.id, { onDelete: 'cascade' }),

    /** fudan_course | fudan_exam | fudan_elearning | ai_extract | feishu */
    source: text('source').notNull(),
    /** fetch | auth | parse | validate | ai_generate */
    stage: text('stage').notNull(),
    /** 该条数据的可识别标识（课程名、考试名）；解析失败时可为空 */
    itemRef: text('item_ref'),

    expected: text('expected'),
    /** 出错位置上下文片段，**≤ 4 KB**；截断时必须显式标注原始长度 */
    actual: text('actual'),
    /** 原始内容总长度（字节）；有值即表示 actual 被截断过 */
    actualFullLength: integer('actual_full_length'),

    message: text('message').notNull(),

    createdAt,
  },
  (t) => [
    check('ck_failures_stage', sql`${t.stage} in ('fetch','auth','parse','validate','ai_generate')`),
    index('idx_failures_job_run').on(t.jobRunId),
    index('idx_failures_source_created').on(t.source, t.createdAt),
    // 截断标注必须是「要么没截断、要么标了长度」，不允许悄悄截断
    check(
      'ck_failures_truncation_labeled',
      sql`${t.actualFullLength} is null or ${t.actualFullLength} > 0`,
    ),
  ],
)

// ─────────────────────────────────────────────────────────────────────────────
// 飞书待确认区（P3 用，P0 先建表把契约定下来）
// ─────────────────────────────────────────────────────────────────────────────

export const pendingItems = pgTable(
  'pending_items',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),

    /** event | task */
    itemType: text('item_type').notNull(),
    /** AI 提取出的原始结构，等待用户确认后才写入 events / tasks */
    payload: jsonb('payload').notNull(),
    /** 来源原文，供用户判断 */
    rawText: text('raw_text'),
    /** 飞书消息 id，用于去重 */
    externalId: text('external_id'),

    /** pending | confirmed | rejected */
    status: text('status').notNull().default('pending'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true, mode: 'date' }),

    createdAt,
    updatedAt,
  },
  (t) => [
    check('ck_pending_item_type', sql`${t.itemType} in ('event','task')`),
    check('ck_pending_status', sql`${t.status} in ('pending','confirmed','rejected')`),
    uniqueIndex('uq_pending_external')
      .on(t.userId, t.externalId)
      .where(sql`${t.externalId} is not null`),
    index('idx_pending_user_status').on(t.userId, t.status),
  ],
)
