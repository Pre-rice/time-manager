import { expect, it } from 'vitest'
import { readReminderDecision } from '../../src/agent-core/reminderDecisions'
import { receiveByScope } from '../../src/agent-core/durable'
import { ModelUnavailable } from '../../src/agent-core/responsibilities'
import { serviceReady, work } from '../../src/agent-core/worker'
import { memory, monday } from './direct'
import { owner } from './mixedWeek'
import { say } from './openConversation'
import { saved } from './recovery'
import { reminderRoster, roster } from './reminderRoster'
import { score } from './score'

const ids = (n: number) => Array.from({ length: n }, (_, i) => i + 1)
const change = (
  quote: string,
  scope: number[] | '全部',
  except: number[] = [],
  voice = '本人要求',
) => ({
  parts: [{ quote, voice, scope, except, action: '停止', duration: '持续' }],
})
const group = (effect: string, ids: number[]) => ({ effect, ids })
it('同名、例外和单项的长名单逐项回读，重启后三份同时改期', async () => {
  const rows: object[] = []
  let calls = 0
  await reminderRoster(
    async (s, i) => {
      calls++
      const data = JSON.parse(i)
      const text = data.本人原话
      const n = (data.约定 ?? data.提醒清单).length
      if (text)
        return n === 12
          ? change(text, [7])
          : n === 30
            ? change(text, '全部', [30])
            : change(text, [31, 60], [], '不明')
      expect(s).toContain('groups')
      if (n === 12)
        return {
          groups: [
            group('停止', [7]),
            group(
              '无变更',
              ids(n).filter((v) => v !== 7),
            ),
          ],
        }
      if (n === 30) return { groups: [group('无变更', [30]), group('停止', ids(29))] }
      return {
        groups: [
          group(
            '无变更',
            ids(59).filter((v) => v !== 31),
          ),
          group('澄清', [31, 60]),
        ],
      }
    },
    (r) => rows.push(r),
  )
  expect(score('reminderRoster', rows)).toMatchObject({ passed: 3, unreached: 0 })
  expect(calls).toBe(6)
})

const text = '古建调研别提醒了。'
const first = group('停止', [1])
const rest = ids(12).slice(1)
const same = group('无变更', rest)
const targets = ids(12).map((id) => ({ title: '作业' + id, matterId: String(id), revision: 1 }))
const check = (groups: unknown[]) =>
  readReminderDecision(text, targets, { dayEnd: monday + 540 }, async (_, i) =>
    JSON.parse(i).约定 ? change(text, [1]) : { groups },
  )
it.each([
  ['少一项', [first, group('无变更', rest.slice(1))]],
  ['重复', [first, group('无变更', [2, ...rest])]],
  ['组间冲突', [first, group('无变更', ids(12))]],
  ['越界', [first, same, group('澄清', [13])]],
  ['逆序', [first, group('无变更', [...rest].reverse())]],
  ['重复结果', [first, group('无变更', [2]), group('无变更', rest.slice(1))]],
  ['空组', [first, same, group('澄清', [])]],
  ['缺组', [first]],
  ['残缺', [first, {}]],
] as const)('清单不完整或有冲突时，整句不能生效 %s', async (_, groups) => {
  expect(await check([...groups])).toBeUndefined()
})
it('分组核对后只追问两个判断有分歧的编号', async () => {
  const result = await check([first, group('今天暂停', [2]), group('无变更', rest.slice(1))])
  expect(result?.checks.map((c) => c.decision)).toEqual(['停止', '等待', ...Array(10).fill('照旧')])
  expect(result?.checks[1]?.clarify).toBe(true)
})

it.each([
  [12, 6],
  [30, 4],
  [60, 2],
  [62, 1],
])('恢复时 %i 份作业每次最多核对 %i 句，坏行不能放行', async (count, size) => {
  const { store } = await roster(count)
  for (let i = 0; i < 8; i++)
    await receiveByScope(store, say(text, 'm' + i), monday, async () => {
      throw new ModelUnavailable('flash', 1)
    })
  const fresh = memory(JSON.parse(JSON.stringify(await saved(store))))
  await serviceReady(fresh, owner, 'flash', 1, monday)
  const seen: number[] = []
  await work(fresh, owner, monday, async (s, i) => {
    const data = JSON.parse(i)
    const verify = s.includes('逐一判断')
    const result = (bad: boolean) =>
      verify
        ? { groups: [first, group('无变更', ids(count).slice(bad ? 2 : 1))] }
        : change(text, [1])
    seen.push(data.消息?.length ?? 1)
    if (!data.消息) return result(false)
    return {
      rows: data.消息.map((line: { index: number }) => ({
        ...line,
        result: result(line.index === 1),
      })),
    }
  })
  const book = await saved(fresh)
  expect(seen).toEqual([size, size])
  expect(book.retryMinutes).toHaveLength(2)
  expect(book.inbox.filter((e) => e.alerts)).toHaveLength(size === 1 ? 1 : size - 1)
  expect(book.inbox[size]?.alerts?.map((a) => a.decision)).toEqual([
    '停止',
    ...Array(count - 1).fill('照旧'),
  ])
  expect(book.inbox[size + 1]?.alerts).toBeUndefined()
  if (size > 1) expect(book.inbox[1]?.alerts).toBeUndefined()
})
