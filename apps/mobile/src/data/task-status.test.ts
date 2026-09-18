import { describe, expect, it } from 'vitest'
import type { TaskRow } from '@tm/shared/contracts'
import { SEGMENT_LABELS, isTaskFinished, segmentOf, type TaskSegment } from './task-status.js'

/**
 * 待办状态判定与分段的单测 —— 重点盯 **`missed`**。
 *
 * ## 为什么这一条必须有测试
 *
 * `TASK_STATUSES` 有五个取值，界面上只有**两组**（未完成 / 已结束）。
 * 这个映射没有任何类型能保证它完整：写 `status === 'done'` 时漏掉
 * `cancelled` / `missed`，**编译通过、测试全绿、界面看起来也正常**——
 * 那两条待办只是继续留在「未完成」列表里。
 *
 * 实测已经漏过一次（`TaskRowItem` 的 `isDone` 只判 `'done'`）。
 * 所以这里**逐个状态**断言，而不是只测一两个代表值 ——
 * 契约将来再加状态时，这个用例会立刻指出来。
 *
 * ## 这里的 `TaskRow` 是本地构造的，故意不引 fixtures
 *
 * 这一组测的是**分段规则**，与假数据长什么样无关；
 * 挂到 fixtures 上会让「改一条假数据的 DDL」意外弄红这个用例。
 * 假数据自身的契约符合性由 `dev/fixtures.test.ts` 管。
 */

const TODAY = '2026-03-04'

function task(partial: Partial<TaskRow> & Pick<TaskRow, 'id' | 'status'>): TaskRow {
  return {
    title: `待办 ${partial.id}`,
    description: null,
    location: null,
    deadline: null,
    isImportant: false,
    source: 'manual',
    externalId: null,
    userModified: false,
    missingFromSource: false,
    createdAt: '2026-02-20T02:00:00.000Z',
    updatedAt: '2026-02-20T02:00:00.000Z',
    ...partial,
  }
}

describe('segmentOf —— 五个状态到「未完成 / 已结束」的映射', () => {
  it('todo 未完成：按 DDL 分段', () => {
    // 无 DDL 的 todo 归「随时可做」
    expect(segmentOf(task({ id: '1', status: 'todo' }), TODAY)).toBe('undated')
    // 已逾期
    expect(
      segmentOf(task({ id: '2', status: 'todo', deadline: '2026-03-03T14:00:00.000Z' }), TODAY),
    ).toBe('overdue')
  })

  it('in_progress 未完成：同样按 DDL 分段', () => {
    expect(
      segmentOf(
        task({ id: '3', status: 'in_progress', deadline: '2026-03-04T10:00:00.000Z' }),
        TODAY,
      ),
    ).toBe('today')
  })

  it('done → 已结束', () => {
    expect(segmentOf(task({ id: '4', status: 'done' }), TODAY)).toBe('done')
  })

  it('cancelled → 已结束（完全取消，不打算做了）', () => {
    expect(segmentOf(task({ id: '5', status: 'cancelled' }), TODAY)).toBe('done')
  })

  it('**missed → 已结束**（该做但没做成 —— 没做成不等于不用再做）', () => {
    expect(segmentOf(task({ id: '6', status: 'missed' }), TODAY)).toBe('done')
  })

  it('missed 的状态判定**压过 DDL**：即使 DDL 还没到，也不算未完成', () => {
    // 这一条是刻意的：`missed` 是用户下的结论（这次做不成了），
    // 不是按 DDL 算出来的 —— 不能让「DDL 还没到」把它重新塞回未完成列表
    expect(
      segmentOf(task({ id: '7', status: 'missed', deadline: '2026-04-01T10:00:00.000Z' }), TODAY),
    ).toBe('done')
    expect(
      segmentOf(
        task({ id: '8', status: 'cancelled', deadline: '2026-04-01T10:00:00.000Z' }),
        TODAY,
      ),
    ).toBe('done')
    expect(
      segmentOf(task({ id: '9', status: 'done', deadline: '2026-04-01T10:00:00.000Z' }), TODAY),
    ).toBe('done')
  })

  it('五个状态**一个不漏**：未完成只有 todo / in_progress 两个', () => {
    const statuses = ['todo', 'in_progress', 'done', 'cancelled', 'missed'] as const
    const finished = statuses.filter(
      (status) => segmentOf(task({ id: 'x', status }), TODAY) === 'done',
    )
    // 少一个 → 那个状态会留在未完成列表里（静默的错误分组）
    expect(finished).toEqual(['done', 'cancelled', 'missed'])
  })
})

describe('isTaskFinished —— 分组判定的唯一一处', () => {
  it('五个状态逐个断言（漏一个不会有任何报错，只会静默留在未完成列表里）', () => {
    expect(isTaskFinished({ status: 'todo' })).toBe(false)
    expect(isTaskFinished({ status: 'in_progress' })).toBe(false)
    expect(isTaskFinished({ status: 'done' })).toBe(true)
    expect(isTaskFinished({ status: 'cancelled' })).toBe(true)
    expect(isTaskFinished({ status: 'missed' })).toBe(true)
  })

  it('只吃 status 一个字段 —— 界面层不必先凑出一个完整 TaskRow', () => {
    // 签名是 `Pick<TaskRow, 'status'>`，这里传的就是一个只有 status 的对象
    expect(isTaskFinished({ status: 'missed' })).toBe(true)
  })
})

describe('分段标签', () => {
  it('五段都有中文标签（少一个界面上就是空白标题）', () => {
    const segments: TaskSegment[] = ['overdue', 'today', 'week', 'undated', 'done']
    for (const segment of segments) {
      expect(SEGMENT_LABELS[segment].length).toBeGreaterThan(0)
    }
  })
})
