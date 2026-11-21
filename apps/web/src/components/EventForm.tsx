import { useEffect, useRef, useState } from 'react'
import {
  EVENT_TYPES,
  type EventOccurrence,
  type EventRow,
  type EventType,
} from '@tm/shared/contracts'
import type { Clock } from '../domain/time.js'
import { weekdayShort } from '../domain/time.js'
import {
  FREQ_OPTIONS,
  WEEKDAY_CODES,
  WEEKDAY_LABEL,
  buildRepeat,
  endSummary,
  freqLabel,
  occurrenceIndexOf,
  parseRepeat,
  repeatSummary,
  weekdayCodeOf,
  type RepeatEnd,
  type RepeatFreq,
  type RepeatState,
  type WeekdayCode,
} from '../domain/eventRecurrence.js'
import { TYPE_COLOR_VAR, TYPE_LABEL, TYPE_WASH_VAR } from '../styles/tokens.js'
import { Dialog, FormError, emptyToNull, useSubmitState } from './Dialog.js'
import styles from './EventForm.module.css'

/**
 * 新建 / 编辑日程 —— 一比一照 `time-manager-prototypes/edit-event-rc3.html`
 * （用户已定稿的那一版）。
 *
 * ## 这一版的核心：「单独修改 / 一并编辑」的模式开关
 *
 * 一条重复日程 = **一条源记录 + 一条规则**，而用户看到的每一次发生都不是独立记录。
 * 所以「改这一次」和「改整条」是两件事，必须由用户显式选：
 *
 * | | 改整条系列（默认） | 只改这一次 |
 * |---|---|---|
 * | 日期行 | 只读信息（第 N 次发生 · 9月14日 周一） | **可改**（这一次挪到哪天） |
 * | 重复行 | **完全可改** | 只读（灰掉，说明它属于哪条系列） |
 * | 类型 | 可改 | **不可改**（例外行是某一次的替身，不能变成准备） |
 * | 保存 | `PATCH /api/v1/events/:id` | `POST /api/v1/events/:id/occurrence` |
 *
 * 开关是**模式**不是动作，所以两档写的是状态：「改整条系列」「只改这一次」。
 * 切换时已经改过的字段**保持不变**，只用一行小字说明它们接下来会影响什么
 * （见 `switchScope`）。
 *
 * ## 为什么要多取一条源记录
 *
 * `EventOccurrence`（一次发生）里**没有** `updatedAt`，也**没有**源记录的首发时刻 ——
 * 而「起始日期」那一格要显示的正是源记录的 `startAt`（`DTSTART`），
 * 「第几次发生」也要从首发算起。这两件事都只能从源记录拿，
 * 算不出来时如实说明，**不拿这一次的日期冒充系列起点**。
 *
 * ## 刻意不做的事
 *
 * - **不做跨天日程**：契约允许（`durationMin` 无上限），但这一版界面没有表达方式
 *   （原型说明里已写明）。结束时间早于开始时间时报错，不替用户跨天。
 * - **准备时段的「重复」行不显示**（原型：类型选准备时没有「重复」和「准备」两行）。
 *   于是从界面上暂时造不出「自己带 rrule 的准备」—— 契约允许那种状态，
 *   这一版只是没有入口。这一条已写进交接说明。
 */

/** 提交的是「整条系列」还是「只这一次」 */
export type EventFormScope = 'series' | 'occurrence'

export interface EventFormCreateDefaults {
  type?: EventType
  /** 新建准备时段时的父（「＋ 添加准备」带的预设） */
  parentEventId?: string | null
  /** 父是重复日程时，为它的哪一次发生准备 */
  forOccurrenceAt?: string | null
}

export interface EventFormValues {
  scope: EventFormScope
  title: string
  type: EventType
  isAllDay: boolean
  isImportant: boolean
  /** UTC ISO */
  startAt: string
  durationMin: number
  /** `scope === 'occurrence'` 时**不参与提交**（一次发生改不了它所属的规则） */
  rrule: string | null
  /** 地点。**可选填**，空输入存 `null` */
  location: string | null
  /** 说明。空输入存 `null` */
  description: string | null
  /** 准备时段的父日程 */
  parentEventId: string | null
  /** 准备时段为父的哪一次发生准备（父重复时必填） */
  forOccurrenceAt: string | null
  /** `scope === 'occurrence'` 时：这一次的**原始**时刻（例外行的锚点） */
  recurrenceAt: string | null
}

export interface EventFormProps {
  submitLabel?: string | undefined
  fixedScope?: EventFormScope | undefined
  showPreparations?: boolean | undefined
  presentation?: 'modal' | 'panel' | undefined
  clock: Clock
  mode: 'create' | 'edit'
  /** 新建时的缺省日期（业务日期串） */
  defaultDate: string
  /** 修改时的原记录（一次发生） */
  editing?: EventOccurrence | undefined
  /** 新建时的预设 */
  createDefaults?: EventFormCreateDefaults | undefined
  /** 取这条系列的源记录（编辑重复日程必需，理由见组件头） */
  loadSource?: ((sourceEventId: string) => Promise<EventRow | null>) | undefined
  /** 本系列的准备时段（「准备」那一行显示「N 条」并展开成列表） */
  preparations?: readonly EventOccurrence[] | undefined
  /** 本系列**被取消的那几次**（「已取消」那一行；空数组就不显示这一行） */
  cancelledOccurrences?: readonly EventOccurrence[] | undefined
  /** 点「恢复」——把被取消的那一次放回系列（走 `deleteOccurrence`，见页面里的实现） */
  onRestoreOccurrence?: ((occurrence: EventOccurrence) => Promise<boolean>) | undefined
  /** 「为谁准备」的候选：当前时间窗口内的日程发生（含重复系列的每一次） */
  parentCandidates?: readonly EventOccurrence[] | undefined
  /** 当前父日程的标题（调用方从它自己那份数据里取）。候选列表里找得到就用候选的 */
  parentTitle?: string | null | undefined
  /** 点「＋ 添加准备」——由调用方另开一个新建表单 */
  onAddPreparation?: ((parent: EventOccurrence) => void) | undefined
  /** 点准备列表里的某一条 —— 打开它自己的编辑框 */
  onOpenPreparation?: ((preparation: EventOccurrence) => void) | undefined
  /** 删除（不重复）／删除这一次（重复系列：那一次不上了） */
  onDeleteOne?: (() => Promise<boolean>) | undefined
  /** 删除整条系列（只有重复日程才有） */
  onDeleteSeries?: (() => Promise<boolean>) | undefined
  /** 撤销单次修改（只有这一次已经有例外行时才出现） */
  onRevertOccurrence?: (() => Promise<boolean>) | undefined
  onSubmit: (values: EventFormValues) => Promise<boolean>
  onClose: () => void
}

