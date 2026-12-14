import {
  CONTRACT_SCHEMA_VERSION,
  credentialStatusResponseSchema,
  currentUserSchema,
  eventResponseSchema,
  eventRowSchema,
  goalResponseSchema,
  goalRowSchema,
  listEventsResponseSchema,
  listGoalsResponseSchema,
  listMarkersResponseSchema,
  listTasksResponseSchema,
  loginRequestSchema,
  loginResponseSchema,
  occurrenceId,
  putFudanCredentialRequestSchema,
  registerRequestSchema,
  syncStatusResponseSchema,
  currentSemesterResponseSchema,
  taskResponseSchema,
  taskRowSchema,
  triggerSyncResponseSchema,
  type CalendarMarker,
  type CreateEventRequest,
  type CreateGoalRequest,
  type CreateTaskRequest,
  type CredentialStatus,
  type CredentialStatusResponse,
  type CurrentUser,
  type EventOccurrence,
  type EventResponse,
  type EventRow,
  type Failure,
  type GoalResponse,
  type GoalRow,
  type JobRun,
  type ListEventsQuery,
  type ListEventsResponse,
  type ListGoalsResponse,
  type ListMarkersQuery,
  type ListMarkersResponse,
  type CurrentSemesterResponse,
  type ListTasksQuery,
  type ListTasksResponse,
  type LoginRequest,
  type LoginResponse,
  type OccurrenceDeleteRequest,
  type OccurrencePatchRequest,
  type PutFudanCredentialRequest,
  type RegisterRequest,
  type SyncStatusResponse,
  type TaskResponse,
  type TaskRow,
  type TriggerSyncResponse,
  type UpdateEventRequest,
  type UpdateGoalRequest,
  type UpdateTaskRequest,
} from '@tm/shared/contracts'
import { addDays, type Clock } from '../../domain/time.js'
import { applyExceptions, expandOccurrences, type OccurrenceException } from '@tm/shared/recurrence'
import type { CallOptions, ConflictDetail, DataSource, EventMutationResult } from '../types.js'
import { ApiRequestError } from '../http/errors.js'
import { buildFixture, fakeUuid, type FixtureEvent } from './fixtures.js'

/**
 * 假数据源 —— 与真接口实现**同一个 `DataSource` 接口**。
 *
 * 三条设计规则（这不是随手写的 stub）：
 *
 *   1. **所有返回值都过一遍契约校验**（`...schema.parse(...)`）。假数据自己就
 *      不可能「偷偷不像契约」——它一旦漂移，界面立刻报 `ContractViolationError`，
 *      和真接口的行为一致。
 *   2. **它遵守与真服务端相同的规则**：乐观更新的冲突检测、软删除、
 *      「用户改过就不覆盖」的标记、唯一性。这样界面上的乐观更新逻辑
 *      在假数据上就已经被真实检验过，而不是等接真接口才发现。
 *   3. **它如实暴露自身的局限**（见下面的 `MOCK_LIMITATIONS`），不假装完整。
 *   4. **重复日程走真实的展开实现**（`@tm/shared/recurrence`，与服务端、移动端
 *      同一份）。**绝不自己写一份「大致能用」的展开** —— 那就成了第二份实现，
 *      而两份必然漂移。顺带的好处：这个库在浏览器里的行为因此被真实验证。
 */

/**
 * 假数据源的已知局限。**界面必须把它显示出来**（见 `MockDataBanner`），
 * 不允许让人以为看到的是完整行为。
 *
 * ⚠️ 这里原来还写着「重复日程只显示第一条」—— 已经**不成立**了：
 * `listEvents` 现在用 `@tm/shared/recurrence` 做真实展开。
 * 文案与行为不一致本身就是一种撒谎，所以要跟着改。
 */
export const MOCK_LIMITATIONS = [
  '这是演示数据，不是从复旦教务抓来的。',
  '数据只存在内存里，刷新页面后恢复初始状态。',
  '单次修改（例外行）按**新时刻**决定它落在哪个查询窗口：把一次发生挪到别的月份后，' +
    '它在原来那个窗口里就不再出现。真服务端应当由展开器统一处理这一点。',
  '账号表在内存里：**刷新页面后注册过的账号就没了**，只有本次会话内建的账号能再登录一次。' +
    '密码没有加盐哈希、也没有恒定时间比较 —— 这是假数据源，**不是**可以照抄的鉴权实现。' +
    '（要账号真的落库、刷新不丢，用真后端：网址加 `?source=http`。）',
  '复旦凭据在假数据源里只存在内存中、**没有加密**（真服务端是 AES-256-GCM 落库），' +
    '刷新页面即回到「未录入」。',
] as const

/**
 * 假数据源工厂。
 *
 * 与真接口实现同一个 `DataSource` 接口，所以切换只发生在 `data/source.ts`
 * 一处，组件里没有 `if (mock)`。
 */
export function createMockApiClient(clock: Clock): DataSource {
  return new MockApiClient(clock)
}

async function feishuUnavailable(): Promise<never> {
  throw new Error('演示数据不连接飞书')
}

export class MockApiClient implements DataSource {
  // 演示数据源不连接模型，不能用示例回答冒充真实执行。
  readonly feishu: DataSource['feishu'] = {
    async settings() {
      return { configured: false, authorization: 'disconnected', subscriptions: [] }
    },
    authorize: feishuUnavailable,
    groups: feishuUnavailable,
    subscribe: feishuUnavailable,
    unsubscribe: feishuUnavailable,
    disconnect: feishuUnavailable,
  }

