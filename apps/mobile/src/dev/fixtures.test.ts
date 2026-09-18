import { describe, expect, it } from 'vitest'
import {
  CONTRACT_SCHEMA_VERSION,
  eventOccurrenceSchema,
  eventRowSchema,
  taskRowSchema,
} from '@tm/shared/contracts'
import {
  FIXTURE_EVENTS,
  FIXTURE_TASKS,
  FIXTURE_SYNC_STATUS,
  queryFixtureEvents,
} from './fixtures.js'

/**
 * 假数据必须**真的符合契约**。
 *
 * ## 为什么这一条必须由测试来管，而不能靠「它有类型标注」
 *
 * `FIXTURE_EVENTS: EventRow[]` 这个标注只能保证**编译期**说得通。
 * 而假数据是开发时肉眼校对界面的依据 —— 它一旦与真实响应形状不一致，
 * 「假数据下界面正常」就不再能推出「真数据下也正常」，
 * 那正是 `data/hooks.ts` 顶部那条「假数据走与真数据完全相同的路径」想要避免的假通过。
 *
 * 实测抓到过一次：契约升到 2 时 `FIXTURE_SYNC_STATUS.schemaVersion` 还是手写的 `1`，
 * 类型标注毫无反应（`number` 与 `3` 都合法），要靠 zod **逐字段校验**才发现。
 *
 * ## 契约 2 → 3 的必填键在这里被逐条验证
 *
 * `eventOccurrenceSchema` 新增 `recurrenceAt` / `exceptionId`，
 * `eventRowSchema` 新增 `seriesId` / `recurrenceId` / `forOccurrenceAt`。
 * 少了任何一个，下面的断言会直接给出 zod 的原始 issue（哪个键、缺什么），
 * 而不是一句「类型不匹配」。
 */

/** 把 zod 的校验结果变成可读的失败信息（保留原始 issue，不吞） */
function assertParses<T>(
  schema: {
    safeParse: (v: unknown) => { success: true; data: T } | { success: false; error: unknown }
  },
  value: unknown,
  what: string,
): T {
  const result = schema.safeParse(value)
  if (!result.success) {
    throw new Error(`${what} 不符合契约：\n${JSON.stringify(result.error, null, 2)}`)
  }
  return result.data
}

describe('假数据符合契约（逐字段 zod 校验）', () => {
  it('每一条日程都符合 eventRowSchema（含 seriesId / recurrenceId / forOccurrenceAt）', () => {
    expect(FIXTURE_EVENTS.length).toBeGreaterThan(0)
    for (const event of FIXTURE_EVENTS) {
      assertParses(eventRowSchema, event, `假数据日程「${event.title}」`)
    }
  })

  it('每一条待办都符合 taskRowSchema', () => {
    expect(FIXTURE_TASKS.length).toBeGreaterThan(0)
    for (const task of FIXTURE_TASKS) {
      assertParses(taskRowSchema, task, `假数据待办「${task.title}」`)
    }
  })

  it('展开出来的每一次发生都符合 eventOccurrenceSchema（含 recurrenceAt / exceptionId）', () => {
    // 窗口取「固定现在」所在的那一周 —— 与界面主流程看到的窗口一致
    const instances = queryFixtureEvents(
      new Date('2026-03-02T00:00:00+08:00'),
      new Date('2026-03-09T00:00:00+08:00'),
    )
    expect(instances.length).toBeGreaterThan(0)
    for (const instance of instances) {
      assertParses(eventOccurrenceSchema, instance, `假数据发生「${instance.title}」`)
    }
  })

  it('同步状态的 schemaVersion 跟着契约常量走，不是手写的字面量', () => {
    expect(FIXTURE_SYNC_STATUS.schemaVersion).toBe(CONTRACT_SCHEMA_VERSION)
  })
})

describe('例外机制在假数据里如实为 null（不是用假值顶替）', () => {
  it('不属于任何系列的日程：seriesId / recurrenceId / forOccurrenceAt 都是 null', () => {
    for (const event of FIXTURE_EVENTS) {
      expect(event.seriesId).toBeNull()
      expect(event.recurrenceId).toBeNull()
      expect(event.forOccurrenceAt).toBeNull()
    }
  })

  it('准备时段的父是**不重复**的日程 → forOccurrenceAt 必须为 null（契约如此规定）', () => {
    const preparations = FIXTURE_EVENTS.filter((e) => e.type === 'preparation')
    expect(preparations.length).toBeGreaterThan(0)
    for (const prep of preparations) {
      const parent = FIXTURE_EVENTS.find((e) => e.id === prep.parentEventId)
      expect(parent).toBeDefined()
      expect(parent?.rrule).toBeNull()
      expect(prep.forOccurrenceAt).toBeNull()
    }
  })
})

describe('规则直接展开出来的发生：原始时刻 = 自己的时刻，且没有例外行', () => {
  it('recurrenceAt 等于 startAt、exceptionId 为 null（没有例外就不该编一个）', () => {
    const instances = queryFixtureEvents(
      new Date('2026-03-02T00:00:00+08:00'),
      new Date('2026-03-30T00:00:00+08:00'),
    )
    expect(instances.length).toBeGreaterThan(0)
    for (const instance of instances) {
      expect(instance.recurrenceAt).toBe(instance.startAt)
      expect(instance.exceptionId).toBeNull()
    }
  })

  it('id 里的时刻用的就是 recurrenceAt（契约：`<源id>@<原始时刻>`）', () => {
    const instances = queryFixtureEvents(
      new Date('2026-03-02T00:00:00+08:00'),
      new Date('2026-03-30T00:00:00+08:00'),
    )
    for (const instance of instances) {
      expect(instance.id).toBe(`${instance.sourceEventId}@${instance.recurrenceAt}`)
    }
  })
})

describe('forOccurrenceAt —— 「这条准备为哪一次发生准备」的锚点', () => {
  it('本次假数据里全部为 null，且**是照源记录带过来的**（不是写死的占位）', () => {
    const instances = queryFixtureEvents(
      new Date('2026-03-02T00:00:00+08:00'),
      new Date('2026-03-30T00:00:00+08:00'),
    )
    expect(instances.length).toBeGreaterThan(0)

    for (const instance of instances) {
      // ① 值：当前假数据里必须全是 null（唯一的准备时段父不重复）
      expect(instance.forOccurrenceAt).toBeNull()
      // ② 语义：它必须逐字等于**源记录**的该字段。
      //    这一条才是要点 —— 若实现里写死成 `null`，将来加一条
      //    「重复父 + 带锚点的准备」时，字段会被**静默丢成 null**，
      //    而「这一次的准备时段」就再也对不上号，且不会有任何报错。
      const source = FIXTURE_EVENTS.find((e) => e.id === instance.sourceEventId)
      expect(source).toBeDefined()
      expect(instance.forOccurrenceAt).toBe(source?.forOccurrenceAt ?? null)
    }
  })

  it('只有准备时段才可能带锚点：非 preparation 的来源记录一律为 null', () => {
    for (const event of FIXTURE_EVENTS) {
      if (event.type === 'preparation') continue
      expect(event.forOccurrenceAt).toBeNull()
    }
  })
})
