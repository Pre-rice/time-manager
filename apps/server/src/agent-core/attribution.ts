import { createHash } from 'node:crypto'
import { createBusinessTimeZone } from '@tm/shared'
import { inspect, clocksIn, type Finding, type Material, type Option } from './requirements'
import { z } from 'zod'
import type { Snapshot, State } from './actions'
import type { Matter } from './availability'
import type { Ask } from './agreements'
import type { Book, Store, Turn } from './durable'
import type { Outcome } from './checkIn'
import { matterId, submissionContactAt, signalRule } from './submission'

// 只比较已经收到的材料。允许讨论线索不等于允许读取群聊或查平台。
export type SignalRule = {
  original: string
  sources: string[]
  conversation: string
  lead: number
}
export type Signal = {
  key: string
  source: string
  origin: string
  batch: string
  author?: string
  publishedAt?: number
  correction?: { previous: string; from: number; target?: string; choice?: Signal['choice'] }
  // 只暂缓可能被本条改期的旧线索。进程中断也不能无限期挡住提醒。
  mentioned?: number[]
  holdUntil?: number
  options: Option[]
  timeZone: string
  finding?: Finding
  attemptedAt?: number
  requestedAgain?: true
  choice?: { turn: string; id: string | null }
}
function materials(book: Book) {
  const {
    school,
    facts: { signalRule: rule },
  } = book
  const list: Material[] = []
  if (!school || !rule) return list
  for (const b of school.bulletins ?? []) if (rule.sources.includes(b.source)) list.push(b)
  if (rule.sources.includes('教务'))
    for (const e of school.exams) {
      if (!e.description || e.at === null) continue
      const { term, section, examId } = e.exam
      if (
        school.tasks.some(
          (t) => t.exam?.term === term && t.exam.section === section && t.exam.examId === examId,
        )
      )
        continue
      list.push({
        source: '教务',
        id: JSON.stringify([term, section, examId]),
        revision: e.revision,
        text: e.description,
        assessment: e.at,
      })
    }
  return list
}

// 局部重合只用于缩小检索范围。实际归属还要核对模型摘录、课程名和本人回复。
function mentions(text: string, title: string) {
  if (text.includes(title)) return true
  for (let i = 0; i < title.length - 1; i++) {
    const pair = title.slice(i, i + 2)
    if (/^[\p{Script=Han}]{2}$/u.test(pair) && text.includes(pair)) return true
  }
  return false
}

