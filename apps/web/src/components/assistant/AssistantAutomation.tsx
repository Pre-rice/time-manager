import { useEffect, useRef, useState } from 'react'
import { ZodError } from 'zod'
import {
  reviseAgentAutomationDraftSchema,
  type AgentTask,
  type AgentDevice,
  type ReviseAgentAutomationDraft,
  type AgentSchoolInventory,
  type AgentAssignmentSource,
} from '@tm/shared/contracts'
import { useRuntime } from '../../app/runtime.js'
import { Field, FormError } from '../Dialog.js'
import styles from '../../pages/AssistantPage.module.css'

const STATUS = {
  waiting: '等待开始',
  starting: '正在核验',
  running: '正在执行',
  finished: '本轮已结束',
  interrupted: '执行中断',
  expired: '已过期',
  revoked: '已撤销',
  stop_requested: '正在停止',
  source_changed: '来源有变化，等待继续',
  not_needed: '无需执行',
}

export function AssistantAutomation({
  task,
  devices,
  busy,
  onRevise,
  onOpen,
  onRevoke,
  error,
}: {
  task: AgentTask
  devices: AgentDevice[]
  busy: boolean
  onRevise: (task: AgentTask, input: ReviseAgentAutomationDraft) => Promise<boolean>
  onOpen: (task: AgentTask) => Promise<boolean>
  onRevoke: (task: AgentTask) => Promise<boolean>
  error: string | null
}) {
  const { clock, client } = useRuntime()
  const [editing, setEditing] = useState(false)
  const state = task.automation
  const course = state?.draft.definition.courseSource
  const [inventory, setInventory] = useState<AgentSchoolInventory | null>(null)
  const [inventoryError, setInventoryError] = useState<string | null>(null)
  const [loadingInventory, setLoadingInventory] = useState(false)
  const [retry, setRetry] = useState(0)
  const inventoryRequest = useRef<AbortController | null>(null)
  useEffect(() => {
    if (!course) return
    const controller = new AbortController()
    inventoryRequest.current = controller
    setInventory(null)
    setInventoryError(null)
    setLoadingInventory(true)
    void client.assistant
      .schoolInventory(course.termId, course.inventoryId, 0, { signal: controller.signal })
      .then((page) => {
        if (!controller.signal.aborted) setInventory(page)
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setInventoryError(cause instanceof Error ? cause.message : String(cause))
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingInventory(false)
      })
    return () => {
      controller.abort()
      inventoryRequest.current?.abort()
    }
  }, [client, course?.termId, course?.inventoryId, retry])
  async function more() {
    if (!course || !inventory || inventory.nextOffset === null || loadingInventory) return
    const controller = new AbortController()
    inventoryRequest.current = controller
    setLoadingInventory(true)
    try {
      const page = await client.assistant.schoolInventory(
        course.termId,
        course.inventoryId,
        inventory.nextOffset,
        { signal: controller.signal },
      )
      if (controller.signal.aborted) return
      setInventory((current) =>
        current?.id === page.id
          ? { ...page, assignments: [...current.assignments, ...page.assignments] }
          : current,
      )
      setInventoryError(null)
    } catch (cause) {
      if (!controller.signal.aborted)
        setInventoryError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (!controller.signal.aborted) setLoadingInventory(false)
    }
  }
  if (!state) return null
  const { draft, saved } = state
  const definition = draft.definition
  const device = devices.find((item) => item.id === draft.target.deviceId)
  const run = saved?.runs[0]
  const semester = client.getSnapshot().semester
  const editable = !task.superseded && ['needs_input', 'preview', 'verified'].includes(task.status)
  const time = (value: string) =>
    `${clock.businessDate(new Date(value))} ${clock.formatTime(new Date(value))}`
  return (
    <section className={styles.automation} aria-label="自动规则">
      <div className={styles.automationHeading}>
        <h3>{course ? '课程自动处理' : '自动处理'}</h3>
        <span role="status">
          {saved
            ? saved.rule.revokedAt
              ? '已撤销'
              : saved.budgetUsage
                ? `已开启 · 本周期 ${saved.budgetUsage.used} / ${course?.budget.maxStarts} 份`
                : run
                  ? STATUS[run.status]
                  : '已开启'
            : '待开启'}
        </span>
      </div>
      {editing ? (
        <AutomationEditor
          key={draft.id}
          task={task}
          busy={busy}
          onRevise={onRevise}
          onClose={() => setEditing(false)}
          inventory={inventory}
          inventoryReady={
            !course || (!!inventory && inventory.nextOffset === null && !inventoryError)
          }
        />
      ) : (
        <>
          <dl className={styles.automationFacts}>
            {course && (
              <>
                <dt>学期</dt>
                <dd>
                  {semester.kind === 'ready' && semester.data?.externalId === course.termId
                    ? semester.data?.name
                    : `学期 ${course.termId}`}
                </dd>
                <dt>课程</dt>
                <dd>
                  {inventory
                    ? course.courseIds
                        .map(
                          (id) =>
                            inventory.courses.find((item) => item.id === id)?.name ?? `课程 ${id}`,
                        )
                        .join('、')
                    : inventoryError
                      ? '课程读取失败'
                      : '正在读取课程…'}
                </dd>
                <dt>新作业</dt>
                <dd>以后每次成功同步发现的新作业</dd>
                <dt>存量</dt>
                <dd>本次选中 {course.includeExisting.length} 份</dd>
              </>
            )}
            <dt>开始</dt>
            <dd>{time(definition.startAt)} 后，设备在线时</dd>
            <dt>最晚开始</dt>
            <dd>{definition.startBefore ? time(definition.startBefore) : '不设最晚时间'}</dd>
            <dt>设备</dt>
            <dd>{device?.name ?? draft.target.deviceId}</dd>
            <dt>目录</dt>
            <dd>{draft.target.workspace.path}</dd>
            <dt>处理</dt>
            <dd>{definition.instruction}</dd>
            <dt>输出</dt>
            <dd>{definition.outputPath ?? '见处理要求'}</dd>
            <dt>权限</dt>
            <dd>
              {
                {
                  'read-only': '只读',
                  'workspace-write': '工作区内读写',
                  'full-access': '完整访问',
                }[draft.target.policy.fileAccess]
              }{' '}
              · {draft.target.policy.approval === 'ask' ? '命令逐次确认' : '无需逐次确认'}
            </dd>
            <dt>处理额度</dt>
            <dd>最多 {definition.modelSteps} 轮模型调用</dd>
            {course && (
              <>
                <dt>学校提交</dt>
                <dd>
                  {course.submission === 'automatic'
                    ? '在本规则范围内自动上传并提交，不再逐份确认；不自动重交'
                    : '每份成果完成后，等我确认再提交'}
                </dd>
                <dt>周期额度</dt>
                <dd>
                  {time(course.budget.startsAt)} 起，每 {course.budget.periodHours} 小时最多启动{' '}
                  {course.budget.maxStarts} 份
                </dd>
              </>
            )}
          </dl>
          {course && inventory && (
            <CourseInventory
              inventory={inventory}
              courseIds={course.courseIds}
              selected={course.includeExisting}
            />
          )}
          {saved?.runs.map((item) => (
            <p key={item.id} className={styles.automationReason}>
              {item.source
                ? (inventory?.assignments.find(
                    (entry) =>
                      entry.courseId === item.source!.courseId &&
                      entry.assignmentId === item.source!.assignmentId,
                  )?.title ?? '作业') + ' · '
                : ''}
              {STATUS[item.status]}
              {item.reason ? ` · ${item.reason}` : ''}
            </p>
          ))}
          <div className={styles.permissionActions}>
            {editable && (
              <button
                type="button"
                className="btn-plain"
                disabled={busy}
                onClick={() => setEditing(true)}
              >
                编辑
              </button>
            )}
            {saved ? (
              !saved.rule.revokedAt && (
                <button
                  type="button"
                  className="btn-plain"
                  disabled={busy}
                  onClick={() => void onRevoke(task)}
                >
                  撤销规则
                </button>
              )
            ) : (
              <button
                type="button"
                className="btn-primary"
                disabled={
                  busy ||
                  !editable ||
                  (!!course && (!inventory || inventory.nextOffset !== null || !!inventoryError))
                }
                onClick={() => void onOpen(task)}
              >
                {course ? '开启规则' : '开启'}
              </button>
            )}
          </div>
        </>
      )}
      {course && (
        <>
          {loadingInventory && <p role="status">正在读取存量作业…</p>}
          {inventory?.nextOffset !== null && inventory && (
            <button
              className="btn-plain"
              type="button"
              disabled={loadingInventory}
              onClick={() => void more()}
            >
              载入更多存量作业
            </button>
          )}
          <FormError message={inventoryError} />
          {inventoryError && (
            <button
              className="btn-plain"
              type="button"
              onClick={() => (inventory ? void more() : setRetry((value) => value + 1))}
            >
              重新读取存量
            </button>
          )}
        </>
      )}
      <FormError message={error} />
    </section>
  )
}

