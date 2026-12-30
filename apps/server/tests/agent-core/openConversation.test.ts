import { expect, it, vi } from 'vitest'
import { receiveLegacy as receive, resume, wakeAt } from '../../src/agent-core/durable'
import { confirmPreparation } from '../../src/agent-core/preparation'
import { memory, monday } from './direct'
import { owner, school, update, replay } from './mixedWeek'
import { feed } from './evidence'
import { openConversation, pair, say, separate } from './openConversation'
import { release, releaseInfo, cameraChoice, reservation } from './preparation'

const change = (id: number, change: string, quote: string, name?: string) => ({
  id,
  change,
  quote,
  name,
})
const same = (id: number, quote: string) => change(id, '没有改变', quote)
const stop = change(1, '停止准备', '相机别查了', '相机')
const batch =
  (...items: object[]) =>
  async () => ({ items })
const ambiguous = '那个不用了'
const wait = (quote: string) => ({ alerts: [{ id: 1, decision: '等待', quote }] })
const unclear = async (_: string, i: string) =>
  JSON.parse(i).提交提醒
    ? wait(ambiguous)
    : batch(...[1, 2].map((id) => change(id, '指向不明', ambiguous)))()
const jobs = async (store: ReturnType<typeof memory>) =>
  (await store.load(owner)).book.preparations!

it('主对话可以同时撤回一项和收回另一项的联系许可，顺序由编号核对', async () => {
  const store = memory(pair())
  const turn = say('冬令营只留存，相机别查了')
  const model = vi.fn(batch(change(2, '只查不说', '冬令营只留存', '冬令营'), stop))
  const r = await receive(store, turn, monday, model)
  expect(r.reply).toMatch(/短片拍摄/)
  expect(r.reply).toMatch(/冬令营/)
  expect((await jobs(store)).map((j) => [j.step.kind, j.notify])).toEqual([
    ['end', false],
    ['read', false],
  ])
  expect((await receive(store, turn, release, model)).reply).toBe(r.reply)
  expect(model).toHaveBeenCalledTimes(1)
})

it('一句短答只解决同一会话紧邻的追问，不重置等待时间和次数', async () => {
  const store = memory(pair())
  const first = await receive(store, say(ambiguous), monday, unclear)
  expect(first.reply).toContain('短片拍摄')
  expect(first.reply).toContain('冬令营')
  const pending = (await store.load(owner)).book
  expect(wakeAt(pending)).toBeNull()
  const restored = memory(JSON.parse(JSON.stringify(pending)))
  const r = await receive(restored, say('短片拍摄', 'answer'), monday + 1, async () => {
    throw Error('无需再问模型')
  })
  expect(r.reply).toContain('已停止')
  const after = await jobs(restored)
  expect(after[0]!.step.kind).toBe('end')
  expect(after[1]).toEqual(pair().preparations![1])
  expect(wakeAt((await restored.load(owner)).book)).toBe(release)
})

it('不能漏项、重复、错引或只按编号执行。无效输出保留队首，恢复时再判断', async () => {
  for (const items of [
    [stop],
    [stop, stop],
    [stop, same(2, '伪造')],
    [{ ...stop, id: 2 }, same(1, '相机别查了')],
  ]) {
    const store = memory(pair())
    const r = await receive(store, say('相机别查了'), monday, batch(...items))
    expect(r.outcome.kind).toBe('invalid')
    expect(wakeAt((await store.load(owner)).book)).toBeNull()
    await resume(store, owner, monday, batch(stop, same(2, '相机别查了')))
    expect((await jobs(store)).map((j) => j.step.kind)).toEqual(['end', 'read'])
  }
})

it('漏评的独立委托须单独核实，无关改期不会重复请求或挡住已经核实的撤回', async () => {
  const store = memory(pair())
  await school(store)
  const now = update.checked
  const turn = say('论文照旧，相机别查了。')
  const { messages, until } = replay(store, cameraChoice, releaseInfo)
  const calls: string[] = []
  const r = await receive(store, turn, now, async (_, i) => {
    const input = JSON.parse(i)
    if (input.提交提醒)
      return { alerts: [{ id: 1, decision: '照旧', quote: '论文照旧', name: '论文' }] }
    calls.push(input.在办委托 ? '整组' : (input.当前事项 ?? input.本人这次说))
    if (input.在办委托) return { items: [stop] }
    expect(input.当前准备的本人交代).toBeDefined()
    await feed(store, update, now)
    await until(now, now)
    return { change: '没有改变', quote: turn.text }
  })
  expect(calls).toEqual(['整组', '冬令营'])
  expect(r.reply).toContain('已停止')
  await until(now, now)
  expect(messages).toEqual([[now, expect.stringContaining('期末论文')]])
  expect((await jobs(store)).map((j) => j.step.kind)).toEqual(['end', 'read'])
})

