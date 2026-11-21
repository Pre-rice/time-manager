import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  AgentTask,
  AgentTaskRequest,
  ItemCommand,
  ReviseAgentAutomationDraft,
} from '@tm/shared/contracts'
import { useRuntime } from '../app/runtime.js'
import { supersedeWorkRevisions } from '../domain/assistant.js'

export const schoolActive = (task: AgentTask) =>
  task.schoolSubmissions?.some((submission) =>
    ['approved', 'preparing', 'uploading', 'uploaded', 'submitting'].includes(submission.status),
  ) === true
const active = (task: AgentTask) =>
  ['running', 'verification_pending'].includes(task.status) || schoolActive(task)
const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/** 组件只控制展示与请求寿命；执行寿命和历史由服务端负责。 */
export function useAssistant(conversationId: string, visible: boolean) {
  const { client } = useRuntime()
  const [tasks, setTasks] = useState<AgentTask[]>([])
  const [loading, setLoading] = useState(true)
  const [failure, setFailure] = useState<{
    message: string
    taskId: string | null
    polling?: true
  } | null>(null)
  const [before, setBefore] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const records = useRef(tasks)
  const historyLoaded = useRef(false)
  const mounted = useRef(false)
  const pending = useRef<AgentTaskRequest | null>(null)
  const sending = useRef(false)

  const merge = useCallback(
    (incoming: AgentTask[]) => {
      if (!mounted.current) return
      const map = new Map(records.current.map((task) => [task.id, task]))
      let changed = false
      for (const task of incoming) {
        const previous = map.get(task.id)
        // 旧轮询响应不能盖过较新的停止、提交或撤销响应。
        if (!previous || task.updatedAt >= previous.updatedAt) {
          if ((!previous || previous.status !== task.status) && task.committedAt) changed = true
          if (
            task.activity.some(
              (entry) =>
                entry.label === 'sync_fudan' &&
                (entry.kind === 'tool_completed' || entry.kind === 'tool_failed') &&
                !previous?.activity.some(({ id }) => id === entry.id),
            )
          )
            changed = true
          map.set(task.id, task)
        }
      }
      records.current = supersedeWorkRevisions([...map.values()]).sort(
        (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
      )
      setTasks(records.current)
      if (changed) void client.refreshAll()
    },
    [client],
  )

  const reload = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const page = await client.assistant.conversation(
          { conversationId },
          signal ? { signal } : {},
        )
        if (!mounted.current) return
        merge(page.tasks)
        if (!historyLoaded.current) {
          setBefore(page.nextBefore)
          historyLoaded.current = true
        }
        setFailure(null)
      } catch (cause) {
        if (mounted.current && !signal?.aborted) {
          setFailure((current) =>
            current && !current.polling
              ? current
              : { message: messageOf(cause), taskId: null, polling: true },
          )
        }
      } finally {
        if (mounted.current) setLoading(false)
      }
    },
    [client, merge, conversationId],
  )

  useEffect(() => {
    mounted.current = true
    const controller = new AbortController()
    void reload(controller.signal)
    return () => {
      mounted.current = false
      controller.abort()
    }
  }, [reload])

  useEffect(() => {
    if (!visible || !historyLoaded.current) return
    const controller = new AbortController()
    void reload(controller.signal)
    return () => controller.abort()
  }, [visible, reload])

  const running = tasks.some(active)
  useEffect(() => {
    if (loading || !visible) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let lastConversationRead = Date.now()
    const poll = async () => {
      try {
        const readConversation = !running || Date.now() - lastConversationRead >= 5_000
        const [next, page] = await Promise.all([
          Promise.all(
            records.current
              .filter(
                (task) =>
                  active(task) ||
                  task.automation?.saved?.runs.some((run) =>
                    ['waiting', 'starting', 'running', 'stop_requested'].includes(run.status),
                  ),
              )
              .map((task) => client.assistant.get(task.id, { signal: controller.signal })),
          ),
          readConversation
            ? client.assistant.conversation({ conversationId }, { signal: controller.signal })
            : null,
        ])
        if (controller.signal.aborted) return
        // 合并后台新消息，保留已载入的历史及其分页位置。
        merge([...next, ...(page?.tasks ?? [])])
        if (page) {
          lastConversationRead = Date.now()
          if (!historyLoaded.current) {
            setBefore(page.nextBefore)
            historyLoaded.current = true
          }
        }
        // 轮询恢复只清自己的读取错误，不能抹掉用户的发送或修改失败。
        setFailure((current) => (current?.polling ? null : current))
      } catch (cause) {
        if (controller.signal.aborted) return
        setFailure((current) =>
          current && !current.polling
            ? current
            : { message: `读取助手消息失败：${messageOf(cause)}`, taskId: null, polling: true },
        )
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), running ? 600 : 5_000)
    }
    timer = setTimeout(() => void poll(), running ? 500 : 5_000)
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [loading, running, visible, client, merge, conversationId])

  async function send(
    text: string,
    mode: 'preview' | 'execute',
    environment: Pick<AgentTaskRequest, 'executionTarget' | 'attachments'> = {},
  ): Promise<boolean> {
    if (sending.current) return false
    sending.current = true
    setBusy(true)
    setFailure(null)
    const previous = pending.current
    const input =
      previous?.message === text &&
      previous.mode === mode &&
      JSON.stringify(previous.executionTarget) === JSON.stringify(environment.executionTarget) &&
      JSON.stringify(previous.attachments) === JSON.stringify(environment.attachments)
        ? previous
        : { requestId: crypto.randomUUID(), message: text, mode, conversationId, ...environment }
    pending.current = input
    try {
      const task = await client.assistant.send(input)
      merge([task])
      pending.current = null
      return true
    } catch (cause) {
      if (mounted.current)
        setFailure({
          message: `发送失败；重试相同内容不会重复执行：${messageOf(cause)}`,
          taskId: null,
        })
      return false
    } finally {
      sending.current = false
      if (mounted.current) setBusy(false)
    }
  }

  async function action(id: string, kind: 'stop' | 'undo' | 'get') {
    return mutate(() => client.assistant[kind](id), kind === 'stop' ? null : id)
  }

  async function mutate(
    operation: () => Promise<AgentTask>,
    taskId: string | null,
  ): Promise<boolean> {
    if (sending.current) return false
    sending.current = true
    setBusy(true)
    try {
      merge([await operation()])
      setFailure(null)
      return true
    } catch (cause) {
      if (mounted.current) {
        setFailure({ message: messageOf(cause), taskId })
      }
      return false
    } finally {
      sending.current = false
      if (mounted.current) setBusy(false)
    }
  }

  async function older() {
    if (!before || loadingOlder) return
    setLoadingOlder(true)
    try {
      const page = await client.assistant.conversation({ before, conversationId })
      if (!mounted.current) return
      merge(page.tasks)
      setBefore(page.nextBefore)
      setFailure(null)
    } catch (cause) {
      if (mounted.current) {
        setFailure({ message: messageOf(cause), taskId: null })
      }
    } finally {
      if (mounted.current) setLoadingOlder(false)
    }
  }
  return {
    tasks,
    loading,
    error: failure?.message ?? null,
    errorTaskId: failure?.taskId ?? null,
    before,
    busy,
    loadingOlder,
    running,
    send,
    action,
    school: (
      task: AgentTask,
      submission: NonNullable<AgentTask['schoolSubmissions']>[number],
      kind: 'approve' | 'stop' | 'reconcile',
    ) =>
      mutate(
        () => client.assistant.schoolSubmission(task.id, submission.id, kind, submission.updatedAt),
        task.id,
      ),
    older,
    reload,
    permission: (task: AgentTask, permissionId: string, allow: boolean) =>
      mutate(() => client.assistant.permission(task.id, permissionId, allow), task.id),
    reviseAutomation: (task: AgentTask, input: ReviseAgentAutomationDraft) =>
      mutate(() => client.assistant.reviseAutomation(task.id, input), task.id),
    openAutomation: (task: AgentTask) =>
      mutate(() => client.assistant.openAutomation(task.id, task.automation!.draft.id), task.id),
    revokeAutomation: (task: AgentTask) =>
      mutate(
        () => client.assistant.revokeAutomation(task.id, task.automation!.saved!.rule.id),
        task.id,
      ),
    revise: (task: AgentTask, plan: ItemCommand[]) =>
      mutate(
        () => client.assistant.revise(task.id, { plan, clientUpdatedAt: task.updatedAt }),
        task.id,
      ),
    apply: (task: AgentTask) =>
      mutate(() => client.assistant.apply(task.id, task.updatedAt), task.id),
    edit: (task: AgentTask, plan: ItemCommand[], message: string, requestId: string) =>
      mutate(() => client.assistant.edit(task.id, { plan, message, requestId }), task.id),
  }
}
