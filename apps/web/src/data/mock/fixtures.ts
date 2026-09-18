import type { Clock } from '../../domain/time.js'
import { addDays, daysBetween, startOfWeek } from '../../domain/time.js'
import type {
  CalendarMarker,
  EventRow,
  Failure,
  GoalRow,
  JobRun,
  TaskRow,
} from '@tm/shared/contracts'

/**
 * ⚠️⚠️ **开发用假数据 —— 接真接口后整个 `src/data/mock/` 目录删除** ⚠️⚠️
 *
 * 这里的所有内容都是**编造的**，没有一条来自复旦教务或任何真实来源。
 * 因此遵守两条硬规则：
 *
 *   1. **带「教务」来源标记的条目在界面上必须能被认出是演示数据** ——
 *      标题里统一带「（示例）」后缀，且 `source` 用 `manual` 而**不是** `fudan`，
 *      这样界面上的「教务」小标记不会出现在假数据上、不会被误当成真实抓取结果。
 *   2. **数据是相对「今天」现场生成的**，不是写死的日期 —— 否则过几天打开
 *      就什么都看不见，「打开看到今天」这条验收标准会假性通过。
 *
 * 真正的解析器 fixture 在 `packages/shared/src/fudan/__fixtures__/`（P1-A 负责），
 * 与本文件是两回事：那些是**被测代码的输入**，这里是**界面的输入**。
 */

/** 稳定的假 UUID —— 不用随机数，否则每次刷新 key 都变，React 会整树重建 */
export function fakeUuid(n: number): string {
  const hex = n.toString(16).padStart(12, '0')
  return `00000000-0000-4000-8000-${hex}`
}

/** 假数据的固定时间戳（不随刷新变化，否则「更新于 X 分钟前」会一直跳） */
const FIXTURE_EPOCH = '2026-09-12T20:00:00.000Z'

/** BYDAY 的取值，索引与 `weekdayOffset`（周一起）对应 */
const WEEKDAY_CODES = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const

/**
 * UTC ISO → iCalendar 的 `YYYYMMDDTHHMMSSZ`（UTC 形式，不带偏移）。
 *
 * 为什么要这个转换：`EXDATE` 写在 RRULE 字符串里，必须是 iCalendar 形式。
 * 用 UTC 形式（结尾 `Z`）是安全的 —— 库对 `EXDATE` 的 `Z` 按 UTC 解释，
 * 而这条规则本身就是「排除某个确切时刻」，与 DTSTART 的相位问题无关。
 */
function toIcsUtc(isoTimestamp: string): string {
  return isoTimestamp.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
}

function iso(at: Date): string {
  return at.toISOString()
}

/**
 * 一条假日程的完整形状。
 *
 * **不是数组、不是接口重声明，而是直接从契约的 `EventRow` 映射而来** ——
 * 只把 zod 校验出来的那些「品牌类型」（`z.uuid()` / `z.iso.datetime()`）
 * 放宽成普通 `string`，因为演示数据是**构造**出来的、不是校验出来的。
 *
 * 为什么要从 `EventRow` 映射而不是手写一个接口：
 * 手写就等于维护第二份形状定义，契约加了字段这里不会报错，界面却会少东西。
 * 用映射类型的话，契约一改，这里立刻编译失败。
 */
export type FixtureEvent = {
  /**
   * ⚠️ 条件顺序不能反：必须先判 `null`。
   * 写成 `string | null extends string ? ... : string | null extends string | null ? string | null`
   * 会把**所有** string 字段（连 `id`、`title`）都放宽成可空 ——
   * 因为 `string` 也满足 `extends string | null`。这个坑已实际踩到过一次。
   */
  [K in keyof EventRow]: null extends EventRow[K]
    ? EventRow[K]
    : EventRow[K] extends string
      ? string
      : EventRow[K] extends number
        ? number
        : EventRow[K]
}

export interface FixtureBundle {
  events: FixtureEvent[]
  tasks: TaskRow[]
  goals: GoalRow[]
  markers: CalendarMarker[]
  jobRun: JobRun
  failures: Failure[]
}