  readonly assistant: DataSource['assistant'] = {
    confirmFeishuChange: feishuUnavailable,
    async confirmSchoolIntake() {
      throw new Error('演示数据没有可确认的教务安排')
    },
    schoolInventory: async () => {
      throw new Error('请连接真实服务读取学校作业清单')
    },
    schoolSubmission: async () => {
      throw new Error('演示数据源不能提交学校作业')
    },
    openSchoolFile: async () => {
      throw new Error('请连接真实服务打开审核原件')
    },
    conversations: async () => {
      throw new Error('请连接真实服务使用主题会话')
    },
    createConversation: async () => {
      throw new Error('请连接真实服务使用主题会话')
    },
    reviseAutomation: async () => {
      throw new Error('请连接真实服务使用自动规则')
    },
    openAutomation: async () => {
      throw new Error('请连接真实服务使用自动规则')
    },
    revokeAutomation: async () => {
      throw new Error('请连接真实服务使用自动规则')
    },
    devices: async () => {
      throw new Error('演示数据源不提供设备，请切换到服务端数据。')
    },
    selectLocalWorkspace: async () => {
      throw new Error('请连接真实服务选择本机目录')
    },
    setLocalWorkspacePolicy: async () => {
      throw new Error('请连接真实服务更改工作目录权限')
    },
    upload: async () => {
      throw new Error('演示数据源不接收文件，请切换到服务端数据。')
    },
    permission: async () => {
      throw new Error('演示数据源不提供执行授权，请切换到服务端数据。')
    },
    conversation: async () => {
      throw new Error('演示数据源不提供助手，请切换到服务端数据。')
    },
    send: async () => {
      throw new Error('演示数据源不提供助手，请切换到服务端数据。')
    },
    get: async () => {
      throw new Error('演示数据源不提供助手，请切换到服务端数据。')
    },
    revise: async () => {
      throw new Error('演示数据源不提供助手，请切换到服务端数据。')
    },
    apply: async () => {
      throw new Error('演示数据源不提供助手，请切换到服务端数据。')
    },
    dismiss: async () => {
      throw new Error('演示数据源不提供助手，请切换到服务端数据。')
    },
    edit: async () => {
      throw new Error('演示数据源不提供助手，请切换到服务端数据。')
    },
    stop: async () => {
      throw new Error('演示数据源不提供助手，请切换到服务端数据。')
    },
    undo: async () => {
      throw new Error('演示数据源不提供助手，请切换到服务端数据。')
    },
    credential: async () => {
      throw new Error('演示数据源不保存 AI 凭据，请切换到服务端数据。')
    },
    saveCredential: async () => {
      throw new Error('演示数据源不保存 AI 凭据，请切换到服务端数据。')
    },
    deleteCredential: async () => {
      throw new Error('演示数据源不保存 AI 凭据，请切换到服务端数据。')
    },
  }
  private events: FixtureEvent[]
  private tasks: TaskRow[]
  private goals: GoalRow[]
  private readonly markers: CalendarMarker[]
  private jobRun: JobRun
  private readonly failures: Failure[]
  private readonly deleted = new Set<string>()
  private nextId = 1000
  /**
   * `occurrence_cancelled = true` 的例外行 id（「这一次不上了」）。
   *
   * 数据库里那是一个**列**（`apps/server/src/db/schema.ts` 的 `occurrenceCancelled`），
   * 而契约的 `eventRowSchema` **没有**把它暴露出来（客户端读不到它、也不需要读：
   * 被取消的那一次根本不会出现在展开结果里）。所以假数据源用一个集合镜像那一列。
   */
  private readonly cancelledOccurrences = new Set<string>()
  /**
   * **锚点对不上任何一次发生**的例外行 id（见 `listEvents`）。
   *
   * 契约的 `listEventsResponseSchema` 里没有承载它的字段，所以它只留在这里
   * 供开发时查看 —— 真服务端需要一个出口把这件事报给用户（已写进交接说明）。
   */
  readonly staleExceptions: string[] = []
  /** 逻辑时钟：每次写入递增 1 秒，好让冲突检测有真实的「服务端版本更新」可言 */
  private logicalNowMs = new Date('2026-09-12T21:00:00.000Z').getTime()

  /**
   * 内存里的「当前用户」—— **初始为未登录**（`null`）。
   *
   * 与真服务端对齐的是**语义**（未登录 `currentUser` 为 `null`），不是存储方式：
   * 真服务端是 `sessions` 表 + `httpOnly` Cookie，这里只是进程内的一个字段。
   */
  private user: CurrentUser | null = null

  /**
   * 本次会话内建出来的账号：**小写用户名 → { 用户行, 密码原文 }**。
   *
   * ⚠️ 这只是为了如实实现「用户名已存在但密码不对 → 401，绝不自动建号」这条硬底线
   * —— 没有它，假数据源就分不清「新用户名」与「老用户名打错了」，
   * 而界面一旦习惯了「随便输都能进」，接真服务端时就会撞上一条从没见过的 401。
   *
   * **明文存密码是刻意的、也只允许出现在假数据源里**：真服务端的 scrypt 哈希与
   * 恒定时间比较在 `apps/server/src/services/auth.ts`，这里一行都不照抄 ——
   * 抄一份「看起来像」的鉴权实现比不写更危险。
   */
  private readonly accounts = new Map<string, { user: CurrentUser; password: string }>()

  /** 假数据源自己的用户 id 序号（与 fixture 的 id 序列分开，避免撞号） */
  private nextUserId = 1

  /**
   * 内存里的复旦教务凭据 —— **只进不出**。
   *
   * 这里确实存了学号与密码（真服务端是把这两样加密落库），但**没有任何代码路径
   * 会把它们读出来**：三个凭据方法里只有 `fudanCredentialStatus` 碰这个字段，
   * 而它只输出「配了没有 + 什么时候更新的」（`fudanStatus()`）。
   * 所以「读接口不回显任何凭据字段」这条纪律在假数据源上**同样成立** ——
   * `data/fudanCredential.test.ts` 直接钉住了返回值的键集合。
   *
   * ⚠️ 明文存内存是假数据源的局限（真服务端是 AES-256-GCM），已写进
   * `MOCK_LIMITATIONS` 显示在界面上，不假装它也是加密的。
   */
  private fudanCredential: { username: string; password: string; updatedAt: string } | null = null

  constructor(private readonly clock: Clock) {
    const today = clock.businessDate(new Date())
    const fixture = buildFixture(clock, today)
    this.events = fixture.events
    this.tasks = fixture.tasks
    this.goals = fixture.goals
    this.markers = fixture.markers
    this.jobRun = fixture.jobRun
    this.failures = fixture.failures
  }

  /** 模拟网络延迟，好让加载态、骨架屏、乐观更新都能被真实看到 */
  private async tick(options?: CallOptions): Promise<void> {
    if (options?.signal?.aborted) {
      throw new DOMException('请求已取消', 'AbortError')
    }
    await new Promise((resolve) => setTimeout(resolve, 60))
    if (options?.signal?.aborted) {
      throw new DOMException('请求已取消', 'AbortError')
    }
  }

  private stamp(): string {
    this.logicalNowMs += 1000
    return new Date(this.logicalNowMs).toISOString()
  }

  private id(): string {
    return fakeUuid(this.nextId++)
  }

  private notFound(what: string): ApiRequestError {
    // 与服务端一致：不区分「不存在」与「无权访问」
    return new ApiRequestError(`${what}不存在`, { status: 404, code: 'not_found' })
  }

  /**
   * 源记录 → `EventRow`，**并过一遍契约校验**。
   *
   * 用 `parse` 而不是 `as` 断言：断言会让不合契约的假数据悄悄流到界面上，
   * 而假数据的价值恰恰在于「让界面提前经历与真接口一样严格的校验」。
   * 校验失败会抛出，错误信息里直接指出是哪个字段 —— 那是 fixture 写错了。
   */
  private toEventRow(row: FixtureEvent): EventRow {
    return eventRowSchema.parse(row)
  }

  /**
   * 例外行 → 展开器要的 `OccurrenceException`。
   *
   * `recurrenceId` 就是**锚点**（那一次的**原始**时刻）。为 `null` 说明这条行
   * 不是例外行 —— 那是数据错误，调用方只对 `seriesId !== null` 的行调它。
   */
  private toOccurrenceException(row: FixtureEvent): OccurrenceException {
    if (row.seriesId === null || row.recurrenceId === null) {
      throw new Error(`日程 ${row.id} 不是例外行（seriesId / recurrenceId 为空），不能当例外合并`)
    }
    if (row.startAt === null || row.durationMin === null) {
      throw new Error(`例外行 ${row.id} 没有时刻或时长，无法合并`)
    }
    return {
      id: row.id,
      recurrenceAt: new Date(row.recurrenceId),
      cancelled: this.cancelledOccurrences.has(row.id),
      startAt: new Date(row.startAt),
      durationMin: row.durationMin,
    }
  }

  /** 按 `(seriesId, recurrenceId)` 找那条例外行（与数据库的唯一索引同口径） */
  private findException(seriesId: string, recurrenceAtIso: string): FixtureEvent | undefined {
    return this.events.find(
      (row) =>
        !this.deleted.has(row.id) &&
        row.seriesId === seriesId &&
        row.recurrenceId !== null &&
        new Date(row.recurrenceId).getTime() === new Date(recurrenceAtIso).getTime(),
    )
  }