it('补核时又发现改口，不得默认遗漏项照旧，也不能只执行前半句', async () => {
  const store = memory(pair())
  const turn = say('相机别查了，冬令营只留存')
  const r = await receive(store, turn, monday, async (_, i) =>
    JSON.parse(i).在办委托 ? { items: [stop] } : { change: '只查不说', quote: '冬令营只留存' },
  )
  expect(r.outcome.kind).toBe('invalid')
  expect(await store.pending()).toEqual([owner])
  expect((await jobs(store)).every((j) => j.notify && j.step.kind === 'read')).toBe(true)
})

it('无指向的停查不能凭模型猜测执行，同名简称也不能误停某一项', async () => {
  for (const shared of [true, false]) {
    const b = pair()
    if (shared) {
      b.preparations![1]!.original += '也看看相机的规定。'
      b.preparations![1]!.mandate = [b.preparations![1]!.original]
    }
    const store = memory(b)
    const text = shared ? '相机别查了' : ambiguous
    await receive(
      store,
      say(text),
      monday,
      batch(shared ? stop : change(1, '停止准备', text), same(2, text)),
    )
    expect((await jobs(store)).every((j) => j.hold === 'change' && j.step.kind === 'read')).toBe(
      true,
    )
  }
})

it('短答必须指向原来那项，跨会话、隔天和委托被替换都不能自动停查', async () => {
  for (const mode of ['其他会话', '隔天', '替换', '换称呼']) {
    const store = memory(pair())
    await receive(store, say(ambiguous), monday, unclear)
    const { book, revision } = await store.load(owner)
    if (mode === '替换') book.preparations![0]!.confirmation = 'different'
    if (mode === '换称呼') book.facts.matters[0]!.title = '新片'
    book.facts.version++
    await store.save(owner, revision, book)
    const turn = say(book.facts.matters[0]!.title, 'answer')
    if (mode === '其他会话') turn.conversation = 'another'
    const r = await receive(store, turn, mode === '隔天' ? release : monday + 1, async () => null)
    expect(r.outcome.kind).toBe('invalid')
    expect((await jobs(store)).every((j) => j.step.kind === 'read')).toBe(true)
  }
})

it('待选期间插入论文改期不吞掉短答，答错编号不能影响任一委托', async () => {
  const store = memory(pair())
  await school(store)
  const now = update.checked
  await receive(store, say(ambiguous), now, unclear)
  await feed(store, update, now)
  const { messages, until } = replay(store, cameraChoice, releaseInfo)
  await until(now, release)
  expect(messages).toEqual([[now, expect.stringContaining('期末论文')]])
  expect((await store.load(owner)).book.state.readings).toHaveLength(0)
  const r = await receive(store, say('相机', 'answer'), release, async (_, i) =>
    JSON.parse(i).提交提醒 ? wait('相机') : { choice: 2 },
  )
  expect(r.outcome.kind).toBe('invalid')
  expect((await jobs(store)).every((j) => j.hold)).toBe(true)
  await resume(store, owner, release, async () => ({ choice: 1 }))
  expect((await jobs(store)).map((j) => j.step.kind)).toEqual(['end', 'read'])
  expect((await jobs(store))[1]!.hold).toBeUndefined()
})

it('不能把查阅改口再当作取消询问的依据，另一件事用独立原话判断', async () => {
  const rows: object[] = []
  await separate(
    async (_, i) => {
      const { 在办委托, 本人这次说: text, 当前事项 } = JSON.parse(i)
      if (在办委托) {
        const quote = text.split(/[，。]/).find((s: string) => /相机|短片/.test(s))!
        return {
          items: [change(1, '停止准备', quote, quote.slice(0, 2)), same(2, text)],
        }
      }
      expect(当前事项).toBe('读书报告')
      expect(text).not.toMatch(/查|相机|短片/)
      const follow = text.includes('不用问')
        ? { kind: 'cancel' }
        : text.includes('我写完了')
          ? { kind: 'report', status: 'finished' }
          : text.includes('照常问')
            ? { kind: 'ask', timeQuote: '明晚', topic: 'submitted', stop: 'none' }
            : { kind: 'none' }
      return { scope: 'current', date: false, follow }
    },
    (r) => rows.push(r),
  )
  expect(rows).toHaveLength(4)
  for (const row of rows) expect(row).toMatchObject({ match: true })
})

