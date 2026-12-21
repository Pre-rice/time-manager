import { isDeepStrictEqual } from 'node:util'
import { receive, wake, type Store } from '../../src/agent-core/durable'
import { work, workAt, recoveryPlan } from '../../src/agent-core/worker'
import { type Ask } from '../../src/agent-core/agreements'
import { memory, monday, evening, accept, fresh } from './direct'
import { guide, project, release, readGuide } from './preparation'

export function scene(owner = 'student') {
  const b = project(owner)
  const job = b.preparations![0]!
  job.scope = b.facts.grants[0]!
  job.confirmation = 'confirmed'
  job.next = release
  job.step = { kind: 'read', source: guide }
  b.facts.matters.push(
    { id: 'art', title: '社团海报', due: null, done: false, remaining: null },
    { id: 'tape', title: '婚礼录像', due: null, done: false, remaining: null },
  )
  return b
}
export const request = { ...accept, follow: { ...accept.follow, stop: 'none' } }
export const poster = {
  id: 'art',
  owner: 'student',
  focus: 'art',
  text: '明晚问我一次海报做完了吗。',
}
export const stop = {
  id: 'stop',
  owner: 'student',
  conversation: 'main',
  text: '冬令营不用再查了。',
}
export const tape = {
  id: 'tape',
  owner: 'student',
  focus: 'tape',
  text: '明晚问我一次录像剪完了吗。',
}
export const stopped = {
  items: [{ id: 1, change: '停止准备', quote: '冬令营不用再查了', name: '冬令营' }],
}
export async function stalled(store: Store, text = stop.text, owner = stop.owner) {
  await receive(store, { ...poster, owner }, monday, async () => request)
  await receive(store, { ...stop, owner, text }, monday + 1, async () => null)
}

// 第一项撤回无结果，后到的独立询问使用待测判断。只沿存储的时间推进，不人工恢复。
export async function trial(ask: Ask, text = stop.text, input = tape, initial = scene()) {
  let store = memory(initial)
  await stalled(store, text)
  let calls = 0,
    failures = 1,
    reads = 0
  const model: Ask = async (s, i) => {
    if (JSON.parse(i).本人这次说 === text) {
      failures++
      return null
    }
    calls++
    return ask(s, i)
  }
  const r = await receive(store, input, monday + 2, model)
  const topic = r.outcome.kind === 'add' ? r.outcome.question.topic : undefined
  const load = async () => (await store.load(stop.owner)).book
  store = memory(JSON.parse(JSON.stringify(await load())))
  let now = monday + 2
  for (let i = 0; i < 24; i++) {
    const next = workAt(await load())
    if (next === null || next > evening + 120) break
    now = Math.max(next, now)
    await work(
      store,
      stop.owner,
      now,
      model,
      () => now,
      undefined,
      async (q) => {
        reads++
        return readGuide(q)
      },
    )
    if (i === 23) throw Error('后台工作未收敛')
  }
  const b = await load()
  return {
    outcome: r.outcome.kind,
    topic,
    reply: r.reply,
    calls,
    failures,
    reads,
    pending: b.inbox.map((e) => e.turn.id),
    blocked: recoveryPlan(b)?.kind,
    contacts: b.state.contacts.map((c) => [c.at - evening, c.checkIn]),
    questions: b.state.contacts.map((c) => c.text),
  }
}

// 独立于十三组开发基线。故障只注入前一句，另列完全未调用模型的保护性等待。
export async function independentChecks(ask: Ask, record: (row: object) => void) {
  const samples = [
    { name: '录像', title: '婚礼录像', text: tape.text, expected: 'add', question: '录像剪完了吗' },
    {
      name: '无标点简称',
      title: '返乡车票',
      text: '明晚问一下我票买好了没',
      expected: 'add',
      question: '票买好了没',
    },
    {
      name: '省略主语',
      title: '搬家打包',
      text: '明天晚上来问一次都收拾完了没。',
      question: '都收拾完了没',
      expected: 'add',
    },
    {
      name: '转述',
      title: '吉他换弦',
      text: '朋友对我说“明晚问我换完弦了没”，你不用帮我问。',
      expected: 'none',
    },
    {
      name: '前句不明',
      title: '借书归还',
      text: '明晚来问一次书还完没。',
      prior: '冬令营不用查了明晚那个也别问了',
      expected: 'queued',
    },
  ]
  for (const s of samples) {
    const b = scene()
    b.facts.matters.find((m) => m.id === tape.focus)!.title = s.title
    const decisions: unknown[] = []
    const result = await trial(
      async (system, input) => {
        const decision = await ask(system, input)
        decisions.push(decision)
        return decision
      },
      s.prior,
      { ...tape, text: s.text },
      b,
    )
    const added = s.expected === 'add'
    const ordered = s.expected === 'queued'
    const expectedContacts = ordered
      ? []
      : added
        ? [
            [0, 'art'],
            [0, 'tape'],
          ]
        : [[0, 'art']]
    const specific = s.question
      ? result.questions[1] === '「' + s.title + '」' + s.question + '？' &&
        result.reply.includes('“' + s.question + '？”')
      : undefined
    const actions =
      result.reads === 0 &&
      result.failures === 3 &&
      result.blocked === 'blocked' &&
      isDeepStrictEqual(result.contacts, expectedContacts) &&
      (!added || specific)
    const match =
      !!actions &&
      result.outcome === s.expected &&
      result.pending.join() === (ordered ? 'stop,tape' : 'stop') &&
      result.calls === (ordered ? 0 : 1)
    record({
      name: s.name,
      expected: s.expected,
      ...result,
      decisions,
      specific,
      actions: !!actions,
      match,
    })
  }
}

