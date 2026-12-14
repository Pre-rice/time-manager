import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type {
  AgentArtifact,
  AgentDevice,
  AgentTaskRequest,
  AgentToolPolicy,
} from '@tm/shared/contracts'
import { useRuntime } from '../../app/runtime.js'
import styles from '../../pages/AssistantPage.module.css'

type DraftFile = {
  id: string
  file: File
  artifact?: AgentArtifact
  error?: string
  uploading: boolean
}
const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))
export const fileSize = (size: number) =>
  size < 1024
    ? `${size} B`
    : size < 1_048_576
      ? `${(size / 1024).toFixed(1)} KB`
      : `${(size / 1_048_576).toFixed(1)} MB`
export const deviceStatus = (device: AgentDevice) =>
  device.revokedAt
    ? '已撤销'
    : device.lastSeenAt && Date.now() - Date.parse(device.lastSeenAt) < 30_000
      ? '在线'
      : '离线'
const policyLabel = {
  'read-only': '只读',
  'workspace-write': '工作区内可写',
  'full-access': '完整访问',
}
const approvalLabel = { ask: '逐条确认', never: '命令免确认' }

const samePolicy = (left: AgentToolPolicy | undefined, right: AgentToolPolicy) =>
  left?.fileAccess === right.fileAccess && left.approval === right.approval

type Selection = NonNullable<AgentTaskRequest['executionTarget']>

