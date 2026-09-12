/**
 * 日程服务 —— **P1-B 的核心**。
 *
 * ── 这一模块要解决的两个旧项目原病 ────────────────────────────────────────
 *
 * 1. **重复日程第 2 次以后的发生查不到。** 旧项目 RRULE 服务端零展开，
 *    区间查询只比 `start_time`（`services/event.py:20-35`），于是「每周一 9 点」
 *    这门课只有第 1 周出现在日历上。这里用**两段式查询**：
 *    第一段取非重复记录按「与窗口相交」筛；第二段取重复记录按起点上界剪枝，
 *    再在应用层展开（`expandOccurrences`）。
 *
 * 2. **孤立准备时段可写入。** 旧项目的 CHECK 只保证「不同时挂两个父」，
 *    管不住「是准备时段却没有父」。数据库侧已由 `ck_events_parent_required`
 *    双向管住；这里**在服务端再校验一次并返回 400** ——
 *    不能让用户看见一条 Postgres 约束报错。
 *
 * ── 两段式查询的索引纪律（P0 实测结论，不要再试一次） ──────────────────────
 *
 * 结束时刻**不能建索引**：`timestamptz + interval` 是 STABLE 而非 IMMUTABLE，
 * Postgres 拒绝它入索引表达式（`functions in index expression must be marked IMMUTABLE`）。
 * 所以索引侧条件只用 `start_at < windowEnd`（走 `idx_events_user_start`），
 * 结束时刻的比较在堆上做。详见 `db/schema.ts` 里 `endAtExpr` 的注释。
 */
import { and, asc, eq, isNull, lt, or, sql, type SQL } from 'drizzle-orm'
import { endAtExpr, events, tasks } from '../db/schema.js'
import type { Database } from '../db/client.js'
import {
  occurrenceId,
  type CreateEventRequest,
  type EventOccurrence,
  type EventRow,
  type UpdateEventRequest,
} from '@tm/shared/contracts'
import { expandOccurrences, RecurrenceError } from '@tm/shared/recurrence'
import { ConflictError, NotFoundError, ValidationError } from '../lib/errors.js'
import { versionMatches } from '../lib/version.js'
import { toEventRow } from './mappers.js'
import type { AppDeps } from '../types.js'

/**
 * 供别的模块判断「这段时间被占用了」用的一条区间。
 *
 * 为什么单独给这个方法而不是让调用方拿完整响应体：待办 / 目标侧只需要区间，
 * 不需要标题之类的细节；给完整响应体既浪费又容易误用。
 */
export interface BusyWindow {
  sourceEventId: string
  startAt: Date
  durationMin: number
}

/**
 * 单条日程的「与窗口相交」条件。
 *
 * ⚠️ 是**相交**，不是「起点落在窗口内」。只比起点会漏掉
 * 「从窗口前一天开始、延续进窗口」的长日程 —— 调研草稿里写错过一次
 * （见 `docs/客户端主干与鉴权设计.md` §8.2 的修订）。
 */
function overlapsWindow(windowStart: Date, windowEnd: Date): SQL {
  return and(
    // 索引侧条件：只有这一个能走索引
    lt(events.startAt, windowEnd),
    // 堆上过滤：结束时刻由 start_at + duration_min 算出，无法建索引
    sql`${endAtExpr} > ${windowStart}`,
  )!
}

/**
 * 只取「活着」的记录。
 *
 * ⚠️ **`missing_from_source` 刻意不排除**：那是「教务侧暂时看不到了」的标记，
 * 不是删除（见 `docs/数据一致性与任务可靠性设计.md` §5.3：教务可能只是没显示，
 * 不代表取消）。把它排除掉等于**静默隐藏数据**，而那正是铁律禁止的。
 * 客户端拿到 `missingFromSource: true` 后自己决定怎么提示。
 */
function alive(): SQL {
  return isNull(events.deletedAt)!
}

export class EventsService {
  constructor(private readonly deps: AppDeps) {}