it('不能剪掉否定词或把前后两段拼成新交代，无法分开则保留原话待处理', async () => {
  for (const text of [
    '并不是相机别查了，别误会',
    '论文还没，相机别查了，写完',
    '相机别查了，相机别查了',
  ]) {
    const store = memory(pair())
    const model = vi.fn(async () => ({ items: [stop, same(2, text)] }))
    const r = await receive(store, say(text), monday, model)
    expect(r.outcome.kind).toBe('invalid')
    expect(model).toHaveBeenCalledTimes(1)
    expect(await store.pending()).toEqual([owner])
    expect((await jobs(store))[0]!.step.kind).toBe('read')
  }
})

it('委托和普通对话可以同时生效，不能因同一条消息停查而漏记另一项的本人进度', async () => {
  const store = memory(pair())
  await school(store)
  const turn = say('学术写作 · 期末论文我写完了，相机别查了')
  const r = await receive(store, turn, monday, async (_, i) =>
    JSON.parse(i).提交提醒
      ? wait(turn.text)
      : JSON.parse(i).在办委托
        ? { items: [stop, same(2, turn.text)] }
        : { scope: 'current', date: false, follow: { kind: 'report', status: 'finished' } },
  )
  expect(r.reply).toContain('已停止')
  expect(r.reply).toContain('做完')
  expect((await store.load(owner)).book.facts.progress).toMatchObject([{ status: 'finished' }])
  expect((await jobs(store))[0]!.step.kind).toBe('end')
})

it('停查和新提议放在同一句时，撤回立即生效，新委托仍须单独确认', async () => {
  const b = pair()
  b.preparations!.pop()
  const store = memory(b)
  const turn = say('相机别查了，帮我看看冬令营的要求，查到存着就好')
  const { outcome } = await receive(store, turn, monday, async (_, i) =>
    JSON.parse(i).在办委托
      ? { items: [stop] }
      : { scope: 'current', date: false, follow: { kind: 'propose', notify: false } },
  )
  if (outcome.kind !== 'propose') throw Error('缺少新提议')
  expect(outcome.original).toBe('帮我看看冬令营的要求，查到存着就好')
  expect((await store.load(owner)).book.receipts.at(-1)!.turn.text).toBe(turn.text)
  expect(await jobs(store)).toMatchObject([{ step: { kind: 'end' } }])
  expect(wakeAt((await store.load(owner)).book)).toBeNull()
  const approval = { turn: turn.id, edition: '2027年', notify: false, limit: 3, proposal: outcome }
  expect(await confirmPreparation(store, owner, { ...approval, notify: true }, monday)).toBe(false)
  expect(await confirmPreparation(store, owner, approval, monday)).toBe(true)
  expect(await jobs(store)).toMatchObject([
    { step: { kind: 'end' } },
    { matterId: 'camp', notify: false, mandate: [outcome.original] },
  ])
})

it('普通对话还有问题要问清，改期也不能阻断同一句已核实的停查', async () => {
  const store = memory(pair())
  await school(store)
  const turn = say('相机别查了。那个明天改一下呢？')
  const r = await receive(store, turn, update.checked, async (_, i) => {
    if (JSON.parse(i).提交提醒) return wait(turn.text)
    if (!JSON.parse(i).在办委托)
      return { scope: 'unclear', date: false, follow: { kind: 'unsupported' } }
    await feed(store, update, update.checked)
    return { items: [stop, same(2, turn.text)] }
  })
  expect(r.outcome.kind).toBe('clarify')
  expect((await jobs(store))[0]!.step.kind).toBe('end')
})