export function EventForm({
  submitLabel = '保存',
  fixedScope,
  showPreparations = true,
  presentation,
  clock,
  mode,
  defaultDate,
  editing,
  createDefaults,
  loadSource,
  preparations = [],
  cancelledOccurrences = [],
  parentCandidates = [],
  parentTitle = null,
  onAddPreparation,
  onOpenPreparation,
  onRestoreOccurrence,
  onDeleteOne,
  onDeleteSeries,
  onRevertOccurrence,
  onSubmit,
  onClose,
}: EventFormProps) {
  const [initial] = useState(() => initialValues(clock, defaultDate, editing, createDefaults))

  const [title, setTitle] = useState(initial.title)
  const [type, setType] = useState<EventType>(initial.type)
  const [isAllDay, setIsAllDay] = useState(initial.isAllDay)
  const [isImportant, setIsImportant] = useState(initial.isImportant)
  const [date, setDate] = useState(initial.date)
  const [startTime, setStartTime] = useState(initial.startTime)
  const [endTime, setEndTime] = useState(initial.endTime)
  const [location, setLocation] = useState(initial.location)
  const [description, setDescription] = useState(initial.description)
  const [repeat, setRepeat] = useState<RepeatState>(initial.repeat)
  const [scope, setScope] = useState<EventFormScope>(
    fixedScope ?? (editing !== undefined && editing.exceptionId !== null ? 'occurrence' : 'series'),
  )
  const [scopeHint, setScopeHint] = useState<string | null>(null)

  const [source, setSource] = useState<EventRow | null>(null)
  const [sourceError, setSourceError] = useState<string | null>(null)
  const [index, setIndex] = useState<number | null>(null)
  const [indexError, setIndexError] = useState<string | null>(null)

  const [prepOpen, setPrepOpen] = useState(false)
  const [cancelledOpen, setCancelledOpen] = useState(false)
  /** 正在恢复的那一条（`null` = 没有在恢复）—— 恢复没有乐观更新，所以要给出「在进行」的样子 */
  const [restoringId, setRestoringId] = useState<string | null>(null)
  const [parentOpen, setParentOpen] = useState(false)
  const [parent, setParent] = useState<{ id: string; forOccurrenceAt: string | null } | null>(
    initial.parent,
  )
  const [menu, setMenu] = useState<'freq' | 'end' | null>(null)

  const [error, setError] = useState<string | null>(null)
  const submit = useSubmitState()
  const busy = submit.busy

  const repeating = editing !== undefined && editing.rrule !== null
  const occurrenceMode = repeating && scope === 'occurrence'
  const isPreparation = type === 'preparation'
  /** 编辑准备时段时改不了类型：PATCH 不提供 `parentEventId`，改了必然被服务端拒绝 */
  const typeLockedByParent = mode === 'edit' && initial.type === 'preparation'
  /**
   * 父能不能改。**编辑模式下不能** —— `updateEventRequestSchema` 里没有
   * `parentEventId`，改了也传不出去。界面如实做成只读，而不是给一个点了没用的入口。
   */
  const parentEditable = mode === 'create'
  const parentTaskId = editing?.parentTaskId ?? null

  // ── 取源记录：系列的起点 + 这一次的序号（只有「改整条系列」用得上）────────
  const needsSource = repeating && scope === 'series'
  const requested = useRef(false)
  const sourceEventId = editing?.sourceEventId ?? null
  const recurrenceAt = editing?.recurrenceAt ?? null
  /**
   * 把 `loadSource` 放进 ref，**不进 effect 依赖**。
   *
   * ⚠️ 这是实测踩到的一个真 bug：调用方传的 `loadSource={(id) => client…}` 是
   * 每次渲染都新建的箭头函数，写进依赖里会让 effect **每次渲染都重跑**。
   * 而重跑时 `requested` 已是 true、直接 return，于是「已经发出去的那次请求」
   * 的结果被当成过期结果丢掉 —— 起始日期永远空着，保存时只报一句
   * 「非法业务日期：」（用户实测：改整条系列保存不了）。
   *
   * 所以：依赖只留真正稳定的值，卸载与否用 `mounted` 判断，
   * **不再因为一次重渲染就把结果丢掉**。
   */
  const loadSourceRef = useRef(loadSource)
  loadSourceRef.current = loadSource
  const mounted = useRef(true)
  useEffect(() => {
    /*
     * ⚠️ 必须在 effect **体内**把它设回 true。
     * React 的 StrictMode（`main.tsx` 就开着）会「挂载 → 卸载 → 再挂载」演练一次
     * 副作用，于是那个清理函数会立刻跑一遍。只在初始化时设为 true 的话，
     * 它会被清成 false 再也回不来 —— 请求明明成功了，结果却被当成「组件已卸载」丢掉，
     * 「起始日期」永远停在「载入中」。
     */
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    if (!needsSource || requested.current || sourceEventId === null) return
    requested.current = true

    void (async () => {
      const load = loadSourceRef.current
      if (load === undefined) {
        if (mounted.current) {
          setSourceError('调用方没有提供「取源记录」的入口，系列的起始日期显示不出来。')
        }
        return
      }
      try {
        const row = await load(sourceEventId)
        if (!mounted.current) return
        if (row === null) {
          setSourceError('取不到这条系列的源记录（可能已被删除），请刷新后重试。')
          return
        }
        if (row.startAt === null) {
          setSourceError('这条系列的源记录没有开始时间，起始日期显示不出来。')
          return
        }
        setSource(row)
        setRepeat(parseRepeat(row.rrule, clock.businessDate(new Date(row.startAt)), clock))
        if (recurrenceAt !== null) {
          try {
            setIndex(occurrenceIndexOf(row, recurrenceAt))
          } catch (cause) {
            setIndexError(message(cause))
          }
        }
      } catch (cause) {
        if (mounted.current) setSourceError(message(cause))
      }
    })()
  }, [needsSource, sourceEventId, recurrenceAt, clock])

  /** 频率 / 起始日期 / 结束逻辑三格是否可以改 */
  const repeatReady = !needsSource || source !== null
  const repeatEditable = repeatReady && repeat.freq !== 'custom'

  // ── 下拉菜单：点别处就收起 ─────────────────────────────────────────────
  useEffect(() => {
    if (menu === null) return
    /**
     * ⚠️ 判「点在菜单里」用 `closest('[data-menu-root]')`，**不用 ref**。
     *
     * 两个下拉（频率、结束方式）各有一个包裹元素，一个 `ref` 装不下两个；
     * 而且这里必须放行「点在菜单内部」—— 否则 `mousedown` 会先把菜单收掉，
     * 那个 `click` 就落在一个已经卸载的节点上，**菜单项点不动**。
     */
    const onDocClick = (event: MouseEvent): void => {
      const target = event.target
      if (target instanceof Element && target.closest('[data-menu-root]') !== null) return
      setMenu(null)
    }
    document.addEventListener('mousedown', onDocClick)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
    }
  }, [menu])

  // ── 交互 ───────────────────────────────────────────────────────────────

  /**
   * 改开始时间 → **结束时间跟着移**（保持时长不变）。
   *
   * 原型说明里点明了这个选择：「多数人调时间是整体挪一下」。
   * 推到 24:00 之后就把结束夹在 23:59 —— **界面上看得见**，
   * 不静默改时长（跨天这一版不支持，理由见组件头）。
   */
  function changeStartTime(next: string): void {
    const delta = parseTime(next) - parseTime(startTime)
    setStartTime(next)
    setEndTime(minutesToTime(Math.min(parseTime(endTime) + delta, 23 * 60 + 59)))
  }

  function changeDate(next: string): void {
    setDate(next)
    // 还没有重复规则时，「系列的起点」就是这一天的日期，两者不该各说各话；
    // 有重复规则时它们是两件事（用户明确要求区分），所以不动
    if (repeat.freq === 'none') setRepeat((prev) => ({ ...prev, startDate: next }))
  }

  function chooseFreq(next: RepeatFreq): void {
    setMenu(null)
    setRepeat((prev) => ({
      ...prev,
      freq: next,
      // 默认只选「当前这一天」对应的周几；已有规则时按规则走，不改它
      bydays:
        (next === 'weekly' || next === 'biweekly') && prev.bydays.length === 0
          ? [weekdayCodeOf(date)]
          : prev.bydays,
    }))
  }

  function toggleWeekday(code: WeekdayCode): void {
    setRepeat((prev) => ({
      ...prev,
      bydays: prev.bydays.includes(code)
        ? prev.bydays.filter((c) => c !== code)
        : [...prev.bydays, code],
    }))
  }

  function chooseEnd(kind: RepeatEnd['kind']): void {
    setMenu(null)
    setRepeat((prev) =>
      prev.end.kind === kind
        ? prev
        : {
            ...prev,
            end: kind === 'count' ? { kind: 'count', count: 10 } : { kind: 'until', date: date },
          },
    )
  }

  /** 切换模式。**已经改过的字段保持不变**，只用一行小字说明它们接下来会影响什么 */
  function switchScope(next: EventFormScope): void {
    if (next === scope) return
    const changed = changedFieldLabels()
    setScope(next)
    setMenu(null)
    if (changed.length === 0) {
      setScopeHint(null)
      return
    }
    const fields = changed.join('、')
    if (next === 'series') {
      const total = repeat.end.kind === 'count' ? `全部 ${String(repeat.end.count)} 次` : '整条系列'
      setScopeHint(`切回「改整条系列」后，这次改的「${fields}」会应用到${total}。`)
    } else {
      setScopeHint(
        `切到「只改这一次」后，这次改的「${fields}」只作用于 ${thisOccurrenceLabel()} 这一次；系列本身不变。`,
      )
    }
  }

  /** 与打开时相比，哪些字段被动过（只用于切换模式时那句提示） */
  function changedFieldLabels(): string[] {
    const changed: string[] = []
    if (title !== initial.title) changed.push('标题')
    if (type !== initial.type) changed.push('类型')
    if (isAllDay !== initial.isAllDay) changed.push('全天')
    if (isImportant !== initial.isImportant) changed.push('重点')
    if (!occurrenceMode && date !== initial.date) changed.push('日期')
    if (startTime !== initial.startTime || endTime !== initial.endTime) changed.push('时间')
    if (location !== initial.location) changed.push('地点')
    if (description !== initial.description) changed.push('说明')
    if (
      repeat.freq !== initial.repeat.freq ||
      repeat.bydays.join() !== initial.repeat.bydays.join()
    ) {
      changed.push('重复')
    } else if (JSON.stringify(repeat.end) !== JSON.stringify(initial.repeat.end)) {
      changed.push('重复')
    }
    return changed
  }

  function thisOccurrenceLabel(): string {
    return clock.formatDateWithWeekday(clock.fromBusinessDateTime(date, 0))
  }

  /**
   * 当前父日程的标题。三个来源按可信度递减：
   *   1. 候选列表里那一条（用户刚选的，或窗口里就有）
   *   2. 调用方给的 `parentTitle`
   *   3. 都没有 → **如实说取不到**，不编一个标题
   */
  function resolvedParentTitle(): string {
    if (parent === null) return ''
    const fromCandidates = parentCandidates.find(
      (c) => c.sourceEventId === parent.id && c.startAt !== '',
    )?.title
    if (fromCandidates !== undefined) return fromCandidates
    if (parentTitle !== null && parentTitle.length > 0) return parentTitle
    return '父日程不在当前加载范围内，标题取不到'
  }

  // ── 提交 ───────────────────────────────────────────────────────────────

  async function handleSubmit(): Promise<void> {
    if (title.trim().length === 0) {
      setError('标题不能为空。')
      return
    }
    if (isPreparation && parent === null && parentTaskId === null) {
      setError('准备时段必须有一个父日程 —— 请在「为谁准备」那一行选一个。')
      return
    }

    const minutes = parseTime(startTime)
    const endMinutes = parseTime(endTime)
    if (!isAllDay && endMinutes <= minutes) {
      setError('结束时间必须晚于开始时间。（这一版不支持跨天的日程）')
      return
    }

    let rrule: string | null = null
    if (!isPreparation && !occurrenceMode) {
      /*
       * 「改整条系列」必须知道**系列的起点**（源记录的 `startAt`）。
       * 它还没取到时不能硬提交 —— `repeat.startDate` 是空的，拼出来的
       * 起始时刻会是一句莫名其妙的「非法业务日期：」。这里如实说清楚。
       */
      if (repeating && source === null) {
        setError('这条系列的起始日期还没取到（源记录没读回来），请关掉重开或刷新页面再试。')
        return
      }
      try {
        rrule = buildRepeat(repeat, clock)
      } catch (cause) {
        setError(message(cause))
        return
      }
    }

    /*
     * 起始时刻落在哪一天，三种情形不一样（这正是「日期」与「起始日期」
     * 必须分成两个框的原因）：
     *   - 改整条系列：DTSTART = 「从」那一格（改它 = 整条系列跟着挪）
     *   - 只改这一次 / 不重复 / 新建：就是「日期」那一行
     */
    const startDate = repeating && scope === 'series' ? repeat.startDate : date

    let startAt: string
    try {
      startAt = isAllDay
        ? clock.fromBusinessDateTime(startDate, 0).toISOString()
        : clock.fromBusinessDateTime(startDate, minutes).toISOString()
    } catch (cause) {
      // 该日钟面时刻不存在（DST 跳变）时如实报错，**不替用户猜一个时刻**
      setError(message(cause))
      return
    }

    setError(null)
    await runAction(() =>
      onSubmit({
        scope,
        title: title.trim(),
        type,
        isAllDay,
        isImportant,
        startAt,
        durationMin: isAllDay ? 1440 : endMinutes - minutes,
        rrule,
        location: emptyToNull(location),
        description: emptyToNull(description),
        parentEventId: isPreparation ? (parent?.id ?? null) : null,
        forOccurrenceAt: isPreparation ? (parent?.forOccurrenceAt ?? null) : null,
        recurrenceAt: occurrenceMode ? recurrenceAt : null,
      }),
    )
  }

  async function runAction(action: (() => Promise<boolean>) | undefined): Promise<void> {
    if (action === undefined) return
    /*
     * ⚠️ **先关弹窗，再等写入**（2026-09-17 用户定案，方案「甲」）。
     *
     * ## 为什么
     *
     * 用户的原话：「新建一个日程，点击确认，**怎么还要等一段时间**？这太反人类了，
     * 应该**立即**创建好啊」。
     *
     * 那个"等一段时间"**不是写入慢的问题** —— 数据层早就是乐观更新，
     * 点确认的一瞬间日程就已经进列表了。**等的是这个弹窗**：原来 `onClose()`
     * 写在 `await action()` 后面，所以它要等服务端返回才肯关。
     *
     * 放大器是：开发库是 Neon 的 sin1（**新加坡**），每次写入是真的跨境往返。
     *
     * ## 代价（如实说明）
     *
     * 关得太早，**表单里的行内错误就没人看得见了** —— 写入失败时用户已经离开这个弹窗。
     * 兜底有两条，都不是新造的：
     *   1. 数据层会**回滚**乐观改动，并把原因写进 `writeErrors` → 顶部全局提示条会显示
     *      「这次改动没保存成功，界面上的改动已撤回」
     *   2. **版本冲突**照旧进冲突队列（「待确认」那一块），那是它本来就该去的地方
     *
     * 净效果：**成功路径从"等一下"变成"立刻"**（绝大多数情况），
     * **失败路径从"弹窗里一行小字"变成"顶部一条提示 + 数据已回滚"**（少数情况）。
     * 这个取舍是用户看过两个方案之后选的。
     *
     * 顺带解决了一个老问题：弹窗立刻消失 ⇒ **按钮不可能被连点两次**。
     *
     * 仍然 `await` 写入（而不是 fire-and-forget）：调用方拿到的还是"写成功了没有"，
     * 只是**界面不再等它**。
     */
    onClose()
    await submit.run(action)
  }

  /**
   * 恢复被取消的那一次（「已取消」那一行里的「恢复」）。
   *
   * ## 为什么它**不**走 `runAction`（那条路是「先关弹窗再等写入」）
   *
   * `runAction` 先关弹窗，是因为**弹窗的主体在写完之后就不是原来那条了**
   * （删除、撤销单次修改都是如此）。而这里恢复的是**列表里的另一条**：
   * 关掉弹窗等于把用户正要看的东西也关掉，连着恢复几次就得反复开。
   *
   * ## 为什么按钮要有「恢复中…」
   *
   * 数据层的 `deleteOccurrence` **刻意不做乐观更新**（撤销之后这一次要回到系列的
   * 权威值，而本地没有那份数据，猜一份就是造数据），代价是点下去要等一个往返。
   * **没有反馈的等待正是用户最烦的那件事**，所以这里如实画成「恢复中…」并禁掉按钮。
   */
  async function restoreOccurrence(occurrence: EventOccurrence): Promise<void> {
    if (onRestoreOccurrence === undefined) return
    setError(null)
    setRestoringId(occurrence.id)
    try {
      const ok = await onRestoreOccurrence(occurrence)
      // 失败的原因由数据层给：写入失败进顶部提示条，版本冲突进「待确认」
      if (!ok) setError('没能恢复这一次 —— 原因见顶部提示条。')
    } finally {
      setRestoringId(null)
    }
  }

  // ── 渲染 ───────────────────────────────────────────────────────────────

  const headerIdentity = repeating
    ? `重复日程 · ${seriesIdentityOf(repeat)}${editing?.exceptionId != null ? ' · 这次已单独改过' : ''}`
    : null

  return (
    <Dialog
      title={mode === 'create' ? '新建日程' : '编辑日程'}
      width={presentation === 'panel' ? 416 : 560}
      presentation={presentation}
      heading="label"
      showClose={false}
      headingAside={
        headerIdentity === null ? undefined : (
          <>
            <span className={styles.modeText}>{headerIdentity}</span>
            {fixedScope === undefined && (
              <div className={styles.mode} role="group" aria-label="修改范围">
                <button
                  type="button"
                  className={styles.modeBtn}
                  data-on={scope === 'series'}
                  onClick={() => switchScope('series')}
                >
                  改整条系列
                </button>
                <button
                  type="button"
                  className={styles.modeBtn}
                  data-on={scope === 'occurrence'}
                  onClick={() => switchScope('occurrence')}
                >
                  只改这一次
                </button>
              </div>
            )}
          </>
        )
      }
      bodyClassName={styles.dlgBody}
      footerClassName={styles.footerWide}
      onClose={onClose}
      footer={
        <>
          {mode === 'edit' && onDeleteOne !== undefined && (
            <button
              type="button"
              className={styles.del}
              disabled={busy}
              onClick={() => void runAction(onDeleteOne)}
            >
              {repeating ? '删除这一次' : '删除'}
            </button>
          )}
          {repeating && onDeleteSeries !== undefined && (
            <button
              type="button"
              className={styles.del}
              disabled={busy}
              onClick={() => void runAction(onDeleteSeries)}
            >
              {/* 次数算不出来时不编一个数（规则是「到某天」或自定义的） */}
              {repeat.end.kind === 'count' && repeat.freq !== 'custom'
                ? `删除全部 ${String(repeat.end.count)} 次`
                : '删除这条系列'}
            </button>
          )}
          {editing?.exceptionId != null && onRevertOccurrence !== undefined && (
            <button
              type="button"
              className={styles.del}
              disabled={busy}
              onClick={() => void runAction(onRevertOccurrence)}
            >
              撤销单次修改
            </button>
          )}
          <span className={styles.sp} />
          <button type="button" className="btn-quiet" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="btn-primary"
            onClick={() => void handleSubmit()}
            disabled={busy}
          >
            {busy ? '保存中…' : submitLabel}
          </button>
        </>
      }
    >
      <input
        className={`field ${styles.fTitle}`}
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        placeholder="做什么"
        aria-label="标题"
        autoFocus
      />

      {/* 类型：四个 chip，**默认没有边框**；选中 / 悬停加该类型的浅色底 */}
      <div className={styles.types}>
        {EVENT_TYPES.map((candidate) => {
          const locked = occurrenceMode || typeLockedByParent
          const reason = occurrenceMode
            ? '「只改这一次」不能改类型 —— 例外行是某一次发生的替身'
            : typeLockedByParent
              ? '准备时段改不了类型：接口不提供「解除父子关系」，改了必然被服务端拒绝'
              : undefined
          return (
            <button
              key={candidate}
              type="button"
              className={styles.tp}
              data-on={candidate === type}
              style={
                {
                  '--tp': TYPE_COLOR_VAR[candidate],
                  '--tpw': TYPE_WASH_VAR[candidate],
                } as React.CSSProperties
              }
              onClick={() => setType(candidate)}
              disabled={locked}
              title={reason}
            >
              <span className={styles.dot} />
              {TYPE_LABEL[candidate]}
            </button>
          )
        })}
        <span className={styles.sp} />
        <button
          type="button"
          className={styles.star}
          data-on={isImportant}
          onClick={() => setIsImportant((v) => !v)}
          aria-pressed={isImportant}
          title={isImportant ? '取消重点' : '标为重点'}
        >
          ★ 重点
        </button>
      </div>

      {/* 事实表：标签列 auto 且居左，行高 34px，行间一条发丝线 */}
      <div
        className={styles.tbl}
        onKeyDown={(event) => {
          // Esc 先收下拉，再轮到关弹窗（否则一按 Esc 整个框就没了）
          if (event.key === 'Escape' && menu !== null) {
            event.stopPropagation()
            setMenu(null)
          }
        }}
      >
        {isPreparation && (
          <>
            <span className={styles.th}>为谁准备</span>
            <span className={styles.td}>
              {/*
                编辑模式下**不给可点的入口**：契约的 `updateEventRequestSchema`
                没有 `parentEventId`，改建准备时段的父根本传不出去。
                给一个点了没用的入口比不给更糟 —— 用户会以为改成功了。
              */}
              <button
                type="button"
                className={`${styles.v} ${styles.vBtn}`}
                onClick={() => setParentOpen((v) => !v)}
                disabled={!parentEditable}
                aria-expanded={parentEditable ? parentOpen : undefined}
                title={
                  parentEditable
                    ? '选择这条准备时段是为哪个日程准备的'
                    : '接口不提供「改建准备时段的父」，所以这里只显示'
                }
              >
                {parentTaskId !== null ? (
                  <span className={styles.muted}>父是一个待办（待办派生的准备时段）</span>
                ) : parent === null ? (
                  <span className={styles.muted}>选一个父日程</span>
                ) : (
                  <span>
                    《{resolvedParentTitle()}》
                    {parent.forOccurrenceAt !== null && (
                      <span className={styles.muted}>
                        {' '}
                        {clock.formatDateWithWeekday(new Date(parent.forOccurrenceAt))}
                      </span>
                    )}
                  </span>
                )}
                {parentEditable && <span className={styles.chev} />}
              </button>
            </span>
            {parentOpen && parentEditable && (
              <div className={styles.list}>
                {parentCandidates.length === 0 && (
                  <p className={styles.roMuted}>
                    当前时间窗口里没有可选日程。翻到有日程的那几天再开这个框，或者先建一条日程。
                  </p>
                )}
                {parentCandidates.map((candidate) => (
                  <button
                    key={candidate.id}
                    type="button"
                    className={styles.li}
                    data-on={
                      parent !== null &&
                      parent.id === candidate.sourceEventId &&
                      parent.forOccurrenceAt ===
                        (candidate.rrule === null ? null : candidate.recurrenceAt)
                    }
                    onClick={() => {
                      setParent({
                        id: candidate.sourceEventId,
                        // 父重复时**必须**给锚点（契约要求），锚点就是这一次发生的原始时刻
                        forOccurrenceAt: candidate.rrule === null ? null : candidate.recurrenceAt,
                      })
                      setParentOpen(false)
                    }}
                  >
                    <span
                      className={styles.bar}
                      style={{ background: TYPE_COLOR_VAR[candidate.type] }}
                    />
                    <span className={styles.liTitle}>《{candidate.title}》</span>
                    <span className={`${styles.when} ${styles.num}`}>
                      {clock.formatDateWithWeekday(new Date(candidate.startAt))}{' '}
                      {clock.formatTime(new Date(candidate.startAt))}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </>
        )}

        {/* 日期 —— 「改整条系列」时它是只读信息：「这一次」不是「系列的起点」 */}
        <span className={styles.th}>日期</span>
        <span className={styles.td}>
          {repeating && scope === 'series' ? (
            <span className={styles.ro}>
              {index === null
                ? indexError === null
                  ? '这次是第几次发生，正在算…'
                  : `这次是第几次发生算不出来：${indexError}`
                : `第 ${String(index)} 次发生 · `}
              {clock.formatDateWithWeekday(clock.fromBusinessDateTime(date, 0))}
            </span>
          ) : (
            <>
              <input
                className={`field ${styles.v} ${styles.d} ${styles.num}`}
                type="date"
                value={date}
                onChange={(event) => changeDate(event.target.value)}
                aria-label="日期"
              />
              <span className={styles.muted}>{weekdayShort(date)}</span>
            </>
          )}
        </span>

        {/* 时间：开始 – 结束 + 全天 */}
        <span className={styles.th}>时间</span>
        <span className={styles.td}>
          <input
            className={`field ${styles.v} ${styles.t} ${styles.num}`}
            type="time"
            value={startTime}
            onChange={(event) => changeStartTime(event.target.value)}
            disabled={isAllDay}
            aria-label="开始时间"
          />
          <span className={styles.dash}>–</span>
          <input
            className={`field ${styles.v} ${styles.t} ${styles.num}`}
            type="time"
            value={endTime}
            onChange={(event) => setEndTime(event.target.value)}
            disabled={isAllDay}
            aria-label="结束时间"
          />
          <span className={styles.sp} />
          <label className={styles.mk}>
            <input
              type="checkbox"
              className={styles.mkInput}
              checked={isAllDay}
              onChange={(event) => setIsAllDay(event.target.checked)}
            />
            <span className={styles.cb} data-on={isAllDay} aria-hidden="true" />
            全天
          </label>
        </span>

        {/* 地点（可空） */}
        <span className={styles.th}>地点</span>
        <span className={styles.td}>
          <input
            className={`field ${styles.v}`}
            value={location}
            onChange={(event) => setLocation(event.target.value)}
            placeholder="如：六教 201"
            aria-label="地点"
          />
        </span>

        {/* 重复控件随可用宽度换行，准备时段没有这一行。 */}
        {!isPreparation && (
          <>
            <span className={styles.th}>重复</span>
            <span className={`${styles.td} ${styles.repTd}`}>
              {occurrenceMode ? (
                <>
                  {/* 只读：一次发生改不了它所属的规则 */}
                  <span className={styles.ro}>{seriesIdentityOf(repeat)}</span>
                  <span className={styles.roMuted}>属于整条系列，单次编辑改不了它</span>
                </>
              ) : (
                <>
                  <span className={styles.box}>
                    <div className={styles.menuWrap} data-menu-root="freq">
                      <button
                        type="button"
                        className={styles.pick}
                        onClick={() => setMenu(menu === 'freq' ? null : 'freq')}
                        disabled={!repeatReady}
                        aria-expanded={menu === 'freq'}
                        aria-label="重复频率"
                      >
                        {repeatReady ? freqLabel(repeat.freq) : '载入中'}
                        <span className={styles.chev} />
                      </button>
                      {menu === 'freq' && (
                        <div className={styles.menu} role="menu">
                          {FREQ_OPTIONS.map((option) => (
                            <button
                              key={option.key}
                              type="button"
                              role="menuitem"
                              className={styles.menuItem}
                              data-on={option.key === repeat.freq}
                              onClick={() => chooseFreq(option.key)}
                            >
                              {option.label}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                    {(repeat.freq === 'weekly' || repeat.freq === 'biweekly') && (
                      <span className={styles.wds}>
                        {WEEKDAY_CODES.map((code) => (
                          <button
                            key={code}
                            type="button"
                            className={styles.wd}
                            data-on={repeat.bydays.includes(code)}
                            onClick={() => toggleWeekday(code)}
                            aria-pressed={repeat.bydays.includes(code)}
                            aria-label={`周${WEEKDAY_LABEL[code]}`}
                          >
                            {WEEKDAY_LABEL[code]}
                          </button>
                        ))}
                      </span>
                    )}
                  </span>

                  <span className={styles.box}>
                    <span className={styles.lead}>从</span>
                    <input
                      className={`field ${styles.ini} ${styles.date} ${styles.num}`}
                      type="date"
                      value={repeat.startDate}
                      onChange={(event) =>
                        setRepeat((prev) => ({ ...prev, startDate: event.target.value }))
                      }
                      disabled={!repeatReady}
                      aria-label="起始日期"
                    />
                  </span>

                  <span className={styles.box}>
                    {repeat.freq === 'custom' ? (
                      <span className={styles.lead}>自定义结束</span>
                    ) : repeat.end.kind === 'count' ? (
                      <>
                        <span className={styles.lead}>共</span>
                        <input
                          className={`field ${styles.ini} ${styles.n} ${styles.num}`}
                          type="number"
                          min={1}
                          value={repeat.end.count}
                          onChange={(event) =>
                            setRepeat((prev) => ({
                              ...prev,
                              end: { kind: 'count', count: Number(event.target.value) },
                            }))
                          }
                          disabled={!repeatEditable}
                          aria-label="共几次"
                        />
                        <span className={styles.lead}>次</span>
                      </>
                    ) : (
                      <>
                        <span className={styles.lead}>到</span>
                        <input
                          className={`field ${styles.ini} ${styles.date} ${styles.num}`}
                          type="date"
                          value={repeat.end.date}
                          onChange={(event) =>
                            setRepeat((prev) => ({
                              ...prev,
                              end: { kind: 'until', date: event.target.value },
                            }))
                          }
                          disabled={!repeatEditable}
                          aria-label="截止日期"
                        />
                      </>
                    )}
                    <div className={styles.menuWrap} data-menu-root="end">
                      <button
                        type="button"
                        className={styles.pick}
                        onClick={() => setMenu(menu === 'end' ? null : 'end')}
                        disabled={!repeatEditable}
                        aria-expanded={menu === 'end'}
                        aria-label="结束方式"
                      >
                        <span className={styles.chev} />
                      </button>
                      {menu === 'end' && (
                        <div className={styles.menu} role="menu">
                          <button
                            type="button"
                            role="menuitem"
                            className={styles.menuItem}
                            data-on={repeat.end.kind === 'count'}
                            onClick={() => chooseEnd('count')}
                          >
                            共 N 次
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            className={styles.menuItem}
                            data-on={repeat.end.kind === 'until'}
                            onClick={() => chooseEnd('until')}
                          >
                            到某天结束
                          </button>
                        </div>
                      )}
                    </div>
                  </span>

                  {repeat.freq === 'custom' && (
                    <span className={styles.roMuted}>
                      这条规则用了界面上表达不了的写法，按自定义原样保留；改它请在左边选一个频率。
                    </span>
                  )}
                  {sourceError !== null && <span className={styles.roMuted}>{sourceError}</span>}
                </>
              )}
            </span>
          </>
        )}

        {/* 准备：一行摘要 + 展开成列表 +「＋ 添加准备」
            （准备时段自己没有这一行；**新建时也没有** —— 还没有日程可挂准备） */}
        {showPreparations && !isPreparation && mode === 'edit' && (
          <>
            <span className={styles.th}>准备</span>
            <span className={styles.td}>
              <button
                type="button"
                className={`${styles.v} ${styles.vBtn}`}
                onClick={() => setPrepOpen((v) => !v)}
                aria-expanded={prepOpen}
              >
                {preparations.length === 0 ? (
                  <span className={styles.muted}>还没有</span>
                ) : (
                  `${String(preparations.length)} 条`
                )}
                <span className={styles.chev} />
              </button>
            </span>
            {prepOpen && (
              <div className={styles.list}>
                {preparations.map((preparation) => (
                  <button
                    key={preparation.id}
                    type="button"
                    className={styles.li}
                    onClick={() => onOpenPreparation?.(preparation)}
                    disabled={onOpenPreparation === undefined}
                  >
                    <span className={styles.bar} />
                    <span className={styles.liTitle}>{preparation.title}</span>
                    <span className={`${styles.when} ${styles.num}`}>
                      {clock.formatDate(new Date(preparation.startAt))}{' '}
                      {weekdayShort(clock.businessDate(new Date(preparation.startAt)))}{' '}
                      {clock.formatTime(new Date(preparation.startAt))}
                    </span>
                  </button>
                ))}
                {onAddPreparation !== undefined && editing !== undefined && (
                  <button
                    type="button"
                    className={styles.add}
                    onClick={() => onAddPreparation(editing)}
                  >
                    <span className={styles.plus}>＋</span>添加准备
                  </button>
                )}
              </div>
            )}
          </>
        )}

        {/* 已取消：被「这一次不上了」取消掉的那几次 +「恢复」。
            只在**真的有**的时候才出现 —— 空着的时候它是一行没有用的噪音
            （「准备」那一行不同：它自己就是「＋ 添加准备」的入口，所以空着也有用）。 */}
        {!isPreparation && mode === 'edit' && cancelledOccurrences.length > 0 && (
          <>
            <span className={styles.th}>已取消</span>
            <span className={styles.td}>
              <button
                type="button"
                className={`${styles.v} ${styles.vBtn}`}
                onClick={() => setCancelledOpen((v) => !v)}
                aria-expanded={cancelledOpen}
              >
                {`${String(cancelledOccurrences.length)} 条`}
                <span className={styles.chev} />
              </button>
            </span>
            {cancelledOpen && (
              <div className={styles.list}>
                {cancelledOccurrences.map((occurrence) => (
                  <div key={occurrence.id} className={styles.li}>
                    <span className={`${styles.bar} ${styles.barMuted}`} />
                    <span className={styles.liTitle}>
                      {clock.formatDate(new Date(occurrence.startAt))}{' '}
                      {weekdayShort(clock.businessDate(new Date(occurrence.startAt)))}{' '}
                      <span className={styles.num}>
                        {clock.formatTime(new Date(occurrence.startAt))}
                      </span>
                    </span>
                    <button
                      type="button"
                      className={styles.add}
                      disabled={restoringId !== null}
                      onClick={() => void restoreOccurrence(occurrence)}
                    >
                      {restoringId === occurrence.id ? '恢复中…' : '恢复'}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </>
        )}

        {/* 说明 */}
        <span className={styles.th}>说明</span>
        <span className={styles.td}>
          <input
            className={`field ${styles.v}`}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="备注（可空）"
            aria-label="说明"
          />
        </span>
      </div>

      {scopeHint !== null && <p className={styles.modeHint}>{scopeHint}</p>}

      <FormError message={error ?? submit.error} />
    </Dialog>
  )
}

// ─────────────────────────────────────────────────────────────────────────────

interface InitialValues {
  title: string
  type: EventType
  isAllDay: boolean
  isImportant: boolean
  date: string
  startTime: string
  endTime: string
  location: string
  description: string
  repeat: RepeatState
  parent: { id: string; forOccurrenceAt: string | null } | null
}

/**
 * 新建时的「共几次」缺省值。
 *
 * 16 次 ≈ 一个学期，与旧表单「第 1–16 周」同一口径。它只是一个**表单初值**，
 * 明明白白写在框里、随时可改 —— 不是在替用户猜一个存进去的数。
 */
const DEFAULT_REPEAT_COUNT = 16

function initialValues(
  clock: Clock,
  defaultDate: string,
  editing: EventOccurrence | undefined,
  createDefaults: EventFormCreateDefaults | undefined,
): InitialValues {
  if (editing !== undefined) {
    const start = new Date(editing.startAt)
    const date = clock.businessDate(start)
    const startTime = clock.formatTime(start)
    const endTime = minutesToTime(parseTime(startTime) + editing.durationMin)
    const repeat =
      editing.rrule === null
        ? { ...parseRepeat(null, date, clock), end: countEnd(DEFAULT_REPEAT_COUNT) }
        : // 起始日期等源记录回来再填（`startDate` 先留空，那时「重复」行整体不可改）
          parseRepeat(editing.rrule, '', clock)
    return {
      title: editing.title,
      type: editing.type,
      isAllDay: editing.isAllDay,
      isImportant: editing.isImportant,
      date,
      startTime: editing.isAllDay ? '00:00' : startTime,
      endTime: editing.isAllDay ? '23:59' : endTime,
      location: editing.location ?? '',
      description: editing.description ?? '',
      repeat,
      /*
       * 编辑准备时段时，父来自这条记录自己的引用（`parentEventId`），
       * 锚点来自 `forOccurrenceAt`（2026-09-14 才加到「发生」对象上，
       * 在那之前客户端拿不到「这条准备是给哪一次排的」）。
       * 标题不在 `EventOccurrence` 里 —— 靠候选列表或调用方给的 `parentTitle` 解析，
       * 两处都没有就如实说「取不到」，**不编一个标题**。
       */
      parent:
        editing.type === 'preparation' && editing.parentEventId !== null
          ? { id: editing.parentEventId, forOccurrenceAt: editing.forOccurrenceAt }
          : null,
    }
  }

  const type = createDefaults?.type ?? 'event'
  const parentEventId = createDefaults?.parentEventId ?? null
  return {
    title: '',
    type,
    isAllDay: false,
    isImportant: false,
    date: defaultDate,
    startTime: '09:00',
    endTime: '10:00',
    // 新建时地点留空 —— 不预填任何「猜」出来的值
    location: '',
    description: '',
    repeat: { ...parseRepeat(null, defaultDate, clock), end: countEnd(DEFAULT_REPEAT_COUNT) },
    /*
     * 新建准备时段时，调用方只给父的 **id**（标题由调用方通过 `parentTitle` 给，
     * 或从候选列表里解析）。两处都没有就如实说「取不到」—— 不编一个标题。
     */
    parent:
      type === 'preparation' && parentEventId !== null
        ? {
            id: parentEventId,
            forOccurrenceAt: createDefaults?.forOccurrenceAt ?? null,
          }
        : null,
  }
}

function countEnd(count: number): RepeatEnd {
  return { kind: 'count', count }
}

/** `HH:MM` → 当天的分钟数。格式不对就抛错（原生 `type="time"` 保证格式，这里只是防御） */
function parseTime(value: string): number {
  const [h, m] = value.split(':').map(Number)
  if (h === undefined || m === undefined || Number.isNaN(h) || Number.isNaN(m)) {
    throw new Error(`时间格式不对：${value}`)
  }
  return h * 60 + m
}

/** 分钟数 → `HH:MM`（超过 24:00 夹在 23:59） */
function minutesToTime(minutes: number): string {
  const clamped = Math.max(0, Math.min(minutes, 23 * 60 + 59))
  const h = Math.floor(clamped / 60)
  const m = clamped % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

/** 抬头那条标识里的「每周一 · 共 10 次」 */
function seriesIdentityOf(state: RepeatState): string {
  return state.freq === 'none' ? '不重复' : `${repeatSummary(state)} · ${endSummary(state)}`
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