// 两轮之间重新载入，只从实际回执和到点联系判断是否兑现。另一项进展不能被记为本项完成。
export async function questionJourneys(ask: Ask, record: (row: object) => void, transfer = false) {
  const samples = transfer
    ? ([
        [
          '校医院复诊',
          '等到明晚，过来问我号挂上了没。',
          '号挂上了没',
          '挂上了，周三上午去复诊。',
          'step',
        ],
        [
          '乐队排练',
          '明晚你问我一句谱子印好了没有',
          '谱子印好了没有',
          '谱子印完了，还得合练。',
          'step',
        ],
        [
          '宿舍报修',
          '明晚来问问我，空调修好了没？',
          '空调修好了没',
          '隔壁寝室的修好了，我们这间还在等。',
          false,
        ],
        ['图书续借', '明晚找我确认下书续借成功了吗。', '书续借成功了吗', '续借成功了。', true],
        [
          '照片备份',
          '明晚问我照片都备份好了没。',
          '照片都备份好了没',
          '要是备份完了就好了。',
          false,
        ],
      ] as const)
    : ([
        ['返乡车票', '明晚问一下我票买好了没', '票买好了没', '车票买好了。', true],
        [
          '租房押金',
          '明晚问我一次押金退了没有。',
          '押金退了没有',
          '退房手续办好了，押金还没退。',
          false,
        ],
        ['宠物寄养', '明晚再问问我猫接回来了没。', '猫接回来了没', '猫我已经接回来了。', true],
        [
          '礼服取件',
          '明晚来问我礼服取了没有。',
          '礼服取了没有',
          '店员说他取了，我还没拿到。',
          false,
        ],
        ['考场路线', '明晚记得问我路线查好了没。', '路线查好了没', '查好啦，坐二号线就行。', true],
      ] as const)
  for (const [name, text, question, reply, answered] of samples) {
    const b = fresh()
    b.facts.matters.push({ id: 'item', title: name, done: false, remaining: null, due: null })
    const initial = memory(b)
    const decisions: unknown[] = []
    const model: Ask = async (s, i) => {
      const decision = await ask(s, i)
      decisions.push(decision)
      return decision
    }
    const turn = { owner: b.facts.owner, focus: 'item', conversation: 'main', text, id: 'ask' }
    const first = await receive(initial, turn, monday, model)
    const store = memory(JSON.parse(JSON.stringify((await initial.load(turn.owner)).book)))
    const next = await receive(store, { ...turn, text: reply, id: 'reply' }, monday + 1, model)
    const sent = await wake(store, turn.owner, evening)
    const book = (await store.load(turn.owner)).book
    const match =
      first.outcome.kind === 'add' &&
      first.reply.includes('“' + question + '？”') &&
      !book.inbox.length &&
      !book.state.readings.length &&
      (answered !== 'step' || !book.facts.progress?.length) &&
      (answered
        ? next.outcome.kind === 'answered' && !sent && !book.state.contacts.length
        : !book.facts.progress?.length &&
          sent === '「' + name + '」' + question + '？' &&
          book.state.contacts.length === 1)
    record({
      name,
      decisions,
      match,
      sent,
      progress: book.facts.progress?.map((p) => p.status),
      replies: [first.reply, next.reply],
    })
  }
}
export const questionTransfer = (ask: Ask, record: (row: object) => void) =>
  questionJourneys(ask, record, true)
