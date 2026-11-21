import { useState } from 'react'
import { loginRequestSchema, registerRequestSchema } from '@tm/shared/contracts'
import { useAppSnapshot, useRuntime } from '../app/runtime.js'
import { AUTH_ERROR_ID } from '../data/query/types.js'
import { useSubmitState } from '../components/Dialog.js'
import styles from './LoginPage.module.css'

/**
 * 登录 / 注册 —— 形态取自 `time-manager-prototypes/auth.html` 的方案 A
 * （第 1 节浅色登录态 + 第 2 节暗色注册态），用户已批准，构成为：
 *
 *   居中单列（360 宽，**不套卡片、直接落在背景上**）→ 应用名 → 用户名 / 密码
 *   → 主按钮 → 底部一行文字链接切换
 *
 * ## 与原型的三处出入（**都是用户明确要求的**，不是漏抄）
 *
 *   1. **注册态没有「邀请码」那一格**（2026-09-14 用户决定）。契约
 *      `registerRequestSchema` 已经把 `inviteCode` 去掉（见那里的注释），
 *      注册态就是**用户名 / 密码两格 + 「注册并登录」**。
 *   2. **不套卡片**：原型是一张有底有框的卡，用户要求「外面不要加一个大框，
 *      好丑，就融入背景就好了」—— 所以这里没有 `card` 类，见下面的表单标签。
 *   3. **主按钮文案**：「注册并进入」→「**注册并登录**」（用户原话）。
 *      焦点样式照全局那套不动，只把轮廓向内收 2px 与输入框自己的蓝边框重合
 *      （见 `LoginPage.module.css` 的 `.input:focus-visible`）。
 *
 * ## 登录与注册是两个动作，绝不合并（用户原话：「避免输错用户名」）
 *
 * 合并成一个「进入」入口的后果是具体的：用户名打错一个字母**不会报错**，
 * 而是默默建出一个新账号，用户看到空列表会以为「我的数据没了」。
 * 所以这里有两个明确的动作，切换是**底部那行文字链接**，且：
 *
 *   - 「登录」走 `client.login()` —— 服务端的 `POST /auth/login` **不建号**，
 *     用户名不存在与密码不对都回同一条 401；
 *   - 「注册」走 `client.register()` —— 用户名已被占用就报错，绝不顶掉别人的号。
 *
 * ## 本地校验为什么读契约的 schema，而不是自己写一遍长度
 *
 * 长度这类规则**已经有一份事实源**：`@tm/shared/contracts` 的
 * `registerRequestSchema` / `loginRequestSchema`（服务端的 `zValidator`、
 * 假数据源的 `assertRequest` 用的都是它）。这里再手写一份条件判断，
 * 就是同一语义的第二份实现 —— 两份必然有一天漂移，
 * 而漂移的表现是「界面上说能过、服务端 400」。
 *
 * 所以本地校验就是 `safeParse` 一次，报错文案**逐字取 zod 的 issue 原文**，
 * 与服务端 400 带回来的那句话是同一句。**契约里去掉哪一条约束，这里就自动
 * 不再拦哪一条** —— 这正是它读 schema 而不是自己写条件的意思。
 *
 * 一个**已经发生过**的例子：注册的用户名 / 密码长度门槛（原 ≥3 / ≥8）
 * 2026-09-14 被用户要求去掉，契约里改掉 `min(...)` 之后，这一页
 * **逻辑一行都不用改**就不再拦短用户名了 —— 那行「至少 3 位」的 placeholder
 * 是另外手动删的（它写死在 JSX 里，不是从 schema 来的）。
 * 后来用户又要求把「不能为空」补回来，同样是改契约一处（`min(1)`），
 * 这一页的校验与提示文案**自动跟着变**，因为它们读的就是那份 schema。
 *
 * ⚠️ 本地校验只是**省一次往返**，不是安全边界：它拦下的东西服务端仍会照拦。
 * 反过来，它放过去的东西（如用户名重复）也只有服务端知道 —— 所以两边都要有。
 *
 * ## 错误显示
 *
 * 服务端拒绝的原因由数据层放进 `snapshot.writeErrors` 里 id 为 `AUTH_ERROR_ID`
 * 的那一条（`queryClient.changeSession` 就是这么写的），这里**只读它、原样显示**：
 * 那句文本已经带了「登录失败：」/「注册失败：」的前缀，界面上**不再加第二遍**。
 * 用的是 `--c-danger`（失败），**不是 `--c-warning`** ——
 * 黄底留给真正的异常（见 §二·六 的核对项）。
 */