function candidates(book: Book) {
  const rule = book.facts.signalRule
  if (!rule || !book.school) return []
  const options = book.school.tasks
    .map((t) => ({
      id: matterId(t),
      course: t.course,
      title: t.title,
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
  const seen = new Set<string>()
  return materials(book).flatMap((material) => {
    const pool = options.filter((o) => mentions(material.text, o.title))
    if (!pool.length) return []
    const { source, id, revision } = material
    const timeZone = book.prefs.timeZone
    const mentioned = clocksIn(material, timeZone).flatMap((t) =>
      t.at === undefined ? [] : [t.at],
    )
    // 仅同一发布者在同一来源重复发送原文且指向同一绝对时间时复用。跨日的「今晚」要重新判断。
    if (material.author && mentioned.length) {
      const fingerprint = JSON.stringify([source, material.author, material.text, mentioned])
      if (seen.has(fingerprint)) return []
      seen.add(fingerprint)
    }
    const origin = JSON.stringify([source, id, revision, timeZone, rule.conversation])
    const key = createHash('sha256')
      .update(JSON.stringify([origin, pool.map((o) => [o.id, o.course, o.title])]))
      .digest('hex')
    const signal: Signal = {
      key,
      batch: key,
      source,
      origin,
      options: pool,
      timeZone,
      mentioned,
      ...(material.author &&
        material.publishedAt !== undefined && {
          author: material.author,
          publishedAt: material.publishedAt,
        }),
    }
    return [{ material, signal }]
  })
}

export function refreshSignals(book: Book, now: number) {
  if (!book.facts.signalRule && !book.facts.signals) return
  const old = book.facts.signals
  book.facts.signals = candidates(book).flatMap(({ signal }) => {
    const prior = old?.filter((s) => s.origin === signal.origin) ?? []
    signal.holdUntil = now + 5
    if (!prior.length) return [signal]
    if (prior[0]!.batch === signal.batch) return prior
    // 本人已经回答的问题保留原选项及顺序，不把未回答的序号套到新列表。
    if (
      !prior.some((s) => s.choice) ||
      !prior.every(
        (s) =>
          s.choice?.id === null ||
          s.options.every((o) =>
            signal.options.some(
              (n) => n.id === o.id && n.title === o.title && n.course === o.course,
            ),
          ),
      )
    )
      return [signal]
    return prior.map((s, i) => {
      const f = s.finding
      if (s.choice || f?.kind !== 'risk') return { ...s, batch: signal.batch }
      const options = signal.options.filter((o) => o.title.includes(f.title))
      if (options.length === s.options.length) return { ...s, batch: signal.batch }
      const course = s.options.find((o) => o.id === f.suggested)?.course
      const finding = { ...f }
      if (course && options.filter((o) => o.course === course).length !== 1)
        delete finding.suggested
      if (new Set(options.map((o) => JSON.stringify([o.course, o.title]))).size !== options.length)
        return { ...s, batch: signal.batch, finding: { kind: 'invalid' as const } }
      return { ...s, batch: signal.batch, key: signal.batch + '.' + i, options, finding }
    })
  })
  reconcile(book.facts.signals)
}

function laterMessage(earlier: Signal, next: Signal) {
  return (
    earlier.author &&
    next.source === earlier.source &&
    next.author === earlier.author &&
    earlier.publishedAt !== undefined &&
    next.publishedAt !== undefined &&
    next.publishedAt > earlier.publishedAt
  )
}

function sameOptions(a: Signal, b: Signal) {
  return (
    a.options.length === b.options.length && a.options.every((o, i) => o.id === b.options[i]?.id)
  )
}

function target(s: Signal) {
  const choice = s.choice ?? s.correction?.choice
  if (choice) return choice.id
  return s.finding?.kind === 'risk' ? (s.finding.suggested ?? s.correction?.target) : undefined
}

function possibleCorrection(old: Signal, next: Signal) {
  const a = old.finding,
    b = next.finding
  if (
    a?.kind !== 'risk' ||
    b?.kind !== 'risk' ||
    b.replaces !== a.until ||
    !laterMessage(old, next) ||
    a.who !== b.who
  )
    return false
  const id = target(old)
  const course = next.choice?.id ?? b.suggested
  if (course && course !== (id ?? a.suggested)) return false
  return id ? next.options.some((o) => o.id === id) : sameOptions(old, next)
}

// 依据当前可用的各版材料重建更正关系。发送人来自适配器，模型不能指定被替换的记录。
export function reconcile(signals: Signal[]) {
  for (const s of signals) delete s.correction
  const ordered = signals
    .filter((s) => s.author && s.finding?.kind === 'risk')
    .sort((a, b) => a.publishedAt! - b.publishedAt!)
  for (const next of ordered) {
    const f = next.finding
    if (f?.kind !== 'risk' || f.replaces === undefined) continue
    const prior = ordered.filter((s) => possibleCorrection(s, next))
    if (prior.length !== 1) continue
    const old = prior[0]!
    // 两条互相冲突的更正不能靠遍历顺序选出胜者。
    if (ordered.some((n) => n !== next && possibleCorrection(old, n))) continue
    const id = target(old)
    const choice = old.choice ?? old.correction?.choice
    next.correction = {
      previous: old.key,
      from: f.replaces,
      ...(id && { target: id }),
      ...(choice && { choice }),
    }
  }
}

export function pendingSignal(book: Book) {
  if (!book.prefs.allowed || book.inbox.length || !book.facts.signalRule) return
  return book.facts.signals?.find((s) => !s.finding && allowed(book.facts, s))
}

// 仅回读当前仍获准的材料。时刻只是原文的一部分，未判明前不能当作提交期限。
export function unresolvedSignals(book: Book, revision: number, now: number) {
  const { facts } = book
  if (!book.prefs.allowed || !facts.signals?.length) return []
  const unanswered = facts.signals.filter(
    (s) =>
      (s.finding?.kind === 'interrupted' || s.finding?.kind === 'invalid') && allowed(facts, s),
  )
  if (!unanswered.length) return []
  return candidates(book).flatMap(({ signal, material }) => {
    const current = unanswered.find((s) => s.batch === signal.batch)
    if (!current) return []
    const waiting = current.finding?.kind === 'interrupted'
    const relevant = (material.assessment ?? now) > now || signal.mentioned?.some((t) => t > now)
    // 未回来的请求可能还在执行。只允许本人对整条未返回的材料再核一次，不能重做已部分确认的结果。
    const retry =
      waiting &&
      current.key === signal.batch &&
      !current.requestedAgain &&
      current.attemptedAt !== undefined &&
      now >= current.attemptedAt + 5 &&
      relevant &&
      !book.inbox.length
        ? { owner: facts.owner, revision, batch: signal.batch }
        : undefined
    return [
      {
        source: material.source,
        text: material.text,
        publishedAt: material.publishedAt,
        assessment: material.assessment,
        retry,
        issue: waiting
          ? '还没有核对结果，请留意原文中的时间。'
          : '有些要求没能核实，请对照原文确认。',
      },
    ]
  })
}

// 判断前占用一次机会。两个进程只能有一个提交认领，失联不自动重发模型请求。
export async function understand(
  store: Store,
  revision: number,
  book: Book,
  ask: Ask,
  now: number,
) {
  const signal = pendingSignal(book)
  if (!signal) return false
  const source = candidates(book).find((c) => c.signal.key === signal.key)
  if (!source) return false
  const owner = book.facts.owner
  signal.finding = { kind: 'interrupted' }
  signal.attemptedAt = now
  book.facts.version++
  if (!(await store.save(owner, revision, book))) return false
  const claimed = (latest: Book) => {
    const current = latest.facts.signals?.find((s) => s.key === signal.key)
    if (
      latest.facts.owner === owner &&
      latest.state.owner === owner &&
      latest.prefs.allowed &&
      current?.finding?.kind === 'interrupted' &&
      current.attemptedAt === signal.attemptedAt &&
      current.requestedAgain === signal.requestedAgain &&
      allowed(latest.facts, current) &&
      candidates(latest).some((c) => c.signal.key === current.key)
    )
      return current
    return
  }
  const { book: latest } = await store.load(owner)
  if (latest.inbox.length || !claimed(latest)) return false
  const results = await inspect(signal.options, signal.timeZone, source.material, ask, now)
  for (let i = 0; i < 3; i++) {
    const row = await store.load(owner)
    const current = claimed(row.book)
    if (!current) return false
    // 一次认领只接受一份结果。所有要求一起提交，此后独立问答、改口和提醒。
    const signals = row.book.facts.signals!
    delete current.holdUntil
    delete current.mentioned
    const parts = results.map((finding, i): Signal => ({
      ...current,
      key: current.batch + '.' + i,
      finding,
      options:
        finding.kind === 'risk'
          ? current.options.filter((o) => o.title.includes(finding.title))
          : current.options,
    }))
    signals.splice(signals.indexOf(current), 1, ...parts)
    reconcile(signals)
    row.book.facts.version++
    if (await store.save(owner, row.revision, row.book)) return true
  }
  throw new Error('记录持续变化，关联判断尚未保存')
}

export type SignalAction = {
  kind: 'signal'
  key: string
  matters: string[]
  phase: 'question' | 'risk' | 'reminder'
}
function allowed(facts: Snapshot, s: Signal) {
  const rule = signalRule(facts)
  return rule?.sources.includes(s.source) ? rule : undefined
}

export function planSignal(state: State, facts: Snapshot, s: Signal, now: number) {
  const rule = allowed(facts, s)
  const f = s.finding
  if (!rule || f?.kind !== 'risk' || f.until <= now) return
  const id = target(s)
  if (id === null || facts.signals?.some((n) => n.correction?.previous === s.key)) return
  // 同一发布者换种说法重申时限，不重复问已回答过的同一道选择题。两条材料仍分开保存。
  if (
    !id &&
    f.replaces === undefined &&
    facts.signals?.some(
      (p) =>
        laterMessage(p, s) &&
        p.choice &&
        p.finding?.kind === 'risk' &&
        p.finding.who === f.who &&
        p.finding.until === f.until &&
        sameOptions(p, s),
    )
  )
    return
  let hold = 0
  for (const n of facts.signals ?? []) {
    if (
      !laterMessage(s, n) ||
      !n.mentioned?.includes(f.until) ||
      !n.options.some((o) => s.options.some((p) => p.id === o.id))
    )
      continue
    if (n.holdUntil) hold = Math.max(hold, Math.min(n.holdUntil, f.until - 1))
  }
  const options = id ? s.options.filter((o) => o.id === id) : s.options
  // 问题会展示全部候选。有人要求暂停其中一份时，不能拿剩下的选项猜归属。
  for (const option of options) {
    const allowedAt = submissionContactAt(facts, option.id)
    if (allowedAt === undefined || allowedAt >= f.until) return
    hold = Math.max(hold, allowedAt)
  }
  // 已交或时间一致的课程仍是可能的答案，不能据此把消息自动判给另一门。
  const last = state.contacts.findLast((c) => c.signal?.key === s.key)
  const informed =
    s.correction && state.contacts.some((c) => c.signal?.key === s.correction?.previous)
  const items = facts.matters.filter(
    (m) =>
      options.some((o) => o.id === m.id) &&
      !m.done &&
      (m.due === null || m.due > now) &&
      (m.submission?.due !== f.until || m.submission.unavailable || (informed && !last)) &&
      !facts.progress?.some((p) => p.matterId === m.id && p.status === 'submitted'),
  )
  if (!items.length) return
  const matters = items.map((m) => m.id)
  const until = Math.min(f.until, ...items.map((m) => m.due ?? Infinity))
  const consistent = items.every((m) => m.submission?.due === f.until && !m.submission.unavailable)
  const phase = !id
    ? 'question'
    : !consistent && (last || now >= until - rule.lead)
      ? 'reminder'
      : 'risk'
  if (last && (!id || last.at >= until - rule.lead)) return
  const at = Math.max(hold, last ? until - rule.lead : informed ? 0 : until - 1440)
  const part: SignalAction = { kind: 'signal', key: s.key, matters, phase }
  return { part, at, until }
}

function label(o: Option) {
  return o.course + ' · ' + o.title
}
function labels(s: Signal) {
  const courses = s.options.map((o) => o.course)
  return new Set(courses).size === courses.length ? courses : s.options.map(label)
}

function comparison(item: Matter, s: Signal) {
  const zone = createBusinessTimeZone(s.timeZone)
  const time = (t: number) => zone.format(new Date(t * 60000)).slice(0, 16)
  const record = item.submission
  if (record?.submitted) return 'eLearning 上已经显示已交。'
  if (!record || record.unavailable) return '目前没有核实的应交时间。'
  const { due, lock } = record
  const match = s.finding?.kind === 'risk' && s.finding.until === due
  const known =
    due === null
      ? 'eLearning 未列出应交时间。'
      : 'eLearning 记录的应交时间为 ' +
        time(due) +
        (match ? '，与这条消息一致。' : '，两个时间不一致。')
  return (
    known + (lock != null && lock < (due ?? Infinity) ? '入口会在 ' + time(lock) + ' 关闭。' : '')
  )
}

export function signalText(facts: Snapshot, s: Signal, action: SignalAction) {
  const f = s.finding!
  if (f.kind !== 'risk') throw new Error('缺少可核对的线索')
  const zone = createBusinessTimeZone(s.timeZone)
  const time = (t: number) => zone.format(new Date(t * 60000)).slice(0, 16)
  const source = s.source === '教务' ? '教务考核记录' : '「' + s.source + '」的消息'
  const basis =
    (s.correction ? '这条更正涉及原先的 ' + time(s.correction.from) + '。' : '') +
    (f.fromContext ? '上文提到「' + f.title + '」。' : '') +
    source +
    '写着“' +
    f.quote.replace(/。$/, '') +
    '”' +
    (s.source === '教务' ? '，考核时间为 ' : '，提到的时间是 ') +
    time(f.until) +
    '。'
  if (action.phase === 'question') {
    const choices = labels(s).map((name) => '「' + name + '」')
    const what = choices.some((c) => c.includes(' · ')) ? '哪项作业' : '哪门课'
    return (
      basis +
      (choices.length === 1
        ? '这说的是' + choices[0] + '吗？'
        : '这说的是' + what + '，' + choices.join('还是') + '？')
    )
  }
  const item = facts.matters.find((m) => m.id === action.matters[0])!
  return (
    (action.phase === 'reminder' ? '快到较早的时限了。' : '') +
    basis +
    (s.choice
      ? '你确认这条消息说的是'
      : s.correction?.choice
        ? '按你之前确认的课程，这可能关系到'
        : '这可能关系到') +
    '「' +
    item.title +
    '」。' +
    comparison(item, s) +
    (item.submission?.due === f.until && !item.submission.unavailable ? '' : '建议先核对。') +
    '我没有改动日历。'
  )
}

export function related(book: Book, turn: Turn, now: number) {
  const s = book.facts.signals?.find((s) => s.key === turn.replyToSignal)
  if (
    !s ||
    book.facts.signals?.some((n) => n.correction?.previous === s.key) ||
    turn.focus !== undefined ||
    turn.replyToCheckIn !== undefined ||
    turn.replyToTiming !== undefined ||
    !turn.conversation ||
    allowed(book.facts, s)?.conversation !== turn.conversation ||
    !book.state.contacts.some(
      (c) => c.signal?.key === s.key && c.signal.conversation === turn.conversation && c.at <= now,
    )
  )
    return
  return s
}

const answer = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('select'), course: z.string().min(1) }),
  z.strictObject({ kind: z.literal('withdraw') }),
  z.strictObject({ kind: z.literal('unclear') }),
])
function literalChoice(s: Signal, text: string) {
  const input = text.trim()
  const ordinal = ['第一', '第二', '第三', '第四'].indexOf(input.replace(/[门项]$/, ''))
  const choices = labels(s)
  return ordinal < 0 ? choices.find((c) => c === input) : choices[ordinal]
}

