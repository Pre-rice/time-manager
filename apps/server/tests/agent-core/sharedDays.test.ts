import { expect, it, vi } from 'vitest'
import {
  receiveTogether,
  receiveByScope,
  receiveByResponsibility,
} from '../../src/agent-core/durable'
import { late, tomorrow } from './conditions'
import { evening, memory } from './direct'
import { inboxStatus } from '../../src/agent-core/handoff'
import { model } from './boundaryDay'
import { owner } from './mixedWeek'
import { say } from './openConversation'
import { saved } from './recovery'
import { score } from './score'
import { pairedDays, sharedDays, setup } from './sharedDays'
import { answer } from './sharedReading'

it.each([
  ['daysMixed', 5, 7],
  // 第二遍中断时，单独核对提醒能接着复核。共用阅读仍需重新取得两份完整判断。
  ['daysInterrupted', 7, 8],
  ['daysRestarted', 5, 7],
] as const)('连续三天核对后台返回、办理顺序和等待范围 %s', async (group, joint, separate) => {
  const rows: object[] = []
  const ask = vi.fn(answer)
  await pairedDays[group](ask, (row) => rows.push(row))
  const normal = group === 'daysMixed'
  expect(ask).toHaveBeenCalledTimes(joint + separate - (group === 'daysInterrupted' ? 2 : 0))
  expect(rows[0]).toMatchObject({
    complete: true,
    calls: joint,
    held: normal ? [] : [[]],
    times: [evening, evening + 1, tomorrow],
  })
  expect(rows[1]).toMatchObject({
    complete: normal,
    calls: separate,
    held: normal ? [] : [[2, 3]],
    times: normal ? [evening, evening + 1, tomorrow] : [evening, evening + 2, late],
    extraQuestions: normal ? [] : ['pause'],
    checks: { 故障注入: true, 改期: normal, 暂停: normal, 再邀: normal, 自报: true, 停联: true },
  })
  expect(score(group, rows)).toMatchObject({ passed: normal ? 2 : 1, unreached: 0 })
})

it('持续断服，两条原话还在，但改期和下一晚的邀请均漏报', async () => {
  for (const send of [receiveTogether, receiveByScope]) {
    const r = await sharedDays('持续断服', answer, send)
    expect(r).toMatchObject({
      complete: false,
      calls: 4,
      faults: 4,
      held: [
        [1, 2, 3],
        [1, 2, 3],
      ],
      times: [evening],
      pending: ['report', 'pause'],
      checks: { 故障注入: true, 询问: true, 改期: false, 再邀: false },
    })
    expect(r.sent).toHaveLength(1)
  }
})

it.each(['正常', '第二次中断', '核实后重启', '持续断服'] as const)(
  '按分工，两个待判断的交代都不涉及动物学 %s',
  async (variant) => {
    const r = await sharedDays(variant, answer, receiveByResponsibility)
    const down = variant === '持续断服'
    expect(r).toMatchObject({
      complete: !down,
      calls: down ? 4 : variant === '第二次中断' ? 7 : 5,
      times: down ? [evening, evening + 1] : [evening, evening + 1, tomorrow],
      pending: down ? ['report', 'pause'] : [],
      extraQuestions: [],
      checks: { 故障注入: true, 改期: true, 收件: !down, 再邀: !down, 自报: !down, 停联: !down },
    })
    if (down) expect(r.held).toEqual([[1], []])
  },
)

it.each(['原约定', '更多交代', '同名作业', '换邀请', '未指明项目'])(
  '聚焦邀请的暂停不能替代原话核对 %s',
  async (variant) => {
    const s = await setup()
    const text = '今晚先别提毕业短片了。' + (variant === '更多交代' ? '其他也先别催。' : '')
    const turn = { ...say(text, 'pause'), ...(variant !== '未指明项目' && { focus: 'film' }) }
    await receiveByResponsibility(s, turn, evening, model('不可用').ask)
    const b = await saved(s)
    if (variant === '同名作业') b.school!.tasks[0]!.title = '毕业短片'
    if (variant === '换邀请') b.facts.invitations!.find((i) => i.matterId === 'film')!.id = 'other'
    const status = await inboxStatus(memory(b), owner, evening)
    expect(status.pending[0]!.submissions).toHaveLength(variant === '原约定' ? 0 : 3)
    expect(b.facts.timings ?? []).toEqual([])
  },
)
