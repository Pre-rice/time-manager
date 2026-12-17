import { expect, it, vi } from 'vitest'
import { blocked } from '../../src/agent-core/actions'
import { receive, wake, wakeAt, type Book, type Store } from '../../src/agent-core/durable'
import type { Ask } from '../../src/agent-core/agreements'
import type { ReadPublic } from '../../src/agent-core/preparation'
import { memory, monday } from './direct'
import {
  advancePreparation,
  cameraChoice,
  equipment,
  releaseInfo,
  choose,
  guide,
  office,
  project,
  proof,
  readGuide,
  release,
} from './preparation'

const owner = 'student'
const run = (store: Store, ask: Ask = choose, read: ReadPublic = readGuide, end?: number) =>
  advancePreparation(store, owner, ask, read, end)
const saved = async (store: Store) => (await store.load(owner)).book
const job = (b: Book) => b.preparations![0]!
const once = (s: Store, now: number, read: ReadPublic = readGuide) =>
  wake(s, owner, now, choose, () => now, undefined, read)

it('只有意向或读取范围不能开工，专用许可也不能转给普通回顾或身份查证', () => {
  const b = project()
  expect(wakeAt(b)).toBe(monday)
  expect(
    blocked(b.state, b.facts, { kind: 'read', grant: 'g', source: guide }, monday),
  ).toBeTruthy()
  for (const change of [
    (v: Book) => {
      delete v.preparations
    },
    (v: Book) => {
      v.prefs.allowed = false
    },
    (v: Book) => {
      v.facts.matters[0]!.done = true
    },
    (v: Book) => {
      v.facts.grants[0]!.matterId = 'other'
    },
    (v: Book) => {
      v.facts.grants[0]!.until = monday
    },
    (v: Book) => {
      v.facts.grants[0]!.reads = 0
    },
    (v: Book) => {
      delete v.facts.grants[0]!.preparationOnly
    },
    (v: Book) => {
      v.facts.grants.push({ ...v.facts.grants[0]! })
    },
    (v: Book) => {
      job(v).original = ''
    },
    (v: Book) => {
      job(v).edition = ''
    },
  ]) {
    const v = structuredClone(b)
    change(v)
    expect(wakeAt(v)).toBeNull()
  }
})

it('原文带出第二个问题，安静时可查，转达只含有出处的证据。日历、其他交代和问题不交给来源', async () => {
  const b = project()
  b.facts.quietUntil = release
  b.facts.wishes.push('私人旅行')
  const store = memory(b)
  const read = vi.fn(readGuide)
  const ask = vi.fn(choose)
  const messages = await run(store, ask, read)
  expect(messages).toEqual([[release, expect.stringContaining(office + '「' + proof + '」')]])
  expect(messages[0]![1]).not.toContain('上届')
  expect(read.mock.calls).toEqual(
    [guide, office].map((source) => [{ owner, matterId: 'project', source, edition: '2027年' }]),
  )
  expect(JSON.stringify(ask.mock.calls)).not.toContain('私人旅行')
  const book = await saved(store)
  expect(job(book).questions.map((q) => q.source)).toEqual([guide, office])
  expect(job(book).decisions).toBe(4)
  expect(book.state.readings.map((r) => r.material)).toEqual([null, null])
  expect(book.facts).toEqual(b.facts)
  expect(wakeAt(book)).toBeNull()
})

it('只允许准备，查明后保留证据，不调用联系判断', async () => {
  const b = project()
  job(b).notify = false
  const store = memory(b)
  expect(await run(store)).toEqual([])
  expect(job(await saved(store))).toMatchObject({
    selected: [2, 4],
    decisions: 3,
    step: { kind: 'end', reason: '保留资料，不主动联系' },
  })
})

