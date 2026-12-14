import { useCallback, useEffect, useRef, useState } from 'react'
import type { AgentConversation, AgentConversationCreate } from '@tm/shared/contracts'
import { useRuntime } from '../../app/runtime.js'
import { FormError } from '../Dialog.js'
import { AssistantChevron } from './AssistantEnvironment.js'
import styles from '../../pages/AssistantPage.module.css'

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))
const selectedFromUrl = () => new URL(window.location.href).searchParams.get('conversation')
const ordered = (rows: AgentConversation[]) =>
  rows.sort(
    (a, b) =>
      Number(b.isMain) - Number(a.isMain) ||
      b.createdAt.localeCompare(a.createdAt) ||
      b.id.localeCompare(a.id),
  )

export function useAssistantConversations() {
  const { client } = useRuntime()
  const [conversations, setConversations] = useState<AgentConversation[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [visited, setVisited] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const initialized = useRef(false)
  const pending = useRef<AgentConversationCreate | null>(null)
  const controller = useRef<AbortController | null>(null)
  const creatingRef = useRef(false)

  const select = useCallback((id: string) => {
    setSelectedId(id)
    setVisited((current) => (current.includes(id) ? current : [...current, id]))
    setError(null)
    const url = new URL(window.location.href)
    url.searchParams.set('conversation', id)
    window.history.replaceState(window.history.state, '', url)
  }, [])

  useEffect(() => {
    const request = new AbortController()
    controller.current = request
    let timer: ReturnType<typeof setTimeout>
    const read = async () => {
      try {
        const rows = await client.assistant.conversations({ signal: request.signal })
        if (request.signal.aborted) return
        setConversations((current) =>
          ordered([...new Map([...current, ...rows].map((row) => [row.id, row])).values()]),
        )
        if (!initialized.current) {
          const wanted = selectedFromUrl()
          const selected = wanted
            ? rows.find((row) => row.id === wanted)
            : rows.find((row) => row.isMain)
          if (!selected)
            throw new Error(
              wanted ? '该对话不存在或无权访问，请选择其他对话。' : '主对话未返回，请重新读取。',
            )
          initialized.current = true
          select(selected.id)
        } else setError(null)
      } catch (cause) {
        if (!request.signal.aborted) setError(messageOf(cause))
      } finally {
        if (!request.signal.aborted) {
          setLoading(false)
          timer = setTimeout(() => void read(), 5_000)
        }
      }
    }
    void read()
    return () => {
      request.abort()
      clearTimeout(timer)
    }
  }, [client, select])

  useEffect(() => {
    const restore = () => {
      const wanted = selectedFromUrl()
      const row = wanted
        ? conversations.find((item) => item.id === wanted)
        : conversations.find((item) => item.isMain)
      if (row) {
        initialized.current = true
        select(row.id)
      } else {
        initialized.current = false
        setSelectedId(null)
        setError('该对话不存在或无权访问，请选择其他对话。')
      }
    }
    window.addEventListener('popstate', restore)
    return () => window.removeEventListener('popstate', restore)
  }, [conversations, select])

  async function create(title: string) {
    if (creatingRef.current || !title.trim() || !controller.current) return false
    creatingRef.current = true
    setCreating(true)
    setCreateError(null)
    const input =
      pending.current?.title === title.trim()
        ? pending.current
        : { title: title.trim(), requestId: crypto.randomUUID() }
    pending.current = input
    const signal = controller.current.signal
    try {
      const row = await client.assistant.createConversation(input, { signal })
      if (signal.aborted) return false
      setConversations((current) =>
        ordered([...new Map([...current, row].map((item) => [item.id, item])).values()]),
      )
      initialized.current = true
      select(row.id)
      pending.current = null
      return true
    } catch (cause) {
      if (!signal.aborted) setCreateError(messageOf(cause))
      return false
    } finally {
      creatingRef.current = false
      if (!signal.aborted) setCreating(false)
    }
  }

  return {
    conversations,
    selectedId,
    visited,
    loading,
    error,
    creating,
    createError,
    select: (id: string) => {
      initialized.current = true
      select(id)
    },
    create,
  }
}

export function AssistantConversations({
  state,
}: {
  state: ReturnType<typeof useAssistantConversations>
}) {
  const [open, setOpen] = useState(false)
  const [naming, setNaming] = useState(false)
  const [title, setTitle] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const current = state.conversations.find((item) => item.id === state.selectedId)
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])
  return (
    <div
      className={styles.conversationPicker}
      ref={root}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.preventDefault()
          setOpen(false)
          trigger.current?.focus()
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={styles.currentConversation}
        aria-label={`切换对话：${current?.title ?? '选择对话'}`}
        aria-expanded={open}
        aria-controls="assistant-conversations"
        title={current?.title}
        onClick={() => setOpen(!open)}
      >
        <span>{current?.title ?? (state.loading ? '正在读取…' : '选择对话')}</span>
        <AssistantChevron direction="down" />
      </button>
      {open && (
        <div
          id="assistant-conversations"
          className={styles.conversationMenu}
          role="group"
          aria-label="对话"
        >
          <div className={styles.conversationChoices}>
            {state.conversations.map((row) => (
              <button
                key={row.id}
                type="button"
                aria-pressed={row.id === state.selectedId}
                className={styles.conversationChoice}
                onClick={() => {
                  state.select(row.id)
                  setOpen(false)
                  trigger.current?.focus()
                }}
              >
                <span>{row.title}</span>
                {row.active && <span className={styles.meta}>正在处理</span>}
              </button>
            ))}
          </div>
          <div className={styles.newConversation}>
            {naming ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault()
                  void state.create(title).then((ok) => {
                    if (ok) {
                      setTitle('')
                      setNaming(false)
                      setOpen(false)
                      trigger.current?.focus()
                    }
                  })
                }}
              >
                <label htmlFor="assistant-conversation-title">对话名称</label>
                <input
                  id="assistant-conversation-title"
                  className="field"
                  autoFocus
                  value={title}
                  maxLength={200}
                  required
                  onChange={(event) => setTitle(event.target.value)}
                  disabled={state.creating}
                />
                <FormError message={state.createError} />
                <div className={styles.conversationActions}>
                  <button
                    type="submit"
                    className="btn-primary"
                    disabled={state.creating || !title.trim()}
                  >
                    {state.creating ? '正在新建…' : '新建'}
                  </button>
                  <button
                    type="button"
                    className="btn-plain"
                    disabled={state.creating}
                    onClick={() => setNaming(false)}
                  >
                    取消
                  </button>
                </div>
              </form>
            ) : (
              <button type="button" className="btn-plain" onClick={() => setNaming(true)}>
                ＋ 新建对话
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