export function signalChoice(book: Book, s: Signal, text: string) {
  const asked = book.state.contacts.some(
    (c) => c.signal?.key === s.key && c.signal.phase === 'question',
  )
  return asked ? literalChoice(s, text) : labels(s).find((c) => c === text.trim())
}

// 同一条来源可能先问归属，再发警示。回复只带来源编号，不能把后来确定的归属倒填给旧问题。
export function signalFocus(book: Book, key: string, now: number) {
  const sent = book.state.contacts.filter((c) => c.signal?.key === key && c.at <= now)
  const id = sent[0]?.subjects[0]?.id
  return id &&
    sent.every(
      (c) => c.signal!.phase !== 'question' && c.subjects.length === 1 && c.subjects[0]!.id === id,
    )
    ? id
    : null
}

// 只有同一对话中紧接问题的原样短答才省去手动引用，收件时固定所指，恢复时不重猜。
export function adjacentSignal(book: Book, turn: Turn, now: number) {
  if (book.inbox.length || !turn.conversation) return
  const last = book.state.contacts.at(-1)
  if (
    !last?.signal ||
    last.signal.phase !== 'question' ||
    last.at > now ||
    now - last.at > 15 ||
    book.state.contacts
      .slice(0, -1)
      .some((c) => c.at === last.at && c.signal?.phase === 'question') ||
    book.receipts.at(-1)?.contactCount === book.state.contacts.length
  )
    return
  const s = related(book, { ...turn, replyToSignal: last.signal.key }, now)
  if (s && s.finding?.kind === 'risk' && now < s.finding.until && literalChoice(s, turn.text))
    return s.key
  return
}