  /**
   * 「这一次」是否真的存在于规则的展开结果里。
   *
   * 不检这一条会怎样：例外行建出来了，但锚点永远匹配不上任何一次发生 ——
   * 用户改了、界面上什么都没变，而库里多了一条**永远看不到**的行。
   * 假数据源与真服务端都该在这里拒绝（真服务端同理由）。
   */
  private assertAnchorIsReal(row: FixtureEvent, recurrenceAtIso: string): void {
    const startAt = row.startAt
    const durationMin = row.durationMin
    if (startAt === null || durationMin === null || row.rrule === null) {
      throw new ApiRequestError('这条日程不重复，没有「某一次发生」可以单独修改', {
        status: 400,
        code: 'validation_failed',
      })
    }
    const anchorMs = new Date(recurrenceAtIso).getTime()
    const expanded = expandOccurrences(
      { id: row.id, startAt, durationMin, rrule: row.rrule, tzid: row.tzid },
      { start: new Date(anchorMs), end: new Date(anchorMs + 1) },
    )
    if (!expanded.some((occ) => occ.recurrenceAt.getTime() === anchorMs)) {
      throw new ApiRequestError(
        `这一次（${recurrenceAtIso}）不在规则的展开结果里，无法单次修改 —— ` +
          `锚点对不上的例外行永远显示不出来，所以这里直接拒绝，不落一条看不见的数据`,
        { status: 400, code: 'validation_failed' },
      )
    }
  }

  /**
   * 源记录是否与窗口**相交**（不是「起点落在窗口内」）。
   *
   * 非重复日程走这里；重复日程交给 `expandOccurrences` —— 它内部会
   * 「向前补窗」以覆盖「起点在窗口前、结束在窗口内」的那一次发生，
   * 比这里的时间比较更完整（见 `@tm/shared/recurrence` 的说明）。
   */
  private overlaps(row: FixtureEvent, from: Date, to: Date): boolean {
    if (row.startAt === null || row.durationMin === null) return false
    const start = new Date(row.startAt)
    const end = new Date(start.getTime() + row.durationMin * 60_000)
    return start.getTime() < to.getTime() && end.getTime() > from.getTime()
  }

  // ── 鉴权（内存里的会话）───────────────────────────────────────────────────

  /**
   * 从一条**已经验过**的记录生成 `LoginResponse`（会话过期时刻 = 现在 + 30 天）。
   *
   * 30 天是服务端的 `SESSION_TTL_MS`（`apps/server/src/services/auth.ts`）——
   * 两处必须是同一个数，否则「假数据上会话永不过期、真服务端第 31 天突然登出」
   * 这类差异要等到很久以后才被发现。
   *
   * ⚠️ **`token` 是假数据源的占位串，不是真会话**：真 token 由服务端签发、
   * 库里只存它的哈希（`apps/server/src/lib/session.ts`）。这里给一个**稳定**的
   * 假串（`mock-token-<用户 id>`）而不是随机值，是为了让「同一用户重复登录拿到
   * 同一个 token」这件事在测试里可断言 —— 它只用来证明这条字段**确实被填了**。
   */
  private signedIn(user: CurrentUser): LoginResponse {
    return loginResponseSchema.parse({
      user,
      expiresAt: new Date(this.logicalNowMs + SESSION_TTL_MS).toISOString(),
      token: `mock-token-${user.id}`,
    })
  }

  /** 建一个账号（只在 `enter` 里，且只在用户名确实不存在时调用） */
  private createAccount(username: string, password: string): CurrentUser {
    const user = currentUserSchema.parse({
      id: fakeUuid(this.nextUserId++),
      username,
      createdAt: new Date(this.logicalNowMs).toISOString(),
    })
    this.accounts.set(username.toLowerCase(), { user, password })
    return user
  }

  /**
   * 按小写用户名找账号。**大小写不敏感** —— 与真服务端
   * （`lower(username)` 唯一索引 + `lower(...)` 查询）同一条规则。
   *
   * 返回建号时用的那**一整行**，所以用户后来用 `Alice` 登录 `alice` 的号时，
   * user 里仍是建号时的 `alice` —— 不把这次输入的大小写悄悄写进去。
   */
  private findAccount(username: string): { user: CurrentUser; password: string } | null {
    const found = this.accounts.get(username.toLowerCase())
    return found ?? null
  }

  // ── 读 ───────────────────────────────────────────────────────────────────

