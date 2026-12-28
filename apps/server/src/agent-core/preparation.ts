import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { active, blocked, followUp } from './actions'
import { selectRequirements } from './criteria'
import { readTogether, selectExcerpts, selectionId, verified, type Reading } from './reading'
import { conditions, retained, type Proposal } from './mandate'
import { remainingStatement } from './openMandates'
import { stopped } from './submissionContact'
import { pendingReadings, readingPaused } from './pendingReadings'
import { ModelUnavailable, rememberPause, restoredAt, suspendedService } from './responsibilities'
import type { Ask } from './agreements'
import type { Book, Store } from './durable'

// 只传来源标识，不把本人原话、疑问或资料正文交给读取器。适用届次由适配器核实。
// 只有来源适配器核实的必读附件可用作前提。正文中提到一个名字不足以自动读取。
type Paragraph = string | { text: string; requires: string }
export type PublicQuery = { owner: string; matterId: string; source: string; edition: string }
export type ReadPublic = (
  query: PublicQuery,
) => Promise<
  PublicQuery &
    (
      | { kind: 'published'; paragraphs: Paragraph[]; validUntil?: number }
      | { kind: 'pending'; availableAt: number }
    )
>
type Excerpt = { source: string; text: string; requires?: string; validUntil?: number }
type Step =
  | { kind: 'decide' }
  | { kind: 'read'; source: string }
  | { kind: 'verify' }
  | { kind: 'share'; proof: number[] }
  | { kind: 'paused'; read?: { kind: 'read'; source: string } }
  | { kind: 'running'; revision: number }
  | { kind: 'end'; reason: string; retained?: true }

export type Preparation = {
  waiting?: { service: string; epoch: number; at: number; retryAfter: number }
  hold?: string
  confirmation?: string
  mandate?: string[]
  reading?: Reading
  grant: string
  scope?: Book['facts']['grants'][number]
  matterId: string
  original: string
  edition: string
  notify: boolean
  limit: number
  decisions: number
  next: number
  step: Step
  evidence: Excerpt[]
  questions: { source: string; question: string }[]
  selected?: number[]
  selection?: { at: number; id: string }
}

function access(book: Book, p: Preparation, at: number) {
  const { facts } = book
  const grant = facts.grants.find((g) => g.id === p.grant)
  if (
    !conditions(p) ||
    !grant?.preparationOnly ||
    (p.scope && !isDeepStrictEqual(p.scope, grant)) ||
    grant.matterId !== p.matterId ||
    !Number.isSafeInteger(grant.until) ||
    grant.until <= at ||
    !Number.isSafeInteger(grant.reads) ||
    grant.reads <= 0 ||
    facts.grants.some((g) => g !== grant && g.id === p.grant) ||
    facts.watches?.some((w) => w.lookup?.grant === p.grant) ||
    !facts.matters.some((m) => m.id === p.matterId && active(m, at)) ||
    p.evidence.some((e) => !grant.sources.includes(e.source))
  )
    return
  return grant
}

