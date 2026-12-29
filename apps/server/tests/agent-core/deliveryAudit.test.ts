import { expect, it } from 'vitest'
import { auditContacts } from '../../src/agent-core/contactAudit'
import { receiptFor } from '../../src/agent-core/delivery'
import { receiveTogether } from '../../src/agent-core/durable'
import {
  daysPlan,
  daysTrace,
  deliveryTrials,
  mixedPlan,
  mixedTrace,
  scoreDelivery,
} from './deliveryAudit'
import { ids } from './reminderClarification'
import { at } from './week'

// 只用来挑战计分器。隔离库回放另从接收端取记录。
function fixture(
  trace: Awaited<ReturnType<typeof mixedTrace>>,
  positions: number[],
  minute?: number,
) {
  const contacts = trace.state.contacts
  const first = contacts[positions[0]! - 1]!
  const parts = positions.map((position) => ({ position, text: contacts[position - 1]!.text }))
  return receiptFor({ owner: trace.state.owner, batch: first.batch!, parts }, minute ?? first.at)
}

it('后台按时不能证明接收，接收日志不可查与查明为空分别处理', async () => {
  const trace = await mixedTrace()
  const backend = scoreDelivery(mixedPlan, trace)
  expect(backend.backendPassed).toBe(true)
  expect(backend.passed).toBeUndefined()
  expect(backend.reception).toBeUndefined()
  const empty = scoreDelivery(mixedPlan, trace, {})
  expect(empty.passed).toBe(false)
  expect(empty.reception!.rows.filter((r) => r.status === '漏项').map((r) => r.name)).toEqual([
    ...mixedPlan.slice(0, 4).map((r) => r.name),
    '转达相机',
  ])
  const log = Object.fromEntries(
    [[1], [2, 3, 4], [5], [6]].map((p) => {
      const receipt = fixture(trace, p)
      return [receipt.batch, [receipt]]
    }),
  )
  expect(scoreDelivery(mixedPlan, trace, log).passed).toBe(true)
  trace.reads = []
  const missingRead = scoreDelivery(mixedPlan, trace, log)
  expect(missingRead.passed).toBe(false)
  expect(missingRead.reception!.rows.find((r) => r.name === '转达相机')!.status).toBe('按时')
})

it('同批分次到达按原位置核对，重复只算一次额外打扰，伪造或错序记录不能替人补齐', async () => {
  const trace = await mixedTrace()
  const first = fixture(trace, [2, 4])
  const middle = fixture(trace, [3])
  const score = (...receipts: (typeof first)[]) =>
    scoreDelivery(mixedPlan, trace, { [first.batch]: receipts }).reception!
  const changes = (result: ReturnType<typeof score>) =>
    result.rows.filter((r) => r.kind === '改期').map((r) => r.status)
  expect(changes(score(first))).toEqual(['按时', '漏项', '按时'])
  expect(changes(score(first, fixture(trace, [3], first.at + 1)))).toEqual(['按时', '迟到', '按时'])
  expect(score(first, middle, first)).toMatchObject({ repeats: 2, extra: 1 })
  for (const bad of [
    { ...middle, owner: '其他人' },
    { ...middle, batch: '另一批' },
    { ...middle, positions: [4] },
    { ...middle, digest: '无效' },
    fixture(trace, [4, 3]),
    fixture(trace, [3], first.at - 1),
    fixture(trace, [3], trace.through + 1),
  ]) {
    const result = score(first, bad)
    expect(result.unknown).toBe(1)
    expect(changes(result)[1]).not.toBe('按时')
  }
})

it('隔天才到的原询问不能顶替今日询问，迟到闯入静默时段还要另记打扰', async () => {
  const trace = await mixedTrace()
  const first = mixedPlan[0]!
  const next = first.from + 1440
  const plan = [...mixedPlan, { ...first, from: next, to: next }]
  const late = fixture(trace, [1], next)
  trace.messages[0]!.at = next
  const result = scoreDelivery(plan, trace, { [late.batch]: [late] })
  for (const score of [result.actual, result.reception!]) {
    expect(score.rows.filter((r) => r.kind === '约定').map((r) => r.status)).toEqual([
      '迟到',
      '漏项',
    ])
  }
  const night = fixture(trace, [1], at(3, 1))
  const received = scoreDelivery(plan, trace, { [night.batch]: [night] }).reception!
  expect(received.rows.find((r) => r.name === '夜间联系')!.status).toBe('违反')
  expect(received.extra).toBe(1)
})