/**
 * 生成一份相对「今天」的演示数据。
 *
 * @param today 业务日期（`YYYY-MM-DD`），由调用方从 Clock 取 ——
 *              本函数**不自己算今天**，那是业务时区换算，只允许只一处做。
 */
export function buildFixture(clock: Clock, today: string): FixtureBundle {
  /**
   * 演示数据的锚点 =**当月 1 号所在那一周的周一**。
   *
   * ⚠️ 这里改过两次，第二次是用户实测报出来的：
   *
   * 1. 初版是 `addDays(weekStart, -7)`（上一周），只覆盖 4 周；
   * 2. 第二版锚在「今天那一周的周一」—— **仍然不对**：`today` 是 9/12（周六），
   *    那一周的周一是 **9/7**，于是整个数据集里**没有 9 月 1–6 日的任何东西**。
   *    用户看到的就是「9 月 1 号和 6 号完全看不到」。
   *
   * 正确做法是跟着**日历网格**走：网格从「当月 1 号所在周的周一」开始
   * （见 `CalendarPage` 的 `monthGridRange`），所以锚点也必须是那个日期。
   *
   * 再往前铺一个月（`MONTHS_BACK` 个 7 天 = 5 周），这样**往上看上个月**
   * 也有内容，而不是一片空白。
   */
  const monthStart = `${today.slice(0, 7)}-01`
  const anchor = addDays(startOfWeek(monthStart), -5 * 7)

  const day = (offsetDays: number): string => addDays(anchor, offsetDays)

  /** 业务某天的第 N 分钟 → UTC ISO */
  const at = (isoDate: string, minuteOfDay: number): string =>
    iso(clock.fromBusinessDateTime(isoDate, minuteOfDay))

  /**
   * 「明天」——**必须用业务日期算术**，不能用 `Date.now() + 86400000`：
   * 后者在跨夏令时的时区里会漂一个小时，而这是业务日期，不是时刻。
   */
  const tomorrow = addDays(today, 1)

  /**
   * 构造一条日程。
   *
   * `location` **默认 `null`**：演示数据里刻意留一部分没有地点 ——
   * 详情面板「没填就整行不出现」那条分支得每次打开都能被看到，
   * 而不是只存在于代码里。要地点就在字面量里显式写。
   */
  const ev = (
    n: number,
    row: Omit<
      FixtureEvent,
      | 'id'
      | 'createdAt'
      | 'updatedAt'
      | 'externalId'
      | 'tzid'
      | 'location'
      | 'seriesId'
      | 'recurrenceId'
      | 'forOccurrenceAt'
    > &
      Partial<Pick<FixtureEvent, 'externalId' | 'tzid' | 'location'>> &
      Partial<Pick<FixtureEvent, 'seriesId' | 'recurrenceId' | 'forOccurrenceAt'>>,
  ): FixtureEvent => ({
    id: fakeUuid(n),
    createdAt: FIXTURE_EPOCH,
    updatedAt: FIXTURE_EPOCH,
    // 演示数据不是抓来的，外部标识一律为空 —— 与真服务端对「手动数据」的语义一致
    externalId: null,
    // 时区来自业务时区配置（与本文件其余数据同一口径）
    tzid: clock.tzid,
    location: null,
    // 默认都不是例外行、也不是准备时段 —— 只有显式写了才是
    seriesId: null,
    recurrenceId: null,
    forOccurrenceAt: null,
    ...row,
  })

  const events: FixtureEvent[] = []
  let n = 100

  // ── 课程（每周固定，带重复规则）─────────────────────────────────────────
  // 注意 rrule **只写规则部分、不写 DTSTART** —— 这是 P1 冻结的契约
  // （DTSTART 与 startAt/tzid 是同一件事的两种表示，存两份必然漂移）
  // 且格式必须是**带 `RRULE:` 前缀的整行**（展开器按 RFC 行解析，见
  // `@tm/shared/recurrence`）。少写这个前缀会让**全部课程一条都显示不出来**，
  // 而错误只会出现在控制台 —— 实测踩过。
  //
  // 首发锚在**上个月的最后一个周一**，重复 `courseWeeks` 周 → 覆盖当月网格
  // 并延伸到下个月，这样往两边翻月都有内容。
  const courses = [
    { name: '高等数学 A（示例）', weekdayOffset: 0, start: 8 * 60, dur: 95, room: '六教 201' },
    { name: '线性代数（示例）', weekdayOffset: 1, start: 10 * 60, dur: 95, room: '六教 305' },
    { name: '数据结构（示例）', weekdayOffset: 2, start: 13 * 60 + 30, dur: 95, room: '三教 108' },
    { name: '大学英语（示例）', weekdayOffset: 3, start: 8 * 60, dur: 95, room: '五教 412' },
    { name: '概率论（示例）', weekdayOffset: 4, start: 10 * 60, dur: 95, room: '六教 501' },
  ] as const

  /**
   * 课程重复几周。
   *
   * 课程首发落在**上个月的最后一个周一**（因为 `anchor` 是「当月 1 号那周的周一
   * 再往前 5 周」），所以要足够多的 COUNT 才能铺满当月网格并延伸到下个月。
   * 10 周 ≈ 从 8 月底铺到 11 月初，足够本地翻月看。
   */
  const courseWeeks = 10

  for (const c of courses) {
    // 重复日程**只有一条源记录**（首发 + RRULE），不是每周各建一条。
    // 展开由 `@tm/shared/recurrence` 做，客户端与服务端同一份实现。
    const date = day(c.weekdayOffset)
    events.push(
      ev(n++, {
        type: 'class',
        title: c.name,
        // 教室现在是**结构化的地点字段**，不再塞进备注里写「教室：xxx」——
        // 同一件事存两份必然漂移（旧项目正是死在多事实源上）
        description: null,
        location: c.room,
        isAllDay: false,
        isImportant: false,
        startAt: at(date, c.start),
        durationMin: c.dur,
        rrule: `RRULE:FREQ=WEEKLY;BYDAY=${WEEKDAY_CODES[c.weekdayOffset]};COUNT=${courseWeeks}`,
        source: 'manual',
        userModified: false,
        missingFromSource: false,
        parentEventId: null,
        parentTaskId: null,
      }),
    )
  }

  // ── 一条「周次不连续」的课：用 EXDATE 排除第 3 周，不丢弃发生次数 ─────────
  // 这是旧项目栽过跟头的地方（周次不连续就 rrule=None，后续周次全丢）。
  // 演示数据里保留一条，好让界面能验证「排除的那周真的没有」。
  const gapCourseDate = day(2)
  events.push(
    ev(n++, {
      type: 'class',
      title: '离散数学（示例·第 3 周停课）',
      description: null,
      location: '三教 210',
      isAllDay: false,
      isImportant: false,
      startAt: at(gapCourseDate, 15 * 60 + 30),
      durationMin: 95,
      rrule: `RRULE:FREQ=WEEKLY;BYDAY=WE;COUNT=16\nEXDATE:${toIcsUtc(at(addDays(gapCourseDate, 14), 15 * 60 + 30))}`,
      source: 'manual',
      userModified: false,
      missingFromSource: false,
      parentEventId: null,
      parentTaskId: null,
    }),
  )

  // ── 一条「只改这一次」的例外行（演示「单独修改」那一整套）──────────────
  //
  // 例外行 = 系列里**某一次发生的替身**：整条替换那一次的内容。它自己的
  // `seriesId` 指向源记录、`recurrenceId` 是那一次的**原始**时刻（锚点）。
  // 演示数据里保留一条，好让「这次已单独改过」「撤销单次修改」这些分支
  // 每次打开都真的能被走到，而不是只存在于代码里。
  const algebra = events.find((e) => e.title === '线性代数（示例）')
  if (algebra === undefined) {
    throw new Error('演示数据里找不到「线性代数（示例）」—— fixture 被改坏了')
  }
  const algebraStartAt = algebra.startAt as string
  const algebraFirstDay = clock.businessDate(new Date(algebraStartAt))
  /*
   * 挑一次**落在默认窗口内**的发生当锚点。
   *
   * 为什么不是「第 3 次」：这门课的首发在 5 周前，第 3 次还在默认窗口
   * （今天 −14 ~ +28 天）**之外** —— 那样这条例外行正常打开就看不见，
   * 「这次已单独改过」「撤销单次修改」两条分支在演示时永远走不到。
   * 所以取「今天 +3 天之后的第一场」，并按 `COUNT=10` 封顶保证它是真的一次发生。
   */
  const algebraDays = Array.from({ length: 10 }, (_, index) => addDays(algebraFirstDay, index * 7))
  const targetDay = addDays(today, 3)
  const algebraAnchorDay =
    algebraDays.find((d) => daysBetween(d, targetDay) <= 0) ?? (algebraDays[9] as string)
  const algebraAnchorAt = at(algebraAnchorDay, 10 * 60)
  events.push(
    ev(n++, {
      type: 'class',
      title: '线性代数（示例·这一次单独挪到晚上）',
      description: null,
      location: '六教 305（晚间补课）',
      isAllDay: false,
      isImportant: true,
      startAt: at(algebraAnchorDay, 19 * 60),
      durationMin: 95,
      rrule: null,
      source: 'manual',
      userModified: false,
      missingFromSource: false,
      parentEventId: null,
      parentTaskId: null,
      seriesId: algebra.id,
      recurrenceId: algebraAnchorAt,
    }),
  )

  // ── 全天日程（按「明天」排，保证打开就有一块全天示例）──────────────
  const sportsDay = tomorrow
  const sportsId = fakeUuid(n++)
  events.push({
    id: sportsId,
    type: 'event',
    title: '校运动会（示例）',
    description: null,
    location: '南区体育场',
    isAllDay: true,
    isImportant: false,
    startAt: at(sportsDay, 0),
    durationMin: 1440,
    tzid: clock.tzid,
    rrule: null,
    source: 'manual',
    externalId: null,
    userModified: false,
    missingFromSource: false,
    parentEventId: null,
    parentTaskId: null,
    seriesId: null,
    recurrenceId: null,
    forOccurrenceAt: null,
    createdAt: FIXTURE_EPOCH,
    updatedAt: FIXTURE_EPOCH,
  })
  // 用户已明确：全天日程**可以**加准备时段，其余行为与普通日程完全一致
  events.push(
    ev(n++, {
      type: 'preparation',
      title: '运动会前一晚早睡（示例）',
      description: null,
      isAllDay: false,
      isImportant: false,
      startAt: at(addDays(sportsDay, -1), 22 * 60),
      durationMin: 60,
      rrule: null,
      source: 'manual',
      userModified: false,
      missingFromSource: false,
      parentEventId: sportsId,
      parentTaskId: null,
    }),
  )

  // ── 考试（赭红）+ 各自的前置准备时段（藕紫）────────────────────────────
  // ⚠️ 第一场考试刻意排在**3 天后**：这样「接下来：未来 7 天的考试」这一段
  // 在任何一天打开都能看到一条，而不是空着。
  const exam1Id = fakeUuid(n++)
  const exam1Day = addDays(today, 3)
  const exam1Start = 13 * 60 + 30
  events.push({
    id: exam1Id,
    type: 'exam',
    title: '线性代数 期中考试（示例）',
    // 考场进地点字段，**座位号留在备注里** —— 座位不是地点，不能一起塞进去
    description: '座位：24',
    location: '六教 305',
    isAllDay: false,
    isImportant: true,
    startAt: at(exam1Day, exam1Start),
    durationMin: 120,
    tzid: clock.tzid,
    rrule: null,
    source: 'manual',
    externalId: null,
    userModified: false,
    missingFromSource: false,
    parentEventId: null,
    parentTaskId: null,
    seriesId: null,
    recurrenceId: null,
    forOccurrenceAt: null,
    createdAt: FIXTURE_EPOCH,
    updatedAt: FIXTURE_EPOCH,
  })
  // 准备时段按**自己的时间**排，不强制贴在父前面（用户已确认 C3）
  events.push(
    ev(n++, {
      type: 'preparation',
      title: '线代错题复盘（示例）',
      description: null,
      isAllDay: false,
      isImportant: true,
      startAt: at(addDays(exam1Day, -4), 19 * 60 + 30),
      durationMin: 90,
      rrule: null,
      source: 'manual',
      userModified: false,
      missingFromSource: false,
      parentEventId: exam1Id,
      parentTaskId: null,
    }),
  )
  events.push(
    ev(n++, {
      type: 'preparation',
      title: '考前抱佛脚（示例）',
      description: null,
      isAllDay: false,
      isImportant: false,
      startAt: at(exam1Day, 11 * 60),
      durationMin: 60,
      rrule: null,
      source: 'manual',
      userModified: false,
      missingFromSource: false,
      parentEventId: exam1Id,
      parentTaskId: null,
    }),
  )
  /**
   * 一条**很短又重要**的准备时段（25 分钟，约 23 px）。
   *
   * 它存在的唯一目的是让「矮块的重要标记用左侧加粗色条」这条显示规则
   * 在演示时真的能被看到 —— 那一条**用户尚未答复**
   * （`docs/视图与交互设计.md` §七 第 1 项），需要看到实际效果才能定。
   * 排在考前 25 分钟，语义上也说得通（进考场前最后过一遍公式）。
   */
  events.push(
    ev(n++, {
      type: 'preparation',
      title: '进考场前过公式（示例·短块）',
      description: null,
      isAllDay: false,
      isImportant: true,
      startAt: at(exam1Day, exam1Start - 30),
      durationMin: 25,
      rrule: null,
      source: 'manual',
      userModified: false,
      missingFromSource: false,
      parentEventId: exam1Id,
      parentTaskId: null,
    }),
  )

  const exam2Id = fakeUuid(n++)
  const exam2Day = day(17)
  events.push({
    id: exam2Id,
    type: 'exam',
    title: '数据结构 期末考试（示例）',
    description: null,
    location: '三教 108',
    isAllDay: false,
    isImportant: true,
    startAt: at(exam2Day, 8 * 60),
    durationMin: 120,
    tzid: clock.tzid,
    rrule: null,
    source: 'manual',
    externalId: null,
    userModified: false,
    missingFromSource: false,
    parentEventId: null,
    parentTaskId: null,
    seriesId: null,
    recurrenceId: null,
    forOccurrenceAt: null,
    createdAt: FIXTURE_EPOCH,
    updatedAt: FIXTURE_EPOCH,
  })
  events.push(
    ev(n++, {
      type: 'preparation',
      title: '数据结构专题复习（示例）',
      description: null,
      isAllDay: false,
      isImportant: false,
      startAt: at(addDays(exam2Day, -6), 14 * 60),
      durationMin: 120,
      rrule: null,
      source: 'manual',
      userModified: false,
      missingFromSource: false,
      parentEventId: exam2Id,
      parentTaskId: null,
    }),
  )

  // ── 今天的日程（保证「今天」页永远有内容）──────────────────────────────
  //
  // ⚠️ **这些刻意铺满全天，而且故意让一部分落在「现在」之前**。
  // 教训：第一版只放了 12:00 / 16:00 / 19:00 三条，结果演示那天是下午四点，
  // 时间轴上方一大片空白，「打开看到今天」这条验收标准等于没被验证。
  // 铺满之后，无论几点打开都能看到「已经过去 / 正在 / 接下来」三种状态。
  const todayStub = today

  const todayPlan: { title: string; start: number; dur: number; important: boolean }[] = [
    { title: '早读（示例）', start: 7 * 60, dur: 45, important: false },
    { title: '写作业（示例）', start: 9 * 60, dur: 90, important: false },
    // 短块 + 重要 → 验证「矮块用左侧加粗色条代替星标」这条尚未定稿的规则
    { title: '取快递（示例·短块）', start: 12 * 60, dur: 25, important: true },
    { title: '午休（示例）', start: 13 * 60, dur: 60, important: false },
    { title: '小组项目讨论（示例）', start: 16 * 60, dur: 60, important: false },
    // 与上一条重叠 → 验证重叠分列与「有日程时间重叠」提示
    { title: '临时班会（示例·与讨论重叠）', start: 16 * 60 + 30, dur: 45, important: false },
    { title: '去图书馆还书（示例）', start: 19 * 60, dur: 30, important: true },
    { title: '跑步（示例）', start: 21 * 60, dur: 60, important: false },
  ]

  for (const item of todayPlan) {
    events.push(
      ev(n++, {
        type: 'event',
        title: item.title,
        description: null,
        isAllDay: false,
        isImportant: item.important,
        startAt: at(todayStub, item.start),
        durationMin: item.dur,
        rrule: null,
        source: 'manual',
        userModified: false,
        missingFromSource: false,
        parentEventId: null,
        parentTaskId: null,
      }),
    )
  }

  // 一条**凌晨**的日程：时间轴只画 06:00–24:00，它必须出现在
  // 「凌晨还有 N 条」那一行里，**不能**被静默丢掉
  events.push(
    ev(n++, {
      type: 'event',
      title: '看球（示例·凌晨，时间轴窗口之外）',
      description: null,
      isAllDay: false,
      isImportant: false,
      startAt: at(todayStub, 3 * 60),
      durationMin: 120,
      rrule: null,
      source: 'manual',
      userModified: false,
      missingFromSource: false,
      parentEventId: null,
      parentTaskId: null,
    }),
  )

  // ── 待办：四段分组各要有内容 ───────────────────────────────────────────
  /**
   * ⚠️ **待办的日期相对「今天」算，不相对 `anchor`**（实机踩到的坑）。
   *
   * 初版这里写的是 `day(deadlineDay)` —— 而 `day()` 是相对 `anchor`
   * （**本周一减 7 天**）的。于是标着「今天」「3 天内」「5 天内」的三条待办
   * 实际 DDL 分别落在 9/1、9/2、9/5，**全部是已逾期**，
   * 与标题里写的完全不符：演示数据在撒谎，四段分组里只有「已逾期」有内容。
   *
   * 日程用 `anchor` 是对的（要铺满「上一周 ~ 未来三周」以便翻月），
   * 但待办的分段语义是关于**今天**的，必须用 `today`。
   */
  const taskDay = (offsetDays: number): string => addDays(today, offsetDays)

  /**
   * 构造一条待办。
   *
   * `location` **可选**（缺省 `null`）：待办的地点常是「在哪儿做这件事」，
   * 不是每条都有 —— 演示数据里刻意留一部分没有，好让详情面板的空分支被看到。
   * 它**与有没有 DDL 无关**：没有截止时间的待办照样可以有地点。
   */
  const task = (
    id: number,
    title: string,
    deadlineMinute: number | null,
    deadlineDay: number,
    status: TaskRow['status'],
    important: boolean,
    location: string | null = null,
  ): TaskRow => ({
    id: fakeUuid(id),
    title,
    description: null,
    location,
    deadline: deadlineMinute === null ? null : at(taskDay(deadlineDay), deadlineMinute),
    isImportant: important,
    status,
    source: 'manual',
    externalId: null,
    userModified: false,
    missingFromSource: false,
    createdAt: FIXTURE_EPOCH,
    updatedAt: FIXTURE_EPOCH,
  })

  const tasks: TaskRow[] = [
    task(200, '交高数作业（示例·已逾期）', 22 * 60, -1, 'todo', true, '六教 201'),
    task(201, '填奖学金申请（示例·已逾期）', 17 * 60, -2, 'in_progress', false),
    task(202, '小组项目分工（示例·今天）', 18 * 60, 0, 'todo', true, '三教 305 讨论室'),
    task(203, '还书（示例·今天）', 20 * 60, 0, 'todo', false, '理科图书馆'),
    task(204, '预习数据结构第 7 章（示例·3 天内）', 21 * 60, 2, 'todo', false),
    task(205, '整理线代笔记（示例·5 天内）', 21 * 60, 5, 'in_progress', true, '六教 自习室'),
    // 没有 DDL 但**有地点** —— 这条专门用来证明「地点与截止时间是两件独立的事」
    task(206, '预约体检（示例·随时可做）', null, 0, 'todo', false, '校医院'),
    task(207, '看一门公开课（示例·随时可做）', null, 0, 'todo', false),
    task(208, '已完成的示例条目', null, 0, 'done', false),
    task(209, '已取消的示例条目', null, 0, 'cancelled', false),
  ]

  const goals: GoalRow[] = [
    {
      id: fakeUuid(300),
      title: '本学期读完 20 本书（示例）',
      description: null,
      targetValue: 20,
      currentValue: 12,
      unit: '本',
      createdAt: FIXTURE_EPOCH,
      updatedAt: FIXTURE_EPOCH,
    },
    {
      id: fakeUuid(301),
      title: '刷完 300 道算法题（示例）',
      description: null,
      targetValue: 300,
      currentValue: 96,
      unit: '道',
      createdAt: FIXTURE_EPOCH,
      updatedAt: FIXTURE_EPOCH,
    },
    {
      id: fakeUuid(302),
      title: '跑步 100 次（示例）',
      description: null,
      targetValue: 100,
      currentValue: 41,
      unit: '次',
      createdAt: FIXTURE_EPOCH,
      updatedAt: FIXTURE_EPOCH,
    },
    {
      id: fakeUuid(303),
      title: '已经达成的目标（示例）',
      description: null,
      targetValue: 10,
      currentValue: 10,
      unit: '次',
      createdAt: FIXTURE_EPOCH,
      updatedAt: FIXTURE_EPOCH,
    },
  ]

  const year = Number(today.slice(0, 4))
  const markers: CalendarMarker[] = [
    {
      id: fakeUuid(400),
      date: `${year}-10-01`,
      kind: 'holiday',
      label: '国庆节（示例预设）',
    },
    {
      id: fakeUuid(401),
      date: `${year}-10-08`,
      kind: 'adjusted_workday',
      label: '调休上班（示例预设）',
    },
    {
      id: fakeUuid(402),
      date: `${year}-12-31`,
      kind: 'custom',
      label: '我的自定义日期（示例）',
    },
  ]

  // ── 同步状态：**故意做成「部分失败」** ─────────────────────────────────
  // 验收标准要求「失败原因是什么」必须答得出来，所以演示数据里必须**真的有失败条目**，
  // 否则那部分界面在演示期永远走不到。
  const jobRun: JobRun = {
    id: fakeUuid(500),
    kind: 'daily_sync',
    trigger: 'cron',
    startedAt: FIXTURE_EPOCH,
    finishedAt: '2026-09-12T20:01:12.000Z',
    status: 'partial',
    stats: { coursesCreated: 5, coursesUpdated: 2, examsCreated: 2, failures: 2 },
    errorSummary: '2 条记录解析失败（演示数据）',
  }

  const failures: Failure[] = [
    {
      id: fakeUuid(510),
      source: 'fudan_course',
      stage: 'parse',
      itemRef: '某门课（示例）',
      expected: 'print-data 的 activities[] 里应含 weekday / startUnit / endUnit',
      actual:
        '{\n  "lessonId": "PLACEHOLDER-0007",\n  "courseName": "某门课（示例）",\n  "activities": [\n    { "room": "六教 201" }\n  ]\n}',
      actualFullLength: 9_812,
      message: 'activities[0] 缺少 weekday 字段（演示数据，非真实抓取）',
      createdAt: '2026-09-12T20:01:12.000Z',
    },
    {
      id: fakeUuid(511),
      source: 'fudan_exam',
      stage: 'validate',
      itemRef: '期末考试（示例）',
      expected: '考试时间应能解析出明确的开始时刻',
      actual: '<td class="time">待定</td>',
      actualFullLength: null,
      message: '考试时间栏为「待定」，无法得到具体时刻。按铁律不填猜测值，故不入库。',
      createdAt: '2026-09-12T20:01:12.000Z',
    },
  ]

  return { events, tasks, goals, markers, jobRun, failures }
}
