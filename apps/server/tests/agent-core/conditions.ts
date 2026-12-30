import type { Ask } from '../../src/agent-core/agreements'
import type { Invitation } from '../../src/agent-core/commitments'
import { receiveLegacy as receive, wake, wakeAt, type Store } from '../../src/agent-core/durable'
import { discuss, answerDiscussion } from '../../src/agent-core/discussion'
import { fresh, memory, monday, evening } from './direct'
import { at } from './week'
import { arrange, gap, night, student, warning } from './night'
import { paper } from './priorities'

export const late = at(2, 21, 15)
export const tomorrow = at(3, 19)
export const choose = async () => ({ picks: [1], reason: '有可用的空档' })

// 两个账号共用日历布局和事项编号。前置条件须在接受邀请时就说清。
export async function project(
  owner = 'first',
  after?: Invitation['after'],
  { title, step } = { title: '毕业短片', step: '选出片头的三个镜头' },
) {
  const data = fresh(owner)
  const { facts, state } = data
  const course = paper({ due: at(2, 21) })
  course.remaining = []
  facts.matters = [course, { id: 'film', title, due: null, remaining: null, done: false }]
  facts.bookings = []
  facts.windows = [evening, late, tomorrow].map((start) => ({ start, end: start + 30 }))
  facts.wishes = []
  const terms = {
    matterId: 'film',
    minutes: 20,
    step,
    when: 'free' as const,
    ...(after && { after }),
    timeZone: data.prefs.timeZone,
    until: at(4, 0),
  }
  const offer = discuss(state, facts, monday, terms)
  data.facts = (
    await answerDiscussion(
      state,
      offer,
      monday,
      {
        owner,
        id: 'agree',
        text: '好',
        replyTo: offer.discussion!.terms.id,
      },
      terms,
      async () => ({ answer: 'accept' }),
    )
  ).facts
  return data
}

export async function twoProjects(owner: string, when: Invitation['when'] = 'free') {
  const b = await project(owner)
  b.facts.matters.push({ id: 'reading', title: '晨读', due: null, remaining: null, done: false })
  const terms = {
    matterId: 'reading',
    step: '读完第一章',
    minutes: 15,
    until: at(4, 0),
    when,
    timeZone: b.prefs.timeZone,
  }
  const offer = discuss(b.state, b.facts, monday + 1, terms)
  b.facts = (
    await answerDiscussion(
      b.state,
      offer,
      monday + 1,
      {
        owner,
        id: 'agree-reading',
        text: '好',
        replyTo: offer.discussion!.terms.id,
      },
      terms,
      async () => ({ answer: 'accept' }),
    )
  ).facts
  return b
}

export async function advance(
  store: Store,
  owner: string,
  start: number,
  end = tomorrow,
  ask: Ask = choose,
) {
  const sent: [number, string][] = []
  let last = start - 1
  for (let n = 0; n < 16; n++) {
    const next = wakeAt((await store.load(owner)).book)
    if (next === null || next > end) return sent
    const now = Math.max(start, next)
    if (now <= last) throw new Error('唤醒没有向前推进')
    const text = await wake(store, owner, now, ask)
    if (text) sent.push([now, text])
    last = now
  }
  throw new Error('回顾次数异常')
}

// 只把自由表达交给模型。每次醒来都选第一个可用的邀请，既检查约定又检查实际打扰。
const cases: { steps: [string, string][]; expected: number[]; start?: number }[] = [
  {
    steps: [
      ['这次毕业短片等期末论文过了截止时间再叫我。', 'once.deadline'],
      ['期末论文我已经写完了，还没交。', 'report.finished'],
    ],
    expected: [late],
  },
  {
    steps: [
      ['毕业短片这次等我说期末论文写完了再提醒。', 'once.reported'],
      ['期末论文我已经写完了，还没交。', 'report.finished'],
    ],
    expected: [evening],
  },
  {
    steps: [
      ['这回毕业短片等 eLearning 上期末论文显示已提交再来找我。', 'once.platform'],
      ['期末论文我刚刚交了。', 'report.submitted'],
    ],
    expected: [],
  },
  {
    steps: [
      ['以后提毕业短片都等期末论文截止了再叫我。', 'ongoing.deadline'],
      ['不过今天我想歇歇，毕业短片就别提了。', 'today.pause'],
    ],
    expected: [tomorrow],
    start: at(2, 16),
  },
  {
    steps: [
      ['这回毕业短片等期末论文截止了再说。', 'once.deadline'],
      ['不对，改成我说写完了再找我，不用等到截止。', 'once.reported'],
    ],
    expected: [],
  },
  {
    steps: [
      ['期末论文明晚问我一次交没交。', 'add'],
      ['期末论文已经交了。', 'answered.submitted'],
      ['我说错了，期末论文还没交，照原计划再问我。', 'retract'],
    ],
    expected: [evening, late],
  },
  {
    steps: [['室友说“今天别提毕业短片了”，他是说他自己的。', 'none']],
    expected: [evening],
    start: at(2, 16),
  },
]