  async listEvents(query: ListEventsQuery, options?: CallOptions): Promise<ListEventsResponse> {
    await this.tick(options)
    const from = new Date(query.from)
    const to = new Date(query.to)

    const instances: ListEventsResponse['instances'] = []

    /**
     * 例外行**不是独立的一次发生** —— 它们是系列里某一次的替身，
     * 由 `applyExceptions` 合并进所属系列。所以先按 `seriesId` 归组。
     *
     * 用 `@tm/shared/recurrence` 的 `applyExceptions` 而不是自己写一份合并：
     * 「同一次发生上挂两条例外行要抛错」「锚点对不上要报 stale」这些规矩
     * 都在那份实现里，三端共用同一份才不会各算各的。
     */
    const exceptionsBySeries = new Map<string, FixtureEvent[]>()
    const rowById = new Map<string, FixtureEvent>()
    for (const row of this.events) {
      if (this.deleted.has(row.id)) continue
      rowById.set(row.id, row)
      if (row.seriesId === null) continue
      const list = exceptionsBySeries.get(row.seriesId) ?? []
      list.push(row)
      exceptionsBySeries.set(row.seriesId, list)
    }

    for (const row of this.events) {
      if (this.deleted.has(row.id)) continue
      // 例外行并入系列，不单独发一条
      if (row.seriesId !== null) continue

      const base = this.toEventRow(row)
      const startAt = base.startAt
      const durationMin = base.durationMin
      if (startAt === null || durationMin === null) continue

      /**
       * ⚠️ **重复日程要走真实的展开引擎**，不是「只显示第一条」。
       *
       * 初版这里对 `rrule` 非空的行只发一条（并把 `rrule` 置空，注释写着
       * 「假数据没有真展开，如实置空」）。后果实测可见：
       * **日历页里课程每周只出现一次**，而演示数据里有 5 门每周重复的课 ——
       * 整个月视图看起来几乎全空。
       *
       * 现在直接用 `@tm/shared/recurrence`，也就是服务端与移动端用的**同一份**
       * 展开实现。好处有两个：界面看到的是真实的重复展开结果（跨月、EXDATE 都对），
       * 而这个库在浏览器里的行为也就顺带被验证了。
       *
       * `expandOccurrences` 在规则非法时**抛错**（铁律：不静默降级）。
       * 演示数据里的规则都是我们自己写的，真抛了就说明数据写错了 ——
       * 让它炸出来，比悄悄少显示几条好。
       */
      const expanded =
        base.rrule === null
          ? this.overlaps(row, from, to)
            ? [
                {
                  startAt: new Date(startAt),
                  durationMin,
                  recurrenceAt: new Date(startAt),
                  exceptionId: null,
                  // 假数据源里"规则直接展开"的发生同样不可能是取消态（真服务端一致）
                  cancelled: false,
                },
              ]
            : []
          : expandOccurrences(
              { id: base.id, startAt, durationMin, rrule: base.rrule, tzid: base.tzid },
              { start: from, end: to },
            )

      const exceptionRows = exceptionsBySeries.get(base.id) ?? []
      const { occurrences, staleExceptionIds } = applyExceptions(
        expanded,
        exceptionRows.map((exception) => this.toOccurrenceException(exception)),
      )
      if (staleExceptionIds.length > 0) {
        /**
         * 锚点对不上任何一次发生的例外行。**绝不吞掉** —— 那条例外的数据还在，
         * 但用户已经看不到它了。假数据源把它记在 `staleExceptions` 上，
         * 让人在开发时看得见（真服务端应当把它放进列表响应里报出去；
         * 契约当前**没有**承载它的字段，这一条已写进交接说明）。
         */
        for (const stale of staleExceptionIds) {
          if (!this.staleExceptions.includes(stale)) this.staleExceptions.push(stale)
        }
      }

      for (const occ of occurrences) {
        // 例外行是**整条替换**：时间之外的字段也从例外行取
        const exceptionRow = occ.exceptionId === null ? undefined : rowById.get(occ.exceptionId)
        const occIso = occ.startAt.toISOString()
        // 窗口判定按**新时刻**再过滤一次：被挪出窗口的那一次不该出现
        const endMs = occ.startAt.getTime() + occ.durationMin * 60_000
        if (endMs <= from.getTime() || occ.startAt.getTime() >= to.getTime()) continue

        instances.push({
          // ⚠️ id 里的时刻是**原始**时刻（`recurrenceAt`），不是新时刻 ——
          // 所以把一次发生挪走之后，它的 id 不变（契约里写死了这一条）
          id: occurrenceId(base.id, occ.recurrenceAt.toISOString()),
          sourceEventId: base.id,
          recurrenceAt: occ.recurrenceAt.toISOString(),
          exceptionId: occ.exceptionId,
          title: exceptionRow?.title ?? base.title,
          description: exceptionRow?.description ?? base.description,
          location: exceptionRow?.location ?? base.location,
          /*
           * `FixtureEvent` 的 `type` 被映射成了普通 `string`（那个映射类型把
           * 所有 string 字段都放宽了），所以这里要收窄一次。整个响应紧接着
           * 过 `listEventsResponseSchema.parse` —— 值不合法会**抛错**，
           * 不会悄悄流到界面上。
           */
          type: (exceptionRow?.type ?? base.type) as EventOccurrence['type'],
          isAllDay: exceptionRow?.isAllDay ?? base.isAllDay,
          isImportant: exceptionRow?.isImportant ?? base.isImportant,
          startAt: occIso,
          durationMin: occ.durationMin,
          tzid: base.tzid,
          rrule: base.rrule,
          source: base.source,
          userModified: base.userModified,
          missingFromSource: base.missingFromSource,
          parentEventId: base.parentEventId,
          parentTaskId: base.parentTaskId,
          /*
           * 准备时段的锚点。**例外行不会改它** —— 例外行是「某一次发生的替身」，
           * 不是准备时段（它的 `forOccurrenceAt` 恒为 `null`，见数据库的
           * `ck_events_prep_anchor`）。
           */
          forOccurrenceAt: exceptionRow?.forOccurrenceAt ?? base.forOccurrenceAt,
          /*
           * ⚠️ 假数据源必须与真服务端**同源**：取消掉的那一次**照样返回**、带 `cancelled: true`，
           * 由客户端从正常视图里滤掉。这里如果偷偷把它丢掉，界面上就**看不出**真假数据源的差别，
           * 「恢复这一次」这条路径在演示模式下会永远测不到。
           */
          cancelled: occ.cancelled,
        })
      }
    }

    instances.sort((a, b) => a.startAt.localeCompare(b.startAt))

    return listEventsResponseSchema.parse({
      instances,
      tzid: this.clock.tzid,
      cachedAt: new Date().toISOString(),
      schemaVersion: CONTRACT_SCHEMA_VERSION,
    })
  }

  async getEvent(id: string, options?: CallOptions): Promise<EventResponse> {
    await this.tick(options)
    const row = this.events.find((e) => e.id === id)
    if (row === undefined || this.deleted.has(id)) throw this.notFound('这条日程')
    return eventResponseSchema.parse({ event: this.toEventRow(row) })
  }

  async listTasks(query: ListTasksQuery, options?: CallOptions): Promise<ListTasksResponse> {
    await this.tick(options)
    const visible = this.tasks.filter((t) => {
      if (query.status === 'all') return true
      if (query.status === 'open') return t.status === 'todo' || t.status === 'in_progress'
      return t.status === query.status
    })
    return listTasksResponseSchema.parse({
      tasks: visible,
      cachedAt: new Date().toISOString(),
      schemaVersion: CONTRACT_SCHEMA_VERSION,
    })
  }

  async listGoals(options?: CallOptions): Promise<ListGoalsResponse> {
    await this.tick(options)
    return listGoalsResponseSchema.parse({
      goals: this.goals,
      cachedAt: new Date().toISOString(),
      schemaVersion: CONTRACT_SCHEMA_VERSION,
    })
  }

  async listMarkers(query: ListMarkersQuery, options?: CallOptions): Promise<ListMarkersResponse> {
    await this.tick(options)
    const year = query.year ?? Number(this.clock.businessDate(new Date()).slice(0, 4))
    return listMarkersResponseSchema.parse({
      markers: this.markers.filter((m) => m.date.startsWith(`${String(year)}-`)),
      year,
      presetVersion: 'demo-1',
      cachedAt: new Date().toISOString(),
      schemaVersion: CONTRACT_SCHEMA_VERSION,
    })
  }

  /**
   * 演示用的「当前学期」。
   *
   * ⚠️ 这是**假数据源**，所以它**编**一份学期出来 —— 这与真实数据源的纪律相反
   * （那边拿不到就返回 `null`，绝不编）。这里编的理由只有一个：
   * 演示模式要能看到「第 N 教学周」这个位置长什么样。
   *
   * 起止日是**按当前日期算的**，不是写死的：今天落在这个学期的第 3 周。
   * 写死日期的话，演示模式过几天就变成「学期已结束」了。
   */
  async currentSemester(options?: CallOptions): Promise<CurrentSemesterResponse> {
    await this.tick(options)
    const today = this.clock.businessDate(new Date())
    const dayOfWeek = new Date(`${today}T00:00:00Z`).getUTCDay() // 0 = 周日
    const startDate = addDays(today, -dayOfWeek - 14) // 两周前的**周日**（复旦的周从周日算）
    const endDate = addDays(startDate, 18 * 7 - 1)

    return currentSemesterResponseSchema.parse({
      semester: {
        externalId: 'demo-semester',
        name: '演示学期',
        startDate,
        endDate,
        weekCount: 18,
        updatedAt: new Date().toISOString(),
      },
      cachedAt: new Date().toISOString(),
      schemaVersion: CONTRACT_SCHEMA_VERSION,
    })
  }

  async syncStatus(options?: CallOptions): Promise<SyncStatusResponse> {
    await this.tick(options)
    return syncStatusResponseSchema.parse({
      lastRun: this.jobRun,
      failures: this.failures,
      running: this.jobRun.status === 'running',
      cachedAt: new Date().toISOString(),
      schemaVersion: CONTRACT_SCHEMA_VERSION,
    })
  }

