import { expect, it, vi } from 'vitest'
import {
  receiveByResponsibility,
  receiveConsideringRepeat,
  resume,
  wakeAt,
  type Store,
} from '../../src/agent-core/durable'
import {
  reviewProjectReturn,
  resumeProjectInvitation,
} from '../../src/agent-core/projectDiscussion'
import { reviewProjectProgress, confirmProjectProgress } from '../../src/agent-core/projectProgress'
import { editInitiative, reviewInitiative, timingReview } from '../../src/agent-core/timingReview'
import { advance, late, project, tomorrow, twoProjects } from './conditions'
import { evening, memory, monday } from './direct'
import { progressCases, samples } from './projectProgress'
import { score } from './score'

const owner = '甲'
const goal = 'film'
const now = monday + 15
const text = '开场那三个镜头选好了，后面还没剪。'
const turn = { owner, focus: goal, id: 'step', text, conversation: 'main' }
const done = { kind: 'project', unit: 'step', status: 'finished', repeat: 'redundant' }
const answer = (follow: object) => async () => ({ scope: 'current', date: false, follow })
const say = (store: Store) => receiveConsideringRepeat(store, turn, now, answer(done))
const restart = async (store: Store) =>
  memory(JSON.parse(JSON.stringify((await store.load(owner)).book)))

it.each([true, false])(
  '收件时试验 %s，答复中断后从另一入口恢复仍按原来的约定判断',
  async (trial) => {
    const s = memory(await project(owner))
    const run = trial ? receiveConsideringRepeat : receiveByResponsibility
    await expect(
      run(s, turn, now, async () => {
        throw Error('模拟中断')
      }),
    ).rejects.toThrow('模拟中断')
    const t = await restart(s)
    const ask = vi.fn(async (system: string) => {
      expect(system.includes('redundant')).toBe(trial)
      return answer(done)()
    })
    await resume(t, owner, now + 1, ask)
    expect(ask).toHaveBeenCalledTimes(1)
    const { book } = await t.load(owner)
    expect(book.facts.invitations![0]!.progressReview).toBe(trial ? turn.id : undefined)
    if (trial) expect(wakeAt(book)).toBeNull()
    expect(await advance(t, owner, now + 2)).toHaveLength(trial ? 0 : 1)
  },
)

it('同一份范围判断下分别核对多邀、漏邀与不确定，两条含糊短答仍会多邀', async () => {
  const rows: object[] = []
  // 直接注入标注结果，单独核对办理与计数。
  const replies = samples.flatMap(({ cases }) =>
    cases.map(([text, unit, choice]) => ({
      text,
      follow:
        unit === 'none'
          ? { kind: 'none' }
          : {
              ...done,
              unit,
              status: choice === 'submitted' ? 'submitted' : 'finished',
              repeat: unit === 'unclear' ? 'unclear' : 'redundant',
            },
    })),
  )
  const model = vi.fn(async (_: string, input: string) => {
    const { text, follow } = replies.shift()!
    expect(JSON.parse(input).本人这次说).toBe(text)
    return answer(follow)()
  })
  await progressCases(false)(model, (r) => rows.push(r))
  expect(model).toHaveBeenCalledTimes(12)
  expect(score('projectBefore', rows)).toMatchObject({
    passed: 12,
    wrongGoal: 0,
    prevented: 4,
    missingRepeat: 0,
    lost: 0,
    unwanted: 2,
    ambiguous: 2,
    choices: 6,
    afterChoice: 12,
    invitationCalls: 6,
    baselineCalls: 10,
  })
})

it('两项判断同时读错会漏邀，分别记录本人补救、真实漏邀和省下的邀请判断', async () => {
  const rows: object[] = []
  const ask = vi.fn(answer(done))
  await progressCases(false)(ask, (r) => rows.push(r))
  expect(ask).toHaveBeenCalledTimes(12)
  expect(score('projectBefore', rows)).toMatchObject({
    passed: 2,
    wrongGoal: 0,
    prevented: 8,
    lost: 4,
    missing: 4,
    unwanted: 0,
    choices: 12,
    afterChoice: 12,
    invitationCalls: 0,
    baselineCalls: 12,
  })
})

it.each(['默认入口', '缺判断', '仍有用', '不确定', '范围不清', '同名', '已邀', '过期'])(
  '%s，不能仅凭一个判断挡住邀请',
  async (mode) => {
    const data = await project(owner)
    if (mode === '同名') data.facts.matters.push({ ...data.facts.matters[1]!, id: 'other' })
    const s = memory(data)
    if (mode === '已邀') await advance(s, owner, now, evening)
    const at =
      mode === '过期' ? data.facts.invitations![0]!.until : mode === '已邀' ? evening + 1 : now
    const follow = {
      ...done,
      repeat:
        mode === '缺判断'
          ? undefined
          : mode === '仍有用'
            ? 'useful'
            : mode === '不确定'
              ? 'unclear'
              : done.repeat,
    }
    if (mode === '范围不清') follow.unit = 'unclear'
    const run = mode === '默认入口' ? receiveByResponsibility : receiveConsideringRepeat
    await run(
      s,
      mode === '同名' ? { ...turn, text: '毕业短片的' + text } : turn,
      at,
      answer(follow),
    )
    const { book } = await s.load(owner)
    expect(book.inbox).toEqual([])
    expect(book.facts.invitations![0]!.progressReview).toBeUndefined()
    expect(book.facts.progress ?? []).toEqual([])
    expect(await advance(s, owner, at + 1)).toHaveLength(['已邀', '过期'].includes(mode) ? 0 : 1)
  },
)

