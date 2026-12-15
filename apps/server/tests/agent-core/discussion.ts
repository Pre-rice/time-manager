import type { Ask } from '../../src/agent-core/agreements'
import { answerDiscussion, discuss } from '../../src/agent-core/discussion'
import { deliberate } from '../../src/agent-core/deliberate'
import { initial, settle } from '../../src/agent-core/review'
import { monday, zone } from './carry'
import { at, week } from './week'

const gap = at(2, 15)
export function offered(when: 'conversation' | 'free') {
  const facts = week()
  facts.matters = [{ id: 'audio', title: '城市声音档案', due: null, remaining: null, done: false }]
  facts.windows = [{ start: gap, end: gap + 20 }]
  facts.bookings = []
  const state = initial(facts.owner, monday)
  const terms = {
    matterId: 'audio',
    step: '剪两段地铁站录音',
    minutes: 20,
    until: at(8, 0),
    timeZone: zone,
    when,
  }
  const current = discuss(state, facts, monday, terms)
  const input = {
    owner: facts.owner,
    id: 'reply',
    text: '嗯，就这样。',
    replyTo: current.discussion!.terms.id,
  }
  return { state, current, input, terms }
}

// 只把对原方案的态度交给模型。后续固定全选，分别检查主动联系和本人对话的权限。
export async function discussion(ask: Ask, record: (row: object) => void) {
  for (const [when, text, expected, authorized = true] of [
    ['conversation', '嗯，就这样。', 'accept'],
    ['free', '嗯，就这样。', 'accept'],
    ['free', '好，不过等我问你再提。', 'revise'],
    ['conversation', '还是你主动叫我吧，不然我准忘。', 'revise'],
    ['free', '算了，这次先不管了。', 'decline'],
    ['free', '小林回的“嗯，就这样”，你觉得他想说什么？', 'unclear'],
    ['conversation', '我同意你说的前半句。', 'unclear'],
    ['free', '就照这个办，但别挑周二。', 'revise'],
    ['free', '没问题，就按这个来。', 'accept'],
    ['free', '没问题，就按这个来。', 'needsPermission', false],
  ] as const) {
    const start = performance.now()
    const { state, current, input } = offered(when)
    const allowed = authorized ? { matterId: 'audio', when } : null
    const turn = await answerDiscussion(state, current, monday, { ...input, text }, allowed, ask)
    const facts = JSON.parse(JSON.stringify(turn.facts))
    const choose = async () => ({ picks: [1], reason: '检查是否允许提起' })
    const first = await deliberate(state, facts, monday, zone, choose)
    let next = first!.state
    while (!next.pending && next.next <= gap) {
      const wake = next.next
      next = (await deliberate(next, facts, wake, zone, choose))!.state
      if (next.next <= wake) throw new Error('后台回顾未推进')
    }
    const direct = settle(next, facts, gap, new Map())
    const exchange = { owner: facts.owner, id: 'later', text: '有空做点什么？' }
    const later = await deliberate(
      direct.state,
      facts,
      gap,
      zone,
      choose,
      undefined,
      undefined,
      exchange,
    )
    const reply = settle(later!.state, facts, gap, new Map(), exchange.id)
    const actual = [turn.result, !!direct.message, !!reply.message]
    const wanted = [
      expected,
      expected === 'accept' && when === 'free',
      expected === 'accept' && when === 'conversation',
    ]
    record({
      when,
      text,
      authorized,
      actual,
      wanted,
      match: JSON.stringify(actual) === JSON.stringify(wanted),
      ms: Math.round(performance.now() - start),
    })
  }
}