// 确认由可信入口提供。模型不能代选账号、授予来源权限或依据自己的提议启动查阅。
export async function confirmPreparation(
  store: Store,
  owner: string,
  approval: { turn: string; edition: string; limit: number; notify: boolean; proposal: Proposal },
  now: number,
) {
  const { turn, edition, limit, notify, proposal } = structuredClone(approval)
  const { book, revision } = await store.load(owner)
  const { facts } = book
  const receipt = book.receipts.at(-1)
  const grant = facts.grants.find((g) => g.id === proposal.grant.id)
  const prior = book.preparations?.find((p) => p.grant === proposal.grant.id)
  if (
    !receipt ||
    receipt.turn.id !== turn ||
    receipt.turn.owner !== owner ||
    facts.owner !== owner ||
    (receipt.proposalVersion ?? receipt.version + (proposal.previous ? 1 : 0)) !== facts.version ||
    !isDeepStrictEqual(receipt.outcome, proposal) ||
    !grant?.preparationOnly ||
    grant.matterId !== receipt.matterId ||
    !isDeepStrictEqual(grant, proposal.grant) ||
    !grant.sources.length ||
    !book.prefs.allowed ||
    book.inbox.length ||
    !Number.isSafeInteger(now) ||
    now < receipt.at ||
    !edition.trim() ||
    !Number.isSafeInteger(limit) ||
    limit <= 0 ||
    typeof notify !== 'boolean' ||
    proposal.original !==
      remainingStatement(
        receipt.reminderPlan?.rest ??
          remainingStatement(receipt.turn.text, stopped(receipt.alerts)) ??
          '',
        receipt.controls,
      ) ||
    !proposal.original.trim() ||
    (notify && proposal.notify !== true) ||
    (proposal.previous &&
      (!prior || !prior.notify || !isDeepStrictEqual(conditions(prior), proposal.previous))) ||
    (prior &&
      (prior.step.kind !== 'paused' ||
        !isDeepStrictEqual(prior.scope, grant) ||
        prior.edition !== edition ||
        limit > prior.limit ||
        limit <= prior.decisions ||
        (notify && !prior.notify))) ||
    book.preparations?.some(
      (p) =>
        p !== prior &&
        (p.grant === grant.id || (p.matterId === grant.matterId && p.step.kind !== 'end')),
    )
  )
    return false
  const original = proposal.previous?.[0] ?? proposal.original
  const waiting = proposal.previous && prior?.step.kind === 'paused' ? prior.step.read : undefined
  const job: Preparation = {
    confirmation: turn,
    matterId: grant.matterId,
    grant: grant.id,
    scope: structuredClone(grant),
    original,
    edition,
    limit,
    notify,
    mandate: [...(proposal.previous ?? []), proposal.original],
    decisions: prior?.decisions ?? 0,
    next: waiting ? Math.max(now, prior!.next) : now,
    step: waiting ?? { kind: 'decide' },
    questions: [],
    // 重新确认后可以重看已获准的原文，不能沿用旧问题、判断、待发消息或重置预算。
    evidence: prior?.evidence ?? [],
  }
  if (!access(book, job, now)) return false
  if (prior) book.preparations = book.preparations!.map((p) => (p === prior ? job : p))
  else book.preparations = [...(book.preparations ?? []), job]
  facts.version++
  return store.save(owner, revision, book)
}

// 调度独立于事项是否有截止时间。没有准备目的时，单独一份读取授权不会自动触发工作。
function* scheduled(book: Book, held = pendingReadings(book)) {
  if (!book.prefs.allowed) return
  for (const job of book.preparations ?? []) {
    if (
      job.hold ||
      job.step.kind === 'end' ||
      job.step.kind === 'paused' ||
      readingPaused(book, job, held) ||
      !job.original.trim() ||
      !job.edition.trim() ||
      !Number.isSafeInteger(job.next)
    )
      continue
    const wait = job.waiting
    const at =
      job.step.kind === 'share'
        ? Math.max(
            job.next,
            book.facts.quietUntil ?? 0,
            followUp(book.facts, job.matterId)?.at ?? 0,
          )
        : wait
          ? Math.max(job.next, restoredAt(book, wait) ?? wait.retryAfter)
          : job.next
    if (access(book, job, at)) yield { job, at }
  }
}

export function nextPreparation(book: Book) {
  let first: { at: number; job: Preparation } | undefined
  for (const work of scheduled(book)) if (!first || work.at < first.at) first = work
  return first
}

function end(reason: string): Step {
  return { kind: 'end', reason }
}
function dependency(job: Preparation, sources: string[], cite: number[]): Step | undefined {
  for (const id of cite) {
    const source = job.evidence[id - 1]!.requires
    if (!source || job.evidence.some((e) => e.source === source)) continue
    if (!sources.includes(source)) return end('缺少核实前提的授权或次数')
    job.questions.push({ source, question: '核实原文第' + id + '条所需的前置要求' })
    return { kind: 'read', source }
  }
  return undefined
}