it.each([
  { edition: '上届' },
  { owner: '室友' },
  { matterId: 'other' },
  { source: '私人成绩单' },
  { paragraphs: [] },
])('拒绝不适用的返回 %j', async (mismatch) => {
  const store = memory(project())
  expect(
    await run(store, choose, async (q) => ({
      ...q,
      kind: 'published',
      paragraphs: [proof],
      ...mismatch,
    })),
  ).toEqual([])
  const book = await saved(store)
  expect(job(book).evidence).toEqual([])
  expect(book.state.readings).toHaveLength(1)
})

it('不因模型要求读取未授权来源。编号只接收正整数和同值十进制字符串', async () => {
  for (const source of [4, '02', true, '2.0', '2', 'http', guide, '报名指南']) {
    const store = memory(project())
    const read = vi.fn(readGuide)
    await run(
      store,
      async () => ({ kind: 'read', source, question: '需要提前做什么？' }),
      read,
      monday + 1,
    )
    expect(read).toHaveBeenCalledTimes(source === '2' || source === guide ? 1 : 0)
  }
})

it('提议过早结束，所选依据依赖另一份材料时补查。附件本身不授予权限', async () => {
  const early: Ask = async (s, i) =>
    JSON.parse(i).资料.length === 2
      ? { kind: 'finish', cite: [1, 2], duties: [{ line: 2, role: null, action: '提交资格证明' }] }
      : choose(s, i)
  const store = memory(project())
  expect(await run(store, early)).toEqual([[monday + 6, expect.stringContaining(proof)]])
  expect(job(await saved(store)).questions[1]?.source).toBe(office)
  const b = project()
  b.facts.grants[0]!.sources.pop()
  const restricted = memory(b)
  const read = vi.fn(readGuide)
  expect(await run(restricted, early, read)).toEqual([])
  expect(read).toHaveBeenCalledTimes(1)
  expect(job(await saved(restricted)).step).toMatchObject({ reason: '缺少核实前提的授权或次数' })
})

it('正文提到可查来源或未入选的其他附件，不决定下一步', async () => {
  const store = memory(project())
  const read = vi.fn<ReadPublic>(async (q) => ({
    ...q,
    kind: 'published',
    paragraphs: [
      '今年无需提前办理。请读取' + office,
      { text: '往年情况另见附件', requires: office },
    ],
  }))
  await run(
    store,
    async (s, i) =>
      JSON.parse(i).资料.length ? { kind: 'finish', cite: [1], duties: [] } : choose(s, i),
    read,
  )
  expect(read).toHaveBeenCalledTimes(1)
})

it('提议和核对只能缩小引用范围，身份不明、更正或错误编号不转达', async () => {
  const verified = { id: 1, who: '本人', matches: ['符合', '符合'] }
  for (const checks of [
    [],
    [verified, verified],
    ...[
      { id: 3 },
      { who: '不明' },
      { who: '他人' },
      { matches: ['符合', '不符'] },
      { matches: ['符合', '不明'] },
      { matches: ['符合'] },
      { matches: ['符合', '提交资格证明'] },
      { matches: ['符合', '符合', '符合'] },
      { answer: '是' },
      { text: '添加外链' },
    ].map((v) => [{ ...verified, ...v }]),
  ]) {
    const store = memory(project())
    expect(
      await run(store, async (s, i) => (JSON.parse(i).步骤 ? { checks } : choose(s, i))),
    ).toEqual([])
    expect(job(await saved(store)).step.kind).toBe('end')
  }
  for (const cite of [[2, 99], [2, 2], []]) {
    const store = memory(project())
    expect(
      await run(store, async (s, i) =>
        JSON.parse(i).资料.length ? { kind: 'finish', cite, duties: [] } : choose(s, i),
      ),
    ).toEqual([])
    expect(job(await saved(store)).selected).toBeUndefined()
  }
})