type Mode = 'login' | 'register'

/** 单个字段的行内错误。**只有这两个字段**，不编第三个 */
type CredentialField = 'username' | 'password'

export function LoginPage() {
  const { client } = useRuntime()
  const snapshot = useAppSnapshot()
  const submit = useSubmitState()

  const [mode, setMode] = useState<Mode>('login')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  /** 本地校验出来的字段级错误（提交前就提示），与服务端那条是两条不同的来源 */
  const [fieldError, setFieldError] = useState<Partial<Record<CredentialField, string>>>({})
  /**
   * 密码是否明文显示。
   *
   * **只在这一次挂载里有效**（不落任何存储）—— 它是个临时的查看开关，
   * 不是偏好设置。切模式、刷新都不保留。
   */
  const [showPassword, setShowPassword] = useState(false)
  /**
   * 密码框里**有没有内容** —— 决定那个「显示 / 隐藏」按钮出不出现。
   *
   * 用户 2026-09-14 要求：「**要输入密码才显示那个按钮，不要一直摆在那**」。
   * 空框上摆一个点了没用的按钮，既占地方又让人以为那格已经有东西了。
   */
  const hasPassword = password.length > 0
  /** 数据层记下的鉴权失败原因。**只读 `AUTH_ERROR_ID` 这一条** */
  const authError =
    snapshot.writeErrors.find((error) => error.id === AUTH_ERROR_ID)?.message ?? null

  /**
   * 改模式就清掉上一次那条服务端错误。
   *
   * 不清的后果很具体：注册时用户名被占用（「这个用户名已经被使用了」）→
   * 切到登录 → 那条提示还挂在表单里，说的却是另一件事。
   *
   * （表单本身的字段值**刻意不清** —— 多数人是先把用户名敲好、试了登录
   * 才想起来还没账号，把用户名抹掉等于让他再敲一遍。）
   */
  function switchMode(): void {
    client.dismissWriteError(AUTH_ERROR_ID)
    setFieldError({})
    setMode(mode === 'login' ? 'register' : 'login')
  }

  /** 提交：先本地校验，再交给数据层的两个动作之一 */
  async function handleSubmit(): Promise<void> {
    const schema = mode === 'login' ? loginRequestSchema : registerRequestSchema
    const parsed = schema.safeParse({ username, password })
    if (!parsed.success) {
      setFieldError(firstIssuePerField(parsed.error.issues))
      return
    }
    setFieldError({})
    /*
     * ⚠️ **这里刻意不抹掉上一条错误**（2026-09-14 用户实测后要求）。
     *
     * 原来这里有一句 `dismissWriteError(AUTH_ERROR_ID)`，注释写的是
     * 「重试前先抹掉上一次那条：否则请求还没回来，旧原因还挂在那里」。
     * 那句话听起来合理，**实测是错的**：密码错的时候反复点「登录」，
     * 错误提示会**消失几毫秒再出现，来回闪** —— 因为每次提交都先抹一次、
     * 失败后又写回来。用户原话：「弹来弹去不好看，应该要一直不消失」。
     *
     * 正确的是：**错误一直挂到「下一次真的成功了」或者「用户改了输入/切了模式」**。
     * 改输入和切模式时清除错误，首次挂载保留服务端登出失败的原因。
     * 失败重试期间它一直可见，成功登录再由数据层清除。
     */
    await submit.run(() => client[mode](parsed.data))
  }

  const busy = submit.busy

  return (
    <div className={styles.wrap}>
      <form
        /*
         * ⚠️ **刻意不写全局的 `card` 类**。
         *
         * 原型方案 A 是一张 `--c-card` 底 + `--c-hairline` 边框的卡；
         * 用户看过落地效果后要求「登录界面外面不要加一个大框，好丑，就融入背景就好了」，
         * 所以字段直接落在纸面 `--c-paper` 上 —— 这里只有 `styles.panel`
         * （宽度 + 纵向节奏），一个视觉属性都没有。
         */
        className={styles.panel}
        onSubmit={(event) => {
          // 回车提交走这里 —— 登录框不该要求用户非得用鼠标点那一下
          event.preventDefault()
          void handleSubmit()
        }}
      >
        <h1 className={styles.brand}>Time Manager</h1>

        <label className="fld">
          <span className={styles.label}>用户名</span>
          <input
            className={`field ${styles.input}`}
            value={username}
            onChange={(event) => {
              setUsername(event.target.value)
              client.dismissWriteError(AUTH_ERROR_ID)
            }}
            /*
             * **没有 placeholder。** 原来注册态里写的是「至少 3 位」，
             * 用户 2026-09-14 明确要求去掉。
             *
             * 同时**长度下限也已从契约里去掉**（用户原话：「这种限制要彻彻底底地去掉」）：
             * `registerRequestSchema` 现在没有 3 位 / 8 位那类门槛，1 位用户名也能注册。
             * 但**「不能为空」留着** —— 这是用户紧接着实测出来的要求
             * （「怎么用户名和密码都不填就直接注册并登录了？应该有和登录界面一样的
             * 『用户名不能为空』提示」）。空串提交时下面会出现一行红字，
             * 文案就是契约里那句「用户名不能为空」，与登录时是同一句。
             */
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-label="用户名"
            aria-invalid={fieldError.username !== undefined}
            disabled={busy}
            autoFocus
          />
          {fieldError.username !== undefined && (
            <span className={styles.fieldError}>{fieldError.username}</span>
          )}
        </label>

        <label className="fld">
          <span className={styles.label}>密码</span>
          {/*
           * 「显示 / 隐藏密码」是自绘的（2026-09-14 用户要求）。
           *
           * 为什么必须自绘：**Chrome 根本不给 `input[type=password]` 加显示按钮**
           * （那是 Edge 的 `::-ms-reveal`）。所以同一个页面在 Edge 里能看到一个眼睛图标、
           * 在 Chrome 里没有 —— 用户记的「之前有」是浏览器自带的那个，换了浏览器就没了。
           * 自绘之后两端一致，也不依赖浏览器行为。
           *
           * 用的是 `type="button"`：它在一个 `<form>` 里，不写就会变成提交按钮。
           */}
          <span className={styles.passwordWrap} data-has-button={hasPassword}>
            <input
              className={`field ${styles.input}`}
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={(event) => {
                setPassword(event.target.value)
                client.dismissWriteError(AUTH_ERROR_ID)
              }}
              /* 同上：原来注册态里的「至少 8 位」已按要求去掉，框里不再有提示文字 */
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              aria-label="密码"
              aria-invalid={fieldError.password !== undefined}
              disabled={busy}
            />
            {hasPassword && (
              <button
                type="button"
                className={styles.reveal}
                onClick={() => setShowPassword((shown) => !shown)}
                aria-label={showPassword ? '隐藏密码' : '显示密码'}
                aria-pressed={showPassword}
                disabled={busy}
              >
                {/*
                 * ⚠️ **用图标，不用文字**（2026-09-14 用户要求：「不要用文字啊，很丑，要用那个通常的图标」）。
                 *
                 * 用的是**内联 SVG**，不引图标库 —— 与项目里「现在时刻线」那个 T 形同一个做法
                 * （`global.css` 的注释明确写着不引 UI 组件库）。`stroke="currentColor"`
                 * 让它跟着按钮的文字色走，浅色 / 暗色自动各取各的令牌。
                 *
                 * 两个图形：**明文时画带斜杠的眼睛**（点它回到隐藏），**隐藏时画普通的眼睛**。
                 * 这是各家浏览器的通行画法，用户不用学。
                 */}
                {showPassword ? (
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path
                      d="M2 8s2.4-4 6-4 6 4 6 4-2.4 4-6 4-6-4-6-4Z"
                      stroke="currentColor"
                      strokeWidth="1.4"
                    />
                    <circle cx="8" cy="8" r="1.8" stroke="currentColor" strokeWidth="1.4" />
                    <path
                      d="M3 13 13 3"
                      stroke="currentColor"
                      strokeWidth="1.4"
                      strokeLinecap="round"
                    />
                  </svg>
                ) : (
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path
                      d="M2 8s2.4-4 6-4 6 4 6 4-2.4 4-6 4-6-4-6-4Z"
                      stroke="currentColor"
                      strokeWidth="1.4"
                    />
                    <circle cx="8" cy="8" r="1.8" stroke="currentColor" strokeWidth="1.4" />
                  </svg>
                )}
              </button>
            )}
          </span>
          {fieldError.password !== undefined && (
            <span className={styles.fieldError}>{fieldError.password}</span>
          )}
        </label>

        {authError !== null && (
          /*
           * ⚠️ **不加前缀。** 数据层的 `changeSession` 写进 `writeErrors` 的文本
           * 已经带了「登录失败：」/「注册失败：」（见 `queryClient.changeSession`），
           * 这里再加一次就会渲染成「登录失败：登录失败：用户名或密码不正确」——
           * 实测踩到过（第一版就是这么写的）。前缀归数据层，界面只负责显示。
           */
          <p className={styles.error} role="alert">
            {authError}
          </p>
        )}

        {/*
          ⚠️ **按钮文案在提交期间不变**（2026-09-14 用户要求）。
          原来忙时显示「登录中…」/「注册中…」，用户原话：
          「登录界面不要有『登录中』的显示，很快的」。
          `disabled={busy}` 保留 —— 它防的是**重复提交**（连点两下建两个号），
          那是功能，不是提示；去掉的是那行会闪的文案。
        */}
        <button type="submit" className={`btn-primary ${styles.submit}`} disabled={busy}>
          {mode === 'login' ? '登录' : '注册并登录'}
        </button>

        {import.meta.env.DEV && (
          <div className={styles.foot}>
            {mode === 'login' ? '还没有账号？' : '已经有账号了？'}
            <button type="button" className="btn-plain" disabled={busy} onClick={switchMode}>
              {mode === 'login' ? '注册' : '登录'}
            </button>
          </div>
        )}
      </form>
    </div>
  )
}

/**
 * 把 zod 的 issue 列表收成「每个字段第一条」。
 *
 * 为什么一个字段只显示一条：用户名上同时挂着「最多 64 个字符」这类约束，
 * 将来还可能再加一条，用户看到两句话叠在一起只会以为界面坏了。
 * 改了他自然会再看到下一条。
 *
 * `path[0]` 不是我们认识的字段时**丢掉**（不是塞进某一格）：
 * schema 将来多了字段而我们没加框，那种错误不该被伪装成用户名的问题。
 */
function firstIssuePerField(
  issues: readonly { path: readonly PropertyKey[]; message: string }[],
): Partial<Record<CredentialField, string>> {
  const result: Partial<Record<CredentialField, string>> = {}
  for (const issue of issues) {
    const field = issue.path[0]
    if (field !== 'username' && field !== 'password') continue
    if (result[field] !== undefined) continue
    result[field] = issue.message
  }
  return result
}
