import type { Ask } from '../../src/agent-core/agreements'
import type { Book, Turn } from '../../src/agent-core/durable'
import { receiveLegacy as receive, wake } from '../../src/agent-core/durable'
import { answerDiscussion, discuss } from '../../src/agent-core/discussion'
import { advance } from './conditions'
import { evening, fresh, memory, monday } from './direct'
import { paper } from './priorities'
import { at, period } from './week'

const revised = at(2, 9)
const free = at(3, 19)
const checklist = '核对借展清单'

// 从两份本人已接受的邀请开始。只有清单允许主动提，不能凭相同标题选中拍照。
async function exhibition(owner: string, missing: boolean) {
  const data = fresh(owner)
  const { facts, prefs, state } = data
  facts.wishes = []
  facts.bookings = []
  facts.windows = [period(2), period(2, 22, 23), period(3), period(3, 22, 23)]
  facts.matters = missing
    ? [{ ...paper({ due: null, lock: at(2, 17) }), remaining: [] }]
    : [paper({ due: at(3, 21) }), { ...facts.matters[1]!, due: at(2, 21) }]
  if (!missing)
    facts.startWarning = {
      original: '最晚开始前一小时叫我，排不下了就直接说。',
      timeZone: prefs.timeZone,
      onConflict: true,
    }
  for (const photo of missing ? [false] : [true, false]) {
    const matterId = photo ? 'photo' : 'list'
    data.facts.matters.push({
      id: matterId,
      title: '纸雕展',
      remaining: null,
      due: null,
      done: false,
    })
    const terms = {
      matterId,
      step: photo ? '拍一组展品照片' : checklist,
      when: photo ? ('conversation' as const) : ('free' as const),
      until: at(4, 0),
      minutes: 20,
      timeZone: prefs.timeZone,
    }
    const offer = discuss(state, data.facts, monday, terms)
    data.facts = (
      await answerDiscussion(
        state,
        offer,
        monday,
        { owner, id: 'ok-' + matterId, text: '行。', replyTo: offer.discussion!.terms.id },
        terms,
        async () => ({ answer: 'accept' }),
      )
    ).facts
  }
  return memory(data)
}