  // ── 写 ───────────────────────────────────────────────────────────────────

  async createEvent(body: CreateEventRequest, options?: CallOptions): Promise<EventResponse> {
    await this.tick(options)
    const now = this.stamp()

    // 与数据库 CHECK 约束同源的校验。**在假数据上也照做**，
    // 否则界面会养成「提交非法数据也能过」的习惯，接真接口时才炸。
    const type = body.type ?? 'event'
    const parentEventId = body.parentEventId ?? null
    const parentTaskId = body.parentTaskId ?? null
    const forOccurrenceAt = body.forOccurrenceAt ?? null
    const rrule = body.rrule ?? null

    if (type === 'preparation') {
      if ((parentEventId === null) === (parentTaskId === null)) {
        throw new ApiRequestError('准备时段必须且只能有一个父（日程或待办）', {
          status: 400,
          code: 'validation_failed',
        })
      }
      if (parentTaskId !== null && forOccurrenceAt !== null) {
        throw new ApiRequestError('父是待办时，「为哪一次准备」必须为空', {
          status: 400,
          code: 'validation_failed',
        })
      }
      if (parentEventId !== null) {
        const parent = this.events.find((e) => e.id === parentEventId && !this.deleted.has(e.id))
        if (parent === undefined) {
          throw this.notFound('父日程')
        }
        /**
         * ⚠️ **2026-09-14 契约改过两次，假数据源跟着最后一次走**：
         *
         * 1. 原写死「准备时段不许自己重复」→ 拆掉（用户定案「准备日程可以自己重复」）；
         * 2. 现在支持 **B5：父重复 + 准备自己带 `rrule`** ＝「每次都要准备」。
         *
         * 所以这里**只拦数据库真的会拦的形态**，不替服务端多定规则：
         *   - `ck_events_prep_anchor`：`rrule` 与 `forOccurrenceAt` **不能同时有值**
         *   - 「父不重复却带了锚点」：锚点指的是「父的哪一次」，父不重复就没有那一次
         *
         * 而「父重复、既不带锚点也不自己重复」**不拦** —— 那等于「整条系列共用一条准备」，
         * 数据库没有禁止它，拦掉会误伤合法数据（铁律：不许把合法数据当非法拦下）。
         */
        if (forOccurrenceAt !== null && rrule !== null) {
          throw new ApiRequestError(
            '不能同时带「为哪一次准备」和自己的重复规则 —— 数据库的 ck_events_prep_anchor 就是这么定的',
            { status: 400, code: 'validation_failed' },
          )
        }
        if (forOccurrenceAt !== null && parent.rrule === null) {
          throw new ApiRequestError('父日程不重复时，准备时段不该有「为哪一次准备」', {
            status: 400,
            code: 'validation_failed',
          })
        }
      }
    } else if (parentEventId !== null || parentTaskId !== null || forOccurrenceAt !== null) {
      throw new ApiRequestError('只有准备时段可以挂父日程 / 父待办 / 指定为哪一次准备', {
        status: 400,
        code: 'validation_failed',
      })
    }

    const startAt = body.startAt ?? null
    const durationMin = body.durationMin ?? null
    assertTimePair(startAt, durationMin)

    const row: FixtureEvent = {
      id: this.id(),
      type,
      title: body.title,
      description: body.description ?? null,
      isAllDay: body.isAllDay ?? false,
      isImportant: body.isImportant ?? false,
      startAt,
      durationMin,
      location: body.location ?? null,
      // 时区缺省由服务端补业务时区 —— 假数据源与真服务端同一条规则
      tzid: body.tzid ?? this.clock.tzid,
      rrule,
      source: 'manual',
      externalId: null,
      userModified: false,
      missingFromSource: false,
      parentEventId,
      parentTaskId,
      // 新建出来的行不是例外行（例外行只由「只改这一次」产生）
      seriesId: null,
      recurrenceId: null,
      forOccurrenceAt,
      createdAt: now,
      updatedAt: now,
    }
    this.events = [...this.events, row]
    return eventResponseSchema.parse({ event: this.toEventRow(row) })
  }

  async updateEvent(
    id: string,
    body: UpdateEventRequest,
    options?: CallOptions,
  ): Promise<EventMutationResult> {
    await this.tick(options)
    const index = this.events.findIndex((e) => e.id === id)
    const current = index >= 0 ? this.events[index] : undefined
    if (current === undefined || this.deleted.has(id)) throw this.notFound('这条日程')

    // ── 冲突检测：与真服务端同一条规则 ────────────────────────────────────
    // 服务端版本比客户端提交的基线**新** → 返回冲突，**不静默覆盖**。
    if (new Date(current.updatedAt).getTime() > new Date(body.clientUpdatedAt).getTime()) {
      const conflict: ConflictDetail = {
        ok: false,
        server: this.toEventRow(current),
        client: body.clientUpdatedAt,
        fields: diffFields(current, body),
      }
      return { kind: 'conflict', conflict }
    }

    const nextType = body.type ?? current.type

    /*
     * 类型现在**可以改**（2026-09-14 契约修订），但三种破坏性改法必须拦住
     * —— 那不是限制，是数据完整性（`updateEventRequestSchema` 的注释写了三条）。
     * 与真服务端同一套判断，假数据源上也不许绕过。
     */
    if (nextType !== current.type) {
      if (nextType === 'preparation') {
        const children = this.events.filter(
          (e) => !this.deleted.has(e.id) && e.parentEventId === id,
        )
        if (children.length > 0) {
          throw new ApiRequestError(
            `这条日程下面还有 ${String(children.length)} 条准备时段，不能改成「准备」` +
              `—— 那会让它们失去父。请先处理那些准备时段`,
            { status: 409, code: 'state_conflict' },
          )
        }
        const exceptions = this.events.filter((e) => !this.deleted.has(e.id) && e.seriesId === id)
        if (exceptions.length > 0) {
          throw new ApiRequestError(
            `这条系列还有 ${String(exceptions.length)} 条单次修改，不能改成「准备」` +
              `—— 系列不再展开，那些例外会变成孤儿`,
            { status: 409, code: 'state_conflict' },
          )
        }
      } else if (current.parentEventId !== null || current.parentTaskId !== null) {
        throw new ApiRequestError(
          '这是准备时段（挂着父），改成别的类型会违反「不是准备就必无父」的约束；' +
            '接口不提供解除父子关系，所以改不了',
          { status: 409, code: 'state_conflict' },
        )
      }
    }

    // 先算合并后的时间对，**在写入之前**校验 —— 不先写坏再回滚。
    // 这条规则与数据库的 `ck_events_time_pair` 同源，假数据上也照做，
    // 否则界面会养成「提交非法数据也能过」的习惯，接真接口时才炸。
    const nextStartAt = body.startAt === undefined ? current.startAt : body.startAt
    const nextDurationMin = body.durationMin === undefined ? current.durationMin : body.durationMin
    assertTimePair(nextStartAt, nextDurationMin)

    const merged: FixtureEvent = {
      ...current,
      type: nextType,
      title: body.title ?? current.title,
      description: body.description === undefined ? current.description : body.description,
      // 与真服务端同一条 PATCH 语义：不传 = 不改，传 null = 清空
      location: body.location === undefined ? current.location : body.location,
      isAllDay: body.isAllDay ?? current.isAllDay,
      isImportant: body.isImportant ?? current.isImportant,
      startAt: nextStartAt,
      durationMin: nextDurationMin,
      tzid: body.tzid ?? current.tzid,
      rrule: body.rrule === undefined ? current.rrule : body.rrule,
      userModified: true,
      updatedAt: this.stamp(),
    }

    this.events = this.events.map((e, i) => (i === index ? merged : e))
    return { kind: 'ok', event: this.toEventRow(merged) }
  }