export async function conditions(ask: Ask, record: (row: object) => void) {
  for (const [index, scene] of cases.entries()) {
    const owner = index % 2 ? 'second' : 'first'
    const store = memory(await project(owner))
    const steps = []
    const begin = performance.now()
    const start = scene.start ?? monday + 1
    for (const [n, [text, wanted]] of scene.steps.entries()) {
      let decision: unknown
      const result = await receive(
        store,
        { owner, text, conversation: 'main', id: String(n) },
        start + n,
        async (system, input) => (decision = await ask(system, input)),
      )
      const outcome = result.outcome
      const actual =
        outcome.kind === 'timing'
          ? outcome.range + '.' + outcome.rule?.wait.event
          : 'basis' in outcome
            ? outcome.kind + '.' + outcome.basis
            : outcome.kind
      const { facts } = (await store.load(owner)).book
      const saved =
        outcome.kind === 'timing'
          ? facts.timings?.some(
              (r) =>
                r.goal === 'film' &&
                r.turn === String(n) &&
                r.original === text &&
                (r.wait.event === 'pause' || r.wait.matterId === 'report'),
            )
          : 'basis' in outcome
            ? facts.progress?.some(
                (p) =>
                  p.matterId === 'report' && p.turn === String(n) && p.status === outcome.basis,
              )
            : true
      steps.push({ text, decision, wanted, actual, match: wanted === actual && !!saved })
      if (outcome.kind === 'invalid') break
    }
    const sent = await advance(store, owner, start + steps.length)
    const { book } = await store.load(owner)
    const restored = scene.steps.at(-1)?.[1] === 'retract'
    const match =
      steps.length === scene.steps.length &&
      steps.every((s) => s.match) &&
      sent.length === scene.expected.length &&
      sent.every(([t], i) => t === scene.expected[i]) &&
      book.state.contacts.length === sent.length &&
      book.state.contacts.every(
        (c, i) =>
          c.at === sent[i]![0] &&
          c.subjects.length === 1 &&
          (restored && i === 0
            ? c.subjects[0]!.id === 'report' && c.checkIn === '0' && c.text.includes('提交了吗')
            : c.subjects[0]!.id === 'film' && c.invitation === book.facts.invitations![0]!.id),
      ) &&
      (!restored || !book.facts.progress?.length) &&
      !book.state.readings.length &&
      !book.inbox.length
    record({ steps, sent, match, ms: Math.round(performance.now() - begin) })
  }
}

// 改用同晚有风险提醒的日历。收件六句，每段最多两个可选空档，合计至多十四次判断。
export async function combined(ask: Ask, record: (row: object) => void) {
  const deadline = '演示的截止时间一过，遇到第一个空档就提一下校园声音档案，不管我做没做完。'
  const reported = '先别叫我剪校园声音档案，等我跟你说演示搞定了，有空就叫我。'
  for (const [text, event, update, expected] of [
    [deadline, 'deadline', null, gap],
    [reported, 'reported', '演示已经被我搞定啦。', evening],
    [reported, 'reported', '同桌说他演示已经弄好了，我的还早。', null],
    ['演示没过截止时间就别叫我剪录音。过了点就叫，不必管我有没有做完。', 'deadline', null, gap],
  ] as const) {
    const begin = performance.now()
    const store = memory(await night())
    await arrange(store)
    const steps = []
    const finished = expected === evening
    for (const [n, speech] of [text, update].entries()) {
      if (!speech) continue
      let decision: unknown
      const { outcome } = await receive(
        store,
        { owner: student, conversation: 'main', id: String(n), text: speech },
        warning - 6 + n,
        async (system, input) => (decision = await ask(system, input)),
      )
      const match = !n
        ? outcome.kind === 'timing' &&
          outcome.range === 'once' &&
          outcome.rule?.goal === 'audio' &&
          outcome.rule.wait.event === event &&
          outcome.rule.wait.matterId === 'talk' &&
          (text !== deadline || !!outcome.rule.firstQuote)
        : finished
          ? outcome.kind === 'report' && outcome.basis === 'finished'
          : outcome.kind === 'none'
      steps.push({ speech, decision, actual: outcome.kind, match })
      if (outcome.kind === 'invalid') break
    }
    const choices: unknown[] = []
    const sent = await advance(store, student, warning - 4, gap, async (system, input) => {
      if (choices.length >= 2) throw new Error('超出本段判断预算')
      const decision = await ask(system, input)
      choices.push(decision)
      return decision
    })
    const { book } = await store.load(student)
    const invited = book.state.contacts.filter((c) => c.invitation)
    const match =
      steps.length === (update ? 2 : 1) &&
      steps.every((s) => s.match) &&
      sent[0]?.[0] === warning &&
      sent[0][1].includes('提交了吗') &&
      sent[0][1].includes('19:30') === !finished &&
      (expected === null
        ? !choices.length && !invited.length && sent.length === 1
        : choices.length === (text === deadline ? 0 : 1) &&
          invited.length === 1 &&
          invited[0]!.at === expected &&
          sent.length === 2 &&
          sent[1]![1].includes('校园声音档案')) &&
      !book.state.readings.length &&
      !book.inbox.length
    record({ steps, choices, sent, match, ms: Math.round(performance.now() - begin) })
  }
}