export async function resolveSignal(
  book: Book,
  turn: Turn,
  now: number,
  ask: Ask,
): Promise<{ answer: string; outcome: Outcome; matterId?: string }> {
  const s = related(book, turn, now)
  if (!s)
    return {
      answer: '',
      outcome: { kind: 'clarify', reply: '原消息或候选已经变了，没有改动关联。' },
    }
  const text = turn.text
  const courses = labels(s)
  const literal = signalChoice(book, s, text)
  const result = literal
    ? { kind: 'select' as const, course: literal }
    : answer.safeParse(
        await ask(
          '本人在回答一条消息指哪门课。只输出 JSON。明确指认或改口用 {"kind":"select","course":"本人逐字说出的完整课程名"}，明确否认有关或撤销关联用 {"kind":"withdraw"}，猜测、提问、转述或不确定用 {"kind":"unclear"}。只判断这条关联。',
          JSON.stringify({ 可选课程: courses, 本人这次说: text }),
        ),
      ).data
  if (!result)
    return { answer: '', outcome: { kind: 'invalid', reply: '没能判断你的回答，关联未改。' } }
  const choices =
    result.kind === 'select' && (literal === result.course || text.includes(result.course))
      ? s.options.filter((_, i) => courses[i] === result.course)
      : []
  if (result.kind !== 'withdraw' && choices.length !== 1)
    return {
      answer: '',
      outcome: {
        kind: 'clarify',
        reply: '还没改动关联。是' + courses.join('还是') + '，或都不是？',
      },
    }
  const choice = choices[0]
  const item = choice && book.facts.matters.find((m) => m.id === choice.id)
  if (choice && !item)
    return { answer: '', outcome: { kind: 'clarify', reply: '原作业已变化，没有改动关联。' } }
  const reply =
    choice && item
      ? '这条消息按「' + label(choice) + '」理解。' + comparison(item, s) + '我没有改动提交时间。'
      : '这条消息不再关联作业。'
  return {
    answer: '',
    outcome: { kind: 'attribute', key: s.key, selected: choice?.id ?? null, reply },
  }
}