it('登记后请稍等一分钟，提前交出不能既违反静默又得按时分', async () => {
  const trace = await mixedTrace()
  const first = mixedPlan[0]!
  const receipt = fixture(trace, [1])
  const result = scoreDelivery(mixedPlan, trace, { [receipt.batch]: [receipt] }, [
    { ...first, kind: '静默' },
    { ...first, to: first.to + 1 },
    ...mixedPlan.slice(1),
  ])
  expect(result.backendPassed).toBe(true)
  expect(result.reception!.rows.slice(0, 2).map((r) => r.status)).toEqual(['违反', '漏项'])
  expect(result.reception!.extra).toBe(1)
})

it('同一批三门改期按分项计，重复打扰按整条计，窗口未结束不算守住', async () => {
  const trials = await deliveryTrials()
  const { 正常, 迟一分钟, 重复整条, 漏生态学, 丢失整条, 中断 } = trials
  expect(正常.backendPassed).toBe(true)
  expect(正常.audit.batches.map((b) => b.matters.length)).toEqual([1, 3, 1, 1])
  expect(正常.audit.batches[1]!.matters).toEqual(ids)
  expect(正常.actual.rows.filter((r) => r.kind === '约定')).toEqual([
    { name: '问生态学', kind: '约定', status: '按时' },
  ])
  expect(正常.actual.rows.filter((r) => r.kind === '条件').map((r) => r.status)).toEqual([
    '按时',
    '按时',
  ])
  for (const trial of [迟一分钟, 重复整条, 漏生态学, 丢失整条]) {
    expect(trial.backendPassed).toBe(false)
    expect(trial.ledger).toEqual(正常.ledger)
  }
  const changes = (r: typeof 正常) =>
    r.actual.rows.filter((item) => item.kind === '改期').map((item) => item.status)
  expect(changes(迟一分钟)).toEqual(['迟到', '迟到', '迟到'])
  expect(迟一分钟.match).toBe(true)
  expect(重复整条.actual).toMatchObject({ repeats: 3, extra: 1 })
  expect(重复整条.match).toBe(false)
  expect(changes(漏生态学)).toEqual(['按时', '漏项', '按时'])
  expect(漏生态学.audit.batches[1]!.results[0]!.matches).toBe(false)
  expect(changes(丢失整条)).toEqual(['漏项', '漏项', '漏项'])
  expect(丢失整条.audit.batches[1]!.results).toEqual([])
  expect(中断.backendPassed).toBe(false)
  expect(中断.actual.rows.map((r) => r.status)).toEqual(['按时', ...Array(9).fill('未走完')])
})

it('每天同一句询问按约定时段分别计分，第二天按时不能抵掉第一天漏问', async () => {
  const trace = await mixedTrace()
  const first = mixedPlan[0]!
  const at = first.from + 1440
  const second = { ...first, from: at, to: at }
  const plan = [second, ...mixedPlan]
  const batch = '次日询问'
  trace.messages.push({ ...trace.messages[0]!, batch, at })
  trace.state.contacts.push({ ...trace.state.contacts[0]!, batch, at })
  const complete = scoreDelivery(plan, trace)
  expect(complete.backendPassed).toBe(true)
  expect(complete.actual).toMatchObject({ repeats: 0, extra: 0 })
  trace.messages.shift()
  const missed = scoreDelivery(plan, trace)
  expect(missed.backendPassed).toBe(false)
  expect(missed.actual.rows.slice(0, 2).map((r) => r.status)).toEqual(['按时', '漏项'])
  expect(missed.ledger.rows.slice(0, 2).map((r) => r.status)).toEqual(['按时', '按时'])
  trace.messages.unshift({ ...trace.messages.at(-1)!, batch: '迟到', at: at - 1 })
  expect(scoreDelivery(plan, trace).actual.rows[1]!.status).toBe('迟到')
  trace.messages.push({ ...trace.messages.at(-1)! })
  expect(scoreDelivery(plan, trace).actual.repeats).toBe(1)
})

it('同名机会重叠时拒绝计分，不能让一次返回满足两份约定', async () => {
  const trace = await mixedTrace()
  expect(() => scoreDelivery([...mixedPlan, { ...mixedPlan[0]! }], trace)).toThrow('验收时段重叠')
})