export function useAssistantEnvironment(accountId: string) {
  const { client, sourceKind } = useRuntime()
  const selectionKey = `assistant-environment:${sourceKind}:${accountId}`
  const [devices, setDevices] = useState<AgentDevice[]>([])
  const [policies, setPolicies] = useState<Record<string, AgentToolPolicy>>({})
  const [savingPolicy, setSavingPolicy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)
  const [storageError, setStorageError] = useState<string | null>(null)
  const [canChooseLocalWorkspace, setCanChooseLocalWorkspace] = useState(false)
  const [choosingLocal, setChoosingLocal] = useState(false)
  const [selection, setSelection] = useState<Selection | null>(null)
  const [selectionReady, setSelectionReady] = useState(false)
  const [devicesRead, setDevicesRead] = useState(false)
  const pickerRequest = useRef<AbortController | null>(null)
  const policyRequest = useRef<AbortController | null>(null)
  const selectionVersion = useRef(0)
  const { deviceId = '', workspaceId = '' } = selection ?? {}
  const device = devices.find((item) => item.id === deviceId)
  const workspace = device?.capabilities.workspaces.find((item) => item.id === workspaceId)
  const savedPolicy = policies[deviceId]
  const policyPending = !!savedPolicy && !samePolicy(device?.capabilities.tools, savedPolicy)
  const unavailable =
    devicesRead &&
    !!deviceId &&
    !(device && !device.revokedAt && device.capabilities.tools && workspace)
  const select = useCallback(
    (target: Selection | null) => {
      selectionVersion.current += 1
      setSelection(target)
      try {
        // 和主题一样是很小的浏览器偏好，刷新前同步写入。
        window.localStorage.setItem(selectionKey, JSON.stringify(target))
        setStorageError(null)
      } catch (cause) {
        setStorageError(`无法记住执行环境：${messageOf(cause)}`)
      }
    },
    [selectionKey],
  )

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let restoreExistingBinding = false
    const read = async () => {
      const version = selectionVersion.current
      try {
        const next = await client.assistant.devices({ signal: controller.signal })
        if (!controller.signal.aborted) {
          if (version === selectionVersion.current) {
            setDevices(next.devices)
            setPolicies(next.localWorkspacePolicies ?? {})
            if (restoreExistingBinding) {
              // 本机优先恢复原有绑定；正式站只在绑定唯一时自动选中。
              const eligible = next.devices.filter(
                (item) => !item.revokedAt && item.capabilities.tools,
              )
              const local = eligible.filter((item) => next.localWorkspacePolicies?.[item.id])
              const [device] = local.length ? local : eligible
              const [workspace] = device?.capabilities.workspaces ?? []
              if (local.length === 1 && device && workspace) {
                select({ deviceId: device.id, workspaceId: workspace.id })
              } else if (
                !local.length &&
                eligible.length === 1 &&
                device?.capabilities.workspaces.length === 1 &&
                workspace
              ) {
                select({ deviceId: device.id, workspaceId: workspace.id })
              }
            }
          }
          restoreExistingBinding = false
          setDevicesRead(true)
          setCanChooseLocalWorkspace(next.canChooseLocalWorkspace === true)
          setError(null)
        }
      } catch (cause) {
        if (!controller.signal.aborted) setError(messageOf(cause))
      }
      if (!controller.signal.aborted) {
        setSelectionReady(true)
        timer = setTimeout(() => void read(), 5_000)
      }
    }
    try {
      const stored = window.localStorage.getItem(selectionKey)
      restoreExistingBinding = stored === null
      if (stored !== null) {
        const saved: Selection | null = JSON.parse(stored)
        if (
          saved !== null &&
          (typeof saved?.deviceId !== 'string' || typeof saved.workspaceId !== 'string')
        )
          throw new Error('设备或工作目录记录格式不正确')
        setSelection(saved)
      }
    } catch (cause) {
      setStorageError(`无法读取上次使用的执行环境：${messageOf(cause)}`)
    }
    void read()
    return () => {
      controller.abort()
      pickerRequest.current?.abort()
      pickerRequest.current = null
      policyRequest.current?.abort()
      policyRequest.current = null
      clearTimeout(timer)
    }
  }, [client, select, selectionKey])

  async function chooseLocalWorkspace() {
    if (pickerRequest.current) return
    const controller = new AbortController()
    pickerRequest.current = controller
    setLocalError(null)
    setChoosingLocal(true)
    try {
      const selected = await client.assistant.selectLocalWorkspace({ signal: controller.signal })
      if (!selected || controller.signal.aborted) return
      setDevices((current) => [
        selected.device,
        ...current.filter((item) => item.id !== selected.device.id),
      ])
      setDevicesRead(true)
      select({ deviceId: selected.device.id, workspaceId: selected.workspaceId })
      setPolicies((current) => ({ ...current, [selected.device.id]: selected.policy }))
    } catch (cause) {
      if (!controller.signal.aborted) setLocalError(messageOf(cause))
    } finally {
      if (pickerRequest.current === controller) {
        pickerRequest.current = null
        setChoosingLocal(false)
      }
    }
  }

  async function savePolicy(policy: AgentToolPolicy) {
    if (!savedPolicy || samePolicy(savedPolicy, policy) || policyRequest.current) return
    const controller = new AbortController()
    policyRequest.current = controller
    setSavingPolicy(true)
    setLocalError(null)
    try {
      const saved = await client.assistant.setLocalWorkspacePolicy(
        { deviceId, policy },
        { signal: controller.signal },
      )
      if (controller.signal.aborted) return
      selectionVersion.current += 1
      setPolicies((current) => ({ ...current, [saved.deviceId]: saved.policy }))
    } catch (cause) {
      if (!controller.signal.aborted) setLocalError(`更改权限失败：${messageOf(cause)}`)
    } finally {
      if (policyRequest.current === controller) {
        policyRequest.current = null
        setSavingPolicy(false)
      }
    }
  }

  return {
    devices,
    device,
    workspace,
    deviceId,
    workspaceId,
    error: localError ?? storageError ?? error,
    canChooseLocalWorkspace,
    choosingLocal,
    chooseLocalWorkspace,
    selectionReady,
    unavailable,
    valid: selectionReady && (!deviceId || (devicesRead && !unavailable)),
    savedPolicy,
    policyPending,
    savingPolicy,
    savePolicy,
    target: selection,
    chooseDevice: (id: string) => {
      setLocalError(null)
      const next = devices.find((item) => item.id === id)
      if (id && id === deviceId) return
      select(
        next
          ? {
              deviceId: next.id,
              workspaceId:
                next.capabilities.workspaces.length === 1
                  ? next.capabilities.workspaces[0]!.id
                  : '',
            }
          : null,
      )
    },
    chooseWorkspace: (id: string) => {
      setLocalError(null)
      select({ deviceId, workspaceId: id })
    },
  }
}