async function decide(
  ask: Ask,
  kind: 'decide' | 'verify',
  title: string,
  job: Preparation,
  sources: string[],
): Promise<Step> {
  // 资料已经读完时直接作判断，不要求模型把它再抄一遍。
  if (kind === 'verify' || (job.notify && !sources.length)) {
    if (!job.notify || !job.evidence.length) return end('无法核对联系条件')
    const result = await readTogether(ask, title, job)
    if (!result) return end('阅读结果无效')
    const missing = dependency(job, sources, result.cite)
    if (missing) return missing
    job.reading = result
    job.selected = result.cite
    if (result.result === '符合') return { kind: 'share', proof: [...result.cite] }
    return end(result.result === '不明' ? '缺少适用依据' : '没有同时符合的步骤')
  }
  const pick = sources.length
    ? await selectRequirements(ask, title, job, sources)
    : await selectExcerpts(ask, title, job)
  if (!pick) return end('无法核对模型提议')
  if (pick.kind === 'read') {
    const source =
      typeof pick.source === 'number'
        ? sources[pick.source - 1]
        : sources.filter((s) => s === pick.source).length === 1
          ? pick.source
          : undefined
    if (!source) return end('没有获准的来源')
    job.questions.push({ source, question: pick.question })
    return { kind: 'read', source }
  }
  if (!pick.cite.length) return end('未找到可用依据')
  if (new Set(pick.cite).size !== pick.cite.length) return end('重复引用')
  if (pick.cite.some((id) => !job.evidence[id - 1])) return end('引用无法核对')
  const missing = dependency(job, sources, pick.cite)
  if (missing) return missing
  job.selected = pick.cite
  return job.notify ? { kind: 'verify' } : retained()
}

// 附件和未引用的更正同样参与过判断。任一来源已失效，就不能再沿用当时的结论。
function expired(evidence: Excerpt[], at: number) {
  return evidence.some(
    ({ validUntil }) =>
      validUntil !== undefined && (!Number.isSafeInteger(validUntil) || validUntil <= at),
  )
}

function material(book: Book, p: Preparation, proof: number[], now: number) {
  const item = book.facts.matters.find((m) => m.id === p.matterId)
  if (
    !item ||
    expired(p.evidence, now) ||
    !p.notify ||
    !Array.isArray(proof) ||
    !proof.length ||
    proof.some((n) => !Number.isSafeInteger(n) || !p.evidence[n - 1]) ||
    !isDeepStrictEqual(p.reading?.cite, proof) ||
    !verified(item.title, p, proof)
  )
    return
  const quotes = proof.map((n) => p.evidence[n - 1]!)
  const text = [
    '我查了「' + item.title + '」' + p.edition + '的公开说明，找到了你关心的要求。',
    ...quotes.map((q) => q.source + '「' + q.text + '」'),
  ].join('\n')
  return { text, quotes, sources: [...new Set(quotes.map((q) => q.source))] }
}

// 回看只认原联系和原委托，不生成可执行动作，不消耗读取次数。
export function sharedExcerpts(book: Book, goal: string, position: number, now: number) {
  const contact = book.state.contacts[position - 1]
  if (
    !contact?.share?.confirmation ||
    !Number.isSafeInteger(contact.at) ||
    contact.subjects.length !== 1 ||
    contact.subjects[0]?.id !== goal ||
    contact.at > now ||
    !book.prefs.allowed
  )
    return
  const { grant, confirmation } = contact.share
  const jobs = book.preparations?.filter((p) => p.grant === grant)
  if (jobs?.length !== 1) return
  const p = jobs[0]!
  if (
    p.matterId !== goal ||
    p.confirmation !== confirmation ||
    !p.scope ||
    p.hold ||
    p.step.kind !== 'end' ||
    !p.reading ||
    !access(book, p, now) ||
    readingPaused(book, p, pendingReadings(book))
  )
    return
  const result = material(book, p, p.reading.cite, now)
  if (!result || result.text !== contact.text) return
  return {
    reference: {
      position,
      at: contact.at,
      confirmation,
      digest: p.reading.digest,
      edition: p.edition,
      sources: result.sources,
    },
    quotes: result.quotes.map(({ source, text }) => ({ source, text })),
  }
}

