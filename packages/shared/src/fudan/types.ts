/**
 * 复旦教务抓取的**解析产物类型**。
 *
 * 约定（见 `docs/drafts/数据一致性与任务可靠性设计.md` §2.3）：
 *   - 这里的类型只描述**教务侧给出的东西**，不含我们自己的日程建模
 *     （`EventRow` 是另一回事）。两者之间的映射由服务端做。
 *   - **保留原始值**：`unit`（节次）、`weekIndexesRaw`（周次原文）都原样留着。
 *     原因是我们不能保证「节次 → 时刻」的对照表永远不变（寒暑假作息、
 *     教务改版都可能改）。把原始值一起存下来，将来对照表修正时可以重算 ——
 *     而如果只存算出来的时刻，那份信息就永久丢失了。
 *   - 时间一律带**显式时区**（`Asia/Shanghai`），不产生 naive 时间。
 *
 * ⚠️ **2026-09-18 全量重写**：本文件的字段以真实响应为准
 * （旧版本描述的是旧教务 `jwfw` 的占位结构，已作废）。依据见
 * `docs/复旦教务抓取设计.md`。
 */

/** 复旦教务的挂钟时区。中国不实行夏令时，恒为 UTC+8 */
export const FUDAN_TZID = 'Asia/Shanghai'

/**
 * 一节课的**节次作息**（`unit` → 起止墙钟时刻）。
 *
 * ⚠️ **这是教务自己返回的数据，不是我们硬编码的表。**
 *
 * 旧实现把这张表写在代码里（`CLASS_PERIOD_SCHEDULE`），2026-09-18 真机核对
 * 后发现**第 4、5、9、10 节是错的**：
 *
 * | 节次 | 旧代码硬编码 | 教务实际 |
 * |---|---|---|
 * | 4 | 10:40 | **10:50** |
 * | 5 | 11:35 | **11:45** |
 * | 9 | 16:10 | **16:20** |
 * | 10 | 17:05 | **17:15** |
 *
 * 所以这张表改成**从 `print-data` 的 `timeTableLayout.courseUnitList` 读**。
 * 教务没给时就不做「节次与时刻是否自洽」的校验（见 `scheduleActivity`），
 * **不拿一张自己写的表去顶替**。
 */
export interface FudanPeriod {
  /** 节次序号，1 起 */
  unit: number
  /** 该节开始时刻，`HH:MM` */
  startWallClock: string
  /** 该节结束时刻，`HH:MM` */
  endWallClock: string
}

/**
 * 一门课的**一个上课时间槽**。
 *
 * ⚠️ 归并规则（2026-09-18 按真实数据定，见 `docs/复旦教务抓取设计.md` D4）：
 * **同一 `lessonId` + 同一 `(weekday, startUnit, endUnit)` + 同一周次**才归并；
 * 周次不同的**不合并**。真实数据里「思想道德与法治」在周二 11-13 节有三条
 * activity（周次分别 `1~5(单),9~13(单)`、`4,8,12,15`、`6,9,13`），
 * 按旧的「课程+槽位」规则会把它们糊成一条，周次和教室全错。
 */
export interface FudanCourseActivity {
  /** 教务侧的课程标识 —— 归并键的第一段 */
  lessonId: string
  /** 教学班号，如 `CS99901.04`；教务未给时为 `null` */
  lessonCode: string | null
  /** 1 = 周一 … 7 = 周日 */
  weekday: number
  /** 起始节次（1 起，含） */
  startUnit: number
  /** 结束节次（含） */
  endUnit: number
  /** 周次原文，如 `1~5(单),9~13(单)`。**原样保留**，不丢信息 */
  weekIndexesRaw: string
  /** 解析后的周次列表，升序、去重。不连续时逐个列出，**绝不丢弃** */
  weeks: number[]
  /** 教室。同一槽位多个教室时全部列出；教务未给时为空数组（不编造） */
  rooms: string[]
  /** 任课教师 */
  teachers: string[]
  /** 教务算好的上课开始墙钟（`HH:MM`）；未给时为 `null` */
  startWallClock: string | null
  /** 教务算好的上课结束墙钟（`HH:MM`）；未给时为 `null` */
  endWallClock: string | null
}

/** 一门课 */
export interface FudanCourse {
  lessonId: string
  courseName: string
  /** 课程代码，如 `CS99901`；教务未给时为 `null` */
  courseCode: string | null
  /** 学分原文（教务给的是数字，转成字符串）；未给时为 `null` */
  credits: string | null
  /** 课程性质，如「必修」；**新教务接口未提供**，恒为 `null` */
  courseType: string | null
  teachers: string[]
  /** 学期名，如 `2026-2027学年1学期`；未给时为 `null` */
  semesterName: string | null
  /** 该课的**全部**上课时间槽（已按上面的归并规则处理） */
  activities: FudanCourseActivity[]
}

/**
 * 一个学期。
 *
 * ⚠️ **周次从周日算起**，且 `startDate` 就是第 1 周的**周日**。
 *
 * 依据（2026-09-18 实测）：
 *   - 课表页的学期列表里三个学期的 `startDate` 分别是 2026-09-06、2026-03-01、
 *     2025-09-07 —— **全是周日**；
 *   - 课表页的 `currentSemester` 里带着 `weekStartOnSunday: true`；
 *   - 交叉验证：`currentWeek = 2`、今天是 2026-09-18（周五），
 *     而 2026-09-06 + 7 天 = 09-13（周日）起第 2 周，其周五正是 09-18。
 *
 * 这条**必须**对，否则整学期的课错位一天。`time.ts` 会校验 `startDate` 是周日，
 * 不是就抛错（不猜是哪种周历）。
 */
export interface FudanSemester {
  id: string
  name: string
  /** 第 1 周的**周日**（`YYYY-MM-DD`） */
  startDate: string
  /** 学期最后一天（`YYYY-MM-DD`） */
  endDate: string
  /**
   * 总周数。取自教务自己的周次表（`get-data` 的 `weekIndices`）。
   * 教务未给时为 `null` —— 那时不做上界校验，但也不猜一个数。
   */
  weekCount: number | null
}

/** 一场考试 */
export interface FudanExam {
  /** 教务接口的教学班记录 ID，用于追踪同一项考核的改期。 */
  lessonId: string
  /** 考试名称，如 `高等数学 A 考试` */
  title: string
  /** 考试开始的 UTC 时刻 */
  startAt: Date
  /** 时长（分钟）。**由起止时刻算出**，不是另存一个字段 */
  durationMin: number
  /** 考试地点；`getLesson` 不提供，恒为 `null` */
  location: string | null
  /** 座位号；`getLesson` 不提供，恒为 `null` */
  seat: string | null
  /** 任课教师 */
  teachers: string[]
  /** 原始的日期与时间区间文本，出问题时用于定位 */
  dateRaw: string
  timeRangeRaw: string
}

/** 教务明确标注为「论文」的课程考核。 */
export interface FudanPaper {
  lessonId: string
  courseName: string
  deadline: Date | null
  remark: string | null
}

/** 有考试相关时间，但缺少建日程所需时间的考试，由服务端记录失败。 */
export interface FudanUnscheduledExam {
  lessonId: string
  courseName: string
  startRaw?: string | null
  endRaw?: string | null
  /** 为什么不建：给人看的一句话 */
  reason: string
  /** 原始字段内容 —— 铁律要求把原文交出来 */
  actual: string
}