  async deleteEvent(
    id: string,
    clientUpdatedAt: string,
    options?: CallOptions,
  ): Promise<EventMutationResult> {
    await this.tick(options)
    const current = this.events.find((e) => e.id === id)
    if (current === undefined || this.deleted.has(id)) throw this.notFound('这条日程')

    if (new Date(current.updatedAt).getTime() > new Date(clientUpdatedAt).getTime()) {
      return {
        kind: 'conflict',
        conflict: {
          ok: false,
          server: this.toEventRow(current),
          client: clientUpdatedAt,
          fields: [],
        },
      }
    }

    // 软删除（与真服务端一致），并级联隐藏它的准备时段与例外行 ——
    // 与数据库 `series_id` 那条自引用外键上的级联同语义（应用层级联软删）
    this.deleted.add(id)
    for (const child of this.events) {
      if (child.parentEventId === id || child.seriesId === id) this.deleted.add(child.id)
    }
    return { kind: 'ok', event: null }
  }

  /**
   * **只改这一次** —— upsert 一条例外行。
   *
   * 例外行是一条**完整的 `events` 行**（建时从系列拷一份，然后改）。
   * 「整条替换」而不是「逐字段覆盖」：逐字段覆盖表达不了「这一次地点为空」，
   * 因为 `null` 已经被「继承系列」占用了（`applyExceptions` 的注释里写了这条）。
   */
  async patchOccurrence(
    id: string,
    body: OccurrencePatchRequest,
    options?: CallOptions,
  ): Promise<EventMutationResult> {
    await this.tick(options)
    const series = this.events.find((e) => e.id === id)
    if (series === undefined || this.deleted.has(id)) throw this.notFound('这条日程')
    if (series.seriesId !== null) {
      throw new ApiRequestError('这是一条例外行，不能拿它当系列来单次修改', {
        status: 400,
        code: 'validation_failed',
      })
    }

    // 基线是**源记录**的版本（例外行自己的写入不做乐观锁，见契约里那段如实说明）
    if (new Date(series.updatedAt).getTime() > new Date(body.clientUpdatedAt).getTime()) {
      return {
        kind: 'conflict',
        conflict: {
          ok: false,
          server: this.toEventRow(series),
          client: body.clientUpdatedAt,
          fields: ['occurrence'],
        },
      }
    }

    this.assertAnchorIsReal(series, body.recurrenceAt)

    const anchorMs = new Date(body.recurrenceAt).getTime()
    const existing = this.findException(id, body.recurrenceAt)
    const now = this.stamp()

    const base: FixtureEvent =
      existing ??
      ({
        ...series,
        // 例外行**没有**自己的规则（数据库的 `ck_events_occurrence_rrule` 保证），
        // 也不挂父（它是某一次发生的替身，不是准备时段）
        id: this.id(),
        rrule: null,
        parentEventId: null,
        parentTaskId: null,
        forOccurrenceAt: null,
        seriesId: id,
        recurrenceId: new Date(anchorMs).toISOString(),
        // 没给时间时，这一次的起点就是它的锚点
        startAt: new Date(anchorMs).toISOString(),
        createdAt: now,
        updatedAt: now,
      } satisfies FixtureEvent)

    const cancelled = body.cancelled ?? false
    // 「这一次不上了」只落一个标记，**内容一行不动**（契约：规则本身不动，
    // 源记录也不会被标 userModified，教务照常同步）
    const nextStartAt = cancelled || body.startAt === undefined ? base.startAt : body.startAt
    const nextDurationMin =
      cancelled || body.durationMin === undefined ? base.durationMin : body.durationMin
    assertTimePair(nextStartAt, nextDurationMin)

    const merged: FixtureEvent = {
      ...base,
      title: cancelled ? base.title : (body.title ?? base.title),
      description: cancelled
        ? base.description
        : body.description === undefined
          ? base.description
          : body.description,
      location: cancelled
        ? base.location
        : body.location === undefined
          ? base.location
          : body.location,
      isAllDay: cancelled ? base.isAllDay : (body.isAllDay ?? base.isAllDay),
      isImportant: cancelled ? base.isImportant : (body.isImportant ?? base.isImportant),
      startAt: nextStartAt,
      durationMin: nextDurationMin,
      updatedAt: now,
    }

    if (cancelled) this.cancelledOccurrences.add(merged.id)
    else this.cancelledOccurrences.delete(merged.id)

    this.events =
      existing === undefined
        ? [...this.events, merged]
        : this.events.map((e) => (e.id === merged.id ? merged : e))

    return { kind: 'ok', event: this.toEventRow(merged) }
  }

  /**
   * **撤销单次修改** —— 删掉那条例外行，让这一次回归系列。
   *
   * 例外行一旦建了，没有这个动作就回不去（用户改错了只能删掉整条重建）。
   */
  async deleteOccurrence(
    id: string,
    body: OccurrenceDeleteRequest,
    options?: CallOptions,
  ): Promise<EventMutationResult> {
    await this.tick(options)
    const series = this.events.find((e) => e.id === id)
    if (series === undefined || this.deleted.has(id)) throw this.notFound('这条日程')

    if (new Date(series.updatedAt).getTime() > new Date(body.clientUpdatedAt).getTime()) {
      return {
        kind: 'conflict',
        conflict: {
          ok: false,
          server: this.toEventRow(series),
          client: body.clientUpdatedAt,
          fields: ['occurrence'],
        },
      }
    }

    const existing = this.findException(id, body.recurrenceAt)
    if (existing === undefined) {
      // 与真服务端一致：不存在 / 已被删过一律 404，不泄露「它存在过」
      throw this.notFound('这一次的单独修改')
    }

    this.deleted.add(existing.id)
    this.cancelledOccurrences.delete(existing.id)
    return { kind: 'ok', event: null }
  }
  async createTask(body: CreateTaskRequest, options?: CallOptions): Promise<TaskResponse> {
    await this.tick(options)
    const now = this.stamp()
    const row: TaskRow = {
      id: this.id(),
      title: body.title,
      description: body.description ?? null,
      deadline: body.deadline ?? null,
      location: body.location ?? null,
      isImportant: body.isImportant ?? false,
      status: body.status ?? 'todo',
      source: 'manual',
      externalId: null,
      userModified: false,
      missingFromSource: false,
      createdAt: now,
      updatedAt: now,
    }
    this.tasks = [...this.tasks, row]
    return taskResponseSchema.parse({ task: row })
  }

