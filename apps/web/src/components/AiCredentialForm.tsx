import { useEffect, useState } from 'react'
import { putAiCredentialRequestSchema, type AiCredentialStatus } from '@tm/shared/contracts'
import { useRuntime } from '../app/runtime.js'
import { Field, FormError } from './Dialog.js'
import styles from './FudanCredentialForm.module.css'

/** 沿用设置值列中的凭据表单；已保存的密钥永不读回。 */
export function AiCredentialForm() {
  const { client } = useRuntime()
  const [state, setState] = useState<AiCredentialStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const load = async () => {
    try {
      setState(await client.assistant.credential())
      setError(null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }
  useEffect(() => {
    const controller = new AbortController()
    void client.assistant
      .credential({ signal: controller.signal })
      .then(setState)
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : String(cause))
      })
    return () => controller.abort()
  }, [client])
  return (
    <div>
      <div className={styles.line}>
        <span>
          {state
            ? state.configured
              ? 'DeepSeek · 密钥已保存'
              : '尚未配置 DeepSeek 密钥'
            : error
              ? '密钥状态读取失败'
              : '正在读取密钥状态…'}
        </span>
        {state && (
          <button
            className="btn-plain"
            onClick={() => {
              setKey('')
              setOpen(!open)
              setConfirmDelete(false)
            }}
          >
            {open ? '收起' : state.configured ? '更换密钥' : '配置密钥'}
          </button>
        )}
        {error && (
          <button className="btn-plain" onClick={() => void load()}>
            重试读取
          </button>
        )}
      </div>
      <FormError message={error} />
      {open && (
        <form
          className={`${styles.panel} ${styles.form}`}
          onSubmit={(event) => {
            event.preventDefault()
            if (busy) return
            const input = putAiCredentialRequestSchema.safeParse({ apiKey: key })
            if (!input.success) {
              setError(input.error.issues.map((issue) => issue.message).join('；'))
              return
            }
            setBusy(true)
            void client.assistant
              .saveCredential(input.data)
              .then((credential) => {
                setState(credential)
                setKey('')
                setOpen(false)
                setError(null)
              })
              .catch((cause: unknown) =>
                setError(cause instanceof Error ? cause.message : String(cause)),
              )
              .finally(() => setBusy(false))
          }}
        >
          <Field label="API key" hint="加密保存在服务端，保存后不回显。">
            <input
              className={`field ${styles.input}`}
              type="password"
              autoComplete="off"
              value={key}
              disabled={busy}
              onChange={(event) => setKey(event.target.value)}
            />
          </Field>
          <div className={styles.line}>
            <button className="btn-primary" disabled={busy || !key.trim()}>
              {busy ? '处理中…' : '保存密钥'}
            </button>
            <button
              type="button"
              className="btn-quiet"
              disabled={busy}
              onClick={() => {
                setOpen(false)
                setKey('')
              }}
            >
              取消
            </button>
            {state?.configured && !confirmDelete && (
              <button
                type="button"
                className="btn-plain danger-text"
                disabled={busy}
                onClick={() => setConfirmDelete(true)}
              >
                删除密钥
              </button>
            )}
            {confirmDelete && (
              <>
                <span>确认删除已保存的密钥？</span>
                <button
                  type="button"
                  className="btn-quiet danger-text"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true)
                    void client.assistant
                      .deleteCredential()
                      .then(async () => {
                        setKey('')
                        setConfirmDelete(false)
                        setOpen(false)
                        await load()
                      })
                      .catch((cause: unknown) =>
                        setError(cause instanceof Error ? cause.message : String(cause)),
                      )
                      .finally(() => setBusy(false))
                  }}
                >
                  确认删除
                </button>
                <button
                  type="button"
                  className="btn-plain"
                  disabled={busy}
                  onClick={() => setConfirmDelete(false)}
                >
                  保留
                </button>
              </>
            )}
          </div>
        </form>
      )}
    </div>
  )
}