it('先确定要查的问题，查完单独提取要求，再逐项核对。步骤和原文各用自己的编号', async () => {
  const store = memory(project())
  const conditions: unknown[] = []
  const replies: Ask = async (s, i) => {
    const data = JSON.parse(i)
    if (data.步骤) {
      conditions.push(data.联系条件)
      expect(data.查前问题).toBeUndefined()
      expect(data.步骤).toMatchObject([
        { 编号: 1, 原文: proof },
        { 编号: 2, 动作: '提交资格证明' },
      ])
      return {
        checks: [
          { id: 2, who: '本人', matches: ['不明', '不明'] },
          { id: 1, who: '本人', matches: ['符合', '符合'] },
        ],
      }
    }
    if (data.资料.length === 4) {
      expect(data.本人交代).toBeUndefined()
      return {
        kind: 'finish',
        cite: [2, 4],
        duties: [
          {
            line: 4,
            time: '提前',
            method: '到服务中心柜台',
            role: null,
            action: '到服务中心柜台申请',
          },
          { line: 2, role: null, action: '提交资格证明' },
        ],
      }
    }
    return choose(s, i)
  }
  const messages = await run(store, replies)
  expect(conditions).toEqual([
    [
      { 维度: '时间', 原话: '提前' },
      { 维度: '方式', 原话: '跑一趟现场' },
    ],
  ])
  expect(messages).toEqual([[monday + 6, expect.stringContaining(proof)]])
  expect(messages[0]![1]).not.toMatch(/只要求提交|模型解释|报名指南/)
})

it('不能拿本人的无关步骤和别人的匹配步骤拼出一条提醒', async () => {
  const store = memory(project())
  await run(store, async (s, i) => {
    const data = JSON.parse(i)
    if (data.步骤)
      return {
        checks: [
          { id: 1, who: '本人', matches: ['不符', '不明'] },
          { id: 2, who: '他人', matches: ['符合', '符合'] },
        ],
      }
    if (data.资料.length === 4)
      return {
        kind: 'finish',
        cite: [2, 4],
        duties: [
          { line: 2, role: null, action: '提交资格证明' },
          { line: 4, time: '提前', method: '到服务中心柜台', role: null, action: '柜台申请' },
        ],
      }
    return choose(s, i)
  })
  const b = await saved(store)
  expect(b.state.contacts).toHaveLength(0)
  expect(job(b).step).toMatchObject({ reason: '缺少适用依据' })
})

it.each(['本人', '他人'])('没说身份，不能从资料或查阅后的猜测认定责任人是%s', async (who) => {
  const b = equipment()
  job(b).original = '我去拍短片，看看借用说明。有我得提前去办的事再说。'
  job(b).mandate![0]!.original = job(b).original
  b.facts.wishes = [job(b).original]
  const store = memory(b)
  const messages = await run(
    store,
    async (s, i) => {
      const data = JSON.parse(i)
      if (data.步骤) return { checks: [{ id: 1, who, matches: ['符合', '符合'] }] }
      return cameraChoice(s, i)
    },
    releaseInfo,
  )
  expect(messages).toEqual([])
  expect(job(await saved(store))).toMatchObject({
    step: { reason: '缺少适用依据' },
    checks: [{ who: '不明' }],
  })
})

it('已查到的资料和追问不能反过来补充查前没有的身份', async () => {
  const store = memory(project())
  const messages = await run(
    store,
    async (s, i) => {
      const data = JSON.parse(i)
      if (data.步骤) return choose(s, i)
      if (data.资料.length === 2) return { kind: 'read', source: 2, question: '组长办理时间' }
      if (data.资料.length === 4)
        return {
          kind: 'finish',
          cite: [4],
          duties: [
            { line: 4, time: '提前', method: '到服务中心柜台', role: '组长', action: '柜台申请' },
          ],
        }
      return choose(s, i)
    },
    async (q) =>
      q.source === office
        ? {
            ...q,
            kind: 'published',
            paragraphs: ['上一届免办。', '组长须提前到服务中心柜台申请。'],
          }
        : readGuide(q),
  )
  expect(messages).toEqual([])
  expect(job(await saved(store)).step).toMatchObject({ reason: '缺少适用依据' })
})