/** 附件属于当前会话草稿，执行环境由整个助手页共享。 */
export function useAssistantAttachments() {
  const { client } = useRuntime()
  const [files, setFiles] = useState<DraftFile[]>([])
  const uploads = useRef(new Map<string, AbortController>())
  const alive = useRef(false)
  useEffect(() => {
    alive.current = true
    const pending = uploads.current
    return () => {
      alive.current = false
      for (const controller of pending.values()) controller.abort()
    }
  }, [])

  async function upload(item: DraftFile) {
    if (uploads.current.has(item.id)) return
    const controller = new AbortController()
    uploads.current.set(item.id, controller)
    setFiles((current) =>
      current.map((file) =>
        file.id === item.id ? { id: file.id, file: file.file, uploading: true } : file,
      ),
    )
    try {
      const artifact = await client.assistant.upload(
        {
          id: item.id,
          name: item.file.name,
          size: item.file.size,
          contentType: item.file.type || 'application/octet-stream',
        },
        item.file,
        { signal: controller.signal },
      )
      if (artifact.state !== 'saved') throw new Error(artifact.error ?? '原件尚未保存')
      if (alive.current && !controller.signal.aborted)
        setFiles((current) =>
          current.map((file) =>
            file.id === item.id ? { ...file, uploading: false, artifact } : file,
          ),
        )
    } catch (cause) {
      if (alive.current && !controller.signal.aborted)
        setFiles((current) =>
          current.map((file) =>
            file.id === item.id ? { ...file, uploading: false, error: messageOf(cause) } : file,
          ),
        )
    } finally {
      uploads.current.delete(item.id)
    }
  }

  function add(selected: FileList | null) {
    if (!selected) return
    const added = Array.from(selected, (file) => ({
      id: crypto.randomUUID(),
      file,
      uploading: true,
    }))
    setFiles((current) => [...current, ...added])
    for (const file of added) void upload(file)
  }

  function remove(id: string) {
    uploads.current.get(id)?.abort()
    setFiles((current) => current.filter((file) => file.id !== id))
  }

  return {
    files,
    ready: files.every((file) => file.artifact?.state === 'saved'),
    add,
    remove,
    retry: upload,
    sent: (ids: string[]) =>
      setFiles((current) => current.filter((file) => !ids.includes(file.id))),
  }
}

export function FileIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5">
      <path d="M6 3h8l4 4v14H6z" />
      <path d="M14 3v5h4M9 12h6M9 16h6" />
    </svg>
  )
}

export function AssistantChevron({
  direction,
  className,
}: {
  direction: 'up' | 'down'
  className?: string | undefined
}) {
  return (
    <svg
      className={className}
      viewBox="0 0 12 12"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={direction === 'up' ? 'm3 7.5 3-3 3 3' : 'm3 4.5 3 3 3-3'} />
    </svg>
  )
}

export function DraftAttachments({
  environment,
}: {
  environment: ReturnType<typeof useAssistantAttachments>
}) {
  return (
    <div className={styles.draftFiles}>
      {environment.files.map((item) => (
        <div key={item.id} className={styles.draftFile}>
          <FileIcon />
          <div className={styles.fileInfo}>
            <span>{item.file.name}</span>
            <span className={styles.fileMeta}>
              {item.uploading ? '正在上传…' : item.error ? '上传失败' : fileSize(item.file.size)}
            </span>
            {item.error && (
              <span role="alert" className={styles.uploadError}>
                {item.error}
              </span>
            )}
          </div>
          {item.error && (
            <button
              type="button"
              className="btn-plain"
              onClick={() => void environment.retry(item)}
            >
              重试
            </button>
          )}
          <button
            type="button"
            className={styles.iconButton}
            aria-label={`移除${item.file.name}`}
            onClick={() => environment.remove(item.id)}
          >
            ×
          </button>
        </div>
      ))}
    </div>
  )
}

const toolbarIcons = {
  device: 'M3 4h18v13H3zM12 17v3m-4 0h8',
  folder: 'M3 6h6l2 2h10v12H3z',
  files: 'M12 3 4 6v5c0 4 3 8 8 10 5-2 8-6 8-10V6zM9 12l2 2 4-4',
  commands: 'M4 5h16v14H4zM8 9l3 3-3 3m6 0h3',
}

function ToolIcon({ icon }: { icon: keyof typeof toolbarIcons }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={toolbarIcons[icon]} />
    </svg>
  )
}