  async updateTask(
    id: string,
    body: UpdateTaskRequest,
    options?: CallOptions,
  ): Promise<TaskResponse> {
    await this.tick(options)
    const current = this.tasks.find((t) => t.id === id)
    if (current === undefined) throw this.notFound('这条待办')

    if (new Date(current.updatedAt).getTime() > new Date(body.clientUpdatedAt).getTime()) {
      throw new ApiRequestError('这条待办已在别处被修改', {
        status: 409,
        code: 'conflict',
        details: { server: current, clientUpdatedAt: body.clientUpdatedAt },
      })
    }

    const merged: TaskRow = {
      ...current,
      ...(body.title === undefined ? {} : { title: body.title }),
      ...(body.description === undefined ? {} : { description: body.description }),
      ...(body.deadline === undefined ? {} : { deadline: body.deadline }),
      ...(body.location === undefined ? {} : { location: body.location }),
      ...(body.isImportant === undefined ? {} : { isImportant: body.isImportant }),
      ...(body.status === undefined ? {} : { status: body.status }),
      userModified: true,
      updatedAt: this.stamp(),
    }
    // 过一遍契约校验再落库：假数据自己就不可能「偷偷不像契约」。
    // 用校验而不是 `as` 断言 —— 断言会让不合契约的数据悄悄流到界面上。
    const validated = taskRowSchema.parse(merged)
    this.tasks = this.tasks.map((t) => (t.id === id ? validated : t))
    return taskResponseSchema.parse({ task: validated })
  }

  async deleteTask(id: string, _clientUpdatedAt: string, options?: CallOptions): Promise<void> {
    await this.tick(options)
    if (!this.tasks.some((t) => t.id === id)) throw this.notFound('这条待办')
    this.tasks = this.tasks.filter((t) => t.id !== id)
  }

  async createGoal(body: CreateGoalRequest, options?: CallOptions): Promise<GoalResponse> {
    await this.tick(options)
    const now = this.stamp()
    const row: GoalRow = {
      id: this.id(),
      title: body.title,
      description: body.description ?? null,
      targetValue: body.targetValue ?? null,
      currentValue: body.currentValue ?? 0,
      unit: body.unit ?? null,
      createdAt: now,
      updatedAt: now,
    }
    this.goals = [...this.goals, row]
    return goalResponseSchema.parse({ goal: row })
  }

  async updateGoal(
    id: string,
    body: UpdateGoalRequest,
    options?: CallOptions,
  ): Promise<GoalResponse> {
    await this.tick(options)
    const current = this.goals.find((g) => g.id === id)
    if (current === undefined) throw this.notFound('这个目标')

    if (new Date(current.updatedAt).getTime() > new Date(body.clientUpdatedAt).getTime()) {
      throw new ApiRequestError('这个目标已在别处被修改', {
        status: 409,
        code: 'conflict',
        details: { server: current, clientUpdatedAt: body.clientUpdatedAt },
      })
    }

    const merged: GoalRow = {
      ...current,
      ...(body.title === undefined ? {} : { title: body.title }),
      ...(body.description === undefined ? {} : { description: body.description }),
      ...(body.targetValue === undefined ? {} : { targetValue: body.targetValue }),
      ...(body.currentValue === undefined ? {} : { currentValue: body.currentValue }),
      ...(body.unit === undefined ? {} : { unit: body.unit }),
      updatedAt: this.stamp(),
    }
    const validated = goalRowSchema.parse(merged)
    this.goals = this.goals.map((g) => (g.id === id ? validated : g))
    return goalResponseSchema.parse({ goal: validated })
  }

  async deleteGoal(id: string, _clientUpdatedAt: string, options?: CallOptions): Promise<void> {
    await this.tick(options)
    if (!this.goals.some((g) => g.id === id)) throw this.notFound('这个目标')
    this.goals = this.goals.filter((g) => g.id !== id)
  }

  async triggerSync(options?: CallOptions): Promise<TriggerSyncResponse> {
    await this.tick(options)
    const alreadyRunning = this.jobRun.status === 'running'
    if (!alreadyRunning) {
      this.jobRun = {
        ...this.jobRun,
        status: 'running',
        startedAt: new Date().toISOString(),
        finishedAt: null,
        errorSummary: null,
      }
    }
    return triggerSyncResponseSchema.parse({
      jobRunId: this.jobRun.id,
      status: this.jobRun.status,
      alreadyRunning,
    })
  }

  // ── 凭据（复旦教务）──────────────────────────────────────────────────────
  //
  // 与真服务端同源的三点：
  //   1. 路径与语义一一对应（写入 / 读**状态** / 删除），**没有读值的接口**；
  //   2. 请求体过**同一份**契约 schema（服务端是 `zValidator(…, putFudanCredentialRequestSchema)`），
  //      所以「学号不能为空」这类规则是同一句话，不是这里手写一遍；
  //   3. 删「本来就没有」的不报错。
  //
  // 与真服务端**不同源**的一点已如实写在 `MOCK_LIMITATIONS`：没有加密、重启即失。

  async fudanCredentialStatus(options?: CallOptions): Promise<CredentialStatusResponse> {
    await this.tick(options)
    return credentialStatusResponseSchema.parse({ credential: this.fudanStatus() })
  }

  async putFudanCredential(
    body: PutFudanCredentialRequest,
    options?: CallOptions,
  ): Promise<CredentialStatusResponse> {
    await this.tick(options)
    const parsed = assertRequest<PutFudanCredentialRequest>(putFudanCredentialRequestSchema, body)
    /**
     * 重复 PUT 是**更新**，不是插入第二条 —— 与真服务端的 `onConflictDoUpdate`
     * 打在 `uq_credentials_user_kind` 上同一条语义。所以这里是赋值而不是追加。
     */
    this.fudanCredential = {
      username: parsed.username,
      password: parsed.password,
      updatedAt: this.stamp(),
    }
    // 返回的是**状态**（不是提交上去的值）—— 与真服务端逐字同形状
    return credentialStatusResponseSchema.parse({ credential: this.fudanStatus() })
  }

  async deleteFudanCredential(options?: CallOptions): Promise<void> {
    await this.tick(options)
    // 删没有的也不报错：DELETE 的语义是「让最终状态变成没有」
    this.fudanCredential = null
  }

  /**
   * 凭据状态 —— **只有「配了没有」与「什么时候更新的」这两个事实**。
   *
   * `username` / `password` 在这条路径上**一个字节都不出去**：真服务端的
   * `toStatus()` 也是这么写的（它连解密都不做），两边同一条纪律。
   */
  private fudanStatus(): CredentialStatus {
    const stored = this.fudanCredential
    if (stored === null) return { kind: 'fudan', configured: false, updatedAt: null }
    return { kind: 'fudan', configured: true, updatedAt: stored.updatedAt }
  }

  // ── 鉴权 ─────────────────────────────────────────────────────────────────