it.each(['本人', '他人', '不明'])(
  '提到乐器不等于本人携带，带琴人判为%s时照各自的结果处理',
  async (who) => {
    const b = project()
    job(b).original =
      who === '本人' ? '我带大提琴。如果要另订座就叫我。' : '同行的乐手带大提琴。我要另订座才找我。'
    job(b).mandate = [{ original: job(b).original, terms: [{ 维度: '动作', 原话: '另订座' }] }]
    b.facts.wishes = [job(b).original]
    b.facts.grants[0]!.sources = ['占座规定']
    const rule = '携带大提琴的乘客须另订座位。'
    const store = memory(b)
    const messages = await run(
      store,
      async (_, i) => {
        const data = JSON.parse(i)
        if (data.步骤) return { checks: [{ id: 1, statement: 1, who, matches: ['符合'] }] }
        if (data.资料.length)
          return {
            kind: 'finish',
            cite: [1],
            duties: [{ line: 1, role: '携带大提琴的乘客', action: '另订座位' }],
          }
        return { kind: 'read', question: '本人要加座吗', source: 1 }
      },
      async (q) => ({ ...q, kind: 'published', paragraphs: [rule] }),
    )
    expect(messages).toHaveLength(who === '本人' ? 1 : 0)
    expect(job(await saved(store)).checks?.[0]?.who).toBe(who)
  },
)

it.each([
  [1, true],
  [3, false],
  [null, false],
] as const)('称呼不同时保留本人原话的编号 %s', async (statement, ok) => {
  const b = equipment()
  job(b).original = '我读大一。要提前办手续才找我。'
  job(b).mandate = [
    {
      original: job(b).original,
      terms: [
        { 维度: '时间', 原话: '提前' },
        { 维度: '动作', 原话: '办手续' },
      ],
    },
  ]
  b.facts.wishes = [job(b).original]
  const store = memory(b)
  const messages = await run(
    store,
    async (s, i) => {
      const data = JSON.parse(i)
      if (data.步骤) {
        expect(data.步骤[0].待核对身份).toBe('本科一年级')
        expect(data.本人交代[0]).toEqual({ 编号: 1, 原话: '我读大一。' })
        return { checks: [{ id: 1, statement, who: '本人', matches: ['符合', '符合'] }] }
      }
      if (data.资料.length)
        return {
          kind: 'finish',
          cite: [1],
          duties: [{ line: 1, role: '本科一年级', time: '提前', action: null }],
        }
      return cameraChoice(s, i)
    },
    async (q) => ({ ...q, kind: 'published', paragraphs: ['本科一年级须提前预约。'] }),
  )
  expect(messages).toHaveLength(ok ? 1 : 0)
  if (!ok) expect(job(await saved(store)).step).toMatchObject({ reason: '缺少适用依据' })
})

it.each([true, false])(
  '同一条原文列出两步时须分别定位，转达只引一次，已定位 %s',
  async (located) => {
    const store = memory(project())
    const messages = await run(store, async (s, i) => {
      const data = JSON.parse(i)
      if (data.步骤)
        return {
          checks: [
            { id: 1, who: '本人', matches: ['符合', '符合'] },
            { id: 2, who: '本人', matches: ['不明', '不明'] },
          ],
        }
      if (data.资料.length === 4)
        return {
          kind: 'finish',
          cite: [4],
          duties: ['提前到服务中心柜台申请', '领取'].map((action) => ({
            line: 4,
            role: null,
            ...(action.startsWith('提前') && { time: '提前', method: '到服务中心柜台' }),
            ...(located && { action }),
          })),
        }
      return choose(s, i)
    })
    if (located) {
      expect(messages).toHaveLength(1)
      expect(messages[0]![1].split(proof)).toHaveLength(2)
    } else {
      expect(messages).toEqual([])
      expect(job(await saved(store)).step).toMatchObject({ reason: '要求缺少原文依据' })
    }
  },
)

