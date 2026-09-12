/**
 * 复旦教务抓取的**解析产物类型**。
 *
 * 约定（见 `docs/数据一致性与任务可靠性设计.md` §2.3）：
 *   - 这里的类型只描述**教务侧给出的东西**，不含我们自己的日程建模
 *     （`EventRow` 是另一回事）。两者之间的映射由服务端做。
 *   - **保留原始值**：`unit`（节次）、`weekIndexes`（周次原文）都原样留着。
 *     原因是我们不能保证「节次 → 时刻」的对照表永远不变（寒暑假作息、
 *     教务改版都可能改）。把原始值一起存下来，将来对照表修正时可以重算 ——
 *     而如果只存算出来的时刻，那份信息就永久丢失了。
 *   - 时间一律带**显式时区**（`Asia/Shanghai`），不产生 naive 时间。
 */

/** 复旦教务的挂钟时区。中国不实行夏令时，恒为 UTC+8 */
export const FUDAN_TZID = 'Asia/Shanghai'

/**
 * 一节课的**节次 → 墙钟开始时刻**对照表。
 *
 * ⚠️ **这是一张配置表，不是从数据里读出来的。** 复旦的作息时间是外部约定，
 * 教务接口不返回它。所以：
 *
 *   - 值写在这里，一处可改
 *   - **不确定时必须核对**（复旦各校区/各学期作息可能不同）
 *   - 解析产物里同时保留 `startUnit` / `endUnit`，所以这张表改了以后
 *     可以重算旧数据，不会造成不可逆的错误
 *
 * 每节课时长按 **45 分钟** 算。我校验过的一致性关系：第 3 节 09:55 开始 +
 * 45 分钟 = 10:40 结束，而第 4 节 10:40 开始 —— 与常见作息表一致。
 */
export const CLASS_PERIOD_SCHEDULE: Readonly<Record<number, string>> = {
  1: '08:00',
  2: '08:55',
  3: '09:55',
  4: '10:40',
  5: '11:35',
  6: '13:30',
  7: '14:25',
  8: '15:25',
  9: '16:10',
  10: '17:05',
  11: '18:30',
  12: '19:25',
  13: '20:20',
  14: '21:15',
}

/** 每节课的时长（分钟）。见 `CLASS_PERIOD_SCHEDULE` 的说明 */
export const MINUTES_PER_CLASS_PERIOD = 45

/** 一门课的**一个上课时间槽**（归并后的结果） */
export interface FudanCourseActivity {
  /** 教务侧的课程标识 —— 归并键的第一段 */
  lessonId: string
  /** 1 = 周一 … 7 = 周日 */
  weekday: number
  /** 起始节次（1 起，含） */
  startUnit: number
  /** 结束节次（含） */
  endUnit: number
  /** 周次原文，如 `1-8,10-16`。**原样保留**，不丢信息 */
  weekIndexesRaw: string
  /** 解析后的周次列表，升序、去重。不连续时逐个列出，**绝不丢弃** */
  weeks: number[]
  /** 教室。教务未给时为 `null`（不编造） */
  room: string | null
  /** 任课教师 */
  teachers: string[]
}

/** 一门课 */
export interface FudanCourse {
  lessonId: string
  courseName: string
  /** 课程代码；教务未给时为 `null` */
  courseCode: string | null
  /** 学分原文（教务给的是字符串，如 `"5"`）；未给时为 `null` */
  credits: string | null
  /** 课程性质，如「必修」；未给时为 `null` */
  courseType: string | null
  teachers: string[]
  /** 学期名，如 `2025-2026学年第二学期`；未给时为 `null` */
  semesterName: string | null
  /** 该课的**全部**上课时间槽（已按 `(lessonId, weekday, startUnit, endUnit)` 归并） */
  activities: FudanCourseActivity[]
}

/** 一个学期 */
export interface FudanSemester {
  id: string
  name: string
  /** 学期第 1 周的**周一**（可据此算任意周次的日期） */
  startDate: string
  /** 学期最后一天 */
  endDate: string
  /**
   * 总周数。用于校验 `weekIndexes` 里的周次没越界。
   * 教务未给时为 `null` —— 那时不做上界校验，但也不猜一个数。
   */
  weekCount: number | null
}

/** 一场考试 */
export interface FudanExam {
  /** 考试名称，如 `高等数学 A 期末考试` */
  title: string
  /** 考试开始的 UTC 时刻 */
  startAt: Date
  /** 时长（分钟）。**由起止时刻算出**，不是另存一个字段 */
  durationMin: number
  /** 考试地点；教务未给时为 `null` */
  location: string | null
  /** 座位号；教务未给时为 `null` */
  seat: string | null
  /** 监考/主考教师 */
  teachers: string[]
  /** 原始的日期与时间区间文本，出问题时用于定位 */
  dateRaw: string
  timeRangeRaw: string
}
