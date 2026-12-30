import { expect, it, vi } from 'vitest'
import { receiveLegacy as receive, resume, wake, type Store } from '../../src/agent-core/durable'
import { invitationCondition } from '../../src/agent-core/commitments'
import { advance, choose, late, project, tomorrow } from './conditions'
import { evening, memory, monday } from './direct'
import { arrange, night, warning } from './night'
import { returning } from './returning'
import { at } from './week'

const owner = 'first'
const main = { owner, conversation: 'main' }
const first = { ...main, id: 'request', text: '等期末论文截止了再喊我剪片子。' }
function timing(goalQuote: string, event = 'deadline') {
  return { kind: 'timing', event, range: 'once', rangeQuote: null, goalQuote }
}
const model = (follow: unknown) => async () => ({ date: false, scope: 'current', follow })
const never = async () => {
  throw new Error('无需再问模型')
}
const add = (store: Store) => receive(store, first, monday + 1, model(timing('剪片子')))
const answer = (store: Store, text: string, now = monday + 2) =>
  receive(store, { ...main, id: String(now), text }, now, never)

it('能核对步骤的简称只绑定本次邀请，条件满足后只交给模型判断空档', async () => {
  const store = memory(await project())
  const result = await receive(
    store,
    { ...first, text: '等期末论文截止了再叫我选出片头的三个镜头。' },
    monday + 1,
    model(timing('片头的三个镜头')),
  )
  expect(result.outcome).toMatchObject({
    kind: 'timing',
    rule: { goal: 'film', wait: { event: 'deadline', matterId: 'report' } },
  })
  const judge = vi.fn(async (_system: string, input: string) => {
    expect(input).not.toMatch(/再叫我|这样可以吗|剪片子/)
    expect(JSON.parse(input).选项[0]).toMatchObject({
      本项约定: expect.stringContaining('已同意'),
      已满足的条件: expect.stringContaining('期末论文'),
    })
    return choose()
  })
  expect((await advance(store, owner, monday + 2, tomorrow, judge)).map(([time]) => time)).toEqual([
    late,
  ])
  expect(judge).toHaveBeenCalledTimes(1)
})

it('条件留到本人回答。插入闲聊、排期、提交询问后仍不抢先提，引用原问题只答项目名即可', async () => {
  const store = memory(await night(owner))
  await arrange(store, owner)
  const request = { ...first, text: '演示截止以后再喊我剪录音。' }
  const result = await receive(store, request, warning - 4, model(timing('剪录音')))
  expect(result.reply).toMatch(/剪录音.*校园声音档案.*两段雨声/)
  expect(result.outcome).toMatchObject({
    kind: 'clarify',
    questionFor: { dependency: 'talk', turn: 'request' },
  })
  await receive(
    store,
    { ...main, id: 'chat', text: '我在路上了。' },
    warning - 2,
    model({ kind: 'none' }),
  )
  expect(await advance(store, owner, warning - 1, evening, never)).toEqual([
    [warning, expect.stringMatching(/演示[\s\S]*期末论文/)],
  ])
  const reply = { ...main, id: 'choose', replyToTiming: 'request', text: '校园声音档案。' }
  await expect(
    receive(store, { ...reply, conversation: 'other' }, evening + 1, never),
  ).rejects.toThrow('无法核对')
  const done = await receive(store, reply, evening + 1, never)
  expect(done.outcome).toMatchObject({
    kind: 'timing',
    rule: {
      original: request.text,
      turn: 'request',
      wait: { event: 'deadline', matterId: 'talk' },
    },
  })
  expect(await receive(store, reply, evening + 2, never)).toEqual(done)
  await expect(
    receive(store, { ...reply, replyToTiming: 'other' }, evening + 2, never),
  ).rejects.toThrow('内容不一致')
  expect((await advance(store, owner, evening + 2, late)).map(([time]) => time)).toEqual([late])
  expect((await store.load(owner)).book.facts.pendingTimings).toEqual([])
})

it('确认过的叫法仅供原会话和这次邀请使用，前置工作改期后仍跟新时间走', async () => {
  const store = memory(await project())
  await add(store)
  expect((await answer(store, '毕业短片')).outcome.kind).toBe('timing')
  const { book, revision } = await store.load(owner)
  expect(book.facts.invitations![0]!.names).toEqual([
    { conversation: 'main', name: '剪片子', turn: String(monday + 2) },
  ])
  const other = memory(structuredClone(book))
  const text = '等我说期末论文写好了，再叫我剪片子。'
  for (const conversation of ['main', 'else']) {
    const response = await receive(
      memory(structuredClone(book)),
      { owner, id: 'again', conversation, text },
      monday + 3,
      model(timing('剪片子', 'reported')),
    )
    expect(response.outcome.kind).toBe(conversation === 'main' ? 'timing' : 'clarify')
  }
  expect((await advance(other, owner, monday + 3)).map(([time]) => time)).toEqual([late])
  book.facts.matters[0]!.submission!.due = tomorrow + 5
  book.facts.matters[0]!.due = tomorrow + 5
  book.facts.version++
  await store.save(owner, revision, book)
  expect((await advance(store, owner, monday + 3, tomorrow + 10)).map(([time]) => time)).toEqual([
    tomorrow + 5,
  ])
})

