import { useCallback, useEffect, useState } from 'react'
import {
  feishuAddModeSchema,
  type FeishuGroup,
  type FeishuSettings as Settings,
  type FeishuSubscription,
} from '@tm/shared/contracts'
import { useRuntime } from '../app/runtime.js'
import { Dialog, FormError } from '../components/Dialog.js'
import { SettingsRow, SettingsSection } from './SettingsLayout.js'
import styles from './SettingsPage.module.css'

const authorizationLabels = {
  connected: '已连接',
  disconnected: '未连接',
  expired: '授权已失效',
}

const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

export function FeishuSettings() {
  const { client } = useRuntime()
  const [state, setState] = useState<Settings | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [authorizationReturn, setAuthorizationReturn] = useState(() => {
    const params = new URLSearchParams(window.location.search)
    const result = params.get('feishu')
    const code = params.get('feishuCode')
    return {
      cancelled: result === 'cancelled',
      error:
        result === 'failed'
          ? `飞书授权失败${code && /^\d+$/.test(code) ? `（错误码 ${code}）` : ''}，请重新连接。`
          : null,
    }
  })
  const [reload, setReload] = useState(0)
  const [busy, setBusy] = useState<string | null>(null)
  const [choosing, setChoosing] = useState(false)
  const [confirmDisconnect, setConfirmDisconnect] = useState(false)
  const reloadSettings = useCallback(() => setReload((value) => value + 1), [])

  useEffect(() => {
    const controller = new AbortController()
    void client.feishu.settings({ signal: controller.signal }).then(
      (value) => {
        if (controller.signal.aborted) return
        setState(value)
        if (!value.configured || value.authorization !== 'connected') setChoosing(false)
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(cause))
      },
    )
    return () => controller.abort()
  }, [client, reload])

  useEffect(() => {
    const url = new URL(window.location.href)
    if (['cancelled', 'failed'].includes(url.searchParams.get('feishu') ?? '')) {
      url.searchParams.delete('feishu')
      url.searchParams.delete('feishuCode')
      window.history.replaceState(window.history.state, '', url)
    }
  }, [])

  const saveSubscription = (subscription: FeishuSubscription) => {
    setState(
      (current) =>
        current && {
          ...current,
          subscriptions: [
            ...current.subscriptions.filter(({ groupId }) => groupId !== subscription.groupId),
            subscription,
          ].sort((a, b) => a.groupName.localeCompare(b.groupName, 'zh-CN')),
        },
    )
  }

  const run = async (action: string, request: () => Promise<void>) => {
    setBusy(action)
    setAuthorizationReturn({ cancelled: false, error: null })
    setError(null)
    try {
      await request()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(null)
    }
  }

  const hasAuthorization = state !== null && state.authorization !== 'disconnected'
  const canChoose = state?.configured && state.authorization === 'connected'

  return (
    <SettingsSection title="飞书">
      <SettingsRow label="个人授权">
        <div className={styles.actionRow}>
          <span>
            {state
              ? state.configured
                ? authorizationLabels[state.authorization]
                : '服务端未配置飞书'
              : error
                ? '授权状态读取失败'
                : '正在读取授权状态…'}
          </span>
          {!state && error && (
            <button
              type="button"
              className="btn-plain"
              onClick={() => {
                setError(null)
                reloadSettings()
              }}
            >
              重试
            </button>
          )}
          {state?.configured && state.authorization !== 'connected' && (
            <button
              type="button"
              className="btn-primary"
              disabled={busy !== null}
              onClick={() =>
                void run('authorize', async () => {
                  const { url } = await client.feishu.authorize()
                  window.location.assign(url)
                })
              }
            >
              {busy === 'authorize'
                ? '正在连接…'
                : state.authorization === 'expired'
                  ? '重新授权'
                  : '连接飞书'}
            </button>
          )}
          {hasAuthorization && !confirmDisconnect && (
            <button
              type="button"
              className="btn-plain"
              disabled={busy !== null}
              onClick={() => setConfirmDisconnect(true)}
            >
              解除连接
            </button>
          )}
        </div>
        {confirmDisconnect && (
          <div className={styles.actionRow}>
            <span className="muted">解除连接后将停止接收消息并移除所有订阅群。</span>
            <button
              type="button"
              className="btn-plain danger-text"
              disabled={busy !== null}
              onClick={() =>
                void run('disconnect', async () => {
                  await client.feishu.disconnect()
                  setState(
                    (current) =>
                      current && { ...current, authorization: 'disconnected', subscriptions: [] },
                  )
                  setConfirmDisconnect(false)
                })
              }
            >
              {busy === 'disconnect' ? '正在解除…' : '确认解除'}
            </button>
            <button
              type="button"
              className="btn-plain"
              disabled={busy !== null}
              onClick={() => setConfirmDisconnect(false)}
            >
              取消
            </button>
          </div>
        )}
        {authorizationReturn.cancelled && (
          <p className={styles.meta} role="status">
            已取消飞书授权
          </p>
        )}
        <FormError message={error ?? authorizationReturn.error} />
      </SettingsRow>
      {hasAuthorization && (
        <SettingsRow label="订阅群">
          {canChoose && (
            <button
              type="button"
              className="btn-quiet"
              disabled={busy !== null}
              onClick={() => setChoosing(true)}
            >
              选择群
            </button>
          )}
          {state.subscriptions.map((group) => (
            <div className={styles.feishuGroup} key={group.groupId}>
              <div>
                <div>{group.groupName}</div>
                {group.lastError && <div className="danger-text">{group.lastError}</div>}
              </div>
              <div className={styles.actionRow}>
                <select
                  className={`field ${styles.feishuMode}`}
                  aria-label={`${group.groupName}的添加方式`}
                  value={group.mode}
                  disabled={busy !== null}
                  onChange={(event) => {
                    const mode = feishuAddModeSchema.parse(event.currentTarget.value)
                    void run(`mode:${group.groupId}`, async () =>
                      saveSubscription(await client.feishu.subscribe(group.groupId, mode)),
                    )
                  }}
                >
                  <option value="confirm">先确认</option>
                  <option value="automatic">直接添加</option>
                </select>
                <button
                  type="button"
                  className="btn-plain"
                  disabled={busy !== null}
                  aria-label={`移除${group.groupName}`}
                  onClick={() =>
                    void run(`remove:${group.groupId}`, async () => {
                      await client.feishu.unsubscribe(group.groupId)
                      setState(
                        (current) =>
                          current && {
                            ...current,
                            subscriptions: current.subscriptions.filter(
                              ({ groupId }) => groupId !== group.groupId,
                            ),
                          },
                      )
                    })
                  }
                >
                  {busy === `remove:${group.groupId}` ? '正在移除…' : '移除'}
                </button>
              </div>
            </div>
          ))}
        </SettingsRow>
      )}
      {choosing && canChoose && (
        <FeishuGroupPicker
          subscriptions={state.subscriptions}
          onAdded={saveSubscription}
          onClose={() => setChoosing(false)}
          onRequestFailed={reloadSettings}
        />
      )}
    </SettingsSection>
  )
}

