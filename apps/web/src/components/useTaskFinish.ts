import { useState } from 'react'
import type { TaskRow } from '@tm/shared/contracts'
import { useAppSnapshot, useRuntime } from '../app/runtime.js'
import { isFinished } from '../domain/tasks.js'
import type { FinishKind } from './DayItemList.js'

/** C1：本次进入页面保留划去的行；失败恢复之前的完成或取消状态。 */
export function useTaskFinish() {
  const { client } = useRuntime()
  const snapshot = useAppSnapshot()
  const [finishedNow, setFinishedNow] = useState<Record<string, FinishKind>>({})

  async function changeStatus(task: TaskRow, status: 'todo' | FinishKind): Promise<boolean> {
    if (client.getSnapshot().pendingIds.includes(task.id)) return false
    const previous = finishedNow[task.id]
    const update = (value: FinishKind | undefined) =>
      setFinishedNow((items) => {
        const next = { ...items }
        if (value === undefined) delete next[task.id]
        else next[task.id] = value
        return next
      })
    // 已在历史区的事项改结束方式时仍留在历史区；只有本页新结束的事项需要留行。
    update(status === 'todo' || (previous === undefined && isFinished(task)) ? undefined : status)
    const ok = await client.setTaskStatus(task.id, status)
    if (!ok) update(previous)
    return ok
  }

  function toggleDone(id: string) {
    const task =
      snapshot.tasks.kind === 'ready' ? snapshot.tasks.data.find((t) => t.id === id) : undefined
    if (task !== undefined) void changeStatus(task, finishedNow[id] === 'done' ? 'todo' : 'done')
  }

  return { finishedNow, changeStatus, toggleDone }
}
