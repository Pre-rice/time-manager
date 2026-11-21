import { useState } from 'react'
import {
  putFudanCredentialRequestSchema,
  type CredentialStatus,
  type PutFudanCredentialRequest,
} from '@tm/shared/contracts'
import { useAppSnapshot, useRuntime } from '../app/runtime.js'
import { CREDENTIAL_ERROR_ID, type LoadState } from '../data/query/types.js'
import { Field, FormError, useSubmitState } from './Dialog.js'
import styles from './FudanCredentialForm.module.css'

/**
 * 设置页「复旦同步」组里那一行 —— 凭据的状态显示与**就地展开**的录入表单。
 *
 * 形态取自用户批准的设置综合 RC：表单在值列内原位展开，不跳页面。
 *
 * ## ⚠️ 凭据区里**没有**同步按钮（用户明确决定）
 *
 * 「同步」只留「同步状态」那一行已有的那一个（`SyncStatusLine` 的 `onSync`）。
 * 所以这一块的按钮只有三个：`保存` / `取消` / `删除凭据`（删除仅已录入时出现）。
 * 原型 `settings-fudan-rc1.html` 里那个多加的同步按钮**已被否决**，不要照它做。
 *
 * ## 契约定死了「只进不出」，所以**已录入时看不到学号**
 *
 * 读接口（`GET /api/v1/credentials/fudan`）回的只有
 * `{ kind, configured, updatedAt }` —— **连学号都不回显**（理由见契约与
 * `data/types.ts` 那段说明）。这是刻意的，不是缺陷：
 *
 *   - 所以两个输入框在**任何**状态下都是空的，已录入时 placeholder 写
 *     「重新输入才能保存」；
 *   - 也所以**不许**去猜、去填、去拿本地缓存顶上 —— 本地根本没有那份数据
 *     （`queryClient` 刻意不缓存凭据状态）。
 *
 * 状态下方说明不回显学号与密码，表单只接收本次输入。
 *
 * ## 三种状态分开显示，**绝不把出错显示成「未录入」**
 *
 * 与 `components/DataState`、`SessionGate` 同一条规则（这里的 `label` 是「凭据状态」）：
 *
 * | 状态 | 界面 |
 * |---|---|
 * | `loading` | 「正在载入凭据状态…」，**不先闪一下「未录入」** |
 * | `failed` | 明确说「没能取到 + 原始原因」+ 重试。**这不是「没配过」** |
 * | `contract-violation` | 明说客户端可能版本过旧 |
 * | `ready` + `configured: false` | **只有这一种**才是真的「未录入」 |
 * | `ready` + `configured: true` | 绿点 +「已保存」+「· 更新于 …」 |
 *
 * 为什么**没有**直接把 `DataState` 组件挂进来：它那三块（`failed` 的整片红框卡、
 * 逐条 issue 的展开区、16px 内边距的按钮区）是**页面级**的排版，塞进设置页一行的
 * 值列里会把那一行撑成一大块，也会破坏方案甲里「收起时只占一行」这条。
 * 所以这里**照它的口径**（措辞、给原因原文、给重试、绝不渲染成「空」）写在同一行里。
 */

/**
 * 凭据这一块的控制器 —— `SettingsPage` 调一次，然后把同一个对象交给
 * 值列（`FudanCredentialStatus`）和展开区（`FudanCredentialForm`）。
 * 两个组件共享展开与错误状态。
 */
export interface FudanCredentialController {
  state: LoadState<CredentialStatus>
  /** 表单展开了没有 */
  open: boolean
  submit: ReturnType<typeof useSubmitState>
  /** 数据层记下的失败原因（`writeErrors` 里 id 为 `CREDENTIAL_ERROR_ID` 的那条） */
  errorMessage: string | null
  openForm: () => void
  closeForm: () => void
  /** 抹掉上一条失败原因（**只在这几个时机调**：用户改了输入 / 取消 / 重开 / 成功） */
  dismissError: () => void
  save: (body: PutFudanCredentialRequest) => Promise<boolean>
  remove: () => Promise<boolean>
  /** 行内的「重试」：重新拉一次全部（与旁边「同步状态」那一行的重试同一条路） */
  retry: () => void
}