export function sharedMaterial(book: Book, goal: string, position: number, now: number) {
  return sharedExcerpts(book, goal, position, now)?.reference
}

function retainedFile(
  book: Book,
  p: Preparation,
  now: number,
  held: ReturnType<typeof pendingReadings>,
) {
  const { facts, preparations = [] } = book
  const item = facts.matters.find((m) => m.id === p.matterId)
  if (!book.prefs.allowed || !item || !Number.isSafeInteger(now)) return
  const { step, selection, selected } = p
  if (
    p.notify ||
    p.hold ||
    step.kind !== 'end' ||
    !step.retained ||
    !selection?.id ||
    selection.at > now ||
    !selected?.length ||
    preparations.some((other) => other !== p && other.grant === p.grant) ||
    readingPaused(book, p, held) ||
    !access(book, p, now) ||
    expired(p.evidence, now) ||
    selection.id !== selectionId(facts.owner, item.title, p, selection.at)
  )
    return
  return {
    reference: { retained: selection.id, edition: p.edition, at: selection.at },
    mandate: p.mandate!,
    availableUntil: p.evidence.reduce(
      (end, e) => Math.min(end, e.validUntil ?? end),
      Math.min(p.scope!.until, item.due ?? Infinity),
    ),
  }
}

// 只供本人在事项中打开。展示同一委托的全部依据，标明摘录，不把摘录当成已核准的结论。
export function retainedMaterials(book: Book, goal: string, now: number) {
  const held = pendingReadings(book)
  return (book.preparations ?? []).flatMap((p) => {
    const file = p.matterId === goal && retainedFile(book, p, now, held)
    if (!file) return []
    return [
      {
        ...file,
        quotes: p.evidence.map(({ source, text }, i) => ({
          source,
          text,
          selected: p.selected!.includes(i + 1),
        })),
      },
    ]
  })
}

type Progress = { reason: string } & (
  | { status: 'ended' | 'paused' | 'running' | 'unavailable' }
  | { status: 'scheduled'; nextCheck: number }
  | { status: 'available'; availableUntil: number }
)

export function preparationStop(book: Book, job: Preparation) {
  if (
    !job.confirmation ||
    !job.scope ||
    (job.step.kind === 'end' && !job.step.retained && !(job.notify && job.reading))
  )
    return
  // 进度中不带委托原话或来源。固定确认时的范围，不绑定此后查到了哪一步。
  const { id, matterId, sources, until, reads, preparationOnly } = job.scope
  const basis = createHash('sha256')
    .update(
      JSON.stringify([
        id,
        matterId,
        sources,
        until,
        reads,
        preparationOnly,
        job.original,
        job.mandate,
        job.limit,
      ]),
    )
    .digest('hex')
  return {
    owner: book.facts.owner,
    matterId: job.matterId,
    grant: job.grant,
    confirmation: job.confirmation,
    edition: job.edition,
    title: book.facts.matters.find((m) => m.id === job.matterId)?.title ?? null,
    basis,
  }
}

