import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  AgentArtifact,
  AgentSchoolSubmission,
  AgentTask,
  AgentTaskRequest,
  ItemCommand,
  ReviseAgentAutomationDraft,
} from '@tm/shared/contracts'
import { useRuntime } from '../app/runtime.js'
import { supersedeWorkRevisions } from '../domain/assistant.js'

export const submittingToSchool = (submission: AgentSchoolSubmission) =>
  ['approved', 'preparing', 'uploading', 'uploaded', 'submitting'].includes(submission.status)
export const schoolActive = (task: AgentTask) =>
  task.schoolSubmissions?.some(submittingToSchool) === true
const active = (task: AgentTask) =>
  ['running', 'verification_pending'].includes(task.status) || schoolActive(task)
const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

type DraftTurn = {
  id: string
  createdAt: string
  input: AgentTaskRequest
  files: AgentArtifact[]
  error: string | null
}
type SchoolAction = 'approve' | 'stop' | 'reconcile'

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
  const [outbox, setOutbox] = useState<DraftTurn[]>([])
  const [schoolActions, setSchoolActions] = useState<
    Record<string, { pending: SchoolAction | null; error: string | null } | undefined>
  >({})
  const [loadingOlder, setLoadingOlder] = useState(false)
  const records = useRef(tasks)
  const historyLoaded = useRef(false)
  const latestMessage = useRef<{ id: string | null } | null>(null)
  const mounted = useRef(false)
  const sending = useRef(false)
  const schoolRequests = useRef(new Set<string>())

  const merge = useCallback(
    (incoming: AgentTask[]) => {
      if (!mounted.current) return
      const map = new Map(records.current.map((task) => [task.id, task]))
      const revokedRules = new Map(
        [...records.current, ...incoming].flatMap((task) => {
          const saved = task.automation?.saved
          return saved?.rule.revokedAt ? [[saved.rule.id, saved] as const] : []
        }),
      )
      let changed = false
      for (const task of incoming) {
        const previous = map.get(task.id)
        // 旧轮询响应不能盖过较新的停止、提交或撤销响应。
        if (!previous || task.updatedAt >= previous.updatedAt) {
          if ((!previous || previous.status !== task.status) && task.committedAt) changed = true
          if (task.schoolIntake?.type === 'review' && task.schoolIntake.appliedAt && !previous?.schoolIntake?.appliedAt)
            changed = true
          if (
            task.activity.some(
              (entry) =>
                entry.label === 'sync_fudan' &&
                (entry.kind === 'tool_completed' || entry.kind === 'tool_failed') &&
                !previous?.activity.some(({ id }) => id === entry.id),
            )
          )
            changed = true
          const submissions = previous?.schoolSubmissions
          map.set(
            task.id,
            submissions?.length && task.schoolSubmissions
              ? {
                  ...task,
                  schoolSubmissions: task.schoolSubmissions.map((submission) => {
                    const saved = submissions.find(({ id }) => id === submission.id)
                    return saved && saved.updatedAt > submission.updatedAt ? saved : submission
                  }),
                }
              : task,
          )
        }
      }
      // 同一规则可以出现在多条回复中，撤销回执同步到所有已加载的入口。
      if (revokedRules.size) {
        for (const [id, task] of map) {
          const automation = task.automation
          const saved = automation?.saved
          if (!automation || !saved || saved.rule.revokedAt) continue
          const revoked = revokedRules.get(saved.rule.id)
          if (revoked) map.set(id, { ...task, automation: { ...automation, saved: revoked } })
        }
      }
      records.current = supersedeWorkRevisions([...map.values()]).sort(
        (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
      )
      setTasks(records.current)
      setOutbox((current) =>
        current.some(({ id }) => map.has(id)) ? current.filter(({ id }) => !map.has(id)) : current,
      )
      if (changed) void client.refreshAll()
    },
    [client],
  )

  const readConversation = useCallback(
    async (signal?: AbortSignal) => {
      const previous = latestMessage.current
      const options = signal ? { signal } : {}
      const first = await client.assistant.conversation({ conversationId }, options)
      signal?.throwIfAborted()
      const pages = [first.tasks]
      const visited = new Set<string>()
      let page = first
      // 后台可能一次新增超过一页。补齐到上次读到的位置，保留用户正在浏览的历史游标。
      while (previous && page.nextBefore && !page.tasks.some(({ id }) => id === previous.id)) {
        const cursor = page.nextBefore
        if (visited.has(cursor)) throw new Error('助手对话的历史分页位置重复')
        visited.add(cursor)
        page = await client.assistant.conversation({ conversationId, before: cursor }, options)
        signal?.throwIfAborted()
        pages.push(page.tasks)
      }
      if (latestMessage.current === previous) {
        latestMessage.current = { id: first.tasks.at(-1)?.id ?? null }
      }
      return { tasks: pages.reverse().flat(), nextBefore: first.nextBefore }
    },
    [client, conversationId],
  )

  const reload = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const page = await readConversation(signal)
        if (!mounted.current) return
        merge(page.tasks)
        if (!historyLoaded.current) {
          setBefore(page.nextBefore)
          historyLoaded.current = true
        }
        setFailure((current) => (current?.polling ? null : current))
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
    [readConversation, merge],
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
    const inFlight = new Map<string | null, { covered: boolean }>()
    const failures = new Map<string | null, unknown>()
    const updateFailure = () => {
      setFailure((current) => {
        if (current && !current.polling) return current
        if (failures.size === 0) return null
        return {
          message: `读取助手消息失败：${messageOf(failures.values().next().value)}`,
          taskId: null,
          polling: true,
        }
      })
    }
    const read = async (id: string | null) => {
      if (inFlight.has(id)) return
      const request = { covered: false }
      const options = { signal: controller.signal }
      inFlight.set(id, request)
      try {
        if (id === null) {
          const page = await readConversation(controller.signal)
          if (controller.signal.aborted) return
          lastConversationRead = Date.now()
          for (const task of page.tasks) {
            failures.delete(task.id)
            const pending = inFlight.get(task.id)
            if (pending) pending.covered = true
          }
          merge(page.tasks)
          if (!historyLoaded.current) {
            setBefore(page.nextBefore)
            historyLoaded.current = true
          }
        } else {
          const task = await client.assistant.get(id, options)
          if (controller.signal.aborted) return
          merge([task])
        }
        failures.delete(id)
      } catch (cause) {
        if (!controller.signal.aborted && !request.covered) failures.set(id, cause)
      } finally {
        inFlight.delete(id)
        if (!controller.signal.aborted) updateFailure()
      }
    }
    const poll = () => {
      if (!running || Date.now() - lastConversationRead >= 5_000) void read(null)
      for (const task of records.current) {
        if (
          active(task) ||
          task.automation?.saved?.runs.some((run) =>
            ['waiting', 'starting', 'running', 'stop_requested'].includes(run.status),
          )
        )
          void read(task.id)
      }
      // 跳过尚在途的同一条读取，让其他任务按正常节奏更新。
      timer = setTimeout(poll, running ? 600 : 5_000)
    }
    timer = setTimeout(poll, running ? 500 : 5_000)
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [loading, running, visible, client, merge, readConversation])

  function send(
    text: string,
    mode: 'preview' | 'execute',
    executionTarget: AgentTaskRequest['executionTarget'],
    files: AgentArtifact[],
  ): boolean {
    if (sending.current) return false
    const id = crypto.randomUUID()
    const turn = {
      id,
      createdAt: new Date().toISOString(),
      input: {
        requestId: id,
        message: text,
        mode,
        conversationId,
        executionTarget,
        attachments: files.map((file) => file.id),
      },
      files,
      error: null,
    }
    setOutbox((current) => [...current, turn])
    void transmit(turn.input)
    return true
  }

  async function transmit(input: AgentTaskRequest) {
    if (sending.current || records.current.some(({ id }) => id === input.requestId)) return
    sending.current = true
    setBusy(true)
    setOutbox((current) =>
      current.map((turn) => (turn.id === input.requestId ? { ...turn, error: null } : turn)),
    )
    try {
      merge([await client.assistant.send(input)])
    } catch (cause) {
      if (mounted.current)
        setOutbox((current) =>
          current.map((turn) =>
            turn.id === input.requestId
              ? { ...turn, error: `发送失败：${messageOf(cause)}` }
              : turn,
          ),
        )
    } finally {
      sending.current = false
      if (mounted.current) setBusy(false)
    }
  }

  async function school(task: AgentTask, submission: AgentSchoolSubmission, kind: SchoolAction) {
    const { id, updatedAt } = submission
    if (schoolRequests.current.has(id)) return
    schoolRequests.current.add(id)
    setSchoolActions((current) => ({ ...current, [id]: { pending: kind, error: null } }))
    let error: string | null = null
    try {
      const result = await client.assistant.schoolSubmission(id, kind, updatedAt)
      if (result.id !== id || result.taskId !== task.id)
        throw new Error('学校提交响应与当前记录不符')
      const current = records.current.find((record) => record.id === task.id)
      if (current?.schoolSubmissions) {
        const schoolSubmissions = current.schoolSubmissions.map((saved) => {
          if (saved.id !== id || saved.updatedAt > result.updatedAt) return saved
          return {
            ...result,
            files: result.files.map((file) => {
              const original = saved.files.find(
                (item) => item.artifactId === file.artifactId && item.sha256 === file.sha256,
              )
              // 操作回执只返回提交数据。本机原件位置由对话预加载。
              return original?.localReview ? { ...file, localReview: original.localReview } : file
            }),
          }
        })
        merge([{ ...current, schoolSubmissions }])
      }
    } catch (cause) {
      error = messageOf(cause)
    } finally {
      schoolRequests.current.delete(id)
      if (mounted.current)
        setSchoolActions((current) => ({ ...current, [id]: { pending: null, error } }))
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
    outbox,
    loading,
    error: failure?.message ?? null,
    errorTaskId: failure?.taskId ?? null,
    before,
    busy,
    loadingOlder,
    running,
    send,
    retrySend: transmit,
    action,
    school,
    schoolActions,
    confirmSchoolIntake: async (taskId: string, cardId: string) => {
      merge([await client.assistant.confirmSchoolIntake(taskId, cardId)])
    },
    confirmFeishuChange: async (taskId: string, draftId: string) => {
      merge([await client.assistant.confirmFeishuChange(taskId, draftId)])
    },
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
    dismiss: (task: AgentTask) =>
      mutate(() => client.assistant.dismiss(task.id, task.updatedAt), task.id),
    edit: (task: AgentTask, plan: ItemCommand[], message: string, requestId: string) =>
      mutate(() => client.assistant.edit(task.id, { plan, message, requestId }), task.id),
  }
}
