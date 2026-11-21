/**
 * 日程服务 —— **P1-B 的核心**。
 *
 * ── 这一模块要解决的两个旧项目原病 ────────────────────────────────────────
 *
 * 1. **重复日程第 2 次以后的发生查不到。** 旧项目 RRULE 服务端零展开，
 *    区间查询只比 `start_time`（`services/event.py:20-35`），于是「每周一 9 点」
 *    这门课只有第 1 周出现在日历上。这里用**三段式查询**：
 *    第一段取非重复记录按「与窗口相交」筛；第二段取重复记录按起点上界剪枝，
 *    再在应用层展开（`expandOccurrences`）；**第三段取回命中系列的例外行**，
 *    用 `applyExceptions` 把「只改这一次」合并进展开结果。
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
 *
 * ── 事务怎么开（P1 实测结论，别去用 db.transaction） ───────────────────────
 *
 * `neon-http` 驱动**不支持交互式事务**（实测：`db.transaction()` 直接抛
 * `No transactions support in neon-http driver`）。公共日程写入层使用
 * **`db.batch([...])`** 原子提交日程、关联迁移与可选任务记录。
 * drizzle 的 neon-http session 把它实现成 `client.transaction(queries)`，
 * 也就是**一个 HTTP 请求里的一组语句、同属一个事务**（顺序执行、一起提交）。
 * 切换驱动前须评审该接口的兼容性，不能只修改连接配置。
 */