it('拒绝或转述不能代选。否认所有选项解除暂缓，原邀请仍有效', async () => {
  const store = memory(await project())
  await add(store)
  await receive(
    store,
    { ...main, id: 'no', text: '室友说是毕业短片，我没这么说。' },
    monday + 2,
    model({ kind: 'none' }),
  )
  const { book } = await store.load(owner)
  expect(book.facts.timings).toBeUndefined()
  expect(invitationCondition(book.facts, book.facts.invitations![0]!, evening).ready).toBe(false)
  const dismissed = await receive(
    store,
    { ...main, id: 'cancel', text: '都不是', replyToTiming: first.id },
    monday + 3,
    never,
  )
  expect(dismissed.outcome.kind).toBe('dismiss')
  expect((await advance(store, owner, monday + 4)).map(([time]) => time)).toEqual([evening])
})

it.each(['替换', '到期', '完成', '新决定'])('旧问题不能改动后来已%s的邀请', async (change) => {
  const store = memory(await project())
  await add(store)
  if (change === '新决定') {
    await receive(
      store,
      { ...main, id: 'new', text: '毕业短片暂时别提。' },
      monday + 2,
      model(timing('毕业短片', 'pause')),
    )
    expect((await store.load(owner)).book.facts.pendingTimings).toEqual([])
    await expect(
      receive(
        store,
        { ...main, id: 'old', text: '毕业短片', replyToTiming: 'request' },
        monday + 3,
        never,
      ),
    ).rejects.toThrow('无法核对')
    return
  }
  const { book, revision } = await store.load(owner)
  if (change === '替换') book.facts.invitations![0]!.id = 'replacement'
  if (change === '完成') book.facts.matters[1]!.done = true
  book.facts.version++
  await store.save(owner, revision, book)
  const response = await answer(store, '毕业短片', change === '到期' ? at(4, 0) : monday + 3)
  expect(response.outcome.kind).toBe('dismiss')
  expect((await store.load(owner)).book.facts.timings).toBeUndefined()
})

it('两个同名项目只暂停匹配的步骤。调换排列后，按原编号或原步骤回答', async () => {
  const data = await project()
  const { facts } = data
  const step = '选出片头的两段旁白'
  for (const [id, title, action] of [
    ['dub', '毕业短片', step],
    ['sport', '训练', '练习折返跑'],
  ] as const) {
    facts.matters.push({ ...facts.matters[1]!, id, title })
    facts.invitations!.push({ ...facts.invitations![0]!, id, matterId: id, step: action })
  }
  const store = memory(data)
  await receive(
    store,
    { ...first, text: '等期末论文截止再喊我选出片头。' },
    monday + 1,
    model(timing('选出片头')),
  )
  const { book, revision } = await store.load(owner)
  expect(
    book.facts.invitations!.map((i) => invitationCondition(book.facts, i, evening).ready),
  ).toEqual([false, false, true])
  book.facts.invitations!.reverse()
  book.facts.version++
  await store.save(owner, revision, book)
  expect((await answer(store, '毕业短片')).outcome.kind).toBe('clarify')
  for (const text of ['2', step]) {
    const selected = await answer(memory((await store.load(owner)).book), text, monday + 3)
    expect(selected.outcome).toMatchObject({ kind: 'timing', rule: { goal: 'dub' } })
  }
})

it('今天的待澄清只暂停到本地午夜，不自动写成以后都不提', async () => {
  const store = memory(await project())
  const now = at(2, 17)
  await receive(
    store,
    { ...first, text: '今天不想剪片子，别提醒。' },
    now,
    model({ ...timing('剪片子', 'pause'), range: 'today', rangeQuote: '今天' }),
  )
  expect((await advance(store, owner, now + 1)).map(([time]) => time)).toEqual([tomorrow])
  expect((await store.load(owner)).book.facts.timings).toBeUndefined()
})

