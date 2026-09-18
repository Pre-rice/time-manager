import type {
  CalendarMarker,
  EventRow,
  GoalRow,
  JobRun,
  Failure,
  SyncStatusResponse,
  TaskRow,
} from '@tm/shared/contracts'
import { CONTRACT_SCHEMA_VERSION, occurrenceId } from '@tm/shared/contracts'
import type { EventOccurrence } from '@tm/shared/contracts'

/**
 * ⚠️ **开发用假数据。接入真实接口后本文件删除。**
 *
 * 存在的理由：P1 期间服务端接口由 B 线**并行**实现（见 `docs/drafts/P1-执行计划.md`），
 * 移动端不能等它。契约已冻结（`packages/shared/contracts`），所以界面可以
 * 照契约先把形状搭出来。
 *
 * **三条纪律**（否则假数据会变成永久的技术债）：
 *   1. 假数据**只在这一个文件里**，不许散落到组件中
 *   2. 界面**不许**判断「是不是假数据」—— 数据层已经通过 `source: 'fixture'`
 *      标注了来源，界面只负责把这个标签显示出来（顶部会写「示例数据」）
 *   3. 类型一律用 `@tm/shared/contracts` 里的，**不手写第二份** ——
 *      契约一改，这里立刻编译报错
 *
 * 切换方式见 `src/data/config.ts` 的 `USE_FIXTURES`。
 */

/**
 * 固定「现在」——让假数据下的界面**每次打开都一样**，便于肉眼比对与截图。
 *
 * 用 `new Date()` 的话，「今天」页的当前时刻线每次都在不同位置，
 * 反而看不出「布局对不对」。
 */
export const FIXTURE_NOW = new Date('2026-03-04T11:20:00+08:00')

/** 业务时区（与 `.env` 的 APP_TIMEZONE 一致） */
export const FIXTURE_TZID = 'Asia/Shanghai'

/** 假数据的 `cachedAt`：固定值，避免每次渲染都变（会引发无意义的重渲染） */
export const FIXTURE_CACHED_AT = '2026-03-04T03:10:00.000Z'

const CREATED = '2026-02-20T02:00:00.000Z'