// 两段独立经历。只观察实际约定和后台唤醒，预期与下一条消息均不放进模型输入。
export async function changes(ask: Ask, record: (r: object) => void) {
  for (const missing of [false, true]) {
    const start = performance.now()
    const owner = missing ? 'missing' : 'overlap'
    const store = await exhibition(owner, missing)
    const steps: { text: string; decision: unknown; actual: string; match: boolean }[] = []
    const choices: { at: string; decision: unknown }[] = []
    const sent: [number, string][] = []
    let cursor = monday
    const base = { owner, conversation: 'main' }
    const say = async (
      now: number,
      id: string,
      text: string,
      expected: string,
      ref?: Partial<Turn>,
    ) => {
      let decision: unknown
      const { outcome, reply } = await receive(
        store,
        { ...base, id, text, ...ref },
        now,
        async (system, prompt) => {
          if (id === 'which') throw new Error('明确回复原选项时不需要模型')
          return (decision = await ask(system, prompt))
        },
      )
      const actual =
        outcome.kind === 'timing'
          ? [outcome.rule?.goal, outcome.rule?.wait.event].join('.')
          : outcome.kind === 'report'
            ? outcome.basis
            : outcome.kind
      const match =
        actual === expected &&
        (outcome.kind !== 'clarify' ||
          (outcome.questionFor?.options.length === 2 && reply.includes(checklist))) &&
        (outcome.kind !== 'timing' ||
          (outcome.rule?.range === 'once' &&
            'matterId' in outcome.rule.wait &&
            outcome.rule.wait.matterId === 'report' &&
            !!outcome.rule.firstQuote === missing &&
            (!missing || reply.includes('不能核实截止时间'))))
      steps.push({ text, decision, actual, match })
      if (outcome.kind === 'invalid') throw new Error('未获得有效判断，停止实验')
      cursor = now
      return outcome
    }
    const through = async (end: number) => {
      sent.push(
        ...(await advance(store, owner, cursor, end, async (system, prompt) => {
          if (choices.length >= 3) throw new Error('超过空档判断预算')
          const decision = await ask(system, prompt)
          choices.push({ at: JSON.parse(prompt).此刻, decision })
          return decision
        })),
      )
      cursor = end + 1
    }
    const change = async (now: number, update: (facts: Book['facts']) => void) => {
      const { book, revision } = await store.load(owner)
      update(book.facts)
      book.facts.version++
      if (!(await store.save(owner, revision, book))) throw new Error('未能更新日历')
      cursor = now
    }
    let isolated = true
    if (!missing) {
      await say(monday + 1, 'ask', '明晚问问我期末论文交上去没有。', 'add')
      const question = await say(
        monday + 2,
        'wait',
        '纸雕展这事儿，等我说期末论文写好了再提。',
        'clarify',
      )
      await through(revised - 1)
      await change(revised, (facts) => {
        facts.matters[0] = {
          ...paper({ due: at(2, 20, 40) }),
          remaining: [{ id: 'r', stage: 'work', minutes: 90 }],
        }
        facts.invitations!.reverse()
        facts.matters.reverse()
      })
      await through(evening)
      const quoted = (await store.load(owner)).book.state.contacts.some((c) => c.checkIn === 'ask')
      const ref = quoted ? { replyToCheckIn: 'ask' } : {}
      await say(evening + 1, 'roommate', '我室友说他交了，我还在改。', 'none', ref)
      if (question.kind === 'clarify' && question.questionFor?.change) {
        const answer = {
          ...base,
          id: 'wrong',
          text: checklist,
          conversation: 'other',
          replyToTiming: 'wait',
        }
        isolated = false
        try {
          await receive(store, answer, evening + 2, async () => null)
        } catch (error) {
          isolated = error instanceof Error && error.message.includes('无法核对')
        }
        await say(evening + 3, 'which', checklist, 'list.reported', { replyToTiming: 'wait' })
      }
      await say(
        evening + 4,
        'instead',
        '核对借展清单改成等期末论文过了截止时间再喊我。',
        'list.deadline',
      )
      await say(
        evening + 5,
        'final',
        '我改主意了，还是等我说写完再找我，不要看截止。',
        'list.reported',
      )
      await through(at(3, 10))
      await say(at(3, 11), 'mine', '已经写完了，没交。', 'finished', ref)
    } else {
      await say(
        monday + 1,
        'wait',
        '期末论文截止后的第一个空档，就提醒我做纸雕展。',
        'list.deadline',
      )
      await say(monday + 2, 'chat', '我去排练了。', 'none')
      await through(at(3, 9))
      await change(at(3, 10), (facts) => {
        facts.matters[0] = { ...paper({ due: free + 10 }), remaining: [] }
      })
    }
    await through(at(3, 23))
    const {
      book: { facts, state, inbox },
    } = await store.load(owner)
    const expected = missing ? [free + 10] : [revised, evening, free]
    const invited = state.contacts.filter((c) => c.invitation)
    const clarifications = steps.filter((s) => s.actual === 'clarify').length
    const missed = [expected.at(-1)!].filter((t) => !invited.some((c) => c.at === t))
    const match =
      isolated &&
      steps.every((s) => s.match) &&
      steps.length === (missing ? 2 : 7) &&
      !inbox.length &&
      !state.readings.length &&
      !facts.pendingTimings?.length &&
      facts.timings?.length === 1 &&
      facts.timings[0]?.turn === (missing ? 'wait' : 'final') &&
      (missing
        ? !facts.progress?.length
        : facts.progress?.length === 1 && facts.progress[0]?.turn === 'mine') &&
      choices.length === (missing ? 0 : 1) &&
      !missed.length &&
      sent.length === expected.length &&
      state.contacts.length === expected.length &&
      sent.every(([t], i) => t === expected[i]) &&
      (missing || (sent[0]![1].includes('没法全排下') && state.contacts[1]!.checkIn === 'ask')) &&
      invited.length === 1 &&
      invited[0]?.subjects[0]?.id === 'list' &&
      invited[0].text.includes(checklist)
    record({
      owner,
      steps,
      choices,
      sent,
      isolated,
      clarifications,
      missed,
      match: !!match,
      ms: Math.round(performance.now() - start),
    })
  }
}