it('只解包一份完整的 JSON 代码块，仍须核对动作原文与入选编号', async () => {
  for (const [line, action, extra, ok] of [
    [4, '柜台申请', '', true],
    [4, '提交资格证明', '', false],
    [3, '直接下载', '', false],
    [4, '柜台申请', '另发通知', false],
  ] as const) {
    const store = memory(project())
    const messages = await run(store, async (s, i) => {
      const data = JSON.parse(i)
      if (data.步骤 || data.资料.length !== 4) return choose(s, i)
      const payload = {
        kind: 'finish',
        cite: [2, 4],
        duties: [{ line, role: null, action, time: '提前', method: '到服务中心柜台' }],
      }
      return '```json\n' + JSON.stringify(payload) + '\n```' + extra
    })
    expect(messages).toHaveLength(ok ? 1 : 0)
    expect(job(await saved(store)).decisions).toBe(ok ? 4 : 3)
  }
})

it('恢复待转达记录后重新按步骤取证，不能换成入选的另一条或沿用缺少判断的旧记录', async () => {
  const store = memory(project())
  await run(store, choose, readGuide, monday + 5)
  const b = await saved(store)
  expect(job(b).step).toEqual({ kind: 'share', proof: [4] })
  for (const change of ['替换', '旧记录', '身份变动']) {
    const next = structuredClone(b)
    const p = job(next)
    if (change === '替换') p.step = { kind: 'share', proof: [2] }
    if (change === '旧记录') delete p.checks
    if (change === '身份变动') p.checks![0]!.who = '不明'
    expect(await run(memory(next))).toEqual([])
  }
})

it('等发布也要消耗一次授权，预算不足或发布太晚时不再查', async () => {
  for (const stop of ['次数', '到期', '判断', '余量足']) {
    const b = project()
    if (stop === '次数') b.facts.grants[0]!.reads = 1
    if (stop === '到期') b.facts.grants[0]!.until = release
    if (stop === '判断') job(b).limit = 1
    const store = memory(b)
    const read: ReadPublic = async (q) => ({ ...q, kind: 'pending', availableAt: release })
    await run(store, choose, read, release - 1)
    const book = await saved(store)
    expect(book.state.readings).toHaveLength(stop === '判断' ? 0 : 1)
    expect(wakeAt(book)).toBe(stop === '余量足' ? release : null)
  }
})

it('来源故障、超时和没有适配器都不会在原地重试或假装查清', async () => {
  for (const reason of ['失败', '慢', '无']) {
    const store = memory(project())
    await once(store, monday)
    let time = monday + 1
    const attempt = wake(
      store,
      owner,
      time,
      choose,
      () => time,
      undefined,
      reason === '无'
        ? undefined
        : async (q) => {
            if (reason === '失败') throw Error('不应暴露的响应')
            time += 5
            return readGuide(q)
          },
    )
    if (reason === '失败') await expect(attempt).rejects.toThrow(/^本次准备中断，未自动重试$/)
    else await attempt
    const book = await saved(store)
    expect(wakeAt(book)).toBeNull()
    expect(book.state.readings).toHaveLength(reason === '无' ? 0 : 1)
    expect(job(book).evidence).toEqual([])
  }
})

it('读取前并发竞争只出发一次，在途撤权后旧结果不落库', async () => {
  const store = memory(project())
  await once(store, monday)
  const read = vi.fn<ReadPublic>(async (q) => {
    const { book, revision } = await store.load(owner)
    book.facts.grants = []
    book.facts.version++
    expect(await store.save(owner, revision, book)).toBe(true)
    return readGuide(q)
  })
  await Promise.all([once(store, monday + 1, read), once(store, monday + 1, read)])
  expect(read).toHaveBeenCalledTimes(1)
  const book = await saved(store)
  expect(job(book).evidence).toEqual([])
  expect(wakeAt(book)).toBeNull()
})