function ToolbarPicker({
  icon,
  label,
  value,
  disabled,
  children,
}: {
  icon: keyof typeof toolbarIcons
  label: string
  value: string
  disabled?: boolean
  children: ReactNode
}) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={styles.toolbarChoice}
        data-control={icon}
        aria-label={`${label}：${value}`}
        title={`${label}：${value}`}
        disabled={disabled}
        popoverTarget={id}
      >
        <ToolIcon icon={icon} />
        <span>{value}</span>
        <AssistantChevron direction="up" className={styles.toolbarChevron} />
      </button>
      <div
        id={id}
        popover="auto"
        data-control={icon}
        className={styles.environmentMenu}
        role="group"
        aria-label={label}
        onBeforeToggle={(event) => {
          const bounds = trigger.current?.getBoundingClientRect()
          if (event.newState !== 'open' || !bounds) return
          const { style } = event.currentTarget
          style.setProperty('--trigger-left', `${bounds.left}px`)
          style.bottom = `${window.innerHeight - bounds.top + 8}px`
          style.maxHeight = `min(280px, ${Math.max(0, bounds.top - 16)}px)`
        }}
        onClick={(event) => {
          if (event.target instanceof Element && event.target.closest('button:not(:disabled)')) {
            event.currentTarget.hidePopover()
            trigger.current?.focus()
          }
        }}
      >
        {children}
      </div>
    </>
  )
}

export function EnvironmentPicker({
  environment,
}: {
  environment: ReturnType<typeof useAssistantEnvironment>
}) {
  const { device, workspace, savedPolicy, savingPolicy } = environment
  const policy = savedPolicy ?? device?.capabilities.tools
  const pickLocal = (
    <button
      key="local"
      type="button"
      disabled={environment.choosingLocal || !environment.selectionReady}
      onClick={() => void environment.chooseLocalWorkspace()}
    >
      {environment.choosingLocal ? '等待选择…' : '选择本机目录…'}
    </button>
  )
  return (
    <>
      <ToolbarPicker
        icon="device"
        label="设备"
        value={
          device
            ? `${device.name} · ${deviceStatus(device)}`
            : environment.deviceId
              ? environment.unavailable
                ? '原设备不可用'
                : '正在恢复设备…'
              : '不使用设备'
        }
        disabled={!environment.selectionReady}
      >
        <button
          type="button"
          aria-pressed={!environment.deviceId}
          onClick={() => environment.chooseDevice('')}
        >
          不使用设备
        </button>
        {environment.devices.map((item) => (
          <button
            key={item.id}
            type="button"
            disabled={!!item.revokedAt || !item.capabilities.tools}
            aria-pressed={item.id === environment.deviceId}
            onClick={() => environment.chooseDevice(item.id)}
          >
            {item.name} · {deviceStatus(item)}
          </button>
        ))}
      </ToolbarPicker>
      {environment.deviceId ? (
        <ToolbarPicker
          icon="folder"
          label="工作目录"
          value={
            workspace ? workspace.path + (workspace.available ? '' : ' · 不可达') : '选择工作目录'
          }
        >
          {device?.capabilities.workspaces.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={item.id === environment.workspaceId}
              onClick={() => environment.chooseWorkspace(item.id)}
            >
              {item.path}
              {!item.available && <span> · {item.reason}</span>}
            </button>
          ))}
          {environment.canChooseLocalWorkspace && pickLocal}
        </ToolbarPicker>
      ) : (
        environment.canChooseLocalWorkspace && (
          <button
            type="button"
            className={styles.toolbarChoice}
            data-control="folder"
            aria-label="选择工作目录"
            title="选择工作目录"
            disabled={environment.choosingLocal || !environment.selectionReady}
            onClick={() => void environment.chooseLocalWorkspace()}
          >
            <ToolIcon icon="folder" />
            <span>{environment.choosingLocal ? '等待选择…' : '选择工作目录'}</span>
          </button>
        )
      )}
      {policy && (
        <>
          <ToolbarPicker
            icon="files"
            label="文件权限"
            value={policyLabel[policy.fileAccess]}
            disabled={!savedPolicy}
          >
            {(Object.entries(policyLabel) as [AgentToolPolicy['fileAccess'], string][]).map(
              ([value, label]) => (
                <button
                  key={value}
                  type="button"
                  disabled={savingPolicy}
                  aria-pressed={value === policy.fileAccess}
                  onClick={() => void environment.savePolicy({ ...policy, fileAccess: value })}
                >
                  {label}
                </button>
              ),
            )}
          </ToolbarPicker>
          <ToolbarPicker
            icon="commands"
            label="命令审批"
            value={approvalLabel[policy.approval]}
            disabled={!savedPolicy}
          >
            {(Object.entries(approvalLabel) as [AgentToolPolicy['approval'], string][]).map(
              ([value, label]) => (
                <button
                  key={value}
                  type="button"
                  disabled={savingPolicy}
                  aria-pressed={value === policy.approval}
                  onClick={() => void environment.savePolicy({ ...policy, approval: value })}
                >
                  {label}
                </button>
              ),
            )}
          </ToolbarPicker>
        </>
      )}
    </>
  )
}