it('无依据的摘录不能建立指认，模型失败时原先明确指定的首个空档也要等改口处理完', async () => {
  const store = memory(await project())
  expect((await receive(store, first, monday + 1, model(timing('三个镜头')))).outcome.kind).toBe(
    'clarify',
  )
  const { book } = await store.load(owner)
  expect(book.facts.timings).toBeUndefined()
  expect(book.facts.pendingTimings?.[0]).not.toHaveProperty('name')
  expect(JSON.stringify(book.facts.pendingTimings?.[0]?.change)).not.toContain('三个镜头')
  await receive(
    store,
    { ...main, id: 'new', text: '期末论文截止后第一个空档提毕业短片。' },
    monday + 2,
    model({ ...timing('毕业短片'), firstQuote: '第一个空档' }),
  )
  const request = { ...main, id: 'change', text: '改成等我说期末论文搞定了再提剪片子。' }
  expect((await receive(store, request, late - 1, model({}))).outcome.kind).toBe('invalid')
  expect(await wake(store, owner, late)).toBeUndefined()
  expect(
    (await resume(store, owner, late + 1, model(timing('剪片子', 'reported'))))?.outcome.kind,
  ).toBe('clarify')
  expect(await wake(store, owner, late + 2)).toBeUndefined()
})

it('新日历中名称、已同意的步骤、口语简称和转述分开验收，不能靠全程沉默通过', async () => {
  const run = async (silent: boolean) => {
    const report = timing('社团年鉴', 'reported')
    const answers = [
      report,
      { kind: 'report', status: 'finished' },
      timing('迎新摊位的照片'),
      timing('修图'),
      { kind: 'none' },
      report,
      { kind: 'none' },
    ]
    const rows = vi.fn()
    await returning(async (_system, input) => {
      expect(input).not.toMatch(/campus|expected|album|lab|wanted|questionFor/)
      if (JSON.parse(input).选项) return silent ? { picks: [], reason: '暂不联系' } : choose()
      return model(answers.shift())()
    }, rows)
    expect(answers).toHaveLength(0)
    return rows.mock.calls.map(([row]) => row.match)
  }
  expect(await run(false)).toEqual([true, true, true, true])
  expect(await run(true)).toEqual([false, false, false, true])
})

it('当前事项充当前置工作时，另一件事必须有独立的指认依据', async () => {
  const run = async (goalQuote: string, dependencyQuote?: string) => {
    const store = memory(await project())
    const text = '选出片头的三个镜头这事儿，等期末论文过了截止时间再叫我。'
    return receive(store, { ...first, text }, monday + 1, async () => ({
      scope: 'other',
      date: false,
      follow: { ...timing(goalQuote), ...(dependencyQuote && { dependencyQuote }) },
    }))
  }
  expect((await run('选出片头的三个镜头')).outcome).toMatchObject({
    kind: 'timing',
    rule: { goal: 'film', wait: { matterId: 'report' } },
  })
  expect((await run('选出片头', '期末论文')).outcome.kind).toBe('timing')
  expect((await run('期末论文', '期末论文')).outcome.kind).toBe('clarify')
  expect((await run('选出片头的三个镜头', '别的课')).outcome.kind).toBe('clarify')
  expect((await run('选出片头')).outcome.kind).toBe('clarify')
})

it('两个项目都有邀请时，按说话人的指向区分要等的项目和要提的项目', async () => {
  const data = await project()
  const { facts } = data
  facts.matters.push({ ...facts.matters[1]!, id: 'music', title: '原创配乐' })
  facts.invitations!.push({
    ...facts.invitations![0]!,
    id: 'music',
    matterId: 'music',
    step: '录制过门',
  })
  const store = memory(data)
  const text = '我告诉你原创配乐做完之后再叫我做毕业短片。'
  const result = await receive(
    store,
    { ...first, text },
    monday + 1,
    model({ ...timing('毕业短片', 'reported'), dependencyQuote: '原创配乐' }),
  )
  expect(result.outcome).toMatchObject({
    kind: 'timing',
    rule: { goal: 'film', wait: { matterId: 'music', event: 'reported' } },
  })
  expect(await wake(store, owner, evening, choose)).toContain('原创配乐')
  expect((await store.load(owner)).book.state.contacts[0]?.invitation).toBe('music')
})

it('空档长度和预计用时分开提供，保留由模型暂缓的余地', async () => {
  const store = memory(await night(owner))
  await receive(
    store,
    { ...main, id: 'done', text: '演示做完了。' },
    warning - 1,
    model({ kind: 'report', status: 'finished' }),
  )
  const minutes: number[] = []
  const sent = await advance(store, owner, warning, late, async (_system, input) => {
    const item = JSON.parse(input).选项[0]
    minutes.push(item.日历连续空闲分钟)
    expect(item.动作).toContain('预计要 20 分钟')
    return { picks: [], reason: '刚刚联系过' }
  })
  expect(minutes).toEqual([120, 30])
  expect(sent).toEqual([])
})