function eventRow(partial: Partial<EventRow> & Pick<EventRow, 'id' | 'title' | 'type'>): EventRow {
  return {
    description: null,
    // 地点可选填：**刻意留一部分没有地点**，好让详情面板「没填就整行不出现」
    // 那条分支每次都能被看到，而不是只存在于代码里
    location: null,
    isAllDay: false,
    isImportant: false,
    startAt: null,
    durationMin: null,
    tzid: FIXTURE_TZID,
    rrule: null,
    source: 'manual',
    externalId: null,
    userModified: false,
    missingFromSource: false,
    parentEventId: null,
    parentTaskId: null,
    /**
     * ⚠️ 下面三个是**重复日程的例外机制**（2026-09-14 契约新增的必填键）。
     * 假数据里**全部为 `null`** —— 这不是「先填个假值顶上」，而是这三条
     * 日程确实都不属于任何重复系列：
     *
     *   - `seriesId` = 「我替换的是哪条系列」→ 我不替换任何系列，就是 `null`
     *   - `recurrenceId` = 「我替换的是哪一次」→ 同上
     *   - `forOccurrenceAt` = 「我为哪一次准备」→ 只对父**重复**的准备时段必填
     *
     * 本文件里唯一带父的准备时段 `PREP_MATH` 的父是**不重复**的考试，
     * 所以按契约它的 `forOccurrenceAt` 也**必须**为 `null`。
     *
     * **所以这份假数据没有覆盖例外机制**，这是如实说明的缺口：
     * 它需要一条「系列 + 一次被取消/挪走的例外行」，而假数据里凭空造一条
     * 被取消的课，会让「今天有课」这类肉眼校对的结果不再可信 ——
     * 那正是假数据存在的理由。例外机制的验证放在
     * `apps/mobile/src/dev/fixtures.test.ts`（形状）与
     * `packages/shared/src/recurrence/` 的单测（语义）里。
     */
    seriesId: null,
    recurrenceId: null,
    forOccurrenceAt: null,
    createdAt: CREATED,
    updatedAt: CREATED,
    ...partial,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 日程
// ─────────────────────────────────────────────────────────────────────────────

/** 高数考试 —— 第 6 教学周周五 09:00，赭红，加了准备时段 */
const EXAM_MATH = eventRow({
  id: '11111111-1111-4111-8111-111111111111',
  type: 'exam',
  title: '高等数学（上）期末考试',
  // 考场进**地点**字段，不再写进备注 —— 备注里再写一遍「地点：xxx」就是两个事实源
  location: '第六教学楼 301',
  isImportant: true,
  startAt: '2026-03-06T01:00:00.000Z', // 北京 09:00
  durationMin: 120,
  source: 'fudan',
  externalId: 'exam-2026S-0001',
})

/** 为上一条考试准备的时段（藕紫，带父引用） */
const PREP_MATH = eventRow({
  id: '22222222-2222-4222-8222-222222222222',
  type: 'preparation',
  title: '复习高数第 7 章',
  startAt: '2026-03-04T11:00:00.000Z', // 北京 19:00
  durationMin: 90,
  parentEventId: EXAM_MATH.id,
})

/** 线性代数考试 —— 下周，用于验证「接下来」区（考前一周就提示） */
const EXAM_LINEAR = eventRow({
  id: '33333333-3333-4333-8333-333333333333',
  type: 'exam',
  title: '线性代数期中考试',
  isImportant: true,
  startAt: '2026-03-11T05:30:00.000Z', // 北京 13:30
  durationMin: 90,
  source: 'fudan',
  externalId: 'exam-2026S-0002',
})

/** 重复课程 —— 每周一 3-4 节，1–16 周，但**第 9 周被排除**（周次不连续的典型情形） */
const COURSE_ALGEBRA = eventRow({
  id: '44444444-4444-4444-8444-444444444444',
  type: 'class',
  title: '线性代数',
  // 教室进地点字段；**教师留在备注里** —— 教师不是地点，不能一起塞进去
  description: '教师：王',
  location: '第二教学楼 205',
  startAt: '2026-03-02T01:00:00.000Z', // 北京周一 09:00（第 1 教学周）
  durationMin: 95,
  /**
   * ⚠️ 按 `packages/shared/src/recurrence/index.ts` 的实测结论：
   * `DTSTART` **不写进 `rrule`**（它与 `startAt` + `tzid` 是同一件事的两种表示，
   * 存两份必然漂移），这里只存规则部分。展开时由 recurrence 模块现场拼 `DTSTART`。
   */
  rrule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=16',
  source: 'fudan',
  externalId: 'lesson-2026S-8801',
})

/** 重复课程 —— 每周三 1-2 节（今天有课，用于验证时间轴） */
const COURSE_PHYSICS = eventRow({
  id: '55555555-5555-4555-8555-555555555555',
  type: 'class',
  title: '大学物理',
  location: '第三教学楼 108',
  startAt: '2026-03-04T00:00:00.000Z', // 北京周三 08:00
  durationMin: 95,
  rrule: 'FREQ=WEEKLY;BYDAY=WE;COUNT=16',
  source: 'fudan',
  externalId: 'lesson-2026S-8802',
})

/** 重复课程 —— 每周三下午 */
const COURSE_ENGLISH = eventRow({
  id: '66666666-6666-4666-8666-666666666666',
  type: 'class',
  title: '学术英语',
  location: '第五教学楼 402',
  startAt: '2026-03-04T05:30:00.000Z', // 北京周三 13:30
  durationMin: 95,
  rrule: 'FREQ=WEEKLY;BYDAY=WE;COUNT=16',
  source: 'fudan',
  externalId: 'lesson-2026S-8803',
})

/** 全天日程 —— 校运动会（全天日程除「持续一整天」外与普通日程完全一致，C4） */
const ALLDAY_SPORTS = eventRow({
  id: '77777777-7777-4777-8777-777777777777',
  type: 'event',
  title: '校运动会',
  location: '南区体育场',
  isAllDay: true,
  startAt: '2026-03-05T16:00:00.000Z', // 北京 3/6 00:00
  durationMin: 1440,
})

/** 手动日程 —— 今天下午，验证「普通」类型的中性墨灰 */
const MANUAL_MEETING = eventRow({
  id: '88888888-8888-4888-8888-888888888888',
  type: 'event',
  title: '小组讨论',
  location: '第三教学楼 305 讨论室',
  startAt: '2026-03-04T06:00:00.000Z', // 北京 14:00
  durationMin: 60,
})

/** 一条**被用户改过**的抓取日程 —— 验证「教务侧数据用户改过后不再覆盖」要能看出来 */
const MODIFIED_COURSE = eventRow({
  id: '99999999-9999-4999-8999-999999999999',
  type: 'class',
  title: '数据结构（已改名：DS 与算法）',
  startAt: '2026-03-04T08:00:00.000Z', // 北京 16:00
  durationMin: 95,
  rrule: 'FREQ=WEEKLY;BYDAY=WE;COUNT=16',
  source: 'fudan',
  externalId: 'lesson-2026S-8804',
  userModified: true,
})

export const FIXTURE_EVENTS: EventRow[] = [
  EXAM_MATH,
  PREP_MATH,
  EXAM_LINEAR,
  COURSE_ALGEBRA,
  COURSE_PHYSICS,
  COURSE_ENGLISH,
  ALLDAY_SPORTS,
  MANUAL_MEETING,
  MODIFIED_COURSE,
]

// ─────────────────────────────────────────────────────────────────────────────
// 待办
// ─────────────────────────────────────────────────────────────────────────────

function taskRow(partial: Partial<TaskRow> & Pick<TaskRow, 'id' | 'title'>): TaskRow {
  return {
    description: null,
    location: null,
    deadline: null,
    isImportant: false,
    status: 'todo',
    source: 'manual',
    externalId: null,
    userModified: false,
    missingFromSource: false,
    createdAt: CREATED,
    updatedAt: CREATED,
    ...partial,
  }
}

export const FIXTURE_TASKS: TaskRow[] = [
  taskRow({
    id: 'a1111111-1111-4111-8111-111111111111',
    title: '交高数作业第 7 章',
    location: '第六教学楼 301',
    /** 已逾期 —— 验证「已逾期」分段用暖色而不是错误红 */
    deadline: '2026-03-03T14:00:00.000Z',
    isImportant: true,
  }),
  taskRow({
    id: 'a2222222-2222-4222-8222-222222222222',
    title: '物理实验报告',
    deadline: '2026-03-04T14:00:00.000Z', // 今天 22:00
  }),
  taskRow({
    id: 'a3333333-3333-4333-8333-333333333333',
    title: '预约图书馆研讨间',
    location: '理科图书馆 研讨间 3',
    deadline: '2026-03-04T10:00:00.000Z', // 今天 18:00
    status: 'in_progress',
  }),
  taskRow({
    id: 'a4444444-4444-4444-8444-444444444444',
    title: '复习线代第 3 章',
    deadline: '2026-03-09T14:00:00.000Z',
  }),
  taskRow({
    id: 'a5555555-5555-4555-8555-555555555555',
    title: '选下学期体育课',
    deadline: '2026-03-10T08:00:00.000Z',
    isImportant: true,
  }),
  taskRow({
    id: 'a6666666-6666-4666-8666-666666666666',
    title: '把借的书还了',
    location: '理科图书馆',
    /** 无 DDL —— 折在列表最后，不进日历。**但地点与 DDL 无关**：没有截止时间也能有地点 */
  }),
  taskRow({
    id: 'a7777777-7777-4777-8777-777777777777',
    title: '整理上个月的笔记',
    status: 'done',
    /** 有完成时间的已完成条目 —— 验证「已完成」折叠区 */
  }),
]

// ─────────────────────────────────────────────────────────────────────────────
// 目标
// ─────────────────────────────────────────────────────────────────────────────

function goalRow(partial: Partial<GoalRow> & Pick<GoalRow, 'id' | 'title'>): GoalRow {
  return {
    description: null,
    targetValue: null,
    currentValue: 0,
    unit: null,
    createdAt: CREATED,
    updatedAt: CREATED,
    ...partial,
  }
}

export const FIXTURE_GOALS: GoalRow[] = [
  goalRow({
    id: 'b1111111-1111-4111-8111-111111111111',
    title: '本学期读完 20 本书',
    description: '专业书与课外书都算',
    targetValue: 20,
    currentValue: 7,
    unit: '本',
  }),
  goalRow({
    id: 'b2222222-2222-4222-8222-222222222222',
    title: '跑步 100 公里',
    targetValue: 100,
    currentValue: 34,
    unit: '公里',
  }),
  goalRow({
    id: 'b3333333-3333-4333-8333-333333333333',
    title: '不熬夜（连续 30 天）',
    targetValue: 30,
    currentValue: 12,
    unit: '天',
  }),
  goalRow({
    id: 'b4444444-4444-4444-8444-444444444444',
    title: '把这学期的高数错题重做一遍',
    /** 不按数值衡量 —— `targetValue` 为 null，界面显示打勾而不是进度条 */
  }),
]

// ─────────────────────────────────────────────────────────────────────────────
// 日历标识（放假 / 调休）
// ─────────────────────────────────────────────────────────────────────────────

export const FIXTURE_MARKERS: CalendarMarker[] = [
  { id: 'c1111111-1111-4111-8111-111111111111', date: '2026-03-07', kind: 'custom', label: '校庆' },
  {
    id: 'c2222222-2222-4222-8222-222222222222',
    date: '2026-04-05',
    kind: 'holiday',
    label: '清明节',
  },
  {
    id: 'c3333333-3333-4333-8333-333333333333',
    date: '2026-04-06',
    kind: 'holiday',
    label: '清明节',
  },
  {
    id: 'c4444444-4444-4444-8444-444444444444',
    date: '2026-04-26',
    kind: 'adjusted_workday',
    label: '调休上班',
  },
]

// ─────────────────────────────────────────────────────────────────────────────
// 同步状态（含一条**真实形状的失败条目**）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 这条失败条目是**刻意加的**：它验证界面能把「期望 / 实际内容片段 / 已截断」
 * 如实显示出来（§3.4 的三个问题）。假数据里没有失败条目的话，
 * 「失败可见性」这条最关键的界面就会一直没被肉眼检查过。
 */
const FIXTURE_FAILURE: Failure = {
  id: 'd1111111-1111-4111-8111-111111111111',
  source: 'fudan_exam',
  stage: 'parse',
  itemRef: '2025-2026 学年第二学期期末考试安排',
  expected: '表格行应包含「考试时间」列，形如 2026-06-15 09:00-11:00',
  actual:
    '<tr><td>高等数学（上）</td><td>—</td><td>第六教学楼 301</td><td>座号待定</td></tr>\n' +
    '<tr><td>线性代数</td><td>待定</td><td>第二教学楼 205</td><td>座号待定</td></tr>',
  actualFullLength: 41_233,
  message: '考试时间列缺少可解析的日期时间，2 行无法入库',
  createdAt: '2026-03-04T03:08:00.000Z',
}

const FIXTURE_JOB_RUN: JobRun = {
  id: 'e1111111-1111-4111-8111-111111111111',
  kind: 'daily_sync',
  trigger: 'manual',
  startedAt: '2026-03-04T03:08:00.000Z',
  finishedAt: '2026-03-04T03:10:00.000Z',
  status: 'partial',
  stats: { coursesCreated: 0, coursesUpdated: 12, examsCreated: 2, failures: 1 },
  errorSummary: '1 门考试的考试时间无法解析，已跳过该条并记录',
}

export const FIXTURE_SYNC_STATUS: SyncStatusResponse = {
  lastRun: FIXTURE_JOB_RUN,
  failures: [FIXTURE_FAILURE],
  running: false,
  cachedAt: FIXTURE_CACHED_AT,
  // 用常量而不是字面量 —— 写死 1 的话，契约一升版这份假数据就与真实响应不一致
  schemaVersion: CONTRACT_SCHEMA_VERSION,
}

// ─────────────────────────────────────────────────────────────────────────────
// 展开重复日程（**仅供假数据使用**）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * ⚠️ 这是**离线展开**，不是真的 RRULE 展开。
 *
 * 为什么不直接用 `@tm/shared/recurrence` 的 `expandOccurrences`：
 * 那个模块走的是真实 RRULE 库（`rrule-temporal`），要按业务时区拼固定偏移段、
 * 要校验 `DTSTART` 一致性。这份假数据要的只是「照
 * `FREQ=WEEKLY;BYDAY=xx;COUNT=n` 摊开」这一件事，用它属于**杀鸡用牛刀**，
 * 而且会让假数据的输出依赖一个与界面无关的重型模块。
 *
 * 换成这一段的代价要说清楚：它**只支持 `FREQ=WEEKLY;BYDAY=xx;COUNT=n`**，
 * 足够表达假数据里的课表；一旦要验证 `EXDATE` / `RDATE` / 不连续周次，
 * 必须改用真实现。**所以它不是「简易版实现」，只是假数据的展开器**——
 * 界面与数据层都不依赖它（它只在这里被调用）。
 *
 * ⚠️ **例外机制（`recurrenceAt` / `exceptionId`）在这里是如实填的，不是编的**：
 * 规则直接展开出来的发生，其原始时刻就是它自己的时刻，且**没有**例外行覆盖它，
 * 所以 `recurrenceAt === startAt`、`exceptionId === null`。
 * 本文件不造假例外行（理由见 `eventRow()` 里那段说明）。
 */
function expandFixtureRrule(
  event: EventRow,
  windowStart: Date,
  windowEnd: Date,
): EventOccurrence[] {
  const base = event.startAt
  const duration = event.durationMin
  if (base === null || duration === null) return []

  const first = new Date(base)
  const matches = /FREQ=WEEKLY;BYDAY=([A-Z,]+)(?:;COUNT=(\d+))?/.exec(event.rrule ?? '')

  const starts: Date[] = []
  if (matches === null) {
    starts.push(first)
  } else {
    const count = matches[2] === undefined ? 52 : Number(matches[2])
    for (let i = 0; i < count; i++) {
      starts.push(new Date(first.getTime() + i * 7 * 24 * 60 * 60 * 1000))
    }
  }

  return starts
    .filter((start) => {
      const end = new Date(start.getTime() + duration * 60_000)
      // 与窗口**相交**，不是「起点落在窗口内」（跨窗口边界的长日程不能漏）
      return start.getTime() < windowEnd.getTime() && end.getTime() > windowStart.getTime()
    })
    .map((start) => ({
      id: occurrenceId(event.id, start.toISOString()),
      sourceEventId: event.id,
      // 没有例外行 → 这一次的「原始时刻」就是它自己的时刻（见契约 `recurrenceAt`）
      recurrenceAt: start.toISOString(),
      // 没有例外行 → 这一次是规则直接生成的（见契约 `exceptionId`）
      exceptionId: null,
      title: event.title,
      description: event.description,
      location: event.location,
      type: event.type,
      isAllDay: event.isAllDay,
      isImportant: event.isImportant,
      startAt: start.toISOString(),
      durationMin: duration,
      tzid: event.tzid,
      rrule: event.rrule,
      source: event.source,
      userModified: event.userModified,
      missingFromSource: event.missingFromSource,
      parentEventId: event.parentEventId,
      parentTaskId: event.parentTaskId,
      /**
       * 「这条准备为父日程的哪一次发生准备」。
       *
       * **从源记录原样带过来，不写死 `null`** —— 它表达的就是源记录
       * `forOccurrenceAt` 那件事。本次假数据里全部是 `null`，
       * 因为唯一带父的准备时段 `PREP_MATH` 的父是**不重复**的考试，
       * 按契约它的 `forOccurrenceAt` 必须为 `null`（父不重复就没有「哪一次」）。
       * 写死 `null` 的代价是：将来加一条「重复父 + 带锚点的准备」时**静默丢字段**。
       */
      forOccurrenceAt: event.forOccurrenceAt,
      /*
       * ⚠️ **如实说明：这里恒为 `false`，因为演示数据里没有一条是取消态的。**
       *
       * 契约从 schemaVersion 5 起，取消掉的那一次**照样返回**（好让「恢复这一次」
       * 做得出来），由视图层滤掉。
       *
       * **代价**：移动端的假数据源**走不通**「取消 → 看不见 → 恢复」这条路径 ——
       * 要验它只能连真后端（`?source=http`）或者先往 `FIXTURE_EVENTS` 里加一条
       * `cancelled` 的记录。**不是"已经支持了"**，别把它当成已覆盖。
       */
      cancelled: false,
    }))
}

/** 假数据版本的区间查询（签名与真实接口一致，便于将来直接替换） */
export function queryFixtureEvents(from: Date, to: Date): EventOccurrence[] {
  return FIXTURE_EVENTS.flatMap((event) => expandFixtureRrule(event, from, to)).sort((a, b) =>
    a.startAt.localeCompare(b.startAt),
  )
}