function AutomationEditor({
  task,
  busy,
  onRevise,
  onClose,
  inventory,
  inventoryReady,
}: {
  task: AgentTask
  busy: boolean
  onRevise: (task: AgentTask, input: ReviseAgentAutomationDraft) => Promise<boolean>
  onClose: () => void
  inventory: AgentSchoolInventory | null
  inventoryReady: boolean
}) {
  const { clock } = useRuntime()
  const original = task.automation!.draft.definition
  const localTime = (value: string) =>
    `${clock.businessDate(new Date(value))}T${clock.formatTime(new Date(value))}`
  const [instruction, setInstruction] = useState(original.instruction)
  const [outputPath, setOutputPath] = useState(original.outputPath ?? '')
  const [start, setStart] = useState(localTime(original.startAt))
  const [end, setEnd] = useState(original.startBefore ? localTime(original.startBefore) : '')
  const [steps, setSteps] = useState(String(original.modelSteps))
  const [submission, setSubmission] = useState(original.courseSource?.submission ?? 'confirm')
  const [periodStart, setPeriodStart] = useState(
    original.courseSource ? localTime(original.courseSource.budget.startsAt) : '',
  )
  const [periodHours, setPeriodHours] = useState(
    String(original.courseSource?.budget.periodHours ?? ''),
  )
  const [maxStarts, setMaxStarts] = useState(String(original.courseSource?.budget.maxStarts ?? ''))
  const [existing, setExisting] = useState(original.courseSource?.includeExisting ?? [])
  const [error, setError] = useState<string | null>(null)
  const request = useRef<{ signature: string; input: ReviseAgentAutomationDraft } | null>(null)
  const utc = (value: string, previous: string | null) => {
    if (previous && localTime(previous) === value) return previous
    const [date, time] = value.split('T')
    if (!date || !time) throw new Error('请选择完整的开始时间')
    const [hour, minute] = time.split(':').map(Number)
    return clock.fromBusinessDateTime(date, hour! * 60 + minute!).toISOString()
  }
  async function save() {
    try {
      setError(null)
      if (!outputPath.trim()) throw new Error('请填写输出位置')
      const definition = reviseAgentAutomationDraftSchema.shape.definition.parse({
        ...original,
        instruction,
        outputPath,
        startAt: utc(start, original.startAt),
        startBefore: end ? utc(end, original.startBefore) : null,
        modelSteps: Number(steps),
        ...(original.courseSource
          ? {
              courseSource: {
                ...original.courseSource,
                submission,
                includeExisting: existing,
                budget: {
                  startsAt: utc(periodStart, original.courseSource.budget.startsAt),
                  periodHours: Number(periodHours),
                  maxStarts: Number(maxStarts),
                },
              },
            }
          : {}),
      })
      const signature = JSON.stringify(definition)
      if (request.current?.signature !== signature)
        request.current = {
          signature,
          input: { id: crypto.randomUUID(), clientUpdatedAt: task.updatedAt, definition },
        }
      if (await onRevise(task, request.current.input)) onClose()
    } catch (cause) {
      setError(
        cause instanceof ZodError
          ? cause.issues.map((issue) => issue.message).join('；')
          : cause instanceof Error
            ? cause.message
            : String(cause),
      )
    }
  }
  return (
    <form
      className={styles.automationEditor}
      onSubmit={(event) => {
        event.preventDefault()
        if (!busy) void save()
      }}
    >
      <Field label="开始">
        <input
          id={`auto-start-${task.id}`}
          className="field"
          type="datetime-local"
          required
          value={start}
          disabled={busy}
          onChange={(event) => setStart(event.target.value)}
        />
      </Field>
      <Field label="最晚开始">
        <input
          id={`auto-end-${task.id}`}
          className="field"
          type="datetime-local"
          value={end}
          disabled={busy}
          onChange={(event) => setEnd(event.target.value)}
        />
      </Field>
      <Field label="处理">
        <textarea
          id={`auto-instruction-${task.id}`}
          className="field"
          required
          rows={3}
          maxLength={8000}
          value={instruction}
          disabled={busy}
          onChange={(event) => setInstruction(event.target.value)}
        />
      </Field>
      <Field label="输出">
        <input
          id={`auto-output-${task.id}`}
          className="field"
          required
          maxLength={4000}
          value={outputPath}
          disabled={busy}
          onChange={(event) => setOutputPath(event.target.value)}
        />
      </Field>
      <Field label="处理额度">
        <input
          id={`auto-steps-${task.id}`}
          className="field"
          type="number"
          min={1}
          max={Number.MAX_SAFE_INTEGER}
          step={1}
          required
          value={steps}
          disabled={busy}
          onChange={(event) => setSteps(event.target.value)}
        />
      </Field>
      {original.courseSource && (
        <>
          <div className={styles.schoolFields}>
            <Field label="每周期最多启动">
              <input
                className="field"
                type="number"
                min={1}
                step={1}
                required
                value={maxStarts}
                disabled={busy}
                onChange={(event) => setMaxStarts(event.target.value)}
              />
            </Field>
            <Field label="周期长度（小时）">
              <input
                className="field"
                type="number"
                min={1}
                step={1}
                required
                value={periodHours}
                disabled={busy}
                onChange={(event) => setPeriodHours(event.target.value)}
              />
            </Field>
            <Field label="周期开始">
              <input
                className="field"
                type="datetime-local"
                required
                value={periodStart}
                disabled={busy}
                onChange={(event) => setPeriodStart(event.target.value)}
              />
            </Field>
            <Field label="学校提交">
              <select
                className="field"
                aria-label="学校提交"
                value={submission}
                disabled={busy}
                onChange={(event) => setSubmission(event.target.value as 'confirm' | 'automatic')}
              >
                <option value="confirm">等我确认后提交</option>
                <option value="automatic">自动上传并提交，不再逐份确认</option>
              </select>
            </Field>
          </div>
          {inventory && (
            <CourseInventory
              inventory={inventory}
              courseIds={original.courseSource.courseIds}
              selected={existing}
              disabled={busy || !inventoryReady}
              onChange={setExisting}
            />
          )}
        </>
      )}
      <FormError message={error} />
      <div className={styles.permissionActions}>
        <button type="button" className="btn-plain" disabled={busy} onClick={onClose}>
          取消
        </button>
        <button type="submit" className="btn-primary" disabled={busy || !inventoryReady}>
          保存草稿
        </button>
      </div>
    </form>
  )
}