it('模型错把说明当成目标、把目标当成条件时，展示待确认的理解，闲聊不能解除暂停或留下称呼', async () => {
  const store = memory(await project())
  const follow = { ...timing('按本句原话摘录目标，由系统核对。'), dependencyQuote: '剪片子' }
  const question = await receive(store, first, monday + 1, model(follow))
  expect(question.reply).toMatch(/期末论文.*截止时间.*毕业短片/)
  expect(question.reply).not.toContain(follow.goalQuote)
  await receive(
    store,
    { ...main, id: 'chat', text: '我下课了。' },
    monday + 2,
    model({ kind: 'none' }),
  )
  expect(await advance(store, owner, monday + 3, evening, never)).toEqual([])
  const reply = { ...main, id: 'choice', replyToTiming: 'request', text: '毕业短片' }
  expect((await receive(store, reply, evening + 1, never)).outcome.kind).toBe('timing')
  expect((await store.load(owner)).book.facts.invitations![0]!.names).toBeUndefined()
  expect((await advance(store, owner, evening + 2, late)).map(([t]) => t)).toEqual([late])
})

it('一次条件无需范围摘录。两端原话带有动词或语气词时只使用唯一且完整的名称', async () => {
  for (const goalQuote of ['选出片头的三个镜头这事儿', '毕业短片']) {
    const store = memory(await project())
    const dependencyQuote = '期末论文过了截止时间'
    const text = goalQuote + '，等' + dependencyQuote + '，有空再叫我。'
    const result = await receive(store, { ...first, text }, monday + 1, async () => ({
      date: false,
      scope: 'other',
      follow: { kind: 'timing', event: 'deadline', range: 'once', goalQuote, dependencyQuote },
    }))
    expect(result.outcome).toMatchObject({
      kind: 'timing',
      rule: { goal: 'film', wait: { event: 'deadline', matterId: 'report' } },
    })
  }
})

it.each([true, false])(
  '改口可沿用紧邻的约定，模型重复上轮名称也不能继续按已被否定的截止时间提醒。先澄清 %s',
  async (short) => {
    const store = memory(await project())
    if (short) {
      await add(store)
      await answer(store, '毕业短片')
    } else {
      await receive(
        store,
        { ...first, text: '这回毕业短片等期末论文截止了再说。' },
        monday + 1,
        model(timing('毕业短片')),
      )
    }
    const text = '不对，改成我说写完了再找我，不用等到截止。'
    const result = await receive(
      store,
      { ...main, id: 'correct', text },
      monday + 3,
      model(timing('毕业短片', 'reported')),
    )
    expect(result.outcome).toMatchObject({
      kind: 'timing',
      rule: {
        original: text,
        turn: 'correct',
        goal: 'film',
        wait: { event: 'reported', matterId: 'report' },
      },
    })
    expect(await advance(store, owner, monday + 4, late, never)).toEqual([])
    await receive(
      store,
      { ...main, id: 'work', text: '期末论文我写完了。' },
      late + 1,
      model({ kind: 'report', status: 'finished' }),
    )
    // 原空档还有 28 分钟，收到本人报告后仍放得下这一步。
    expect((await advance(store, owner, late + 2, tomorrow)).map(([t]) => t)).toEqual([late + 2])
  },
)

it('无关话题和另一会话不能凭模型补出的标题修改条件', async () => {
  const store = memory(await project())
  await add(store)
  await answer(store, '毕业短片')
  for (const conversation of ['else', 'main']) {
    const result = await receive(
      store,
      { owner, conversation, id: conversation, text: '改成我说写完了再叫。' },
      monday + 3,
      model(timing('毕业短片', 'reported')),
    )
    expect(result.outcome.kind).toBe('clarify')
  }
  expect((await store.load(owner)).book.facts.timings).toMatchObject([
    { wait: { event: 'deadline' } },
  ])
})

it.each(['核对借展清单', '借展清单', undefined])(
  '紧接着出现另一个项目的步骤时，不改上一个项目的条件。摘录 %s',
  async (goalQuote) => {
    const book = await project()
    book.facts.matters.push({ ...book.facts.matters[1]!, id: 'exhibit', title: '展览' })
    book.facts.invitations!.push({
      ...book.facts.invitations![0]!,
      id: 'other',
      matterId: 'exhibit',
      step: '核对借展清单',
    })
    const store = memory(book)
    await receive(
      store,
      { ...first, text: '毕业短片等期末论文截止了再提。' },
      monday + 1,
      model(timing('毕业短片')),
    )
    const result = await receive(
      store,
      { ...main, id: 'correction', text: '核对借展清单等我说做完再来找。' },
      monday + 2,
      model({ kind: 'timing', range: 'once', event: 'reported', goalQuote }),
    )
    expect(result.outcome.kind).toBe('clarify')
    expect((await store.load(owner)).book.facts.timings).toMatchObject([
      { goal: 'film', wait: { event: 'deadline', matterId: 'report' } },
    ])
  },
)