it('待发引用在澄清前不发，澄清后只恢复未撤回的一份，不重查', async () => {
  const book = pair()
  book.preparations![1]!.next = release + 10
  const store = memory(book)
  const { messages, until } = replay(store, cameraChoice, releaseInfo)
  await until(release, release + 1)
  expect((await jobs(store))[0]!.step.kind).toBe('share')
  await receive(store, say(ambiguous), release + 1, unclear)
  await until(release + 2, release + 3)
  expect(messages).toEqual([])
  await receive(store, say('冬令营', 'answer'), release + 4, async () => null)
  await until(release + 4, release + 11)
  expect(messages).toEqual([[release + 4, expect.stringContaining(reservation)]])
  expect((await store.load(owner)).book.state.readings).toHaveLength(1)
})

it('没有权限判定时不吞掉原话，整组恢复不能作用到新确认的委托', async () => {
  const store = memory(pair())
  const turn = say('相机别查了，冬令营只留存')
  await receive(store, turn, monday, async () => null)
  const { book, revision } = await store.load(owner)
  book.preparations![1]!.confirmation = 'new'
  book.facts.version++
  await store.save(owner, revision, book)
  await expect(
    resume(store, owner, monday, batch(stop, change(2, '只查不说', '冬令营只留存', '冬令营'))),
  ).rejects.toThrow('仍待判断')
  expect((await jobs(store)).every((j) => j.notify && j.step.kind === 'read')).toBe(true)
  expect(await store.pending()).toEqual([owner])
})

it('仅有查阅的话题不能解除提醒等待。重启后仍须核实完整交代，未办完前不执行部分变更', async () => {
  const text = '相机照旧，冬令营的要求你留着就行，不要专门提醒我。'
  const store = memory(pair())
  await school(store)
  const at = update.checked
  const first = await receive(store, say(text), at, async (_, i) => {
    const input = JSON.parse(i)
    if (input.提交提醒)
      return { alerts: [{ id: 1, decision: '无关', name: '冬令营', quote: text }] }
    if (input.在办委托) return { items: [same(1, text), same(2, text)] }
    return { scope: 'other', date: false, follow: { kind: 'none' } }
  })
  expect(first.outcome.kind).toBe('invalid')
  const restarted = memory(JSON.parse(JSON.stringify((await store.load(owner)).book)))
  await feed(restarted, update, at)
  const send = async () => {
    const { messages, until } = replay(restarted, cameraChoice, releaseInfo)
    await until(at, at)
    return messages
  }
  expect(await send()).toEqual([])
  const review = (quote: string) => async (_: string, i: string) => {
    if (JSON.parse(i).在办委托)
      return { items: [same(1, text), change(2, '只查不说', quote, '冬令营')] }
    return { scope: 'other', date: false, follow: { kind: 'none' } }
  }
  const partial = await resume(restarted, owner, at, review('冬令营的要求你留着就行'))
  expect(partial?.outcome.kind).toBe('invalid')
  expect((await jobs(restarted))[1]!.notify).toBe(true)
  expect(await send()).toEqual([])
  const complete = await resume(restarted, owner, at, review(text))
  expect(complete?.outcome.kind).toBe('none')
  expect((await jobs(restarted))[1]!.notify).toBe(false)
  expect(await send()).toEqual([[at, expect.stringContaining('期末论文')]])
})

it('用固定判断回放无当前事项的对话，校验查阅、暂缓和论文提醒的实际时刻', async () => {
  const results: object[] = []
  await openConversation(
    async (_, i) => {
      const { 在办委托: items, 本人这次说: text } = JSON.parse(i)
      if (JSON.parse(i).提交提醒) return wait(text)
      if (!items) return { scope: 'other', date: false, follow: { kind: 'none' } }
      const action =
        text === '那个不用了。' || text === '不用继续查了。'
          ? ['指向不明', '指向不明']
          : text.startsWith('论文')
            ? ['停止准备', '没有改变']
            : text.startsWith('冬令营')
              ? ['只查不说', '停止准备']
              : text.startsWith('相机和')
                ? ['停止准备', '停止准备']
                : text.startsWith('相机照旧')
                  ? ['没有改变', '只查不说']
                  : ['没有改变', '没有改变']
      return {
        items: items.map(({ id, 事项 }: { id: number; 事项: string }) => {
          const k = 事项 === '冬令营' ? 1 : 0
          return change(id, action[k]!, text, k ? '冬令营' : '相机')
        }),
      }
    },
    (row) => results.push(row),
  )
  expect(results).toHaveLength(8)
  for (const row of results) expect(row).toMatchObject({ match: true })
})
