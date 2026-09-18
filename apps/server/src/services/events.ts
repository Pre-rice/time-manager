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
 * `No transactions support in neon-http driver`）。本文件里需要「一个事务」
 * 的两处（软删级联、例外行 upsert）一律用 **`db.batch([...])`**：
 * drizzle 的 neon-http session 把它实现成 `client.transaction(queries)`，
 * 也就是**一个 HTTP 请求里的一组语句、同属一个事务**（顺序执行、一起提交）。
 * 换驱动（如 `neon-serverless`）时这里不用改写法，见 `db/client.ts` 的注释。
 */
import { and, asc, eq, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm'
import { endAtExpr, events, tasks } from '../db/schema.js'
import type { Database } from '../db/client.js'
import {
  occurrenceId,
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
   * 服务端在这里做的四件事，都是为了**不让用户看到数据库约束报错**：
   *   ① 补齐服务端该填的默认值（`type` / `isAllDay` / `isImportant` / `tzid`）
   *   ② 校验时间成对（`startAt` 与 `durationMin` 同生同灭、时长 > 0、全天边界）
   *   ③ 校验准备时段的**双向存在性**
   *   ④ 校验准备时段的**锚点**（`forOccurrenceAt` 该不该有、与自己的 rrule 是否互斥）
   *
   * ⚠️ ①②③④ 都**只做校验与显式默认**，绝不替调用方猜：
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
    const forOccurrenceAt = parseNullableDate(input.forOccurrenceAt ?? null)

    assertTimePair(startAt, durationMin, isAllDay, this.deps)
    await this.assertParentRules(userId, type, parentEventId, parentTaskId)
    await this.assertPrepAnchorRules(userId, {
      type,
      parentEventId,
      parentTaskId,
      rrule,
      forOccurrenceAt,
    })

    const inserted = await this.db
      .insert(events)
      .values({
        userId,
        type,
        title: input.title,
        description: input.description ?? null,
        location: input.location ?? null,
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
        forOccurrenceAt,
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
   * ## `type` 可改（2026-09-14 用户定案，原来那条「不提供改类型」已废除）
   *
   * 类型与别的属性一样是普通字段。但**三种破坏性改法必须拦住**（不是限制，
   * 是数据完整性 —— 三种都会让库里已有的数据变成孤儿或失效）：
   *
   * | 改法 | 为什么拒绝 |
   * |---|---|
   * | 改成 `preparation` 而它下面还有准备时段 | 那些准备时段会变成「挂在非准备记录下的准备」，即旧项目的孤儿记录。**绝不能级联删用户的日程** |
   * | 改成 `preparation` 而它还有例外行 | 它不再是重复系列，那些「只改这一次」就永远匹配不上了（`applyExceptions` 再也看不到它们） |
   * | 不是 `preparation` 却还挂着父引用 | `ck_events_parent_required` 会拒绝，但那是 Postgres 报错，不是给用户看的 |
   *
   * ⚠️ 仍然**不可通过接口修改**的字段：`source` / `externalId` / `userModified` ——
   * 它们是抓取模块的内部状态（见 §5.3）。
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
    const nextType = input.type !== undefined ? input.type : current.type

    assertTimePair(nextStartAt, nextDuration, nextAllDay, this.deps)

    // 改类型的两种破坏性改法：**先查、再拒**，绝不动那些数据
    if (nextType === 'preparation' && current.type !== 'preparation') {
      const preparations = await this.countRelated(userId, eq(events.parentEventId, id))
      if (preparations > 0) {
        throw new ValidationError(
          `这条下面还有 ${preparations} 条准备时段，要先把它们删掉才能改成准备类型`,
          { eventId: id, preparations },
        )
      }
      const exceptions = await this.countRelated(userId, eq(events.seriesId, id))
      if (exceptions > 0) {
        throw new ValidationError(`这条系列有 ${exceptions} 处单独修改，改成准备类型会让它们失效`, {
          eventId: id,
          exceptions,
        })
      }
    }

    // 类型 / 规则变了之后，父引用与锚点的规则要用**合并后的状态**重新校验一次。
    // 父引用不能通过本接口改，所以这里只可能是「类型变了」或「规则变了」导致的冲突：
    //   - 变成 preparation → 没有父 → assertParentRules 报 400（不猜一个父给它）
    //   - 本来是 preparation 却要去掉父 → 同上，反向报 400
    //   - 带锚点的准备时段被塞进 rrule → ck_events_prep_anchor 的镜像，报 400
    if (input.type !== undefined || input.rrule !== undefined) {
      await this.assertParentRules(userId, nextType, current.parentEventId, current.parentTaskId)
      await this.assertPrepAnchorRules(userId, {
        type: nextType,
        parentEventId: current.parentEventId,
        parentTaskId: current.parentTaskId,
        rrule: nextRrule,
        forOccurrenceAt: parseNullableDate(current.forOccurrenceAt),
      })
    }

    // 清掉系列的重复规则会让已有的例外行全部失配（它们锚定的时刻不再被枚举出来）。
    // 那些数据不会消失，但用户再也看不见 —— 「显示不出来」与「不存在」在界面上
    // 没有区别，而它们不是一回事。所以这里拒绝，不静默把它们变成看不见的行。
    if (current.rrule !== null && nextRrule === null) {
      const exceptions = await this.countRelated(userId, eq(events.seriesId, id))
      if (exceptions > 0) {
        throw new ValidationError(
          `这条系列有 ${exceptions} 处单独修改，清掉重复规则会让它们失效` +
            `（先把那些单独修改撤销掉，或者整条删掉重建）`,
          { eventId: id, exceptions },
        )
      }
    }

    // 只写「请求里确实出现的字段」——不出现 = 不改这一项，显式 null = 清空。
    // 两者的区别是 PATCH 的语义，不能混。
    const patch: Record<string, unknown> = {}
    if (input.type !== undefined) patch['type'] = input.type
    if (input.title !== undefined) patch['title'] = input.title
    if (input.description !== undefined) patch['description'] = input.description
    if (input.location !== undefined) patch['location'] = input.location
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
          'type',
          'title',
          'description',
          'location',
          'isAllDay',
          'isImportant',
          'startAt',
          'durationMin',
          'tzid',
          'rrule',
        ],
        notAllowed: ['source', 'externalId', 'userModified'],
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
   * 软删除日程（`deleted_at` 置位，不真删）+ **应用层级联**。
   *
   * 真删会让「这条为什么没了」无从追溯。软删除同时保留 `updated_at` 的版本语义 ——
   * 冲突检测仍然有效。
   *
   * ## 为什么级联必须在应用层做
   *
   * 数据库侧的 `onDelete: 'cascade'`（`parent_event_id` / `series_id` 两个自引用外键）
   * **只对真删生效** —— 软删除是一条 `UPDATE`，外键根本不会触发。
   *
   * 于是删掉一条重复日程之后，它的例外行（「只改这一次」）与准备时段会留下来：
   *   - 例外行指向一条已经删掉的系列，但它自己仍是一条「活着的」events 行；
   *   - 准备时段变成挂在已删记录下的孤儿，正是 `ck_events_parent_required`
   *     当初要防的那种状态（那条约束只管「是准备就必有父」，管不住父是不是还活着）。
   *
   * `onDelete: 'cascade'` **保留**：它是真删（如删用户）时的兜底。
   * 软删这条路径走这里。
   *
   * ## 级联那一批是「特权写」—— 不许、也不可能走版本基线
   *
   * 例外行与准备时段**没有客户端版本基线**：客户端手上只有它正在删的那一条记录的
   * `updatedAt`，其余那些行它可能压根没见过（甚至不知道存在，比如教务同步进来的
   * 准备时段）。所以那两条 `UPDATE` **不写 `versionMatches`** ——
   * 这不是「忘了加乐观锁」，而是**刻意不给**：给一个客户端根本没有的基线做比对，
   * 只会让删除随机失败。跟着父一起走，是用户按下删除时唯一合理的语义。
   *
   * ## 事务怎么开
   *
   * `db.batch([...])`（同属一个事务，理由见文件头）。三条语句**顺序敏感**：
   *
   *   ① 先删父 —— 它是版本基线所在的那一条；成功即锁住该行，
   *      并让 `deleted_at` 变成刚写进去的那个时刻；
   *   ②③ 再删例外行 / 准备时段，守卫条件里写的是**「父的 `deleted_at`
   *      等于我们刚刚写进去的那个时刻」**。
   *
   * 为什么守卫是这个而不是「父存在过」：`versionMatches` 不匹配时 ① 影响 0 行
   * （返回 409 / 404），这时**一个子行都不能删** —— 用户会看到「没保存成功」，
   * 而孩子却没了，那是最恶劣的一类数据丢失。用「等于我们写进去的那个时刻」
   * 就把三条语句绑成了「要么都做，要么都不做」。
   * （反过来先删孩子则不行：`updated_at` 触发器会在父更新后改掉时间戳，
   * 事后再比对就一定失配。）
   *
   * **重复删除 / 删除不存在 / 不属于自己 → 一律 404**（已定案，见 `docs/代码地图.md` §三）。
   * 三者同一个响应是为了不泄露「这条记录曾经存在过」；只有记录确实还在
   * 而 `updated_at` 不匹配，才是 409 并发冲突。
   *
   * @throws {NotFoundError} 不存在、不属于该用户、或已经删过了
   * @throws {ConflictError} 服务端版本比基线新
   */
  async softDelete(userId: string, id: string, clientUpdatedAt: string): Promise<EventRow> {
    // 三条语句写同一个时刻：级联守卫拿它当「父确实是在本次删除里被删掉的」凭据，
    // 也让整个级联在数据上看起来是同一件事。
    const deletedAt = new Date()

    /** 父行「确实在本次删除里被删掉」—— 用我们刚写进去的 `deleted_at` 判定 */
    const parentDeletedHere = () =>
      this.db
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.id, id), eq(events.userId, userId), eq(events.deletedAt, deletedAt)))

    const results = await this.db.batch([
      // ① 父本身：版本基线只在它身上（见方法注释「特权写」一段）
      this.db
        .update(events)
        .set({ deletedAt })
        .where(
          and(
            eq(events.id, id),
            eq(events.userId, userId),
            isNull(events.deletedAt),
            // 同上：精度陷阱见 src/lib/version.ts
            versionMatches(events.updatedAt, clientUpdatedAt),
          ),
        )
        .returning(),

      // ② `series_id = id` 的例外行（「只改这一次」建出来的那些）
      this.db
        .update(events)
        .set({ deletedAt })
        .where(
          and(
            eq(events.userId, userId),
            isNull(events.deletedAt),
            inArray(events.seriesId, parentDeletedHere()),
          ),
        )
        .returning({ id: events.id }),

      // ③ `parent_event_id = id` 的准备时段。
      //    没有「准备时段的准备时段」这一层 —— 服务端不允许再挂（见 assertParentRules），
      //    所以不需要递归。
      this.db
        .update(events)
        .set({ deletedAt })
        .where(
          and(
            eq(events.userId, userId),
            isNull(events.deletedAt),
            inArray(events.parentEventId, parentDeletedHere()),
          ),
        )
        .returning({ id: events.id }),
    ] as const)

    const row = results[0][0]
    if (row !== undefined) return toEventRow(row)

    return this.raiseConflictOrNotFound(userId, id, clientUpdatedAt)
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 单次修改 —— 例外行（2026-09-14 定案，契约里的 occurrencePatch/Delete）
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * 「**只改这一次**」—— upsert 一条**例外行**。
   *
   * 例外行是一条**普通的 `events` 行**，用 `seriesId` + `recurrenceId` 把自己钉在
   * 系列里的某一次发生上；**整条替换**那一次（不是一个字段一个字段地覆盖 ——
   * 「这一次地点为空」用逐字段覆盖表达不了，`null` 已经被「继承系列」占用了）。
   *
   * ## 校验链（每一步都先查、再动，绝不猜）
   *
   *   ① 源记录存在、属于该用户、未删；
   *   ② 它**确实是重复系列**（`rrule` 非空）—— 不是重复日程就没有「这一次」；
   *   ③ 客户端基线就是源记录的 `updatedAt`（版本比对与写入用同一条 SQL 的口径）；
   *   ④ `recurrenceAt` **确实是这条系列的一次发生**（现场展开比对，对不上就 400）。
   *
   * ## 几个刻意的选择
   *
   * - **`type` 继承源记录，且不给改**（`occurrencePatchRequestSchema` 里也没有这个字段）。
   *   例外行不能变成 `preparation`：准备的语义是「我不是一次发生」，
   *   与「我是某一次的替身」直接矛盾。
   * - **`rrule` 不落**：例外行是某一次的替身，不再展开（`ck_events_occurrence_rrule`）。
   * - **`source` 落 `manual`、`externalId` 落 `null`**：例外行是用户自己造的覆盖，
   *   不是抓取来的数据。照搬源记录的 `externalId` 还会撞上
   *   `uq_events_external`（同一 `externalId` 只允许一条）。
   * - **父引用照抄源记录**：源记录若是准备时段（准备可以自己重复），
   *   例外行也必须带着那个父，否则 `ck_events_parent_required` 会拒绝它。
   *
   * ## 事务与并发
   *
   * `db.batch([...])`：一条 `UPDATE`（已存在则改）+ 一条 `INSERT ... ON CONFLICT
   * DO NOTHING`（不存在则建），同属一个事务、顺序执行。
   * 「同一次发生只允许有一条例外行」由部分唯一索引 `uq_events_series_recurrence`
   * 保证，所以并发下也不会出现两条例外行挂同一次（那会让 `applyExceptions` 抛错、
   * 整个日历打不开）。
   *
   * ⚠️ **例外行自己没有乐观锁** —— 这是契约里如实说明的缺口（见
   * `occurrencePatchRequestSchema` 的注释）：客户端手上只有源记录的版本，
   * 例外的写入不比对任何基线。这里重复一遍是为了别让下一个人以为它做了。
   *
   * @throws {NotFoundError} 源记录不存在 / 不属于该用户 / 已删
   * @throws {ConflictError} 源记录的版本比基线新
   * @throws {ValidationError} 源记录不是重复系列、锚点不是一次发生、或合并后违反时间规则
   */
  async patchOccurrence(
    userId: string,
    sourceEventId: string,
    input: OccurrencePatchRequest,
  ): Promise<EventRow> {
    const source = await this.getSeriesRow(userId, sourceEventId, input.clientUpdatedAt)
    const recurrenceAt = new Date(input.recurrenceAt)
    await this.assertIsOccurrence(source, recurrenceAt)

    // 已经存在的那条例外行（若有）—— 校验与合并都要看它，因为 PATCH 的语义是
    // 「在**当前值**上改」，而不是「在源记录的值上改」。
    // 用它而不是用源记录：用户先把这一次挪到周二、再改标题，周二不能被改回去。
    const existingRows = await this.db
      .select()
      .from(events)
      .where(
        and(
          eq(events.userId, userId),
          eq(events.seriesId, sourceEventId),
          eq(events.recurrenceId, recurrenceAt),
          alive(),
        ),
      )
      .limit(1)
    const existing = existingRows[0]

    const baseStartAt = existing?.startAt ?? recurrenceAt
    const baseDuration = existing?.durationMin ?? source.durationMin
    const baseAllDay = existing?.isAllDay ?? source.isAllDay

    const nextStartAt = input.startAt !== undefined ? parseNullableDate(input.startAt) : baseStartAt
    const nextDuration = input.durationMin !== undefined ? input.durationMin : baseDuration
    const nextAllDay = input.isAllDay !== undefined ? input.isAllDay : baseAllDay

    // 合并后的结果必须重新校验（只校验请求里出现的字段是不够的：
    // 「这一次的时间被清空、时长还在」同样违反 ck_events_time_pair）
    assertTimePair(nextStartAt, nextDuration, nextAllDay, this.deps)

    // 只写「请求里确实出现的字段」——PATCH 语义，与 update 一致
    const patch: Record<string, unknown> = {}
    if (input.title !== undefined) patch['title'] = input.title
    if (input.description !== undefined) patch['description'] = input.description
    if (input.location !== undefined) patch['location'] = input.location
    if (input.isAllDay !== undefined) patch['isAllDay'] = input.isAllDay
    if (input.isImportant !== undefined) patch['isImportant'] = input.isImportant
    if (input.startAt !== undefined) patch['startAt'] = parseNullableDate(input.startAt)
    if (input.durationMin !== undefined) patch['durationMin'] = input.durationMin
    if (input.cancelled !== undefined) patch['occurrenceCancelled'] = input.cancelled

    if (Object.keys(patch).length === 0) {
      throw new ValidationError('修改这一次的请求里没有任何可改字段', {
        allowed: [
          'title',
          'description',
          'location',
          'isAllDay',
          'isImportant',
          'startAt',
          'durationMin',
          'cancelled',
        ],
        notAllowed: ['type', 'rrule', 'tzid', 'parentEventId', 'parentTaskId', 'source'],
      })
    }

    const results = await this.db.batch([
      // ① 已经建过这一条例外行 → 在它上面改（只写请求里出现的字段）
      this.db
        .update(events)
        .set(patch)
        .where(
          and(
            eq(events.userId, userId),
            eq(events.seriesId, sourceEventId),
            eq(events.recurrenceId, recurrenceAt),
            isNull(events.deletedAt),
          ),
        )
        .returning(),

      // ② 还没有 → 建一条：内容 = **那一次发生的原样**（源记录的内容 + 锚点时刻），
      //    再叠上请求里的字段。`onConflictDoNothing` 兜住并发：
      //    ①已经改过时它会撞唯一索引、什么都不做。
      this.db
        .insert(events)
        .values({
          userId,
          // type 继承源记录：例外行不许改类型（契约里也没有这个字段）
          type: source.type,
          title: input.title ?? source.title,
          description: input.description !== undefined ? input.description : source.description,
          location: input.location !== undefined ? input.location : source.location,
          isAllDay: nextAllDay,
          isImportant: input.isImportant ?? source.isImportant,
          // 这一次发生的原始时刻就是它的起始时刻；被挪走之后靠 recurrenceId 记住原位
          startAt: nextStartAt,
          durationMin: nextDuration,
          tzid: source.tzid,
          // 例外行不再展开（ck_events_occurrence_rrule）
          rrule: null,
          // 用户自己造的覆盖，不是抓取数据（照搬 externalId 还会撞 uq_events_external）
          source: 'manual',
          externalId: null,
          userModified: false,
          missingFromSource: false,
          // 父引用照抄：源记录若是准备时段，例外行也必须带父
          parentEventId: source.parentEventId,
          parentTaskId: source.parentTaskId,
          seriesId: sourceEventId,
          recurrenceId: recurrenceAt,
          occurrenceCancelled: input.cancelled ?? false,
        })
        .onConflictDoNothing()
        .returning(),
    ] as const)

    const written = results[0][0] ?? results[1][0]
    if (written !== undefined) return toEventRow(written)

    // 两条都没落：只可能是并发下别人刚建了同一次发生的例外行（唯一索引挡下了）。
    // **不静默丢写**：把库里那条读出来，按 409 交给客户端。
    return this.raiseOccurrenceConflict(userId, sourceEventId, recurrenceAt, input.clientUpdatedAt)
  }

  /**
   * 「**撤销单次修改**」—— 删掉那条例外行，让这一次回归系列。
   *
   * 必须给这个动作：例外行一旦建了，没有它就**回不去**
   * （用户改错了只能删掉整条系列重建）。
   *
   * 两条刻意的选择：
   *
   *   - **软删除**（与全项目一致）：行还在库里，可追溯；部分唯一索引
   *     `uq_events_series_recurrence` 只覆盖活着的行，所以撤销之后
   *     还能再改这一次。
   *   - **不校验锚点是不是一次发生**：锚点已经失配（`staleExceptionIds` 报出来的那种）
   *     正是最需要撤销的情形。若这里也要求锚点有效，那些失配的例外行就永远删不掉了。
   *
   * 版本基线同样是**源记录**的（客户端手上只有源记录的版本），
   * 与 `patchOccurrence` 走同一条校验链。
   *
   * @throws {NotFoundError} 源记录不存在 / 不属于该用户 / 已删；或这一次本来就没有单独修改
   * @throws {ConflictError} 源记录的版本比基线新
   * @throws {ValidationError} 源记录不是重复系列
   */
  async deleteOccurrence(
    userId: string,
    sourceEventId: string,
    input: OccurrenceDeleteRequest,
  ): Promise<EventRow> {
    await this.getSeriesRow(userId, sourceEventId, input.clientUpdatedAt)
    const recurrenceAt = new Date(input.recurrenceAt)

    const deleted = await this.db
      .update(events)
      .set({ deletedAt: new Date() })
      .where(
        and(
          eq(events.userId, userId),
          eq(events.seriesId, sourceEventId),
          eq(events.recurrenceId, recurrenceAt),
          isNull(events.deletedAt),
        ),
      )
      .returning()

    const row = deleted[0]
    if (row === undefined) {
      // 没有这条单独修改 —— 不假装成功（客户端以为撤销了，实际什么都没发生）
      throw new NotFoundError('这一次的单独修改', `${sourceEventId}@${input.recurrenceAt}`)
    }
    return toEventRow(row)
  }

  /**
   * 取「一条重复系列」并同时校验版本基线 —— `patchOccurrence` / `deleteOccurrence` 共用。
   *
   * 版本比对与 `update` / `softDelete` 同一个口径（`versionMatches`，见 `lib/version.ts`），
   * 而且是在**同一条 SQL 的 WHERE 里**做的：影响 0 行时再用
   * `raiseConflictOrNotFound` 区分 404 与 409，不猜。
   */
  private async getSeriesRow(
    userId: string,
    id: string,
    clientUpdatedAt: string,
  ): Promise<EventRow> {
    const rows = await this.db
      .select()
      .from(events)
      .where(
        and(
          eq(events.id, id),
          eq(events.userId, userId),
          alive(),
          versionMatches(events.updatedAt, clientUpdatedAt),
        ),
      )
      .limit(1)

    const row = rows[0]
    if (row === undefined) return this.raiseConflictOrNotFound(userId, id, clientUpdatedAt)

    if (row.rrule === null) {
      throw new ValidationError(
        '这条日程没有重复规则，也就没有「这一次」—— 要改整条请用 PATCH /events/:id',
        { eventId: id, rrule: null },
      )
    }

    return toEventRow(row)
  }

  /**
   * 确认 `recurrenceAt` **确实是这条系列的一次发生**。
   *
   * 为什么必须真的展开来比对，而不是「差不多就信」：锚点对不上任何一次发生时，
   * 那条例外行永远不会被合并进结果 —— 客户端以为改好了，界面上却什么都没变。
   * 那种「请求成功但什么也没发生」是最难查的一类 bug，宁可在入口 400。
   *
   * 窗口取 `[锚点 - 1ms, 锚点 + 1ms)`：既要让锚点那一刻**落在窗口内**
   * （`between(a, b, false)` 两端都不含，取成 `[锚点, 锚点+1ms)` 会把目标本身排除掉），
   * 又要让它足够窄，不至于把别次发生也枚举进来（反正下面按锚点精确比对）。
   */
  private async assertIsOccurrence(source: EventRow, recurrenceAt: Date): Promise<void> {
    const anchorMs = recurrenceAt.getTime()
    if (Number.isNaN(anchorMs)) {
      throw new ValidationError('recurrenceAt 不是合法时刻', { recurrenceAt: String(recurrenceAt) })
    }

    if (source.startAt === null || source.durationMin === null) {
      // 与 listInstances 同一句话：没有首发时刻就算不出相位，不猜一个
      throw new ValidationError(
        `日程 ${source.id} 标了重复规则却没有开始时间 —— 这条数据是坏的，需要修数据`,
        { eventId: source.id, rrule: source.rrule },
      )
    }

    let occurrences
    try {
      occurrences = expandOccurrences(
        {
          id: source.id,
          startAt: source.startAt,
          durationMin: source.durationMin,
          rrule: source.rrule,
          tzid: source.tzid,
        },
        { start: new Date(anchorMs - 1), end: new Date(anchorMs + 1) },
      )
    } catch (cause) {
      if (cause instanceof RecurrenceError) {
        throw new ValidationError(
          `这条日程的重复规则无法展开，因此无法确认「这一次」：${cause.message}`,
          { eventId: source.id, rrule: source.rrule },
        )
      }
      throw cause
    }

    if (!occurrences.some((occurrence) => occurrence.recurrenceAt.getTime() === anchorMs)) {
      throw new ValidationError(
        `recurrenceAt（${recurrenceAt.toISOString()}）不是这条重复日程的一次发生 —— ` +
          `锚点必须是规则真的会枚举出来的那个时刻，否则这条「只改这一次」永远不会生效。` +
          `本服务端不替调用方猜一个最接近的时刻。`,
        { eventId: source.id, recurrenceAt: recurrenceAt.toISOString(), rrule: source.rrule },
      )
    }
  }

  /**
   * 并发下两条写都没落时的分流：库里那条例外行读出来 → 409。
   *
   * 走到这里说明「同一瞬间有另一个请求为同一次发生建了例外行」（唯一索引挡下了
   * 本次写入）。**不静默丢弃本次改动**，按并发冲突交给客户端重试。
   */
  private async raiseOccurrenceConflict(
    userId: string,
    sourceEventId: string,
    recurrenceAt: Date,
    clientUpdatedAt: string,
  ): Promise<never> {
    const rows = await this.db
      .select()
      .from(events)
      .where(
        and(
          eq(events.userId, userId),
          eq(events.seriesId, sourceEventId),
          eq(events.recurrenceId, recurrenceAt),
          alive(),
        ),
      )
      .limit(1)

    const row = rows[0]
    if (row === undefined) {
      // 唯一索引挡下了、却又查不到 —— 不合常理，不编一个说法，直接炸
      throw new Error(
        `例外行写入被挡下（seriesId=${sourceEventId} recurrenceId=${recurrenceAt.toISOString()}），` +
          `但读回来也不存在。这是本服务端没预料到的状态。`,
      )
    }

    throw new ConflictError(
      '这一次的单独修改刚在别处被改过，你的改动没有保存',
      clientUpdatedAt,
      row.updatedAt.toISOString(),
      toEventRow(row),
    )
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
   *
   * ⚠️ 「准备时段不能带重复规则」这条**已经不在这里**（2026-09-14 用户定案：
   * 准备日程可以自己重复）。现在与规则有关的两条判断是：
   * 规则与锚点互斥、父重复时**锚点与自己的规则至少有一个** ——
   * 都在 `assertPrepAnchorRules` 里。
   *
   * ⚠️ **准备之下不能再挂准备**：见下面那条拒绝的说明。
   */
  private async assertParentRules(
    userId: string,
    type: string,
    parentEventId: string | null,
    parentTaskId: string | null,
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
      // 父必须存在且属于同一个用户 —— 否则等于能挂到别人的记录上
      if (parentEventId !== null) {
        const parent = await this.getRow(userId, parentEventId)
        // 只允许一层准备。理由有两条，都不是风格问题：
        //   1. 软删除的级联是**一层**（见 `softDelete`）：允许「准备的准备」的话，
        //      删掉最上面那条会留下挂在已删记录下的孤儿 —— 正是
        //      `ck_events_parent_required` 当初要防的那种状态；
        //   2. 界面上从来没有「准备的准备」这件事，它也没有可供锚定的发生。
        if (parent.type === 'preparation') {
          throw new ValidationError(
            '准备时段不能再挂在准备时段下（本项目只支持一层准备）——' +
              '否则删掉最上面那条会留下挂在已删记录下的孤儿准备',
            { parentEventId, parentType: parent.type },
          )
        }
      }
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

  /**
   * 准备时段的**锚点**规则（`forOccurrenceAt`）—— **跨行**校验，写不进 CHECK。
   *
   * ## 规则是「二分」，不是「父重复就必填」
   *
   * | 情形 | 结果 |
   * |---|---|
   * | 自己的 `rrule` 与锚点**同时**有值 | 400（数据库侧 `ck_events_prep_anchor` 的镜像） |
   * | 不是准备时段却给了锚点 | 400（没有父引用，锚点无从谈起） |
   * | 父是**待办** | 锚点必须为空（待办没有「发生」，没有可锚定的时刻） |
   * | 父是**日程**且**不重复** | 锚点必须为空（没有「哪一次」这回事） |
   * | 父是**日程**且**重复** | 锚点与自己的 `rrule` **至少要有一个**；两个都没有 → 400 |
   *
   * ⚠️ **最后一行曾经写成「锚点必填」，那是错的**（2026-09-14 修订）。
   * 那样一来，「父重复 + 准备自己带 `rrule`」（＝**每次都要准备**：旧项目硬写
   * `rrule = None`，导致重复日程的准备只落一次，用户这一轮明确要修的就是这个坑）
   * 会被「锚点必填」拦住，而锚点与自己的 `rrule` 又被 `ck_events_prep_anchor`
   * 判为互斥 —— 两条合起来让这个功能**完全不可达**。正解是二分：
   *
   *   - 父重复 + **带锚点** → 只为某一次准备（那一次的详情里能看到它）
   *   - 父重复 + **自己带 `rrule`** → 每次都要准备（父的每一次发生都能看到它）
   *   - 父重复 + **两个都没有** → 400（理由见下）
   *
   * ## 「两个都没有」为什么必须拒
   *
   * 那样的准备会出现在**每一次发生**的详情里 —— 而准备是一条**绝对时刻**的记录
   * （「3 月 11 日 18:00 复习」）。于是第 8 次发生的详情里会显示第一次那天的日期，
   * 没有意义，而且用户还删不掉它（它确实是父的准备，只是不属于这一次）。
   * 所以这里要求调用方二选一；说不出来就该由界面去问用户，而不是服务端猜一个。
   *
   * `forOccurrenceAt` 的取值本方法**不做**「真的是父系列的一次发生」校验
   * （单次修改那条路径上有这种校验，见 `assertIsOccurrence`）—— 那会要求父系列
   * 此刻就有合法的 `rrule`，而「准备先建、父的规则后改」是允许的编辑顺序；
   * 锚点匹配不上时，客户端在父的详情里看不到这条准备，而不是把它显示在错误的位置上。
   */
  private async assertPrepAnchorRules(
    userId: string,
    state: {
      type: string
      parentEventId: string | null
      parentTaskId: string | null
      rrule: string | null
      forOccurrenceAt: Date | null
    },
  ): Promise<void> {
    const { type, parentEventId, parentTaskId, rrule, forOccurrenceAt } = state
    const anchor = forOccurrenceAt === null ? null : forOccurrenceAt.toISOString()

    if (rrule !== null && forOccurrenceAt !== null) {
      throw new ValidationError(
        '「按规则每次都准备」与「只为某一次准备」不能同时给：同一条准备会既按规则出现、' +
          '又挂在那一次上 —— 那是两件事挤在一个字段里。要每次准备就别给锚点，' +
          '只为某一次准备就别给自己的重复规则。',
        { rrule, forOccurrenceAt: anchor },
      )
    }

    if (type !== 'preparation') {
      if (forOccurrenceAt !== null) {
        throw new ValidationError(
          `只有准备时段能指定「为哪一次准备」，type='${type}' 不允许` +
            '（它连父引用都没有，锚点无从谈起）',
          { type, forOccurrenceAt: anchor },
        )
      }
      return
    }

    if (parentTaskId !== null) {
      if (forOccurrenceAt !== null) {
        throw new ValidationError(
          '父是待办时不能指定「为哪一次准备」：待办没有「发生」，没有可供锚定的时刻',
          { parentTaskId, forOccurrenceAt: anchor },
        )
      }
      return
    }

    // 没有父的情形已由 assertParentRules 拦下（「准备时段必须指定父」），这里不重复报错
    if (parentEventId === null) return

    const parent = await this.getRow(userId, parentEventId)

    if (parent.rrule === null) {
      if (forOccurrenceAt !== null) {
        throw new ValidationError(
          '父日程不重复，就没有「为哪一次准备」这回事 —— 锚点必须为空' +
            '（要每次都准备，就把准备自己的重复规则写上）',
          { parentEventId, forOccurrenceAt: anchor },
        )
      }
      return
    }

    // 父是**重复**日程时，准备必须说清「是每一次，还是某一次」——
    // `forOccurrenceAt` 与自己的 `rrule` **至少要有一个**（两者都有的情形已被
    // 上面的 `ck_events_prep_anchor` 同源校验拦下）。
    //
    // ⚠️ 这一条**不能写成「锚点必填」**。用户 2026-09-14 定案要的正是
    // **「父重复 + 准备自己带 rrule」= 每次都要准备**（旧项目硬写 `rrule=None`，
    // 导致重复日程的准备只落一次，那是真坑）。写成锚点必填会让这条分支**不可达**，
    // 用户要的功能等于没做。见 `docs/视图与交互设计.md` §9.11 的 B5。
    if (forOccurrenceAt === null && rrule === null) {
      throw new ValidationError(
        '父日程是重复日程，准备必须说清是「每次都要」还是「只为哪一次」：' +
          '要么指定「为哪一次准备」（forOccurrenceAt），要么给准备自己写一条重复规则（rrule）。' +
          '两个都不给的话，这一条准备会出现在**每一次发生**的详情里，' +
          '而它是一条绝对时刻的记录 —— 第 8 次发生的详情会显示第一次那天的准备时间，没有意义。',
        { parentEventId, rrule: parent.rrule },
      )
    }
  }

  /** 数一下「还活着的、满足某条件的」关联行 —— 改类型 / 清规则前的拒绝判断用 */
  private async countRelated(userId: string, condition: SQL): Promise<number> {
    const rows = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(events)
      .where(and(eq(events.userId, userId), alive(), condition))

    return rows[0]?.n ?? 0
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
 * 1440 分钟」的已定案约定（见 `apps/server/src/db/schema.ts` 的 CHECK 约束）。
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
    throw new ValidationError('开始时间与时长必须成对出现（结束时刻由两者算出，缺一就算不出来）', {
      startAt: startAt?.toISOString() ?? null,
      durationMin,
    })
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

export { assertTimePair }