import { randomUUID } from 'node:crypto'
import { and, asc, eq, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm'
import { endAtExpr, events } from '../db/schema.js'
import type { Database } from '../db/client.js'
import {
  occurrenceId,
  type EventCommand,
  type CreateEventRequest,
  type EventOccurrence,
  type EventRow,
  type OccurrenceDeleteRequest,
  type OccurrencePatchRequest,
  type UpdateEventRequest,
} from '@tm/shared/contracts'
import {
  applyExceptions,
  expandOccurrences,
  RecurrenceError,
  type OccurrenceException,
} from '@tm/shared/recurrence'
import { NotFoundError, ValidationError } from '../lib/errors.js'
import { applyEventCommands } from './events/store.js'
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
 * `listInstancesDetailed` 的返回 —— **区间查询的结果 + 它顺带发现的问题**。
 *
 * ## 为什么 `staleExceptionIds` 要单独带出来，而不是塞进 `ValidationError`
 *
 * 锚点对不上任何一次发生的例外行**不是错误**：用户的日历完全正常，
 * 只是那一条「只改这一次」的记录再也匹配不上了（例如教务把整门课挪了时间，
 * 或用户改了系列的「从」）。把它做成 400 等于「因为一条你根本没在看的记录，
 * 整个日历打不开」。
 *
 * ## 为什么 `listInstances` 的签名**保持不变**，另开一个 detailed 方法
 *
 * `listInstances` 的调用方（路由、`listBusyWindows`）要的是「有哪些发生」，
 * 多出来的诊断信息与它们无关；把返回形状从数组改成对象，等于让每个调用方
 * 都跟着改一遍，而它们一个都不需要这份信息。
 *
 * ## 如实说明一个缺口：这份诊断**目前到不了客户端**
 *
 * 区间查询的响应形状由共享契约 `listEventsResponseSchema` 固定
 * （`instances` / `tzid` / `cachedAt` / `schemaVersion`），`packages/shared`
 * 不在本次改动的范围内，所以**加不了字段**（zod 会把多出来的键静默剥掉，
 * Hono RPC 的推导里也不会有它）。现在它由路由层记进服务端日志，
 * 让「有例外行失配」这件事**可见**；要真正送到界面上，需要先改契约。
 */
export interface ListInstancesResult {
  instances: EventOccurrence[]
  /** 锚点在**本次窗口内**、却对不上任何一次发生的例外行 id（理由见上） */
  staleExceptionIds: string[]
}

/**
 * 单条日程的「与窗口相交」条件。
 *
 * ⚠️ 是**相交**，不是「起点落在窗口内」。只比起点会漏掉
 * 「从窗口前一天开始、延续进窗口」的长日程 —— 调研草稿里写错过一次
 * （见 `docs/drafts/客户端主干与鉴权设计.md` §8.2 的修订）。
 */
function overlapsWindow(windowStart: Date, windowEnd: Date): SQL {
  return and(
    // 索引侧条件：只有这一个能走索引
    lt(events.startAt, windowEnd),
    // 堆上过滤：结束时刻由 start_at + duration_min 算出，无法建索引
    sql`${endAtExpr} > ${windowStart}`,
  )!
}

/** 一分钟的毫秒数 —— 与 `@tm/shared/recurrence` 里那份同值，只用于本地相交判定 */
const MS_PER_MINUTE = 60_000

/**
 * 上面那条 SQL 条件的**纯函数版**，口径必须逐字一致（相交，不是「起点在窗口内」）。
 *
 * 为什么服务层还要自己算一次：例外行合并之后，一次发生的时刻**可能已经不在
 * 规则枚举它的那个窗口里了**（用户把它挪到了下周），而 `applyExceptions`
 * 只做替换、不看窗口。所以合并结果要按同一个口径再过一遍，
 * 否则「3 月的那次挪到 4 月」会继续留在 3 月的日历上。
 *
 * 时刻或时长为空（「这一次的时间被清空」）时返回 `false`：
 * 没有时间不是「与窗口相交」，而是「不进日历」，与第一段里对
 * 「数据源明确没有时间」的记录的处理一致。
 */
function occurrenceOverlapsWindow(
  startAt: Date | null,
  durationMin: number | null,
  window: { from: Date; to: Date },
): boolean {
  if (startAt === null || durationMin === null) return false
  const endMs = startAt.getTime() + durationMin * MS_PER_MINUTE
  return endMs > window.from.getTime() && startAt.getTime() < window.to.getTime()
}

/**
 * 只取「活着」的记录。
 *
 * ⚠️ **`missing_from_source` 刻意不排除**：那是「教务侧暂时看不到了」的标记，
 * 不是删除（见 `docs/drafts/数据一致性与任务可靠性设计.md` §5.3：教务可能只是没显示，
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
  // 读：三段式区间查询
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * 区间查询，**含重复展开与「只改这一次」的合并**。
   *
   * 返回形状与改动前**完全一致**（`EventOccurrence[]`）—— 调用方不需要跟着改。
   * 需要那份「例外行失配」诊断的调用方用 `listInstancesDetailed`。
   *
   * @param window 半开区间：含 `from`、不含 `to`。`to <= from` 直接 400，
   *               不返回空数组 —— 空数组会让人以为「这个区间真的没安排」。
   * @throws {ValidationError} 窗口非法（倒置或相等）、或某条重复规则展开失败
   */
  async listInstances(
    userId: string,
    window: { from: Date; to: Date },
  ): Promise<EventOccurrence[]> {
    return (await this.listInstancesDetailed(userId, window)).instances
  }

  /**
   * 区间查询的**完整版**：结果之外，还把「锚点对不上任何一次发生」的例外行交出来。
   *
   * 三段查询各自的职责：
   *
   * | 段 | 取什么 | 为什么 |
   * |---|---|---|
   * | ① | 不重复的记录（含准备时段、**含例外行**） | 它们本身就是日历上的一条 |
   * | ② | 重复的源记录（起点早于窗口终点） | 展开成多次发生 |
   * | ③ | ②命中的系列的**全部例外行** | 用 `applyExceptions` 合并进展开结果 |
   *
   * ③ 是**一次** `in (...)` 查询，不是「每条系列查一次」：后者在课程表这种
   * 一屏几十条系列的场景下就是几十次往返。
   *
   * @throws {ValidationError} 窗口非法、某条重复规则展开失败、或例外行数据是坏的
   */
  async listInstancesDetailed(
    userId: string,
    window: { from: Date; to: Date },
  ): Promise<ListInstancesResult> {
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
    //
    // ⚠️ **例外行（`series_id` 非空）刻意留在这一段的候选里**，理由见下面
    // 「第一段补进结果」那一段的说明 —— 一句话：它挪到窗口之外的另一个窗口时，
    // 规则不会在那边展开它，只能靠这一段才看得见。
    const nonRecurring = await this.db
      .select()
      .from(events)
      .where(
        and(
          eq(events.userId, userId),
          alive(),
          isNull(events.rrule),
          // 「这一次不上了」的例外行不是一条日程：它只参与合并，不单独出现。
          // 放在 SQL 里排除，免得它在自己的（旧的）时刻上又冒出来一次。
          eq(events.occurrenceCancelled, false),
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

    const seriesRows = recurring.filter((row) => row.rrule !== null)

    // ── 第三段：本次命中的系列的全部例外行（一次查询）──────────────────────
    const loaded = await this.loadExceptions(
      userId,
      seriesRows.map((row) => row.id),
    )

    const instances: EventOccurrence[] = []
    const recurrenceErrors: { eventId: string; rrule: string; message: string }[] = []
    /** 已被合并进本次结果的例外行 id —— 它们不能再以独立日程的身份出现一次 */
    const mergedExceptionIds = new Set<string>()
    /** 锚点对不上任何一次发生的例外行：锚点 + 该次发生的时长（判「是否在本窗口内」用） */
    const staleCandidates = new Map<string, { anchor: Date; durationMin: number }>()

    for (const row of seriesRows) {
      const rrule = row.rrule
      // `seriesRows` 已经滤掉过一遍；这里再收窄一次是为了让 TS 也知道它不是 null
      // （构造上不可能走到，所以是防御而不是判断）
      if (rrule === null) continue

      if (row.startAt === null || row.durationMin === null) {
        // 数据库的 ck_events_time_pair 保证两者同生同灭，所以这里只可能是「都没有」。
        // 重复规则配「没有时间」是数据错误：没有首发时刻就算不出相位，不能猜一个。
        throw new ValidationError(
          `日程 ${row.id} 标了重复规则却没有开始时间 —— 这条数据是坏的，需要修数据`,
          { eventId: row.id, rrule },
        )
      }

      const occurrenceStart = row.startAt
      const occurrenceDuration = row.durationMin
      const narrowRow = toEventRow(row)

      try {
        const expanded = expandOccurrences(
          {
            id: row.id,
            // ⚠️ 展开模块的接口收的是**契约形状**（ISO 字符串），不是 Date。
            // 传字符串是刻意的：领域边界上只有一种时间表示，不让 Date 流过去。
            startAt: occurrenceStart.toISOString(),
            durationMin: occurrenceDuration,
            rrule,
            tzid: row.tzid,
          },
          { start: from, end: to },
        )

        const merged = applyExceptions(expanded, loaded.bySeries.get(row.id) ?? [])

        for (const id of merged.staleExceptionIds) {
          staleCandidates.set(id, { anchor: loaded.anchorOf(id), durationMin: occurrenceDuration })
        }

        for (const occurrence of merged.occurrences) {
          if (occurrence.exceptionId !== null) mergedExceptionIds.add(occurrence.exceptionId)

          // 「这一次的时间被清空了」→ 没有时间就不是一条日程（与第一段里对
          // 「数据源明确没有时间」的记录同一个处理：跳过，不造一个时刻顶替）
          if (occurrence.exceptionId !== null && loaded.clearedIds.has(occurrence.exceptionId)) {
            continue
          }

          // 合并之后这一次可能已经不在本窗口了（被挪走）—— 那不属这个窗口的日历
          if (!occurrenceOverlapsWindow(occurrence.startAt, occurrence.durationMin, window))
            continue

          // ⚠️ 两行各有分工（内容取例外行、系列级属性取系列），
          // 详见 `toOccurrence` 的注释 —— 这里最容易写错的是把 `rrule` 取成例外行的
          // （它必须是 `null`），那样客户端就再也看不出「这一次属于一条重复系列」。
          instances.push(
            toOccurrence(
              narrowRow,
              occurrence.exceptionId === null
                ? null
                : (loaded.rowsById.get(occurrence.exceptionId) ?? null),
              {
                startAt: occurrence.startAt,
                durationMin: occurrence.durationMin,
                recurrenceAt: occurrence.recurrenceAt,
                exceptionId: occurrence.exceptionId,
                cancelled: occurrence.cancelled,
              },
            ),
          )
        }
      } catch (cause) {
        if (cause instanceof RecurrenceError) {
          // 收集后统一抛：先让其余日程都展开完，好一次看清有几条坏规则
          recurrenceErrors.push({
            eventId: row.id,
            rrule,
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
      // 例外行是**某一次发生的替身**，不能再作为独立日程出现一遍。
      //
      // 但注意：它**不能整段排除**。上面已经合并过的那一条会在这里被按 id 去重；
      // 而「锚点不在本窗口、却把这一次挪到了本窗口」的例外行，规则在本窗口
      // 根本不会枚举出它的锚点（展开只在锚点所在的窗口里看得到那一次），
      // 只有靠这一段才可能出现 —— 整段排除会让跨窗口挪动的那一次**彻底消失**。
      if (mergedExceptionIds.has(row.id)) continue

      if (row.seriesId !== null) {
        const anchor = row.recurrenceId
        if (anchor !== null && occurrenceOverlapsWindow(anchor, row.durationMin, window)) {
          // 锚点**在本窗口内**、却又没被合并上 = 失配（系列的规则改过，或教务把课挪了）。
          // 这一条会在 `staleExceptionIds` 里报出来，但**不能**摆到日历上：
          // 规则已经说这个时点没有发生了，把一条对不上的例外行摆在那里就是造数据。
          // （「显示不出来」与「显示了不该显示的」是两种错，这里两个都不选：
          //   不显示，并且报出来。）
          continue
        }
      }

      // 跨窗口挪过来的那一次：它在这里是**独立**的一条（系列自己的展开看不到它），
      // 所以「系列」与「内容」都是它自己（`rrule` 也就如实地是 null —— 它确实没有规则）
      const standalone = toEventRow(row)
      instances.push(
        toOccurrence(standalone, null, {
          startAt: row.startAt,
          durationMin: row.durationMin,
          recurrenceAt: row.startAt,
          exceptionId: null,
          // 第三段取回的是**跨窗口挪过来**的发生，它自己能出现在这里就说明没被取消
          // （被取消的那一次由系列自己的展开带着 `cancelled: true` 返回）
          cancelled: false,
        }),
      )
    }

    // 稳定排序：客户端按这个顺序渲染时间轴。
    // 同一时刻的用 id 兜底，保证同一份数据每次返回的顺序一致（否则缓存会反复失效）。
    instances.sort((a, b) => {
      const delta = Date.parse(a.startAt) - Date.parse(b.startAt)
      return delta !== 0 ? delta : a.id.localeCompare(b.id)
    })

    // ── 「锚点对不上」的例外行：只报**锚点落在本窗口内**的那些 ──────────────
    //
    // 为什么必须加这个窗口判断：区间查询是**分窗口**做的，`applyExceptions`
    // 只看得到本窗口枚举出来的发生。若把锚点在本窗口之外（比如这次查的是今天，
    // 而例外行锚定的是三个月后那一次）的例外行也报成失配，
    // 每翻一页日历都会刷出一堆**假**失配 —— 那种噪音会让真正的失配被淹没。
    const staleExceptionIds = [...staleCandidates.entries()]
      .filter(([, candidate]) =>
        occurrenceOverlapsWindow(candidate.anchor, candidate.durationMin, window),
      )
      .map(([id]) => id)

    return { instances, staleExceptionIds }
  }

  /**
   * 取回若干系列的全部例外行，按系列分组。
   *
   * 除了分组表，还给出 `anchorOf`：`applyExceptions` 只回报失配例外行的 **id**，
   * 而「这条锚点是不是落在本窗口内」需要锚点本身。
   *
   * @throws {ValidationError} 例外行没有锚点（`recurrence_id` 为空）—— 那是坏数据，
   *                           不猜一个时刻顶替，也不用「跳过它」把它藏起来
   */
  private async loadExceptions(
    userId: string,
    seriesIds: string[],
  ): Promise<{
    bySeries: Map<string, OccurrenceException[]>
    /** 例外行 id → 契约形状的整行（合并之后「这一次的内容」以它为准） */
    rowsById: Map<string, EventRow>
    anchorOf: (id: string) => Date
    clearedIds: Set<string>
  }> {
    const bySeries = new Map<string, OccurrenceException[]>()
    const byId = new Map<string, OccurrenceException>()
    const rowsById = new Map<string, EventRow>()
    /**
     * 「这一次的时间被清空」的例外行 id。
     *
     * 为什么单独记：`OccurrenceException.startAt` 在契约里不可空，所以传给
     * `applyExceptions` 的只能是锚点这个**占位值**（见下面的说明）。合并之后
     * 光看结果分不出「这一次还在原位」与「这一次的时间被清空了」——
     * 而这两种的显示完全不同（后者不进日历）。所以在这里按 id 记下来。
     */
    const clearedIds = new Set<string>()

    if (seriesIds.length > 0) {
      const rows = await this.db
        .select()
        .from(events)
        .where(and(eq(events.userId, userId), alive(), inArray(events.seriesId, seriesIds)))

      for (const row of rows) {
        const seriesId = row.seriesId
        const anchor = row.recurrenceId
        if (seriesId === null || anchor === null) {
          throw new ValidationError(
            `日程 ${row.id} 是某条系列的例外行，却没有锚点（recurrence_id 为空）——` +
              `这条数据是坏的，需要修数据`,
            { eventId: row.id },
          )
        }

        /**
         * `startAt` 为空只有两种情形，两种都不依赖这个值：
         *
         *   1. 这一次被取消（`cancelled`）—— `applyExceptions` 会直接把它丢掉；
         *   2. 这一次的时间被清空（契约允许 `startAt: null`）—— 记进 `clearedIds`，
         *      合并结果里那一次会被丢掉（「没有时间就不进日历」，与第一段里对
         *      无时间记录的处理一致）。
         *
         * 所以这里用锚点填上：不是为了造一个时刻，而是因为
         * `OccurrenceException.startAt` 在（不在本次改动范围内的）契约里不可空。
         */
        if (row.startAt === null && !row.occurrenceCancelled) clearedIds.add(row.id)

        const exception: OccurrenceException = {
          id: row.id,
          recurrenceAt: anchor,
          cancelled: row.occurrenceCancelled,
          startAt: row.startAt ?? anchor,
          durationMin: row.durationMin ?? 0,
        }

        byId.set(row.id, exception)
        rowsById.set(row.id, toEventRow(row))
        const list = bySeries.get(seriesId)
        if (list === undefined) bySeries.set(seriesId, [exception])
        else list.push(exception)
      }
    }

    return {
      bySeries,
      rowsById,
      clearedIds,
      anchorOf: (id: string): Date => {
        const exception = byId.get(id)
        if (exception === undefined) {
          // 构造上前提：`staleExceptionIds` 只会包含刚刚加载过的例外行。
          // 真出现说明本函数的返回被误用了，直接炸而不是猜一个锚点。
          throw new Error(`loadExceptions：${id} 不在本次加载的例外行里（调用方用错了）`)
        }
        return exception.recurrenceAt
      },
    }
  }

  /**
   * 只取「被占用的时间区间」，供别的模块判断冲突。
   *
   * 与 `listInstances` 同源（同一段 SQL、同一段展开、同一段例外合并），所以**不会出现**
   * 「日历上显示有课、但冲突检测说没课」这种两套口径打架的情况。
   *
   * 这里刻意**不关心** `staleExceptionIds`：冲突检测只问「这段时间被占了吗」，
   * 而失配的例外行不会改变任何一次发生是否占用时间（它本来就没匹配上）。
   */
  async listBusyWindows(userId: string, window: { from: Date; to: Date }): Promise<BusyWindow[]> {
    const instances = await this.listInstances(userId, window)
    return instances
      .filter((i) => !i.cancelled)
      .map((i) => ({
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

  /** 手动入口与 Agent 使用同一个规划层和原子提交能力。 */
  private async write(userId: string, command: EventCommand): Promise<EventRow> {
    const { results } = await applyEventCommands(this.deps, userId, [command])
    const result = results[0]!
    const [row] = await this.db
      .select()
      .from(events)
      .where(and(eq(events.userId, userId), eq(events.id, result.id)))
    if (!row) throw new Error('日程写入后无法回读')
    return toEventRow(row)
  }

  async create(userId: string, input: CreateEventRequest): Promise<EventRow> {
    return this.write(userId, { kind: 'create', id: randomUUID(), input })
  }

  async update(userId: string, id: string, input: UpdateEventRequest): Promise<EventRow> {
    return this.write(userId, { kind: 'update', id, input })
  }

  async softDelete(userId: string, id: string, clientUpdatedAt: string): Promise<EventRow> {
    return this.write(userId, { kind: 'delete', id, clientUpdatedAt })
  }

  async patchOccurrence(
    userId: string,
    id: string,
    input: OccurrencePatchRequest,
  ): Promise<EventRow> {
    return this.write(userId, { kind: 'patch_occurrence', id, input })
  }

  async deleteOccurrence(
    userId: string,
    id: string,
    input: OccurrenceDeleteRequest,
  ): Promise<EventRow> {
    return this.write(userId, { kind: 'reset_occurrence', id, input })
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 纯函数辅助
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 把「一次发生」拼成响应里的 `EventOccurrence`。
 *
 * ## 为什么要**两行**（`seriesRow` + `exceptionRow`）
 *
 * 一次发生被例外行替换时，它有两类属性，来源**不同**：
 *
 * | 属性 | 取自 | 为什么 |
 * |---|---|---|
 * | 标题 / 描述 / 地点 / 全天 / 重要 | **例外行**（没有例外时就是系列自己） | 例外行是「整条替换那一次」—— 用户改的就是这些字段 |
 * | `rrule` / `tzid` / `source` / 同步状态 / 父引用 | **系列** | 它们是**系列级**的。例外行自己的 `rrule` 按约束必须是 `null`，照搬它，客户端就再也看不出「这一次属于一条重复系列」 |
 *
 * `type` 两边一样（例外行的 type 继承源记录，且不允许改），这里取系列的。
 *
 * ## 时刻与 id
 *
 *   - `recurrenceAt` —— 这一次的**原始**时刻（例外行的锚点）。没有例外时它等于
 *     `startAt`；被单独改过时间之后 `startAt` 是新时刻、它仍是原始时刻。
 *   - `exceptionId` —— 覆盖这一次的那条例外行的 id；`null` = 规则直接生成的。
 *
 * ⚠️ **`id` 用的是 `recurrenceAt`，不是 `startAt`** —— 这正是「把一次发生挪到
 * 别的时间之后，它在客户端的 key 不变」的依据（缓存、选中态、乐观更新都靠它）。
 * 契约 `occurrenceId()` 的第二个参数名写的是 `startAtIso`，但那里的注释
 * （`eventOccurrenceSchema.recurrenceAt` 一段）明确要求用原始时刻，两处指的是同一件事。
 *
 * 输出里的时刻一律是 ISO 字符串 —— 契约里的时间都是字符串，`Date` 不过服务层边界。
 */
function toOccurrence(
  seriesRow: EventRow,
  exceptionRow: EventRow | null,
  occurrence: {
    startAt: Date
    durationMin: number
    recurrenceAt: Date
    exceptionId: string | null
    /** 「这一次被取消了」——**由 `applyExceptions` 给出**，不在 `exceptionRow` 上（那上面没有这个字段） */
    cancelled: boolean
  },
): EventOccurrence {
  // 内容以例外行为准（「整条替换那一次」）；没有例外时它后面那个就是系列自己
  const content = exceptionRow ?? seriesRow
  const startAtIso = occurrence.startAt.toISOString()
  const recurrenceAtIso = occurrence.recurrenceAt.toISOString()

  return {
    // 时刻取**原始**时刻：挪走一次之后 id 不变
    id: occurrenceId(seriesRow.id, recurrenceAtIso),
    sourceEventId: seriesRow.id,
    recurrenceAt: recurrenceAtIso,
    exceptionId: occurrence.exceptionId,
    title: content.title,
    description: content.description,
    location: content.location,
    // 准备时段的「为哪一次准备」——取**内容那一侧**（它就是准备自己那条记录）。
    // 客户端拿它把准备归到对应的一次发生上；不是准备时段时恒为 null。
    forOccurrenceAt: content.forOccurrenceAt,
    type: seriesRow.type,
    isAllDay: content.isAllDay,
    isImportant: content.isImportant,
    startAt: startAtIso,
    durationMin: occurrence.durationMin,
    tzid: seriesRow.tzid,
    rrule: seriesRow.rrule,
    source: seriesRow.source,
    userModified: seriesRow.userModified,
    missingFromSource: seriesRow.missingFromSource,
    parentEventId: seriesRow.parentEventId,
    parentTaskId: seriesRow.parentTaskId,
    /*
     * 「这一次被取消了」——只有例外行能携带它（规则直接生成的发生不可能是取消态）。
     *
     * ⚠️ **2026-09-17 加**。在这之前这个字段不存在，取消的发生被展开器
     * **直接丢掉**（见 `applyExceptions` 那段注释），于是**三端都不知道它存在**，
     * 界面上做不出「恢复这一次」—— 用户按了「这一次不上了」就再也回不来。
     *
     * 现在照样返回；**客户端负责把它从正常视图里滤掉**，所以用户看到的
     * 行为与以前完全一致，只是多了一个可以「恢复」的入口。
     *
     * 取自 `occurrence.cancelled`（`applyExceptions` 算出来的），**不是**
     * `exceptionRow.occurrenceCancelled` —— 后者在这里根本取不到：
     * `exceptionRow` 是 `toEventRow()` 的产物，而契约的 `eventRowSchema` 里
     * 没有 `occurrenceCancelled` 这个键（它是"展开时才算得出来的状态"，不是记录本身的属性）。
     */
    cancelled: occurrence.cancelled,
  }
}

export { assertTimePair } from './events/rules.js'