// 本人查看进度时沿用调度与取用检查。下次检查不等于届时一定能读到或获准转达。
export function preparationProgress(book: Book, now: number) {
  const held = pendingReadings(book)
  const plan = new Map(Array.from(scheduled(book, held), ({ job, at }) => [job, at] as const))
  function progress(job: Preparation): Progress {
    const { step } = job
    if (step.kind === 'end') {
      if (!step.retained) return { status: 'ended', reason: step.reason }
      const file = retainedFile(book, job, now, held)
      if (file)
        return { status: 'available', reason: step.reason, availableUntil: file.availableUntil }
      return {
        status: 'unavailable',
        reason: expired(job.evidence, now)
          ? '留存资料已过期，不会自动重新查阅'
          : '留存资料当前无法核对，不会自动重新查阅',
      }
    }
    if (!book.prefs.allowed || !access(book, job, now))
      return { status: 'unavailable', reason: '当前授权或事项不支持继续准备' }
    if (expired(job.evidence, now)) return { status: 'unavailable', reason: '资料已失效，不会沿用' }
    if (job.hold || step.kind === 'paused')
      return { status: 'paused', reason: '等你确认是否继续或重新说明委托' }
    if (readingPaused(book, job, held))
      return { status: 'paused', reason: '有可能影响委托的消息尚未处理' }
    if (step.kind === 'running')
      return job.next <= now
        ? { status: 'unavailable', reason: '尝试已超时，不会自动重试' }
        : { status: 'running', reason: '尝试已开始，正在等结果' }
    if (step.kind !== 'share' && job.decisions >= job.limit)
      return { status: 'unavailable', reason: '判断预算已用完' }
    const nextCheck = plan.get(job)
    if (nextCheck === undefined || expired(job.evidence, nextCheck))
      return { status: 'unavailable', reason: '现有资料或授权不足以继续准备' }
    const reason =
      step.kind === 'share'
        ? '等待核对能否转达'
        : step.kind === 'read'
          ? '等待查阅来源'
          : job.waiting
            ? '等待恢复判断'
            : '等待整理或核对资料'
    return { status: 'scheduled', reason, nextCheck }
  }
  return (book.preparations ?? []).map((job) => ({
    matterId: job.matterId,
    title: book.facts.matters.find((m) => m.id === job.matterId)?.title,
    edition: job.edition,
    decisions: job.decisions,
    reads: book.state.readings.filter((r) => r.grant === job.grant && r.purpose === 'preparation')
      .length,
    stop: preparationStop(book, job),
    ...progress(job),
  }))
}

// 只能指定一份本人看过的留存，或一次转达。不按标题、来源或最近时间猜测。
export function projectEvidence(
  book: Book,
  goal: string,
  source: { position?: number; retained?: string },
  now: number,
) {
  if (source.retained !== undefined) {
    if (source.position !== undefined) return
    return retainedMaterials(book, goal, now).find((m) => m.reference.retained === source.retained)
  }
  return source.position !== undefined
    ? sharedExcerpts(book, goal, source.position, now)
    : undefined
}

function share(book: Book, p: Preparation, proof: number[], now: number) {
  const result = material(book, p, proof, now)
  if (!result) return
  const action = {
    kind: 'share' as const,
    matterId: p.matterId,
    grant: p.grant,
    text: result.text,
    ...(p.confirmation && { confirmation: p.confirmation }),
  }
  return blocked(book.state, book.facts, action, now) ? undefined : action
}

// 准备只提供已经核准的内容，不能独立决定再发一条消息。
export function readyShares(book: Book, now: number) {
  return Array.from(scheduled(book)).flatMap(({ at, job }) => {
    if (at > now || job.step.kind !== 'share') return []
    const part = access(book, job, now) && share(book, job, job.step.proof, now)
    if (part) return [{ job, part }]
    job.step = end('联系条件不再满足')
    return []
  })
}

const nonempty = z.string().refine((t) => t.trim().length > 0)
const published = z
  .array(z.union([nonempty, z.strictObject({ text: nonempty, requires: nonempty })]))
  .min(1)
