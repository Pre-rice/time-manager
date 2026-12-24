import { expect, it, vi } from 'vitest'
import { receiveTogether, receiveByScope } from '../../src/agent-core/durable'
import { late, tomorrow } from './conditions'
import { evening } from './direct'
import { score } from './score'
import { pairedDays, sharedDays } from './sharedDays'
import { answer } from './sharedReading'

it.each([
  ['daysMixed', 5, 7],
  ['daysInterrupted', 7, 9],
  ['daysRestarted', 5, 7],
] as const)('连续三天核对实际送达、办理顺序和等待范围 %s', async (group, joint, separate) => {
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