it('跨两次重启，不反复判断同一步，不挡另一项目和另约的询问。旧选项失效仍能看原话和恢复', async () => {
  const b = await twoProjects(owner)
  const start = tomorrow - 120
  b.facts.checkIns = [
    {
      id: 'q',
      matterId: goal,
      start,
      end: start + 30,
      original: '周三问我预告片发了吗',
      topic: 'submitted',
      questionQuote: '预告片发了吗',
      stop: 'none',
    },
  ]
  const s = memory(b)
  const result = await say(s)
  expect(result.reply).toContain('恢复这次邀请')
  const before = (await reviewProjectProgress(s, owner, turn.id, now))!
  expect(before.invitationOnHold).toBe(true)
  expect((await timingReview(s, owner, goal, now))?.invitation?.progressReview).toBe(turn.id)
  const t = await restart(s)
  const ask = vi.fn(async () => ({ picks: [1], reason: '有可用空档' }))
  expect(await advance(t, owner, now + 1, start, ask)).toEqual([
    [evening, expect.stringContaining('晨读')],
    [start, expect.stringContaining('预告片')],
  ])
  expect(ask).toHaveBeenCalledTimes(1)
  const u = await restart(t)
  expect(await confirmProjectProgress(u, owner, before, 'step', start + 1)).toBe(false)
  const view = (await reviewProjectReturn(u, owner, goal, start + 1))!
  expect(view.progressReview).toEqual({ id: turn.id, at: now, text })
  expect(
    await resumeProjectInvitation(
      u,
      owner,
      { ...view, progressReview: { id: 'other' } },
      start + 1,
    ),
  ).toBe(false)
  expect(await resumeProjectInvitation(u, owner, view, start + 1)).toBe(true)
  expect(await resumeProjectInvitation(u, owner, view, start + 2)).toBe(false)
  expect(await advance(u, owner, start + 2)).toEqual([
    [tomorrow, expect.stringContaining('毕业短片')],
  ])
  const { facts } = (await u.load(owner)).book
  expect(facts.progress ?? []).toEqual([])
  expect(facts.initiative).toEqual(b.facts.initiative)
})

it.each(['none', 'step', 'finished', 'submitted'] as const)(
  '从原话选择 %s，清掉暂缓且遵守另设的静默',
  async (choice) => {
    const s = memory(await project(owner))
    await say(s)
    const current = (await reviewInitiative(s, owner, goal, now))!
    expect(current.invitation?.progressReview).toBe(turn.id)
    expect(await editInitiative(s, owner, current, { mode: 'quiet', until: late }, now + 1)).toBe(
      true,
    )
    const t = await restart(s)
    const v = (await reviewProjectProgress(t, owner, turn.id, now + 2))!
    expect(await confirmProjectProgress(t, owner, v, choice, now + 2)).toBe(true)
    const { facts } = (await t.load(owner)).book
    expect(facts.invitations![0]!.progressReview).toBeUndefined()
    expect(!!facts.invitations![0]!.completed).toBe(choice === 'step')
    expect(facts.progress?.[0]?.status).toBe(['none', 'step'].includes(choice) ? undefined : choice)
    expect((await advance(t, owner, now + 3)).map(([time]) => time)).toEqual(
      choice === 'none' ? [late] : [],
    )
  },
)

it.each([true, false])('明确约首个空档在先 %s，进度猜测不能覆盖本次约定', async (first) => {
  const s = memory(await project(owner))
  const change = () =>
    receiveByResponsibility(
      s,
      {
        owner,
        id: 'when',
        conversation: 'main',
        text: '期末论文截止后第一个空档就叫我做毕业短片。',
      },
      first ? now - 1 : now + 1,
      answer({ kind: 'timing', range: 'once', event: 'deadline', firstQuote: '第一个空档' }),
    )
  if (first) await change()
  await say(s)
  if (!first) await change()
  const { facts } = (await s.load(owner)).book
  expect(facts.invitations![0]!.progressReview).toBeUndefined()
  const ask = vi.fn()
  expect(await advance(s, owner, now + 2, tomorrow, ask)).toEqual([
    [late, expect.stringContaining('毕业短片')],
  ])
  expect(ask).not.toHaveBeenCalled()
})

it('后来明确自报整项又撤回，不会因早先的暂缓挡住邀请', async () => {
  const s = memory(await project(owner))
  await say(s)
  await receiveByResponsibility(
    s,
    { ...turn, id: 'all', text: '毕业短片已经做完了。' },
    now + 1,
    answer({ ...done, unit: 'goal' }),
  )
  expect((await s.load(owner)).book.facts.progress?.[0]?.status).toBe('finished')
  await receiveByResponsibility(
    s,
    { ...turn, id: 'undo', text: '说错了，我还没做完。' },
    now + 2,
    answer({ kind: 'retract', restore: false }),
  )
  expect(await advance(s, owner, now + 3)).toEqual([[evening, expect.stringContaining('毕业短片')]])
})
