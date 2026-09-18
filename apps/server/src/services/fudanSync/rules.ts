/**
 * 同步这条链的**纯规则**：学期判定 + 外部唯一键。
 *
 * 为什么单独一个文件（2026-09-18 整理）：它们是**纯函数**（输入数据、输出字符串），
 * 与「怎么落库、怎么记失败」无关，却夹在 1140 行的服务文件里 ——
 * 单测想单独钉住它们时，得先把整个服务连同数据库依赖一起 import 进来。
 */
import {
  FudanValidationError,
  type FudanCourseActivity,
  type FudanExam,
  type FudanSemester,
} from '@tm/shared/fudan'
import type { FudanFetchResult } from '@tm/shared/fudan/fetch'

/**
 * `external_id` 的分段分隔符。
 *
 * 格式（第一条分段固定是**学期 id**）：
 *   - 课程：`<学期 id>|course|<lessonId>|<星期几>-<起始节>-<结束节>`
 *   - 考试：`<学期 id>|exam|<考试名>|<开始时刻 ISO>`
 */
const EXTERNAL_ID_SEP = '|'
// ─────────────────────────────────────────────────────────────────────────────
// 纯函数：学期判定与 external_id
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 判定这次抓到的数据属于**哪个学期** —— 「第几周从哪天开始」的唯一依据。
 *
 * 三条规则（都不猜）：
 *   1. 课表页给了 `currentSemesterId` 且能在学期列表里找到 → 用它；
 *   2. 没给，但学期列表里**只有一个**学期 → 用它（此时不存在歧义，谈不上猜）；
 *   3. 其余情况**抛错**。
 *
 * 为什么多个学期时宁可整轮失败也不挑一个：挑错的后果是**整学期的课错位若干周**，
 * 而且错得很像对的（时间看着都合理）。旧项目正是在这一步用
 * `compute_semester_start()` **估算**学期起始日，成为事故源头
 * （见 `docs/架构复核.md`）。宁可这一轮什么都没抓到、并且明确告诉用户。
 *
 * @throws {FudanValidationError} 学期列表为空 / 当前学期 id 对不上 / 有多个学期却没说哪个是当前
 */
export function resolveSemester(fetched: FudanFetchResult): FudanSemester {
  const { semesters, currentSemesterId } = fetched

  if (semesters.length === 0) {
    throw new FudanValidationError(
      '抓取结果里一个学期都没有 —— 没有学期起始日就无法把「第几周」换算成日期，' +
        '不估算一个日期顶替（旧项目估错过，整学期的课都会错位）。',
      { expected: '至少一个学期（含 startDate）', actual: '（空）', source: 'fudan_course' },
    )
  }

  if (currentSemesterId !== null) {
    const matched = semesters.find((semester) => semester.id === currentSemesterId)
    if (matched !== undefined) return matched

    throw new FudanValidationError(
      `课表页给出的当前学期 id（${currentSemesterId}）不在学期列表里。` +
        `列表里是：${semesters.map((s) => s.id).join('、')}。` +
        `对不上说明教务的页面结构变了 —— 不替它挑一个学期。`,
      {
        expected: `学期列表含 ${currentSemesterId}`,
        actual: semesters.map((s) => s.id).join('、'),
        source: 'fudan_course',
      },
    )
  }

  const only = semesters[0]
  if (semesters.length === 1 && only !== undefined) return only

  throw new FudanValidationError(
    `课表页没有给出「当前学期」，而学期列表里有 ${semesters.length} 个学期 —— ` +
      `挑一个来用就是猜，猜错的后果是**整学期的课错位若干周**且看起来很正常。` +
      `所以这里整轮失败：需要教务页恢复 currentSemesterId，或由人指定学期。`,
    {
      expected: '课表页里有 currentSemesterId，或学期列表只有一个学期',
      actual: `currentSemesterId=null，学期数=${semesters.length}`,
      source: 'fudan_course',
    },
  )
}

