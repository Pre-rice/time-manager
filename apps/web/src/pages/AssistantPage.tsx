import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { AiCredentialStatus } from '@tm/shared/contracts'
import { useRuntime } from '../app/runtime.js'
import { FormError } from '../components/Dialog.js'
import { AssistantProcess } from '../components/assistant/AssistantProcess.js'
import { AssistantResults } from '../components/assistant/AssistantResults.js'
import {
  useAssistantEnvironment,
  useAssistantAttachments,
  DraftAttachments,
  EnvironmentPicker,
} from '../components/assistant/AssistantEnvironment.js'
import { AssistantFiles } from '../components/assistant/AssistantFiles.js'
import { AssistantAutomation } from '../components/assistant/AssistantAutomation.js'
import { useAssistant } from '../components/useAssistant.js'
import { AssistantSchoolSubmission } from '../components/assistant/AssistantSchoolSubmission.js'
import { AssistantSchoolIntake } from '../components/assistant/AssistantSchoolIntake.js'
import { AssistantFeishuChange } from '../components/assistant/AssistantFeishuChange.js'
import {
  AssistantConversations,
  useAssistantConversations,
} from '../components/assistant/AssistantConversations.js'
import { liveReplyOf } from '../domain/assistant.js'
import styles from './AssistantPage.module.css'

export function AssistantPage({
  accountId,
  onSettings,
}: {
  accountId: string
  onSettings: () => void
}) {
  const { client } = useRuntime()
  const environment = useAssistantEnvironment(accountId)
  const conversations = useAssistantConversations()
  const [credential, setCredential] = useState<AiCredentialStatus | null>(null)
  const [credentialError, setCredentialError] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    void client.assistant
      .credential({ signal: controller.signal })
      .then(setCredential)
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setCredentialError(cause instanceof Error ? cause.message : String(cause))
      })
    return () => controller.abort()
  }, [client])

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <h1>助手</h1>
        <AssistantConversations state={conversations} />
      </header>
      {conversations.error && (
        <div className={styles.conversationError}>
          <FormError message={conversations.error} />
        </div>
      )}
      {conversations.loading && (
        <p className={styles.conversationError} role="status">
          正在读取对话…
        </p>
      )}
      {conversations.visited.map((id) => (
        <AssistantThread
          key={id}
          conversationId={id}
          visible={id === conversations.selectedId}
          execution={environment}
          credential={credential}
          credentialError={credentialError}
          onSettings={onSettings}
        />
      ))}
    </div>
  )
}