function CourseInventory({
  inventory,
  courseIds,
  selected,
  disabled = true,
  onChange,
}: {
  inventory: AgentSchoolInventory
  courseIds: string[]
  selected: AgentAssignmentSource[]
  disabled?: boolean
  onChange?: (value: AgentAssignmentSource[]) => void
}) {
  const assignments = inventory.assignments.filter(
    (item) => courseIds.includes(item.courseId) && !item.completed,
  )
  return (
    <div className={styles.schoolInventory}>
      <h4>现有未提交作业</h4>
      {!assignments.length && inventory.nextOffset === null && <p>无未提交的存量作业</p>}
      {assignments.map((item) => {
        const checked = selected.some(
          (value) => value.courseId === item.courseId && value.assignmentId === item.assignmentId,
        )
        return (
          <label key={`${item.courseId}:${item.assignmentId}`}>
            <input
              type="checkbox"
              checked={checked}
              disabled={disabled}
              onChange={() =>
                onChange?.(
                  checked
                    ? selected.filter(
                        (value) =>
                          value.courseId !== item.courseId ||
                          value.assignmentId !== item.assignmentId,
                      )
                    : [
                        ...selected,
                        {
                          kind: 'elearning_assignment',
                          courseId: item.courseId,
                          assignmentId: item.assignmentId,
                        },
                      ],
                )
              }
            />
            <span>{item.title}</span>
          </label>
        )
      })}
    </div>
  )
}
