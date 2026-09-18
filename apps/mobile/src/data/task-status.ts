import type { TaskRow } from '@tm/shared/contracts'
import { businessDateOf } from './time.js'

/**
 * 待办的**状态判定与分段规则** —— 纯函数，不依赖 React / React Native。
 *
 * ## 为什么单独一个文件
 *
 * 这两件事原本写在 `components/task-row` 与 `data/hooks` 两处，各写一遍：
 * 实测就是「`missed` 只改了一处、另一处漏掉」，而**漏掉不会有任何报错** ——
 * 那条待办只是继续留在未完成列表里，界面看起来完全正常。
 *
 * 而分段规则本身与「怎么画一行」无关（那是组件的活），
 * 所以它不该长在组件文件里：组件文件 import 了 React Native，
 * 于是纯逻辑连**单测都跑不了**（Node 环境解析不了 RN 的 Flow 源码，
 * 实测报 `Flow is not supported`）。挪到这里之后单测可用。
 *
 * 依赖方向仍是 `screens → data`，没有反过来。分段标签是**界面用语**，
 * 但它与分段规则必须同时改（加一段却忘了标签 = 界面上一个空白标题），
 * 所以放在一起。
 */

/**
 * 这条待办是不是**已经结束**（不需要再做了）。
 *
 * ## 五个状态在界面上只有两组
 *
 * | 状态 | 界面分组 | 计入完成率分母？ |
 * |---|---|---|
 * | `todo` / `in_progress` | 未完成 | 是 |
 * | `done` | 已结束 | 是 |
 * | **`missed`** | **已结束** | **是**（该做但没做成 —— 没做成不等于不用做） |
 * | `cancelled` | 已结束 | 否（完全取消，不打算做了） |
 *
 * 分组与统计口径是**两件事**：`missed` 与 `cancelled` 只在统计上不同，
 * 在「还要不要出现在未完成列表里」上**完全相同**。所以分组只有两档，判定只写一处。
 */
export function isTaskFinished(task: Pick<TaskRow, 'status'>): boolean {
  return task.status === 'done' || task.status === 'cancelled' || task.status === 'missed'
}

/** 供页面判断「这条属于哪一段」—— 分段规则集中在这里，不在页面里散着写 */
export type TaskSegment = 'overdue' | 'today' | 'week' | 'undated' | 'done'

export const SEGMENT_LABELS: Record<TaskSegment, string> = {
  overdue: '已逾期',
  today: '今天到期',
  week: '7 天内',
  undated: '随时可做',
  done: '已完成',
}

export function segmentOf(task: TaskRow, today: string): TaskSegment {
  // 已结束的（含 `missed`）先归「已结束」，且**压过 DDL** ——
  // 「这次做不成了」是用户的结论，不是按 DDL 算出来的，
  // 不能让「DDL 还没到」把它重新塞回未完成列表。
  if (isTaskFinished(task)) return 'done'
  if (task.deadline === null) return 'undated'

  const date = businessDateOf(new Date(task.deadline))
  if (date < today) return 'overdue'
  if (date === today) return 'today'

  const diffDays = Math.round(
    (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000,
  )
  return diffDays <= 7 ? 'week' : 'undated'
}
