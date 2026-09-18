import { describe, expect, it } from 'vitest'
import { getTableColumns } from 'drizzle-orm'
import { createSelectSchema } from 'drizzle-zod'
import {
  currentSemesterSchema,
  eventRowSchema,
  goalRowSchema,
  taskRowSchema,
} from '@tm/shared/contracts'
import { events, goals, semesters, tasks } from '../src/db/schema.js'

/**
 * **契约与表定义的一致性检查** —— 让「契约忘了跟着表改」变成一次测试失败。
 *
 * ## 为什么需要它（以及为什么不是「用 drizzle-zod 派生契约」）
 *
 * `docs/客户端主干与鉴权设计.md` §5.2 最初设想的是
 * 「Drizzle 表 → drizzle-zod 派生 → z.infer 派生类型」的三层单向派生。
 * **实测后不能这么做**：`drizzle-zod` 的 peer 依赖是 `drizzle-orm`，
 * 而 `packages/shared/**` 会被 web / mobile 打进客户端 bundle ——
 * 在 shared 里 import drizzle-zod 等于把整个 ORM 运行时塞进浏览器与手机包。
 *
 * 所以契约是**手写一份**（它本来也不等于表的形状：创建请求没有 id/createdAt，
 * 更新请求字段可选，响应里 Date 变成 ISO 字符串）。
 * 但「手写」必须配一道**可执行的**检查，否则表加了字段而契约忘了改，
 * 没有任何东西会发现 —— 这正是旧项目「三套 schema 事实源」的死法。
 *
 * 于是有了这个文件：用 `drizzle-zod` 从**表定义**现场派生一份 schema，
 * 再与共享契约**逐字段比对**。它只在服务端测试环境跑，不进任何客户端 bundle。
 *
 * ## 为什么是「单向包含」而不是「完全相等」
 *
 * | 方向 | 要求 | 理由 |
 * |---|---|---|
 * | 契约里的每个字段 → 表里必须也有 | **必须** | 契约承诺了库里没有的字段 = 接口在撒谎 |
 * | 表里的每个字段 → 契约里必须有 | **允许例外** | `deletedAt` / `userId` 等内部字段**刻意不暴露**给客户端 |
 *
 * 例外必须**显式列在下面**，不能靠「反正没检查」蒙过去。
 */

/**
 * 刻意不出现在契约响应里的表字段，以及为什么。
 *
 * 加进这个列表等于一次**显式决策**，而不是「忘了加」。两组理由：
 *
 * - `userId` —— 响应里的每一条**必然**属于当前登录用户（查询一律带 `user_id`
 *   条件），把它发回给客户端不提供任何信息，却给了客户端一个「可以按别人 id 筛」
 *   的错觉。契约里没有它，是刻意的。
 * - `deletedAt` —— 软删除是**服务端的实现手段**。被软删的记录在所有查询里都
 *   已经被排除，客户端永远看不到 `deletedAt != null` 的行；暴露它只会让人
 *   写出「按 deletedAt 过滤」这种第二套删除语义。
 * - `occurrenceCancelled` —— 「这一次不上了」的标记，它是**合并算法内部**的东西：
 *   被取消的那一次在 `listInstances` 里根本不会出现（`applyExceptions` 直接丢掉它），
 *   所以客户端**永远看不到**这个字段为 `true` 的响应。暴露它只会诱使客户端
 *   自己再写一遍「哪些发生要被丢掉」的规则 —— 那就是同一件事有两个答案。
 *   （客户端要「撤销这一次」时打的是 `DELETE /events/:id/occurrence`，
 *   由服务端按 `recurrenceAt` 找到那条例外行，不需要读这个标记。）
 */
const DELIBERATELY_HIDDEN: Record<string, readonly string[]> = {
  events: ['userId', 'deletedAt', 'occurrenceCancelled'],
  tasks: ['userId', 'deletedAt'],
  goals: ['userId', 'deletedAt'],
  // `id` / `createdAt` 同样不暴露：学期只有一条，「哪一行」对客户端没有意义
  semesters: ['id', 'userId', 'createdAt'],
}