/**
 * 一个上课时间槽的 `external_id`。
 *
 * 为什么这么拼（见 `docs/drafts/数据一致性与任务可靠性设计.md` §5.2 的方案与 D10 的原则）：
 *   - **教务侧 id 优先**：`lessonId` 是教务给的课程标识，不用标题反推；
 *   - **必须含学期**：不含的话「高等数学 A」在下一学期会**覆盖**这一学期那条
 *     （旧项目正是踩了这个坑，只能把学期名塞进备注兜着）；
 *   - **必须含时间槽**：一门课的每个时间槽是一条 `events` 行（周次用 RRULE 表达），
 *     不含时间槽的话同一门课的几个时段会互相覆盖。
 *   - **必须含周次**（2026-09-18 新增第 5 段）：真实数据里**同一门课、同一时间槽、
 *     周次不同**是多条不同的 activity（思想道德与法治在周二 11-13 节有三条，
 *     周次分别是单周、4/8/12/15、6/9/13）。不含周次的话它们会互相覆盖 ——
 *     那正是「丢数据」。判据见 `docs/复旦教务抓取设计.md` D4。
 */
export function courseActivityExternalId(
  semesterId: string,
  activity: Pick<FudanCourseActivity, 'lessonId' | 'weekday' | 'startUnit' | 'endUnit' | 'weeks'>,
): string {
  const weeks = [...new Set(activity.weeks)].sort((a, b) => a - b).join(',')
  return [
    semesterId,
    'course',
    activity.lessonId,
    `${activity.weekday}-${activity.startUnit}-${activity.endUnit}`,
    weeks,
  ].join(EXTERNAL_ID_SEP)
}

/**
 * 一场考试的 `external_id`。
 *
 * ⚠️ **教务侧没有给出考试 id**（`FudanExam` 里没有这个字段，旧项目当年也只能按
 * 标题 + 时间匹配）。所以只能走「业务字段拼哈希」那条路，这里选的是
 * **学期 + 考试名 + 开始时刻**。
 *
 * 为什么不只用「学期 + 考试名」：同一学期同名考试是存在的（分班考、多个考场），
 * 只按名字做键会让它们**互相覆盖** —— 那是**丢数据**，比多一条记录严重得多。
 *
 * 代价如实说明：**考试改期会留下一条被标 `missingFromSource` 的旧记录**，
 * 同时出现一条新记录。这是「不丢数据」换来的代价，而且它是**可见的**
 * （同步后会看到「教务侧已不可见」的提示），不是静默的。
 */
export function examExternalId(
  semesterId: string,
  exam: Pick<FudanExam, 'title' | 'startAt'>,
): string {
  return [semesterId, 'exam', exam.title, exam.startAt.toISOString()].join(EXTERNAL_ID_SEP)
}

/** 某个学期的 `external_id` 前缀 —— 用于把「教务侧已不可见」的判定**限定在本次抓取的范围内** */
export function semesterScopePrefix(semesterId: string): string {
  return `${semesterId}${EXTERNAL_ID_SEP}`
}

/**
 * 一条 eLearning 作业的 `external_id`。
 *
 * 格式：`elearning|<Canvas 学期 id>|<课程 id>|<作业 id>`
 *
 * 为什么带学期：`missingFromSource` 的判定要**限定在本次学期**内
 * （否则每次同步都会把以往学期的作业全标成「已不可见」）。
 * 为什么用 Canvas 的两个 id 而不是标题：标题会改，改一次就变成「删一条 + 加一条」。
 */
export function elearningExternalId(
  termId: string,
  courseId: string,
  assignmentId: string,
): string {
  return ['elearning', termId, courseId, assignmentId].join(EXTERNAL_ID_SEP)
}

/** 某个 eLearning 学期的 `external_id` 前缀 */
export function elearningScopePrefix(termId: string): string {
  return `elearning${EXTERNAL_ID_SEP}${termId}${EXTERNAL_ID_SEP}`
}