export function useFudanCredential(): FudanCredentialController {
  const { client } = useRuntime()
  const snapshot = useAppSnapshot()
  const [open, setOpen] = useState(false)
  const submit = useSubmitState()

  const errorMessage =
    snapshot.writeErrors.find((error) => error.id === CREDENTIAL_ERROR_ID)?.message ?? null

  /**
   * 抹掉上一条原因。**没有那条时一个动作都不做** —— `dismissWriteError` 每次都会
   * `emit()`，若无条件调用，用户在输入框里每敲一个字都会推一次快照。
   */
  function dismissError(): void {
    submit.reset()
    if (errorMessage === null) return
    client.dismissWriteError(CREDENTIAL_ERROR_ID)
  }

  return {
    state: snapshot.credential,
    open,
    submit,
    errorMessage,
    // 重开表单 = 上一次那件事已经翻篇了，把它留下的原因抹掉（不是提交前抹，
    // 见 `FudanCredentialForm` 里那段「错误挂多久」的说明）
    openForm: () => {
      dismissError()
      setOpen(true)
    },
    closeForm: () => {
      dismissError()
      setOpen(false)
    },
    dismissError,
    save: (body) => client.saveFudanCredential(body),
    remove: () => client.deleteFudanCredential(),
    retry: () => void client.refreshAll(),
  }
}

/** 值列里的状态与展开／收起入口。 */
export function FudanCredentialStatus({ credential }: { credential: FudanCredentialController }) {
  const { clock } = useRuntime()
  const { state } = credential

  if (state.kind === 'loading') {
    // 还不知道 —— 不先显示「未录入」，否则每次打开设置页都会闪一下假的「没配过」
    return <span className="muted">正在载入凭据状态…</span>
  }

  if (state.kind === 'contract-violation') {
    return (
      <div className={styles.line}>
        <span className="danger-text">
          凭据状态响应与客户端契约不一致（客户端可能版本过旧）：{state.message}
        </span>
        <button type="button" className="btn-plain" onClick={credential.retry}>
          重试
        </button>
      </div>
    )
  }

  if (state.kind === 'failed') {
    return (
      <div className={styles.line}>
        {/*
          这句话是**刻意**的：把服务端故障说成「没配过」，用户会去重新录一遍凭据，
          而问题根本不在他那边 —— 与设置页「当前账号」那一行的写法同一条规则。
        */}
        <span className="danger-text">
          没能取到凭据状态（{state.error.raw}）。这不等于没录入 —— 是取凭据状态这个请求本身失败了。
        </span>
        <button type="button" className="btn-plain" onClick={credential.retry}>
          重试
        </button>
      </div>
    )
  }

  const { configured, updatedAt } = state.data

  return (
    <div className={styles.line}>
      {configured ? (
        <>
          <span className={styles.badge}>
            <span className={styles.dot} aria-hidden="true" />
            <span className={styles.ok}>已保存</span>
          </span>
          {updatedAt !== null && (
            <span className="muted">
              · 更新于 {clock.formatDate(new Date(updatedAt))}{' '}
              {clock.formatTime(new Date(updatedAt))}
            </span>
          )}
        </>
      ) : (
        <span className="muted">未录入</span>
      )}

      {state.error !== null && (
        // 有上一次的结果但这次刷新失败了 —— 不许悄悄显示成刚取到的
        <span className="muted">（刷新失败，显示上一次的结果：{state.error.raw}）</span>
      )}

      <button
        type="button"
        className="btn-plain"
        aria-expanded={credential.open}
        disabled={credential.submit.busy}
        onClick={credential.open ? credential.closeForm : credential.openForm}
      >
        {credential.open ? '收起' : configured ? '更换凭据' : '录入凭据'}
      </button>
    </div>
  )
}

/**
 * 就地展开的录入表单（方案甲）。
 *
 * ## 错误挂多久（**一条踩过坑的规矩**）
 *
 * 服务端 / 数据层给出的原因**一直挂着**，直到：
 *   - 下一次**真的成功**了，或
 *   - 用户**改了输入** / **取消** / **重新打开**了表单。
 *
 * **绝不在提交前先抹掉它**：那样用户连点两次保存，提示会「消失几毫秒再出现」，
 * 看起来像在闪（`LoginPage` 上真的踩到过这个 bug，改动记录在那里）。
 */