function FeishuGroupPicker({
  subscriptions,
  onAdded,
  onClose,
  onRequestFailed,
}: {
  subscriptions: FeishuSubscription[]
  onAdded: (subscription: FeishuSubscription) => void
  onClose: () => void
  onRequestFailed: () => void
}) {
  const { client } = useRuntime()
  const [groups, setGroups] = useState<FeishuGroup[] | null>(null)
  const [selected, setSelected] = useState<string[]>([])
  const [search, setSearch] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      const loaded = new Map<string, FeishuGroup>()
      const tokens = new Set<string>()
      let token: string | undefined
      do {
        const page = await client.feishu.groups(token, { signal: controller.signal })
        if (controller.signal.aborted) return
        for (const group of page.items) loaded.set(group.id, group)
        token = page.nextPageToken ?? undefined
        if (token && tokens.has(token)) throw new Error('飞书群列表分页位置重复')
        if (token) tokens.add(token)
      } while (token)
      setGroups([...loaded.values()])
    }
    void load().catch((cause: unknown) => {
      if (controller.signal.aborted) return
      setError(errorMessage(cause))
      onRequestFailed()
    })
    return () => controller.abort()
  }, [client, onRequestFailed, reload])

  const subscribed = new Set(subscriptions.map(({ groupId }) => groupId))
  const keyword = search.trim().toLocaleLowerCase()
  const available = groups?.filter((group) => !subscribed.has(group.id))
  const visible = available?.filter((group) => group.name.toLocaleLowerCase().includes(keyword))

  const addSelected = async () => {
    setSaving(true)
    setError(null)
    for (const groupId of selected) {
      try {
        onAdded(await client.feishu.subscribe(groupId, 'confirm'))
        setSelected((current) => current.filter((id) => id !== groupId))
      } catch (cause) {
        const name = groups?.find(({ id }) => id === groupId)?.name ?? groupId
        setError(`${name}：${errorMessage(cause)}`)
        setSaving(false)
        onRequestFailed()
        return
      }
    }
    onClose()
  }

  return (
    <Dialog
      title="选择飞书群"
      onClose={() => {
        if (!saving) onClose()
      }}
      showClose={!saving}
      footer={
        <>
          <button type="button" className="btn-quiet" disabled={saving} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={saving || selected.length === 0}
            onClick={() => void addSelected()}
          >
            {saving ? '正在添加…' : '添加所选群'}
          </button>
        </>
      }
    >
      <input
        type="search"
        className="field"
        aria-label="搜索群名称"
        placeholder="搜索群名称"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      <FormError message={error} />
      {groups === null &&
        (error ? (
          <button
            type="button"
            className="btn-plain"
            onClick={() => {
              setError(null)
              setReload((value) => value + 1)
            }}
          >
            重试读取群列表
          </button>
        ) : (
          <p role="status">正在读取群列表…</p>
        ))}
      {visible?.length === 0 && (
        <p className="muted">{available?.length ? '没有找到匹配的群' : '没有可添加的群'}</p>
      )}
      {visible?.map((group) => (
        <label className={`${styles.feishuGroup} ${styles.feishuChoice}`} key={group.id}>
          <input
            type="checkbox"
            checked={selected.includes(group.id)}
            disabled={saving}
            onChange={(event) => {
              const checked = event.currentTarget.checked
              setSelected((current) =>
                checked ? [...current, group.id] : current.filter((id) => id !== group.id),
              )
            }}
          />
          <span>{group.name}</span>
        </label>
      ))}
    </Dialog>
  )
}