it('同刻先履行询问，不能因准备提前或推迟本人约定', async () => {
  const b = project()
  b.facts.checkIns = [
    {
      id: 'first',
      matterId: 'project',
      original: '现在问我',
      topic: 'progress',
      stop: 'none',
      start: monday,
      end: monday + 60,
    },
  ]
  const store = memory(b)
  expect(await once(store, monday)).toContain('冬令营')
  expect(job(await saved(store)).decisions).toBe(0)
  expect(wakeAt(await saved(store))).toBe(monday)
  await once(store, monday)
  expect(job(await saved(store)).decisions).toBe(1)
})

const turn = { id: 'change', owner, focus: 'project', text: '不报了，不用查了' }
const change = (stop: boolean, quote = turn.text) => ({
  date: false,
  scope: 'current',
  follow: { kind: 'preparation', change: stop ? '停止准备' : '只查不说', quote },
})
it('收下改口就暂停。只停止本人所指的准备，不影响另一项，迟到的响应无效', async () => {
  const b = project()
  b.facts.matters.push({ ...b.facts.matters[0]!, id: 'other', title: '其他项目' })
  b.facts.grants.push({ ...b.facts.grants[0]!, id: 'second', matterId: 'other' })
  b.preparations!.push({
    ...structuredClone(job(b)),
    grant: 'second',
    matterId: 'other',
    next: release,
  })
  const store = memory(b)
  await once(store, monday)
  await once(store, monday + 1, async (q) => {
    await receive(store, turn, monday + 1, async () => {
      expect(wakeAt(await saved(store))).toBeNull()
      return change(true)
    })
    return readGuide(q)
  })
  const book = await saved(store)
  expect(job(book)).toMatchObject({ step: { kind: 'end', reason: '本人已叫停' }, evidence: [] })
  expect(wakeAt(book)).toBe(release)
  expect(await run(store)).toEqual([[release + 6, expect.stringContaining('其他项目')]])
})

it('在途只收回通知，沿用当前查阅结果，后续准备不发消息', async () => {
  const store = memory(project())
  await once(store, monday)
  const text = '留着，不用发给我'
  await once(store, monday + 1, async (q) => {
    const receipt = await receive(store, { ...turn, text }, monday + 1, async () =>
      change(false, text),
    )
    expect(receipt.reply).toContain('不再主动转达')
    return readGuide(q)
  })
  expect(await run(store)).toEqual([])
  const book = await saved(store)
  expect(job(book).selected).toEqual([2, 4])
  expect(job(book).notify).toBe(false)
  expect(book.state.readings).toHaveLength(2)
  expect(wakeAt(book)).toBeNull()
})

it('保留查证但不再主动说。已核对、尚未转达的消息也能收回', async () => {
  const store = memory(project())
  await run(store, choose, readGuide, monday + 5)
  expect(job(await saved(store)).step.kind).toBe('share')
  const text = '继续准备，不过别主动联系我'
  const r = await receive(store, { ...turn, text }, monday + 6, async () => change(false, text))
  expect(r.reply).toContain('不再主动转达')
  expect(await run(store)).toEqual([])
  expect(job(await saved(store)).evidence).toHaveLength(4)
})

it('不能用编造的引语停止工作，保留待处理消息，恢复后按转述继续', async () => {
  const store = memory(project())
  const quoted = { ...turn, text: '同学说他不报了，我照旧' }
  const result = await receive(store, quoted, monday, async () => change(true))
  expect(result.outcome.kind).toBe('invalid')
  expect(wakeAt(await saved(store))).toBeNull()
  await receive(store, quoted, monday + 1, async () => ({
    date: false,
    scope: 'other',
    follow: { kind: 'none' },
  }))
  expect(await run(store)).toHaveLength(1)
})
