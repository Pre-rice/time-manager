/**
 * eLearning（复旦的 Canvas LMS）侧的解析产物类型。
 *
 * ⚠️ 与教务那套（`fudan/types.ts`）是两条独立的数据源：
 *   - 教务给**课表与考试**
 *   - eLearning 给**作业**
 * 实测（2026-09-18）Canvas 的 Quizzes 被禁用、日历里也没有考试，
 * 所以它**替代不了**教务。见 `docs/eLearning接入调研.md`。
 *
 * 约定与教务那边一致：只描述对方给出的东西、**保留原始值**、时间带显式时区。
 */

/** Canvas 的学期（`term`）。**它自带起止时间**，这是「认当前学期」的依据 */
export interface ElearningTerm {
  id: string
  /** 如 `2026-2027学年第一学期`。⚠️ 与教务的写法**不一样**（教务写 `1学期`） */
  name: string
  /** 学期开始（UTC）。教务未给时为 `null` */
  startAt: Date | null
  /** 学期结束（UTC）。教务未给时为 `null` */
  endAt: Date | null
}

/** 一门 Canvas 课程 */
export interface ElearningCourse {
  id: string
  /** 如 `CS99901.04 数据结构` */
  name: string
  /** Canvas 原样的 `course_code` */
  courseCode: string | null
  /**
   * 从 `course_code` 里抠出的**教学班号**（如 `CS99901.04`）。
   *
   * 它和教务那边 `lessonCode` 是同一个东西 —— 这是两条数据源之间
   * **唯一可靠的连接点**（实测：Canvas 的 `CS99901.04 数据结构` ↔ 教务的 `CS99901.04`）。
   * 抠不出来时为 `null`（**不猜**）。
   */
  lessonCode: string | null
  /** 所属学期；Canvas 未给时为 `null` */
  term: ElearningTerm | null
}

/** 一条作业 */
export interface ElearningAssignment {
  id: string
  courseId: string
  /** 课程名（建待办标题时要带，见设计决策 D6） */
  courseName: string
  /**
   * 去掉教学班号前缀的课程名（`CS99901.04 数据结构` → `数据结构`）。
   *
   * 待办标题用它（决策 D6 定稿：只取课程名，不要把 `CS99901.04` 这种班号塞进标题）；
   * 完整的课程名（含班号）仍然写进待办描述 —— **信息不许丢**。
   * 抠不出班号时它就是 `courseName` 原样。
   */
  courseShortName: string
  /** 作业名，如 `Lab 2` */
  title: string
  /** **应交时间**（`due_at`）。老师没填时为 `null` */
  dueAt: Date | null
  /** **最后可交时间**（`lock_at`）。过了这个点就交不上了 */
  lockAt: Date | null
  /** 可开始提交的时间（`unlock_at`） */
  unlockAt: Date | null
  /**
   * 截止时间 = `dueAt ?? lockAt`（决策 D3）。
   *
   * 为什么不能只看 `due_at`：实测「概率论与数理统计」的两条习题**只填了 `lock_at`**、
   * `due_at` 是 `null` —— 只看 `due_at` 会让它们变成「没有截止时间」。
   * 两个都取不到时为 `null`（那时待办照建，只是没有截止时间）。
   */
  deadline: Date | null
  /** Canvas 的提交状态：`submitted` / `unsubmitted` / `graded` … */
  workflowState: string | null
  /** 是否已完成（`submitted` / `graded` 算完成；见决策 D5） */
  completed: boolean
  /** 原页面地址，写进待办描述，点得回去 */
  htmlUrl: string | null
  pointsPossible: number | null
  /** 提交方式，如 `online_upload` */
  submissionTypes: string[]
}