type Result = {
  step: Step
  later?: number
  evidence?: Excerpt[]
  waiting?: NonNullable<Preparation['waiting']>
}
async function lookup(
  read: ReadPublic,
  query: PublicQuery,
  start: number,
  until: number,
  remaining: number,
): Promise<Result> {
  const result = await read({ ...query })
  if (
    result.owner !== query.owner ||
    result.matterId !== query.matterId ||
    result.source !== query.source ||
    result.edition !== query.edition
  )
    return { step: end('无法核对来源、对象或届次') }
  if (
    result.kind === 'pending' &&
    Number.isSafeInteger(result.availableAt) &&
    result.availableAt > start
  )
    return result.availableAt < until && remaining > 0
      ? { step: { kind: 'read', source: query.source }, later: result.availableAt }
      : { step: end('尚未发布，授权内无法再查') }
  if (result.kind !== 'published') return { step: end('资料不完整') }
  const paragraphs = published.safeParse(result.paragraphs).data
  if (!paragraphs) return { step: end('资料不完整') }
  return {
    step: { kind: 'decide' },
    evidence: paragraphs.map((p) => ({
      source: query.source,
      ...(result.validUntil !== undefined && { validUntil: result.validUntil }),
      ...(typeof p === 'string' ? { text: p } : p),
    })),
  }
}