describe('契约 ↔ 表定义一致性', () => {
  it('events：契约不漏字段，且多出的表字段都在豁免名单里', () => {
    const derived = createSelectSchema(events)
    assertParity('events', Object.keys(derived.shape), Object.keys(eventRowSchema.shape))
  })

  it('tasks：同上', () => {
    const derived = createSelectSchema(tasks)
    assertParity('tasks', Object.keys(derived.shape), Object.keys(taskRowSchema.shape))
  })

  it('goals：同上', () => {
    const derived = createSelectSchema(goals)
    assertParity('goals', Object.keys(derived.shape), Object.keys(goalRowSchema.shape))
  })

  it('semesters：同上（当前学期）', () => {
    const derived = createSelectSchema(semesters)
    assertParity('semesters', Object.keys(derived.shape), Object.keys(currentSemesterSchema.shape))
  })

  it('枚举取值与数据库 CHECK 约束逐字一致', () => {
    // 这几列的取值在数据库侧由 CHECK 约束写死（见 schema.ts 的 ck_events_type /
    // ck_tasks_status / ck_events_source / ck_tasks_source）。
    // 一旦契约与 CHECK 不一致，写入会被数据库拒绝，而客户端还以为是合法取值。
    expect(eventRowSchema.shape.type.options).toEqual([
      'event',
      'class',
      'exam',
      'preparation',
    ])
    expect(taskRowSchema.shape.status.options).toEqual([
      'todo',
      'in_progress',
      'done',
      'cancelled',
      // 「该做但没做成」—— 界面上的「取消」按钮。它与 cancelled 不同：计入统计的分母
      'missed',
    ])
    // `elearning` 是 2026-09-18 加的（eLearning 的作业落成待办）——
    // 两边必须一起改：契约在 `contracts`，CHECK 在 `schema.ts`
    expect(taskRowSchema.shape.source.options).toEqual(['manual', 'fudan', 'elearning', 'feishu'])
    expect(eventRowSchema.shape.source.options).toEqual(['manual', 'fudan', 'elearning', 'feishu'])
  })

  it('金额/时长类字段的可空性一致（durationMin / targetValue / deadline）', () => {
    // 这三处是「可空」语义最容易被改错的地方，单独钉一次。
    expect(eventRowSchema.shape.durationMin.isNullable()).toBe(true)
    expect(eventRowSchema.shape.startAt.isNullable()).toBe(true)
    expect(taskRowSchema.shape.deadline.isNullable()).toBe(true)
    expect(goalRowSchema.shape.targetValue.isNullable()).toBe(true)
    // 与表定义对照
    expect(getTableColumns(events)['durationMin']?.notNull).toBe(false)
    expect(getTableColumns(tasks)['deadline']?.notNull).toBe(false)
    expect(getTableColumns(goals)['targetValue']?.notNull).toBe(false)
  })

  /**
   * 单次修改（例外行）与准备时段锚点的三列。
   *
   * 这三列**必须两边都可空**：普通日程、准备时段、例外行共用同一张表，
   * 任何一列变成 NOT NULL 都会立刻让「不是例外行的那些记录」写不进去。
   * 反过来说，契约里若把某一列写成不可空，客户端会以为它一定有值 ——
   * 那也是假的。所以两边一起钉住。
   */
  it('seriesId / recurrenceId / forOccurrenceAt：表可空，契约也可空', () => {
    const columns = getTableColumns(events)
    for (const field of ['seriesId', 'recurrenceId', 'forOccurrenceAt'] as const) {
      expect(eventRowSchema.shape[field].isNullable(), `契约 eventRowSchema.${field} 必须可空`).toBe(
        true,
      )
      expect(columns[field]?.notNull, `表 events.${field} 必须可空`).toBe(false)
    }
  })
})

/**
 * 逐字段比对：契约里的字段表里必须都有；表里多出来的必须已显式豁免。
 *
 * `createTableRelationsHelpers` 这里只用来做一次 import 冒烟 ——
 * 真正的比对是两个 key 列表。
 */
function assertParity(table: string, tableFields: string[], contractFields: string[]): void {
  const tableSet = new Set(tableFields)
  const contractSet = new Set(contractFields)

  const missingInTable = contractFields.filter((f) => !tableSet.has(f))
  expect(
    missingInTable,
    `${table}：契约里有、表里没有的字段（接口在撒谎）：${missingInTable.join(', ')}`,
  ).toEqual([])

  const hidden = new Set(DELIBERATELY_HIDDEN[table] ?? [])
  const unexpected = tableFields.filter((f) => !contractSet.has(f) && !hidden.has(f))
  expect(
    unexpected,
    `${table}：表里有、契约里没有、且未列入豁免名单的字段：${unexpected.join(', ')}。` +
      '要么把它加进契约，要么显式加进 DELIBERATELY_HIDDEN 并说明为什么不该暴露。',
  ).toEqual([])

  // 豁免名单本身也要有效：豁免一个根本不存在的字段说明名单过期了
  const staleExemptions = [...hidden].filter((f) => !tableSet.has(f))
  expect(staleExemptions, `${table}：豁免名单里有表里已不存在的字段`).toEqual([])
}
