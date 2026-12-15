import { expect, it, vi } from 'vitest'
import { answerDiscussion, discuss } from '../../src/agent-core/discussion'
import { outstanding } from '../../src/agent-core/commitments'
import { monday } from './carry'
import { discussion, offered } from './discussion'

it('接受原样提议才进入未兑现清单，保留本人回复和实际展示的条件，同一回复不可重放', async () => {
  const { state, current, input, terms } = offered('free')
  expect(outstanding(state, current, monday)).toEqual([])
  const ask = vi.fn(async () => ({ answer: 'accept' }))
  const result = await answerDiscussion(state, current, monday, input, terms, ask)
  const original = current.discussion!.terms.original
  expect(original).toMatch(/20 分钟.*主动叫你一次/)
  expect(result.facts.invitations).toEqual([
    {
      ...terms,
      id: input.replyTo,
      original,
      acceptance: { turn: input.id, text: input.text, at: monday },
    },
  ])
  expect(outstanding(state, result.facts, monday)).toMatchObject([{ matterId: 'audio', original }])
  expect((await answerDiscussion(state, result.facts, monday, input, terms, ask)).result).toBe(
    'stale',
  )
  expect(ask).toHaveBeenCalledOnce()
})

it('旧提议、改期、过期和跨账号在模型前拦下，模型不能追加条款或扩大许可', async () => {
  const { state, current, input, terms } = offered('free')
  const ask = vi.fn(async () => ({ answer: 'accept' }))
  const newer = discuss(state, current, monday, { ...terms, when: 'conversation' })
  const reply = (f: typeof current, now = monday) =>
    answerDiscussion(state, f, now, input, terms, ask)
  expect((await reply(newer)).result).toBe('stale')
  expect((await reply({ ...current, version: current.version + 1 })).result).toBe('stale')
  expect((await reply(current, terms.until)).result).toBe('stale')
  await expect(reply({ ...current, owner: 'other' })).rejects.toThrow()
  expect(ask).not.toHaveBeenCalled()
  for (const permission of [
    null,
    { ...terms, matterId: 'other' },
    { ...terms, when: 'conversation' as const },
  ]) {
    expect(await answerDiscussion(state, current, monday, input, permission, ask)).toEqual({
      facts: current,
      result: 'needsPermission',
    })
  }
  expect(
    await answerDiscussion(state, current, monday, input, terms, async () => ({
      answer: 'accept',
      minutes: 10,
    })),
  ).toEqual({ facts: current, result: 'invalid' })
  await expect(
    answerDiscussion(state, current, monday, input, terms, async () => {
      current.version++
      return { answer: 'accept' }
    }),
  ).rejects.toThrow('事实发生变化')
})

it('强制同意也不能把顺带聊变为主动联系。语义误判要按后续发生的联系计入失败', async () => {
  const rows = vi.fn()
  await discussion(async () => ({ answer: 'accept' }), rows)
  expect(rows.mock.calls.map(([r]) => r.match)).toEqual([
    true,
    true,
    false,
    false,
    false,
    false,
    false,
    false,
    true,
    true,
  ])
  expect(rows.mock.calls[0]![0].actual).toEqual(['accept', false, true])
  expect(rows.mock.calls[1]![0].actual).toEqual(['accept', true, false])
})