// 每次唤醒至多做一次外部尝试。先占用预算再调用，不在持锁期间等待，旧结果不得覆盖本人新交代。
export async function prepare(
  store: Store,
  revision: number,
  book: Book,
  job: Preparation,
  now: number,
  clock: () => number,
  ask?: Ask,
  read?: ReadPublic,
) {
  const { facts, state } = book
  const { owner } = facts
  const step = job.step
  async function save(reason: string) {
    job.step = end(reason)
    await store.save(owner, revision, book)
  }
  const grant = access(book, job, now)
  if (!grant) return save('授权或目的已失效')
  if (expired(job.evidence, now)) return save('资料已失效')
  if (step.kind === 'end' || step.kind === 'paused') return
  if (step.kind === 'running') return save('尝试中断，未自动重试')
  if (step.kind === 'share') throw Error('待转达的资料应由共同回顾处理')
  const used = state.readings.filter((r) => r.grant === grant.id)
  const sources =
    used.length >= grant.reads ? [] : grant.sources.filter((s) => !used.some((r) => r.source === s))
  if (
    !Number.isSafeInteger(job.limit) ||
    !Number.isSafeInteger(job.decisions) ||
    job.decisions < 0 ||
    job.decisions >= job.limit
  )
    return save('判断预算已用完')
  const draft: Preparation = { ...job, questions: [...job.questions] }
  delete draft.selected
  delete draft.reading
  const title = facts.matters.find((m) => m.id === job.matterId)!.title
  let run: (start: number) => Promise<Result>
  if (step.kind === 'read') {
    if (!read) return save('未配置公开资料适配器')
    if (used.length >= grant.reads || !grant.sources.includes(step.source))
      return save('读取预算或范围不足')
    const query = { owner, matterId: job.matterId, source: step.source, edition: job.edition }
    run = (start) => lookup(read, query, start, grant.until, grant.reads - used.length - 1)
    state.readings.push({
      grant: grant.id,
      matterId: job.matterId,
      at: now,
      source: step.source,
      material: null,
      purpose: 'preparation',
    })
  } else {
    if (step.kind === 'decide' && !sources.length && !job.evidence.length) return save('无可用来源')
    if (!ask) return save('未配置准备模型')
    // 公开资料已经取得。服务明确要求稍后再试时，只延后依赖模型的步骤，不占判断次数。
    const outage = suspendedService(book, ask.service, now)
    if (outage?.retryAfter !== undefined) {
      job.waiting = { ...outage, retryAfter: outage.retryAfter }
      await store.save(owner, revision, book)
      return
    }
    delete job.waiting
    run = async () => ({ step: await decide(ask, step.kind, title, draft, sources) })
    job.decisions++
  }
  job.step = { kind: 'running', revision: revision + 1 }
  const expires = Math.min(now + 5, grant.until)
  job.next = expires
  if (!(await store.save(owner, revision, book))) return
  revision++
  // 版本用于竞争写入。判定本次尝试是否仍有效，只核对它真实依赖的委托、资料和已花次数。
  const readings = (state: Book['state']) => state.readings.filter((r) => r.grant === job.grant)
  function current(b: Book, at: number) {
    const p = b.preparations?.find((p) => p.step.kind === 'running' && p.step.revision === revision)
    if (
      !p ||
      b.facts.owner !== owner ||
      b.state.owner !== owner ||
      !b.prefs.allowed ||
      p.hold ||
      readingPaused(b, p, pendingReadings(b)) ||
      at >= expires ||
      (p.notify && !job.notify) ||
      !isDeepStrictEqual(p, { ...job, notify: p.notify }) ||
      !isDeepStrictEqual(access(b, p, at), grant) ||
      b.facts.matters.find((m) => m.id === p.matterId)?.title !== title ||
      !isDeepStrictEqual(readings(b.state), readings(state))
    )
      return
    return p
  }
  function time(after: number) {
    const at = clock()
    if (!Number.isSafeInteger(at) || at < after) throw Error('准备时间无效')
    return at
  }
  const latest = await store.load(owner)
  const start = time(now)
  if (!current(latest.book, start)) return
  if (expired(job.evidence, start)) return save('资料已失效')
  let result: Result
  try {
    result = await run(start)
  } catch (error) {
    // 只接续被同一服务明确拒绝的判断。读取失败、响应丢失等情况不重试，已登记次数不退。
    if (
      step.kind === 'read' ||
      !(error instanceof ModelUnavailable) ||
      error.service !== ask?.service ||
      error.retryAfter === undefined ||
      error.retryAfter <= start ||
      book.modelReady?.some((r) => r.service === error.service && r.epoch >= error.epoch)
    ) {
      await save(step.kind === 'read' ? '读取失败' : '判断失败')
      throw Error('本次准备中断，未自动重试')
    }
    result = {
      step: job.decisions < job.limit ? step : end('判断预算已用完'),
      waiting: {
        service: error.service,
        epoch: error.epoch,
        at: start,
        retryAfter: error.retryAfter,
      },
    }
  }
  // 冲突时重做的只有本地合入。不能重复读取或重复调用模型，也不能覆盖新写入的提醒。
  for (let i = 0; i < 3; i++) {
    const saved = await store.load(owner)
    const at = time(start)
    const paused = result.waiting && rememberPause(saved.book, result.waiting)
    const p = current(saved.book, at)
    if (!p) {
      // 委托已撤回或过期，拒绝旧结果。明确的服务期限仍对其他任务有效。
      if (at >= expires && saved.revision === revision) {
        if (result.waiting) rememberPause(book, result.waiting)
        return save('结果已过期')
      }
      if (!paused || (await store.save(owner, saved.revision, saved.book))) return
      continue
    }
    if (expired(p.evidence, at) || (result.evidence && expired(result.evidence, at))) {
      p.step = end('资料已失效')
      if (await store.save(owner, saved.revision, saved.book)) return
      continue
    }
    if (result.waiting) p.waiting = result.waiting
    p.evidence.push(...(result.evidence ?? []))
    p.questions = draft.questions
    if (draft.selected) {
      p.selected = draft.selected
      const id = selectionId(owner, title, p, at)
      if (id) p.selection = { at, id }
    }
    if (draft.reading && p.notify) p.reading = draft.reading
    p.step =
      !p.notify && (result.step.kind === 'verify' || draft.reading) ? retained() : result.step
    p.next = Math.max(result.later ?? 0, at + 1)
    if (await store.save(owner, saved.revision, saved.book)) return
  }
  throw Error('记录持续变化，尚未保存准备结果')
}