export function FudanCredentialForm({ credential }: { credential: FudanCredentialController }) {
  // 两个框**永远是空的**（只进不出：契约不回显任何凭据字段）。
  // 刻意不接受任何初值 —— 没有「已存的值」这回事，也就没有回填的入口。
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  /** 本地校验出来的原因（读契约 schema 得到的那句话），与服务端那条是两条来源 */
  const [validationError, setValidationError] = useState<string | null>(null)
  /** 删除是不可逆的，所以要点两下（第二下才是真的删） */
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const submit = credential.submit

  /** 只有**已录入**时才拿得到「删除凭据」这个动作 */
  const configured = credential.state.kind === 'ready' && credential.state.data.configured

  function clearError(): void {
    setValidationError(null)
    if (credential.errorMessage !== null) credential.dismissError()
  }

  async function handleSubmit(): Promise<void> {
    /*
     * 本地校验读**契约的 schema**（服务端的 `zValidator` 用的就是这一份），
     * 报错文案逐字取 zod 的 issue —— 不手写一遍「学号不能为空」。
     * 手写就是同一语义的第二份实现，两份必然有一天漂移（见 `LoginPage` 的说明）。
     */
    const parsed = putFudanCredentialRequestSchema.safeParse({ username, password })
    if (!parsed.success) {
      setValidationError(parsed.error.issues[0]?.message ?? '请求参数不符合约定')
      return
    }
    setValidationError(null)
    await submit.run(async () => {
      const ok = await credential.save(parsed.data)
      // 成功了才抹掉上一条原因，并收起表单（那一行随即变成「已录入」）
      if (ok) credential.closeForm()
      return ok
    })
  }

  async function handleDelete(): Promise<void> {
    setDeleting(true)
    try {
      await submit.run(async () => {
        const ok = await credential.remove()
        if (ok) credential.closeForm()
        return ok
      })
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className={styles.panel}>
      <form
        className={styles.form}
        onSubmit={(event) => {
          // 回车提交走这里 —— 两个框的表单不该要求非得用鼠标点那一下
          event.preventDefault()
          void handleSubmit()
        }}
      >
        <Field label="学号">
          <input
            className={`field ${styles.input}`}
            value={username}
            onChange={(event) => {
              setUsername(event.target.value)
              clearError()
            }}
            placeholder={configured ? '重新输入才能保存' : '教务系统登录用的学号'}
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-label="学号"
            disabled={submit.busy}
            autoFocus
          />
        </Field>

        <Field label="密码">
          <input
            className={`field ${styles.input}`}
            type="password"
            value={password}
            onChange={(event) => {
              setPassword(event.target.value)
              clearError()
            }}
            // 已录入时也**不回显**：要换密码就整个重填一次（placeholder 说的是这件事）
            placeholder={configured ? '重新输入才能保存' : undefined}
            autoComplete="new-password"
            aria-label="密码"
            disabled={submit.busy}
          />
        </Field>

        <div className={styles.footer}>
          <p className={styles.hint}>保存后用于同步课表、考试和作业。</p>

          <FormError message={validationError ?? credential.errorMessage ?? submit.error} />

          <div className={styles.actions}>
            <button type="submit" className="btn-primary" disabled={submit.busy}>
              {submit.busy && !deleting ? '保存中…' : '保存凭据'}
            </button>
            <button
              type="button"
              className="btn-quiet"
              onClick={credential.closeForm}
              disabled={submit.busy}
            >
              取消
            </button>

            {/* 删除只在**已录入**时出现 —— 没录入的时候没有东西可删 */}
            {configured &&
              (confirmingDelete ? (
                <>
                  <span className={styles.confirmHint}>删掉后要重新录入才能同步。</span>
                  <button
                    type="button"
                    className={styles.danger}
                    onClick={() => void handleDelete()}
                    disabled={submit.busy}
                  >
                    {deleting ? '删除中…' : '确认删除'}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={styles.danger}
                  onClick={() => setConfirmingDelete(true)}
                  disabled={submit.busy}
                >
                  删除凭据…
                </button>
              ))}
          </div>
        </div>
      </form>
    </div>
  )
}