  /**
   * **注册**（`registerRequestSchema`：用户名与密码**只要求"不能为空" + 上限**，
   * **无邀请码**）。
   *
   * ## 成功即已登录
   *
   * 真服务端在这一步就签发会话并写 Cookie（`routes/auth.ts` 的 `setSessionCookie`），
   * 所以这里也必须把内存里的当前用户设上 —— 否则会出现
   * 「真服务端注册完就进去了，假数据源注册完还在登录页」这种只在演示时看得见的差异。
   *
   * ## 与 login 的分工（用户定案：两个动作，不合并）
   *
   * 合并成一个入口会让**用户名打错一个字母就静默建出一个新号**，
   * 用户看到空列表会以为「我的数据没了」。所以注册必须是一个明确的动作：
   * **用户名已被占用就报错，绝不悄悄建一个别的号、也绝不顶掉别人的号**。
   *
   * ## ⚠️ 2026-09-17 更正：长度下限已彻底废除
   *
   * 这里原来写的是「用户名 ≥3、密码 ≥8」—— **已经不对了**。用户定案
   * 「用户名和密码不要有 3 位和 8 位的限制」「这种限制要彻彻底底地去掉」，
   * 所以 `registerRequestSchema` 现在只剩 `min(1)`（不能为空）与 `max`。
   *
   * ⚠️ 请求体的形状**直接过契约 schema**，不手写一遍长度判断：
   * 真服务端就是 `zValidator('json', registerRequestSchema, …)`，
   * 假数据源用同一份 schema 才叫同源校验。手写两遍必然有一天漂移。
   * 代价（如实说明）：报错文案里少一句「请求参数不符合约定」的前缀，
   * 换来的是**逐字段的原文**（如「用户名不能为空」）与真服务端**逐字一致**。
   */
  async register(body: RegisterRequest, options?: CallOptions): Promise<LoginResponse> {
    await this.tick(options)
    const parsed = assertRequest<RegisterRequest>(registerRequestSchema, body)
    // 与服务端一致：存的是 `trim` 过的用户名，比对的也是它
    const username = parsed.username.trim()

    // 用户名大小写不敏感唯一（真服务端是 `lower(username)` 唯一索引）。
    // 这里报的是**注册**该报的那句话，不是登录的 401 —— 两者含义完全不同：
    // 「这个名字被占了」是让人换一个，「用户名或密码不正确」是让人核对凭据。
    if (this.findAccount(username) !== null) {
      throw new ApiRequestError('这个用户名已经被使用了', {
        status: 400,
        code: 'validation_failed',
      })
    }

    this.user = this.createAccount(username, parsed.password)
    return this.signedIn(this.user)
  }

  /**
   * 登录，**不建号**（服务端的 `POST /auth/login`）。
   *
   * 用户名不存在或密码不对 → **同一条 401**。真服务端刻意不区分这两种
   * （区分开等于送出一个用户名枚举接口，见 `services/auth.ts`），所以这里也不能分。
   */
  async login(body: LoginRequest, options?: CallOptions): Promise<LoginResponse> {
    await this.tick(options)
    const parsed = assertRequest<LoginRequest>(loginRequestSchema, body)
    const existing = this.findAccount(parsed.username.trim())
    if (existing === null || existing.password !== parsed.password) throw invalidCredentials()
    this.user = existing.user
    return this.signedIn(existing.user)
  }

  /**
   * 登出。真服务端在这一步**真删 `sessions` 行**；假数据源把内存里的当前用户
   * 置回未登录。两边对界面是同一件事：`currentUser` 从此返回 `null`。
   */
  async logout(options?: CallOptions): Promise<void> {
    await this.tick(options)
    this.user = null
  }

  /** 当前会话。**未登录返回 `null`，不抛错** —— 与真接口那条 401 → `null` 同语义 */
  async currentUser(options?: CallOptions): Promise<CurrentUser | null> {
    await this.tick(options)
    return this.user
  }
}

/**
 * 会话有效期 —— 与服务端的 `SESSION_TTL_MS`
 * （`apps/server/src/services/auth.ts`）**必须一致**。
 *
 * 不一致的后果不是报错，而是「假数据上永远不用重新登录，真服务端第 31 天
 * 突然把人登出」—— 这类差异要等到很久以后才被发现，属于最难查的一种漂移。
 */
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000

/**
 * 只声明这里真正用到的那一个能力 —— 与 `data/http/errors.ts` 的
 * `ResponseSchema<T>` 同一个思路（不把 zod 的完整类型拉进签名）。
 */
interface SafeParser<T> {
  safeParse(
    value: unknown,
  ): { success: true; data: T } | { success: false; error: { issues: { message: string }[] } }
}

/**
 * 过一遍契约 schema，不过就抛 `ApiRequestError`。
 *
 * 为什么用契约 schema 而不是手写 `if (username.length < 3)`：真服务端就是
 * `zValidator('json', 同一份 schema, …)`，**假数据源用同一份 schema 才叫
 * 「与真服务端同源」**。手写一遍长度判断，就是同一语义的第二份实现 ——
 * 两份必然有一天漂移（这正是 `assertTimePair` 那段注释里说的同一条教训）。
 *
 * 报错文案取 zod 的 issue 原文，**逐字与服务端一致**。
 *
 * ⚠️ **2026-09-17 更正**：这里原来举的例子是
 * `zValidator('json', enterRequestSchema, …)`，而 **`enterRequestSchema` 已经被删除了**
 * （登录与注册合并的那个入口，当天加、当天删 —— 见 `docs/决策日志.md`）。
 * 同样地，原文里的 `if (username.length < 3)` 和「**密码至少 8 个字符**」
 * 也都过期了：**长度下限已彻底废除**，现在只剩「不能为空」和上限。
 */
function assertRequest<T>(schema: SafeParser<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (parsed.success) return parsed.data
  const message = parsed.error.issues[0]?.message ?? '请求参数不符合约定'
  throw new ApiRequestError(message, { status: 400, code: 'validation_failed' })
}

/**
 * 登录失败 —— 与真服务端**同一句话、同一个状态码**。
 *
 * 真服务端刻意不区分「用户不存在」与「密码不对」（区分开等于送出一个
 * 用户名枚举接口，见 `apps/server/src/services/auth.ts`），所以这里也不能分。
 */
function invalidCredentials(): ApiRequestError {
  return new ApiRequestError(UNAUTHORIZED_MESSAGE, { status: 401, code: 'unauthorized' })
}

/**
 * 401 的文案。取真服务端的那一句（`apps/server/src/lib/errors.ts` 的
 * `UnauthorizedError`）—— 客户端拿它直接显示给用户，**文案不一致就是两个产品**。
 */
const UNAUTHORIZED_MESSAGE = '用户名或密码不正确'

/**
 * 时间对校验 —— 与数据库的 `ck_events_time_pair` 同源：
 * 有开始时间就必须有正的时长，反之亦然。
 *
 * 抽成函数是为了让创建与修改两条路径**用同一条规则**：
 * 旧项目的问题之一就是同一语义在不同路径上各写一遍、然后慢慢漂移。
 */
function assertTimePair(startAt: string | null, durationMin: number | null): void {
  const bad =
    (startAt === null) !== (durationMin === null) || (durationMin !== null && durationMin <= 0)
  if (!bad) return
  throw new ApiRequestError('开始时间与时长必须同时给出或同时不给出，且时长要大于 0', {
    status: 400,
    code: 'validation_failed',
  })
}

/**
 * 冲突时列出「哪些字段两边不一样」。
 *
 * 只比对客户端**真正提交了**的字段 —— 没提交的字段不算冲突，
 * 否则界面会显示一堆用户根本没改的差异，那是噪音不是信息。
 */
function diffFields(server: FixtureEvent, body: UpdateEventRequest): string[] {
  const fields: string[] = []
  const check = <K extends keyof FixtureEvent>(key: K, submitted: unknown): void => {
    if (submitted === undefined) return
    if (server[key] !== submitted) fields.push(String(key))
  }
  check('type', body.type)
  check('title', body.title)
  check('description', body.description)
  check('location', body.location)
  check('isAllDay', body.isAllDay)
  check('isImportant', body.isImportant)
  check('startAt', body.startAt)
  check('durationMin', body.durationMin)
  check('rrule', body.rrule)
  return fields
}