/** 保持已访问会话挂载，让编辑器、附件和分页各自保留；切换不停止服务端执行。 */
function AssistantThread({
  conversationId,
  visible,
  execution,
  credential,
  credentialError,
  onSettings,
}: {
  conversationId: string
  visible: boolean
  execution: ReturnType<typeof useAssistantEnvironment>
  credential: AiCredentialStatus | null
  credentialError: string | null
  onSettings: () => void
}) {
  const chat = useAssistant(conversationId, visible)
  const attachments = useAssistantAttachments()
  const environment = {
    ...execution,
    ...attachments,
    ready:
      execution.valid && !execution.policyPending && !execution.savingPolicy && attachments.ready,
  }
  const fileInput = useRef<HTMLInputElement>(null)
  const [text, setText] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const thread = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const userScroll = useRef(false)
  const scrollTop = useRef(0)
  const prepend = useRef<{ top: number; height: number } | null>(null)
  const activeTask = chat.tasks.findLast((task) => task.status === 'running')
  const sending = chat.outbox.some((turn) => turn.error === null)
  const stopButton = !!activeTask && !text.trim() && !environment.files.length
  const turns = [...chat.tasks, ...chat.outbox].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  )

  useLayoutEffect(() => {
    const element = thread.current
    if (!visible || !element) return
    if (prepend.current && !chat.loadingOlder) {
      scrollTop.current = prepend.current.top + element.scrollHeight - prepend.current.height
      prepend.current = null
    }
    element.scrollTop = follow.current && !selected ? element.scrollHeight : scrollTop.current
    scrollTop.current = element.scrollTop
  }, [visible, chat.tasks, chat.outbox, chat.error, chat.loadingOlder, selected])

  function send() {
    const message = text.trim()
    if (!message || chat.busy || !credential?.configured || !environment.ready) return
    const files = environment.files.flatMap((file) => (file.artifact ? [file.artifact] : []))
    follow.current = true
    if (chat.send(message, 'execute', environment.target, files)) {
      setText('')
      environment.sent(files.map((file) => file.id))
      setSelected(null)
    }
  }

  function stop() {
    if (activeTask && !chat.busy) void chat.action(activeTask.id, 'stop')
  }

  return (
    <section
      className={styles.conversation}
      hidden={!visible}
      aria-label="与助手的连续对话"
      data-conversation-id={conversationId}
    >
      <div
        className={styles.thread}
        ref={thread}
        onWheel={(event) => {
          userScroll.current = true
          if (event.deltaY < 0) follow.current = false
        }}
        onTouchMove={() => {
          userScroll.current = true
          follow.current = false
        }}
        onPointerDownCapture={(event) => {
          if (
            event.target instanceof Element &&
            event.target.closest('button, summary, input, textarea, select')
          )
            follow.current = false
          else userScroll.current = true
        }}
        onKeyDown={(event) => {
          if (['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown'].includes(event.key))
            userScroll.current = true
        }}
        onScroll={() => {
          if (!visible || !thread.current) return
          scrollTop.current = thread.current.scrollTop
          if (!userScroll.current) return
          follow.current =
            thread.current.scrollHeight - thread.current.scrollTop - thread.current.clientHeight <
            48
          userScroll.current = false
        }}
      >
        <div className={styles.messages}>
          {chat.before && (
            <button
              className={'btn-plain ' + styles.older}
              disabled={chat.loadingOlder}
              onClick={() => {
                const element = thread.current
                if (!element) return
                prepend.current = { height: element.scrollHeight, top: element.scrollTop }
                follow.current = false
                void chat.older()
              }}
            >
              {chat.loadingOlder ? '正在载入…' : '查看更早的对话'}
            </button>
          )}
          {chat.loading && (
            <p className={styles.meta} role="status">
              正在读取对话…
            </p>
          )}
          {!chat.loading && !chat.error && turns.length === 0 && (
            <div className={styles.welcome}>
              <h2>想怎么安排时间？</h2>
            </div>
          )}
          {turns.map((task) => {
            if ('input' in task)
              return (
                <article key={task.id} className={styles.turn}>
                  <div className={styles.userMessage}>
                    <MessageAttachments files={task.files} />
                    <div className={styles.text}>{task.input.message}</div>
                  </div>
                  <div className={styles.assistantMessage}>
                    {task.error === null ? (
                      <div className={styles.process} role="status">
                        思考中…
                      </div>
                    ) : (
                      <>
                        <FormError message={task.error} />
                        <button
                          type="button"
                          className="btn-plain"
                          disabled={chat.busy}
                          onClick={() => void chat.retrySend(task.input)}
                        >
                          重试发送
                        </button>
                      </>
                    )}
                  </div>
                </article>
              )
            const lastUser = task.messages.findLastIndex((message) => message.role === 'user')
            const history = task.messages.slice(0, Math.max(0, lastUser))
            const user = task.messages[lastUser]
            const answer = task.messages
              .slice(lastUser + 1)
              .filter((message) => message.role === 'assistant')
              .map((message) => message.text)
              .join('\n\n')
            const reply = task.error ? liveReplyOf(task) : answer || liveReplyOf(task)
            return (
              <article key={task.id} className={styles.turn} data-agent-task={task.id}>
                {history.map((message, index) => (
                  <div
                    key={message.requestId + ':' + index}
                    className={
                      message.role === 'user' ? styles.userMessage : styles.assistantMessage
                    }
                  >
                    {message.role === 'user' ? (
                      <>
                        <MessageAttachments files={message.attachments} />
                        <div className={styles.text}>{message.text}</div>
                      </>
                    ) : (
                      <Reply text={message.text} />
                    )}
                  </div>
                ))}
                {user && (
                  <div className={styles.userMessage}>
                    <MessageAttachments files={user.attachments} />
                    <div className={styles.text}>{user.text}</div>
                  </div>
                )}
                <div className={styles.assistantMessage}>
                  <AssistantProcess task={task} />
                  {reply && <Reply text={reply} />}
                  {Object.entries(task.result?.feishuChanges ?? {}).map(([draftId, change]) => (
                    <AssistantFeishuChange
                      key={draftId}
                      change={change}
                      expired={task.superseded === true || Date.now() - Date.parse(task.createdAt) >= 86_400_000}
                      onConfirm={() => chat.confirmFeishuChange(task.id, draftId)}
                    />
                  ))}
                  <AssistantSchoolSubmission
                    task={task}
                    actions={chat.schoolActions}
                    onAction={chat.school}
                  />
                  {task.schoolIntake && (
                    <AssistantSchoolIntake
                      card={task.schoolIntake}
                      superseded={task.superseded === true}
                      onConfirm={() => chat.confirmSchoolIntake(task.id, task.schoolIntake!.id)}
                    />
                  )}
                  <AssistantAutomation
                    task={task}
                    devices={environment.devices}
                    busy={chat.busy}
                    onRevise={chat.reviseAutomation}
                    onOpen={chat.openAutomation}
                    onRevoke={chat.revokeAutomation}
                    error={chat.errorTaskId === task.id ? chat.error : null}
                  />
                  <AssistantFiles
                    task={task}
                    devices={environment.devices}
                    busy={chat.busy}
                    onPermission={chat.permission}
                  />
                  <AssistantResults
                    task={task}
                    latest={!task.superseded}
                    busy={chat.busy}
                    running={task.status === 'running'}
                    selected={selected}
                    onSelect={(key) => {
                      follow.current = false
                      setSelected(key)
                    }}
                    onRevise={chat.revise}
                    onApply={chat.apply}
                    onDismiss={chat.dismiss}
                    onEdit={chat.edit}
                    onAction={chat.action}
                    requestError={chat.errorTaskId === task.id ? chat.error : null}
                  />
                  <FormError message={task.status === 'running' ? null : task.error} />
                </div>
              </article>
            )
          })}
        </div>
      </div>
      <form
        className={styles.composer}
        onSubmit={(event) => {
          event.preventDefault()
          if (stopButton) stop()
          else send()
        }}
      >
        <div className={styles.composerInner}>
          <FormError
            message={
              (!chat.errorTaskId ? chat.error : null) ?? credentialError ?? environment.error
            }
          />
          {environment.unavailable && (
            <FormError message="原设备或工作目录不可用，请重新选择执行环境。" />
          )}
          {environment.policyPending && <p role="status">等待设备应用新权限…</p>}
          {chat.error && !chat.errorTaskId && (
            <button type="button" className="btn-plain" onClick={() => void chat.reload()}>
              重新读取对话
            </button>
          )}
          {credential?.configured === false && (
            <p className={styles.credentialNotice}>
              请先配置 DeepSeek 密钥。
              <button type="button" className="btn-plain" onClick={onSettings}>
                前往设置
              </button>
            </p>
          )}
          <div className={styles.inputBox}>
            <DraftAttachments environment={environment} />
            <textarea
              id={`assistant-message-${conversationId}`}
              className={styles.input}
              aria-label="消息"
              rows={2}
              maxLength={8000}
              placeholder="说说你的安排…"
              value={text}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  send()
                }
                if (
                  event.key === 'Escape' &&
                  !event.defaultPrevented &&
                  !selected &&
                  !document.querySelector('dialog[open]')
                ) {
                  event.preventDefault()
                  stop()
                }
              }}
            />
            <div className={styles.inputActions}>
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                onChange={(event) => {
                  environment.add(event.target.files)
                  event.target.value = ''
                }}
              />
              <button
                type="button"
                className={styles.iconButton}
                aria-label="添加文件"
                onClick={() => fileInput.current?.click()}
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  aria-hidden="true"
                >
                  <path d="m8 12 6-6a3 3 0 0 1 4 4l-8 8a5 5 0 0 1-7-7l9-9" />
                </svg>
              </button>
              <EnvironmentPicker environment={environment} />
              <button
                type="submit"
                className={styles.sendButton}
                aria-label={
                  sending ? '正在发送' : chat.busy ? '正在处理' : stopButton ? '停止' : '发送'
                }
                disabled={
                  chat.busy ||
                  (!stopButton && (!text.trim() || !credential?.configured || !environment.ready))
                }
              >
                {chat.busy ? (
                  <span className={styles.busy} aria-hidden="true" />
                ) : stopButton ? (
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <rect x="6" y="6" width="12" height="12" rx="1" fill="currentColor" />
                  </svg>
                ) : (
                  <svg
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="m6 11 6-6 6 6M12 5v14" />
                  </svg>
                )}
              </button>
            </div>
          </div>
        </div>
      </form>
    </section>
  )
}

function MessageAttachments({
  files,
}: {
  files: import('@tm/shared/contracts').AgentArtifact[] | undefined
}) {
  return files?.length ? (
    <div className={styles.messageFiles}>
      {files.map((file) => (
        <a key={file.id} href={file.downloadUrl ?? undefined} download>
          {file.name}
        </a>
      ))}
    </div>
  ) : null
}

const Reply = memo(function Reply({ text }: { text: string }) {
  return (
    <div className={styles.richText} data-agent-reply>
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          table: ({ children }) => (
            <div className={styles.tableScroll}>
              <table>{children}</table>
            </div>
          ),
          a: ({ href, children }) => (
            <a
              href={href}
              target={href?.startsWith('/api/v1/agent/artifacts/') ? undefined : '_blank'}
              download={href?.startsWith('/api/v1/agent/artifacts/') ? true : undefined}
              rel="noreferrer"
            >
              {children}
            </a>
          ),
        }}
      >
        {text}
      </Markdown>
    </div>
  )
})