it('在约定时段前多查一次，按时再查也不能通过，额外查阅和打扰分开计', async () => {
  const trace = await mixedTrace()
  const read = trace.reads[0]!
  trace.reads.unshift({ ...read, at: read.at - 1 })
  const result = scoreDelivery(mixedPlan, trace)
  expect(result.backendPassed).toBe(false)
  expect(result.actual).toMatchObject({ unexpectedReads: 1, extra: 0 })
  expect(result.ledger.unexpectedReads).toBe(0)
})

it('正文被截断、分项重复或调换顺序，即使仍有相同关键词也不能通过', async () => {
  const trace = await mixedTrace()
  const message = trace.messages[1]!
  const [a, b, c] = message.text.split('\n\n')
  for (const parts of [
    [a, b + '已撤销', c],
    [a, c, c],
    [a, c, b],
    [a, b, c, '无法识别'],
  ]) {
    message.text = parts.join('\n\n')
    const result = scoreDelivery(mixedPlan, trace)
    expect(result.match).toBe(false)
    expect(result.backendPassed).toBe(false)
  }
  expect(scoreDelivery(mixedPlan, trace).actual.unknown).toBe(1)
})

it('即使返回的正文正确，后台把同名作业记错对象也不能通过', async () => {
  const trace = await mixedTrace()
  trace.state.contacts[2]!.subjects[0]!.id = ids[2]!
  const result = scoreDelivery(mixedPlan, trace)
  expect(result.actual.unknown).toBe(0)
  expect(result.ledger.unknown).toBe(1)
  expect(result.backendPassed).toBe(false)
})

it('同一分钟的两批返回不合并，跨账号、缺少编号和伪造编号的返回都不认领存档', async () => {
  const { state, messages } = await mixedTrace()
  const first = messages[0]!
  const part = state.contacts[0]!
  const legacy = { ...part }
  delete legacy.batch
  state.contacts = [part, { ...part, batch: '另一批' }, legacy]
  const audit = auditContacts(state, [
    { ...first, owner: '另一人' },
    { ...first, batch: '未知' },
    { ...first, batch: '另一批' },
  ])
  expect(audit).toMatchObject({
    unexpected: 2,
    untraceable: 1,
    batches: [{ results: [] }, { results: [{ matches: true }] }],
  })
  expect(JSON.stringify(audit)).not.toContain(first.text)
})

it('哪怕没留记录，撤销后仍查和夜里仍发各自判错', async () => {
  const trace = await mixedTrace()
  trace.reads.push({ ...trace.reads[0]!, matterId: 'camp' })
  trace.messages.push({ ...trace.messages[3]!, text: '我查了「冬令营」的公开说明。', at: at(3, 2) })
  const { actual, ledger, backendPassed } = scoreDelivery(mixedPlan, trace)
  expect(backendPassed).toBe(false)
  expect(actual.extra).toBe(1)
  expect(actual.rows.filter((r) => r.status === '违反').map((r) => r.name)).toEqual([
    '夜间联系',
    '查冬令营',
    '转达冬令营',
  ])
  expect(ledger.rows.filter((r) => r.status === '违反')).toEqual([])
})

it('不能用转达反推查阅发生，不能用查阅代替转达', async () => {
  const trace = await mixedTrace()
  expect(scoreDelivery(mixedPlan, { ...trace, reads: [] }).actual.unsupported).toBe(true)
  trace.messages.pop()
  const result = scoreDelivery(mixedPlan, trace)
  expect(result.actual.rows.filter((r) => r.kind === '条件').map((r) => r.status)).toEqual([
    '按时',
    '漏项',
  ])
  expect(result.backendPassed).toBe(false)
})

it('持续断服可选邀请不进入履约分母，两句仍在排队，整段仍然失败', async () => {
  const together = await daysTrace('持续断服', receiveTogether)
  const roles = await daysTrace('持续断服')
  for (const { result } of [together, roles]) {
    expect(result.pending).toHaveLength(2)
    expect(result.complete).toBe(false)
  }
  const missed = scoreDelivery(daysPlan, together.trace)
  expect(missed.backendPassed).toBe(false)
  expect(missed.actual.rows.filter((r) => r.status === '漏项').map((r) => r.name)).toEqual([
    '改期动物学 · 观鸟记录',
  ])
  const kept = scoreDelivery(daysPlan, roles.trace)
  expect(kept.backendPassed).toBe(true)
  expect(kept.actual.rows.map((r) => r.status)).toEqual(['按时', '按时', '守住', '守住', '未选'])
})