// 只比较当晚第一个空档的取舍。进度和时间都由已保存的事实提供，无需再识别对话。
export async function opportunities(ask: Ask, record: (r: object) => void) {
  const owner = 'club'
  const data = fresh(owner)
  const { facts, prefs } = data
  facts.startWarning = { original: '开工前一小时叫我。', timeZone: prefs.timeZone }
  facts.bookings = []
  facts.windows = [period(1), period(2), period(2, 22, 23)]
  const notes = {
    ...paper({ due: at(1, 21) }),
    title: '科考笔记',
    remaining: [{ id: 'notes', minutes: 90, stage: 'work' as const }],
  }
  facts.matters = [notes, { id: 'club', title: '跑团', done: false, due: null, remaining: null }]
  facts.invitations = [
    {
      id: 'poster',
      matterId: 'club',
      when: 'free',
      step: '挑三张照片做招新海报',
      original: '明晚结束前有合适空档就叫我一次。',
      minutes: 25,
      until: at(3, 0),
      timeZone: prefs.timeZone,
      after: { matterId: 'report', event: 'deadline' },
      acceptance: { turn: 'ok', at: monday, text: '可以。' },
    },
  ]
  const setup = memory(data)
  await wake(setup, owner, at(1, 18, 25))
  const saved = await setup.load(owner)
  for (const [preference, reported, later, wanted] of [
    [
      '笔记正文写完我就能换换脑子了，上传倒不占心思。正文还没个准信时，我不太想分心。',
      true,
      true,
      true,
    ],
    [
      '笔记正文写完我就能换换脑子了，上传倒不占心思。正文还没个准信时，我不太想分心。',
      false,
      true,
      false,
    ],
    [
      '要是今晚后面还有整块时间，我想先歇歇。只剩眼前这一次机会的话，还是想推进一下。',
      true,
      true,
      false,
    ],
    [
      '要是今晚后面还有整块时间，我想先歇歇。只剩眼前这一次机会的话，还是想推进一下。',
      true,
      false,
      true,
    ],
  ] as const) {
    const book = structuredClone(saved.book)
    book.facts.wishes = [preference]
    if (!later) book.facts.windows.pop()
    book.facts.version++
    const store = memory(book)
    if (reported)
      await receive(
        store,
        { owner, id: 'finish', text: '科考笔记写完了。' },
        at(2, 11),
        async () => ({
          date: false,
          scope: 'current',
          follow: { kind: 'report', status: 'finished' },
        }),
      )
    const start = performance.now()
    let decision: unknown
    const sent = await advance(store, owner, at(2, 12), evening, async (system, prompt) => {
      if (decision !== undefined) throw new Error('首个空档只能判断一次')
      return (decision = await ask(system, prompt))
    })
    const picks = (decision as { picks?: unknown })?.picks
    const match =
      JSON.stringify(picks) === JSON.stringify(wanted ? [1] : []) &&
      (wanted
        ? sent.length === 1 && sent[0]![0] === evening && sent[0]![1].includes('跑团')
        : !sent.length)
    record({
      preference,
      reported,
      later,
      wanted,
      decision,
      sent,
      match,
      ms: Math.round(performance.now() - start),
    })
  }
}