  private get db(): Database {
    return this.deps.db
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 读：两段式区间查询
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * 区间查询，**含重复展开**。
   *
   * @param window 半开区间：含 `from`、不含 `to`。`to <= from` 直接 400，
   *               不返回空数组 —— 空数组会让人以为「这个区间真的没安排」。
   * @throws {ValidationError} 窗口非法（倒置或相等）、或某条重复规则展开失败
   */
  async listInstances(
    userId: string,
    window: { from: Date; to: Date },
  ): Promise<EventOccurrence[]> {
    const { from, to } = window
    if (to.getTime() <= from.getTime()) {
      throw new ValidationError('查询窗口非法：to 必须晚于 from', {
        from: from.toISOString(),
        to: to.toISOString(),
      })
    }

    // ── 第一段：非重复 ───────────────────────────────────────────────────────
    // 与窗口相交即算命中（含「起点早于窗口、结束落在窗口内」的长日程）。
    // `or(... isNull(startAt))` 是为了把「没有时间」的合法记录也取出来，
    // 好在下面明确地跳过它 —— 而不是让它在 SQL 里静默消失。
    const nonRecurring = await this.db
      .select()
      .from(events)
      .where(
        and(
          eq(events.userId, userId),
          alive(),
          isNull(events.rrule),
          or(overlapsWindow(from, to), isNull(events.startAt))!,
        ),
      )
      .orderBy(asc(events.startAt))

    // ── 第二段：重复 ─────────────────────────────────────────────────────────
    // 索引侧剪枝：重复规则的首发时刻必须早于窗口终点（首发在窗口之后的规则，
    // 窗口内不可能有发生）。真正的窗口判定交给应用层展开。
    const recurring = await this.db
      .select()
      .from(events)
      .where(and(eq(events.userId, userId), alive(), lt(events.startAt, to)))
      .orderBy(asc(events.startAt))

    const instances: EventOccurrence[] = []
    const recurrenceErrors: { eventId: string; rrule: string; message: string }[] = []

    for (const row of recurring) {
      if (row.rrule === null) continue

      if (row.startAt === null || row.durationMin === null) {
        // 数据库的 ck_events_time_pair 保证两者同生同灭，所以这里只可能是「都没有」。
        // 重复规则配「没有时间」是数据错误：没有首发时刻就算不出相位，不能猜一个。
        throw new ValidationError(
          `日程 ${row.id} 标了重复规则却没有开始时间 —— 这条数据是坏的，需要修数据`,
          { eventId: row.id, rrule: row.rrule },
        )
      }

      const occurrenceStart = row.startAt
      const occurrenceDuration = row.durationMin
      const narrowRow = toEventRow(row)

      try {
        const occurrences = expandOccurrences(
          {
            id: row.id,
            // ⚠️ 展开模块的接口收的是**契约形状**（ISO 字符串），不是 Date。
            // 传字符串是刻意的：领域边界上只有一种时间表示，不让 Date 流过去。
            startAt: occurrenceStart.toISOString(),
            durationMin: occurrenceDuration,
            rrule: row.rrule,
            tzid: row.tzid,
          },
          { start: from, end: to },
        )
        for (const occurrence of occurrences) {
          instances.push(
            toOccurrence(narrowRow, occurrence.startAt, occurrence.durationMin),
          )
        }
      } catch (cause) {
        if (cause instanceof RecurrenceError) {
          // 收集后统一抛：先让其余日程都展开完，好一次看清有几条坏规则
          recurrenceErrors.push({
            eventId: row.id,
            rrule: row.rrule,
            message: cause.message,
          })
          continue
        }
        throw cause
      }
    }

    if (recurrenceErrors.length > 0) {
      throw new ValidationError(
        `${recurrenceErrors.length} 条日程的重复规则无法展开`,
        recurrenceErrors,
      )
    }

    // ── 第一段补进结果 ───────────────────────────────────────────────────────
    for (const row of nonRecurring) {
      if (row.rrule !== null) continue // 已由第二段处理
      if (row.startAt === null || row.durationMin === null) {
        // 「数据源明确没有时间」的合法记录：不进日历。
        // 这里是**跳过**，不是造一个 00:00 顶替 —— 见 AGENTS.md 铁律「禁止造值」。
        continue
      }
      instances.push(toOccurrence(toEventRow(row), row.startAt, row.durationMin))
    }

    // 稳定排序：客户端按这个顺序渲染时间轴。
    // 同一时刻的用 id 兜底，保证同一份数据每次返回的顺序一致（否则缓存会反复失效）。
    instances.sort((a, b) => {
      const delta = Date.parse(a.startAt) - Date.parse(b.startAt)
      return delta !== 0 ? delta : a.id.localeCompare(b.id)
    })
    return instances
  }

  /**
   * 只取「被占用的时间区间」，供别的模块判断冲突。
   *
   * 与 `listInstances` 同源（同一段 SQL、同一段展开），所以**不会出现**
   * 「日历上显示有课、但冲突检测说没课」这种两套口径打架的情况。
   */
  async listBusyWindows(
    userId: string,
    window: { from: Date; to: Date },
  ): Promise<BusyWindow[]> {
    const instances = await this.listInstances(userId, window)
    return instances.map((i) => ({
      sourceEventId: i.sourceEventId,
      startAt: new Date(i.startAt),
      durationMin: i.durationMin,
    }))
  }

  /**
   * 取单条日程（不展开）。
   *
   * @throws {NotFoundError} 不存在、不属于该用户、或已软删除
   */
  async getRow(userId: string, id: string): Promise<EventRow> {
    const rows = await this.db
      .select()
      .from(events)
      .where(and(eq(events.id, id), eq(events.userId, userId), alive()))
      .limit(1)

    const row = rows[0]
    if (row === undefined) throw new NotFoundError('日程', id)
    return toEventRow(row)
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 写
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * 新建日程或准备时段。
   *
   * 服务端在这里做的三件事，都是为了**不让用户看到数据库约束报错**：
   *   ① 补齐服务端该填的默认值（`type` / `isAllDay` / `isImportant` / `tzid`）
   *   ② 校验时间成对（`startAt` 与 `durationMin` 同生同灭、时长 > 0、全天边界）
   *   ③ 校验准备时段的**双向存在性**
   *
   * ⚠️ ①②③ 都**只做校验与显式默认**，绝不替调用方猜：
   * 缺时长就报 400，不补一个默认时长；缺开始时刻就报 400，不补当前时刻。
   *
   * @throws {ValidationError} 违反上述规则时
   * @throws {NotFoundError} 父引用指向不存在 / 不属于该用户的记录时
   */
  async create(userId: string, input: CreateEventRequest): Promise<EventRow> {
    const type = input.type ?? 'event'
    const startAt = parseNullableDate(input.startAt ?? null)
    const durationMin = input.durationMin ?? null
    const isAllDay = input.isAllDay ?? false
    const rrule = input.rrule ?? null
    const tzid = input.tzid ?? this.deps.tz.tzid
    const parentEventId = input.parentEventId ?? null
    const parentTaskId = input.parentTaskId ?? null

    assertTimePair(startAt, durationMin, isAllDay, this.deps)
    await this.assertParentRules(userId, type, parentEventId, parentTaskId, rrule)

    const inserted = await this.db
      .insert(events)
      .values({
        userId,
        type,
        title: input.title,
        description: input.description ?? null,
        isAllDay,
        isImportant: input.isImportant ?? false,
        startAt,
        durationMin,
        tzid,
        rrule,
        // 手动创建的一律 manual；抓取走另一条路径（P2/P3 的 upsert），不经过这里
        source: 'manual',
        parentEventId,
        parentTaskId,
      })
      .returning()

    const row = inserted[0]
    if (row === undefined) throw new Error('新建日程：returning() 没有返回行（这不该发生）')
    return toEventRow(row)
  }

  /**
   * 修改日程。
   *
   * **并发冲突检测**：请求必须带 `clientUpdatedAt`（客户端持有版本的基线）。
   * 更新语句把基线写进 `WHERE`，所以「比对」与「写入」是**同一条 SQL** ——
   * 先查再改中间存在竞态窗口（两个请求都读到旧版本、都认为自己没冲突）。
   * 影响 0 行时再查一次，用来区分「不存在 / 已删除」与「版本已变」。
   *
   * ⚠️ **不可通过接口修改**的字段：`type` / `source` / `externalId` / `userModified`。
   * 前两个决定记录性质（允许改 `type` 就能绕过准备时段的双向存在性约束，
   * 旧项目的孤儿准备记录正是这么来的），后两个是抓取模块的内部状态。
   * 要改类型就删了重建。
   *
   * @throws {NotFoundError} 不存在或不属于该用户
   * @throws {ConflictError} 服务端版本比基线新（`details` 带服务端当前整条记录）
   * @throws {ValidationError} 改动会让记录违反时间成对 / 准备时段规则时
   */
  async update(userId: string, id: string, input: UpdateEventRequest): Promise<EventRow> {
    const current = await this.getRow(userId, id)

    // 合并后的「结果状态」必须重新校验 —— 只校验请求里出现的字段是不够的：
    // 把 durationMin 置 null 而 startAt 仍有值，同样违反 ck_events_time_pair。
    const nextStartAt =
      input.startAt !== undefined
        ? parseNullableDate(input.startAt)
        : parseNullableDate(current.startAt)
    const nextDuration = input.durationMin !== undefined ? input.durationMin : current.durationMin
    const nextAllDay = input.isAllDay !== undefined ? input.isAllDay : current.isAllDay
    const nextRrule = input.rrule !== undefined ? input.rrule : current.rrule

    assertTimePair(nextStartAt, nextDuration, nextAllDay, this.deps)
    if (current.type === 'preparation' && nextRrule !== null) {
      throw new ValidationError('准备时段不能带重复规则（准备时段是具体时刻，本身不重复）', {
        eventId: id,
        rrule: nextRrule,
      })
    }

    // 只写「请求里确实出现的字段」——不出现 = 不改这一项，显式 null = 清空。
    // 两者的区别是 PATCH 的语义，不能混。
    const patch: Record<string, unknown> = {}
    if (input.title !== undefined) patch['title'] = input.title
    if (input.description !== undefined) patch['description'] = input.description
    if (input.isAllDay !== undefined) patch['isAllDay'] = input.isAllDay
    if (input.isImportant !== undefined) patch['isImportant'] = input.isImportant
    if (input.startAt !== undefined) patch['startAt'] = parseNullableDate(input.startAt)
    if (input.durationMin !== undefined) patch['durationMin'] = input.durationMin
    if (input.tzid !== undefined) patch['tzid'] = input.tzid
    if (input.rrule !== undefined) patch['rrule'] = input.rrule

    // 用户改过抓取来的记录 → 打标记，抓取**不再覆盖**（见 §5.3）
    if (current.source !== 'manual') patch['userModified'] = true

    if (Object.keys(patch).length === 0) {
      throw new ValidationError('修改请求里没有任何可改字段', {
        allowed: [
          'title',
          'description',
          'isAllDay',
          'isImportant',
          'startAt',
          'durationMin',
          'tzid',
          'rrule',
        ],
        notAllowed: ['type', 'source', 'externalId', 'userModified'],
      })
    }

    const updated = await this.db
      .update(events)
      .set(patch)
      .where(
        and(
          eq(events.id, id),
          eq(events.userId, userId),
          isNull(events.deletedAt),
          // 基线比对与写入是同一条语句 —— 没有「先查再改」的竞态窗口。
          // 用 versionMatches 而不是等值：Postgres 微秒 vs JSON 毫秒的精度陷阱，
          // 见 src/lib/version.ts。三个服务共用同一份实现，避免只有一处被修好。
          versionMatches(events.updatedAt, input.clientUpdatedAt),
        ),
      )
      .returning()

    const row = updated[0]
    if (row !== undefined) return toEventRow(row)

    // 影响 0 行：要么记录没了，要么版本变了。再查一次区分，**不猜**。
    return this.raiseConflictOrNotFound(userId, id, input.clientUpdatedAt)
  }

  /**
   * 软删除日程（`deleted_at` 置位，不真删）。
   *
   * 真删会让「这条为什么没了」无从追溯，且会连带级联删掉它的准备时段。
   * 软删除同时保留 `updated_at` 的版本语义 —— 冲突检测仍然有效。
   *
   * **重复删除 / 删除不存在 / 不属于自己 → 一律 404**（已定案，见 `docs/契约基线.md` §2.1）。
   * 三者同一个响应是为了不泄露「这条记录曾经存在过」；只有记录确实还在
   * 而 `updated_at` 不匹配，才是 409 并发冲突。
   *
   * @throws {NotFoundError} 不存在、不属于该用户、或已经删过了
   * @throws {ConflictError} 服务端版本比基线新
   */
  async softDelete(userId: string, id: string, clientUpdatedAt: string): Promise<EventRow> {
    const updated = await this.db
      .update(events)
      .set({ deletedAt: new Date() })
      .where(
        and(
          eq(events.id, id),
          eq(events.userId, userId),
          isNull(events.deletedAt),
          // 同上：精度陷阱见 src/lib/version.ts
          versionMatches(events.updatedAt, clientUpdatedAt),
        ),
      )
      .returning()

    const row = updated[0]
    if (row !== undefined) return toEventRow(row)

    return this.raiseConflictOrNotFound(userId, id, clientUpdatedAt)
  }

  /**
   * 影响 0 行时的分流：记录还在（且未删）但版本不符 → 409；否则 404。
   *
   * 抽出来是因为 `update` 与 `softDelete` 用的是同一套判断，
   * 写两遍必然有一处漂移。
   */
  private async raiseConflictOrNotFound(
    userId: string,
    id: string,
    clientUpdatedAt: string,
  ): Promise<never> {
    // 这里**不带 alive()**：要能看出「记录存在但被软删除了」与「压根不存在」
    const rows = await this.db
      .select()
      .from(events)
      .where(and(eq(events.id, id), eq(events.userId, userId)))
      .limit(1)

    const row = rows[0]
    if (row === undefined || row.deletedAt !== null) {
      throw new NotFoundError('日程', id)
    }

    throw new ConflictError(
      '这条日程已在别处被修改，你的改动没有保存',
      clientUpdatedAt,
      row.updatedAt.toISOString(),
      toEventRow(row),
    )
  }

  /**
   * 准备时段的父引用规则（**双向存在性**）。
   *
   * | `type` | 父引用 | 结果 |
   * |---|---|---|
   * | `preparation` | 恰好一个 | 通过 |
   * | `preparation` | 0 个 | 400 —— 旧项目正是漏了这条，孤立准备时段可以写进库 |
   * | `preparation` | 2 个 | 400 |
   * | 其他 | 0 个 | 通过 |
   * | 其他 | 有父 | 400 —— 只写前半条的话，普通日程能偷偷挂上父引用而无人发现 |
   *
   * 数据库侧有 `ck_events_parent_required` 兜底，但这里必须先拦住：
   * 让用户看到一条 Postgres 约束报错等于没做校验。
   */
  private async assertParentRules(
    userId: string,
    type: string,
    parentEventId: string | null,
    parentTaskId: string | null,
    rrule: string | null,
  ): Promise<void> {
    if (parentEventId !== null && parentTaskId !== null) {
      throw new ValidationError('准备时段不能同时挂在日程和待办下（只能有一个父）', {
        parentEventId,
        parentTaskId,
      })
    }

    if (type === 'preparation') {
      if (parentEventId === null && parentTaskId === null) {
        throw new ValidationError('准备时段必须指定父（要为什么做准备）', { type })
      }
      if (rrule !== null) {
        throw new ValidationError('准备时段不能带重复规则（准备时段是具体时刻，本身不重复）', {
          rrule,
        })
      }
      // 父必须存在且属于同一个用户 —— 否则等于能挂到别人的记录上
      if (parentEventId !== null) await this.getRow(userId, parentEventId)
      if (parentTaskId !== null) await this.assertTaskOwned(userId, parentTaskId)
      return
    }

    if (parentEventId !== null || parentTaskId !== null) {
      throw new ValidationError(
        `只有准备时段能挂父引用，type='${type}' 不允许` +
          '（否则会出现「是普通日程却挂了父」这种无法被发现的状态）',
        { type, parentEventId, parentTaskId },
      )
    }
  }

  /** 待办归属校验 —— 准备时段可以挂在待办下，所以这里必须查一次 */
  private async assertTaskOwned(userId: string, taskId: string): Promise<void> {
    const rows = await this.db
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.userId, userId), isNull(tasks.deletedAt)))
      .limit(1)
    if (rows[0] === undefined) throw new NotFoundError('待办', taskId)
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 纯函数辅助
// ─────────────────────────────────────────────────────────────────────────────

/** 契约里时间是 ISO 字符串，库里是 `Date`。这是两者之间唯一的转换点 */
function parseNullableDate(value: string | null): Date | null {
  return value === null ? null : new Date(value)
}

/**
 * 时间成对 + 全天边界校验。
 *
 * 三条规则分别对应数据库的 `ck_events_time_pair` 与「全天 = 该业务日 00:00 起
 * 1440 分钟」的已定案约定（见 `docs/契约基线.md` §1.3）。
 *
 * ⚠️ 全天日程的边界**必须由服务端认**，不能让客户端随便传：
 * 客户端算错时区就会得到「前一天 16:00 开始的全天日程」，
 * 而那种数据在界面上看起来只是「位置有点怪」，不会报错 —— 最难发现的一类 bug。
 */
function assertTimePair(
  startAt: Date | null,
  durationMin: number | null,
  isAllDay: boolean,
  deps: AppDeps,
): void {
  const hasStart = startAt !== null
  const hasDuration = durationMin !== null

  if (hasStart !== hasDuration) {
    throw new ValidationError(
      '开始时间与时长必须成对出现（结束时刻由两者算出，缺一就算不出来）',
      { startAt: startAt?.toISOString() ?? null, durationMin },
    )
  }
  if (hasDuration && durationMin !== null && durationMin <= 0) {
    throw new ValidationError('时长必须大于 0 分钟', { durationMin })
  }

  if (!isAllDay) return

  if (!hasStart || startAt === null || durationMin !== 1440) {
    throw new ValidationError('全天日程必须是「业务日 00:00 起、时长 1440 分钟」', {
      startAt: startAt?.toISOString() ?? null,
      durationMin,
      isAllDay,
    })
  }

  const day = deps.tz.businessDate(startAt)
  const range = deps.tz.businessDayRange(day)
  if (range.start.getTime() !== startAt.getTime()) {
    throw new ValidationError(
      `全天日程的开始时刻必须落在业务时区（${deps.tz.tzid}）某一天的 00:00，` +
        `收到的是 ${startAt.toISOString()}`,
      { expected: range.start.toISOString(), actual: startAt.toISOString() },
    )
  }
}

/**
 * 把一条源记录 + 一次发生的时刻，拼成响应里的 `EventOccurrence`。
 *
 * `startAt` 参数是 `Date`，但输出里立刻转成 ISO 字符串 ——
 * 契约里的时间一律是字符串，`Date` 不过服务层边界。
 */
function toOccurrence(row: EventRow, startAt: Date, durationMin: number): EventOccurrence {
  const startAtIso = startAt.toISOString()
  return {
    id: occurrenceId(row.id, startAtIso),
    sourceEventId: row.id,
    title: row.title,
    description: row.description,
    type: row.type,
    isAllDay: row.isAllDay,
    isImportant: row.isImportant,
    startAt: startAtIso,
    durationMin,
    tzid: row.tzid,
    rrule: row.rrule,
    source: row.source,
    userModified: row.userModified,
    missingFromSource: row.missingFromSource,
    parentEventId: row.parentEventId,
    parentTaskId: row.parentTaskId,
  }
}

export { assertTimePair }
