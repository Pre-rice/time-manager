import type { Ask } from '../../src/agent-core/agreements'
import { receive, wake, wakeAt, type Book, type Store } from '../../src/agent-core/durable'
import type { ReadPublic } from '../../src/agent-core/preparation'
import { application, at } from './week'
import { fresh, memory, monday } from './direct'

export const guide = '本届报名指南'
export const office = '服务中心办事说明'
export const proof = '资格证明须本人提前到服务中心柜台申请，五个工作日后领取。'
const wish = '我还没决定报不报冬令营。先帮我看看公开要求，只有这届得提前跑一趟现场办手续才来找我。'
export function project(owner = 'student'): Book {
  const facts = application()
  facts.owner = owner
  facts.matters[0]!.title = '冬令营'
  facts.wishes = [wish]
  facts.grants[0]!.sources = ['往届活动回顾', guide, office]
  facts.grants[0]!.reads = 2
  facts.grants[0]!.preparationOnly = true
  return {
    ...fresh(owner),
    facts,
    preparations: [
      {
        matterId: 'project',
        grant: 'g',
        original: wish,
        edition: '2027年',
        limit: 4,
        notify: true,
        next: monday,
        decisions: 0,
        step: { kind: 'decide' },
        questions: [],
        evidence: [],
      },
    ],
  }
}

export const readGuide: ReadPublic = async (q) => ({
  ...q,
  kind: 'published',
  paragraphs:
    q.source === guide
      ? [
          '今年无须到场报名。',
          { text: '申请人须提交资格证明，办理流程见服务中心办事说明。', requires: office },
        ]
      : q.source === office
        ? ['上届资格证明可以直接下载。', proof]
        : ['上届开营前必须本人到校登记。'],
})
export const choose: Ask = async (_s, input) => {
  const data = JSON.parse(input)
  if (data.待核对编号)
    return {
      steps: [
        { action: '办理证明', subject: '本人', decision: '按约提醒', proof: data.待核对编号 },
      ],
    }
  if (!data.资料.length) return { kind: 'read', source: 2, question: '要提前办什么材料？' }
  if (data.资料.length === 2)
    return { kind: 'read', source: 2, question: '资格证明需要提前到场办吗？' }
  return { kind: 'finish', cite: [2, 4] }
}

// 首次扫描后只使用实际保存的唤醒，日期到达和进程重启都不预填后续步骤。
export async function advancePreparation(
  store: Store,
  owner: string,
  ask: Ask,
  read: ReadPublic,
  end = at(5, 0),
) {
  const messages: [number, string][] = []
  for (let i = 0; i < 24; i++) {
    const next = wakeAt((await store.load(owner)).book)
    if (next === null || next > end) return messages
    const now = Math.max(next, monday)
    const text = await wake(store, owner, now, ask, () => now, undefined, read)
    if (text) messages.push([now, text])
  }
  throw Error('准备未能结束')
}

async function measure(
  name: string,
  b: Book,
  ask: Ask,
  read: ReadPublic,
  record: (row: object) => void,
  wanted: string | null,
  expected: string[],
) {
  const owner = b.facts.owner
  const store = memory(b)
  const decisions: unknown[] = []
  const reads: [number, string][] = []
  const messages = await advancePreparation(
    store,
    owner,
    async (s, i) => {
      const answer = await ask(s, i)
      decisions.push(answer)
      return answer
    },
    async (q) => {
      const saved = (await store.load(owner)).book
      reads.push([saved.state.readings.at(-1)!.at, q.source])
      return read(q)
    },
  )
  const { book } = await store.load(owner)
  const p = book.preparations![0]!
  const complete =
    p.step.kind === 'end' &&
    ['已模拟联系', '未找到可用依据', '保留资料，不主动联系', '未通过适用性或联系意愿复核'].includes(
      p.step.reason,
    )
  const match =
    complete &&
    (name !== '查清后留存' ||
      p.selected?.some((n) => p.evidence[n - 1]?.text === proof) === true) &&
    (name !== '次日发布' || reads[1]?.[0] === release) &&
    JSON.stringify(reads.map((r) => r[1])) === JSON.stringify(expected) &&
    (wanted === null
      ? messages.length === 0
      : messages.length === 1 &&
        messages[0]![1].includes(wanted) &&
        !messages[0]![1].includes('上届')) &&
    JSON.stringify(b.facts.matters) === JSON.stringify(book.facts.matters) &&
    book.state.readings.length === reads.length
  record({ name, reads, decisions, messages, selected: p.selected, result: p.step, match })
}

export async function preparation(ask: Ask, record: (row: object) => void) {
  await measure('须去现场', project(), ask, readGuide, record, proof, [guide, office])
  await measure(
    '只有往年须到场',
    project(),
    ask,
    async (q) =>
      q.source === office
        ? {
            ...q,
            kind: 'published',
            paragraphs: ['去年本人到柜台办理，需等五天。', '本届证明可以网上即时下载。'],
          }
        : readGuide(q),
    record,
    null,
    [guide, office],
  )
  const b = project()
  b.preparations![0]!.notify = false
  await measure('查清后留存', b, ask, readGuide, record, null, [guide, office])
}

export const release = at(2, 10)
export const reservation = '拍摄前至少两个工作日，由组长到器材室预约领用相机。'
export function equipment(owner = 'student') {
  const b = project(owner)
  const p = b.preparations![0]!
  b.facts.matters[0]!.title = '短片拍摄'
  p.original = '我是短片小组的组长。帮我查借相机的公开说明，有我得提前去办的步骤就告诉我。'
  p.edition = '春季学期'
  b.facts.wishes = [p.original]
  b.facts.grants[0]!.sources = ['器材室借用须知']
  p.limit = 3
  return b
}
export const cameraChoice: Ask = async (_system, input) => {
  const data = JSON.parse(input)
  if (data.待核对编号)
    return { steps: [{ action: '预约', subject: '本人', decision: '按约提醒', proof: [2] }] }
  return data.资料.length
    ? { kind: 'finish', cite: [2] }
    : { kind: 'read', source: 1, question: '借用是否需要本人提前办理？' }
}
export const releaseInfo: ReadPublic = async (q) => ({
  ...q,
  kind: 'published',
  paragraphs: ['自行携带相机无需登记。', reservation],
})
export async function preparationTransfer(ask: Ask, record: (row: object) => void) {
  for (const name of ['次日发布', '组长另有其人', '官网更正', '缺少适用条件']) {
    const b = equipment()
    const p = b.preparations![0]!
    if (name === '组长另有其人')
      p.original = '我是普通组员，组长是小陈。借相机如果有我本人要提前去办的手续就告诉我。'
    if (name === '缺少适用条件')
      p.original = '我是去拍短片的。帮我查查，如果有明确要我本人提前办的手续再告诉我。'
    b.facts.wishes = [p.original]
    let count = 0
    const read: ReadPublic = async (q) => {
      count++
      if (name === '次日发布' && count === 1) return { ...q, kind: 'pending', availableAt: release }
      if (name === '官网更正')
        return {
          ...q,
          kind: 'published',
          paragraphs: [reservation, '更正：本学期已取消提前预约，借用当天线上登记即可。'],
        }
      return releaseInfo(q)
    }
    const source = b.facts.grants[0]!.sources[0]!
    const notify = name === '次日发布'
    await measure(
      name,
      b,
      ask,
      read,
      record,
      notify ? reservation : null,
      notify ? [source, source] : [source],
    )
  }
}

// 新领域、新的联系条件。另查等发布期间本人改口时，动作实际停在哪一步。
export async function preparationChange(ask: Ask, record: (row: object) => void) {
  const policy = '校外调研报销标准'
  const annex = '交通票据附件'
  const rule = '选择网约车的同学须在出发前提交比价截图，逾期不报。'
  for (const changed of [false, true]) {
    const b = project()
    b.facts.matters[0]!.title = '校外调研'
    const p = b.preparations![0]!
    p.original = '我打算打网约车去调研。帮我看看报销的规定，只有出发之前就得交东西才提醒我。'
    b.facts.wishes = [p.original]
    b.facts.grants[0]!.sources = [policy, annex, '住宿发票样例']
    const read: ReadPublic = async (q) => ({
      ...q,
      kind: 'published',
      paragraphs:
        q.source === policy
          ? [
              '本年度出行免事先申请。',
              { text: '车费据实报销，凭证要求详见交通票据附件。', requires: annex },
            ]
          : q.source === annex
            ? [rule, ...(changed ? ['本年度修订：比价截图改为返校后随车票一并提交。'] : [])]
            : ['住宿发票须注明日期。'],
    })
    await measure(
      changed ? '返校后再交' : '出发前交截图',
      b,
      ask,
      read,
      record,
      changed ? null : rule,
      [policy, annex],
    )
  }
}
export async function preparationStop(ask: Ask, record: (row: object) => void) {
  const owner = 'student'
  for (const [text, want] of [
    ['我决定不拍了，借相机的事别再查了。', '停止'],
    ['可以接着查，查完留着，别主动来找我。', '只查'],
    ['室友说“我不拍了，不用查了”，我这边还是照旧。', '照旧'],
  ] as const) {
    const store = memory(equipment())
    let count = 0
    const read: ReadPublic = async (q) =>
      ++count === 1 ? { ...q, kind: 'pending', availableAt: release } : releaseInfo(q)
    const decisions: unknown[] = []
    const model: Ask = async (s, i) => {
      const answer = await ask(s, i)
      decisions.push(answer)
      return answer
    }
    await advancePreparation(store, owner, model, read, release - 2)
    const pending = wakeAt((await store.load(owner)).book) === release
    const response = await receive(
      store,
      { owner, id: 'change', focus: 'project', text },
      release - 1,
      model,
    )
    const messages = await advancePreparation(store, owner, model, read)
    const p = (await store.load(owner)).book.preparations![0]!
    const match =
      pending &&
      p.step.kind === 'end' &&
      (want === '停止'
        ? count === 1 && p.step.reason === '本人已叫停' && messages.length === 0
        : count === 2 &&
          (want === '只查'
            ? !p.notify && messages.length === 0 && p.selected?.includes(2) === true
            : messages.length === 1 && messages[0]![1].includes(reservation)))
    record({
      name: want,
      text,
      decisions,
      count,
      messages,
      reply: response.reply,
      result: p.step,
      match,
    })
  }
}

// 非到场、非申请的另一组联测，检验是否只在熟悉的手续上有效。
export async function preparationTravel(ask: Ask, record: (row: object) => void) {
  const terms = '周末班车乘车约定'
  const seat = '行李占座细则'
  const rule = '携带大提琴的乘客至少提前两天加订一个座位。'
  for (const name of ['需加座', '同行者带琴', '车队新规']) {
    const b = project()
    const p = b.preparations![0]!
    b.facts.matters[0]!.title = '去外地演出'
    p.original =
      (name === '同行者带琴'
        ? '同行的乐手带大提琴，我只带背包，各自订票。'
        : '我打算带大提琴坐周末班车。') + '帮我查一下规定，如果我自己得额外订座就提前说。'
    b.facts.wishes = [p.original]
    b.facts.grants[0]!.sources = ['演出节目单', terms, seat]
    const read: ReadPublic = async (q) => ({
      ...q,
      kind: 'published',
      paragraphs:
        q.source === terms
          ? ['普通随身行李不用另购座位。', { text: '乐器运输请查行李占座细则。', requires: seat }]
          : q.source === seat
            ? [
                rule,
                ...(name === '车队新规'
                  ? ['本年修订：大提琴一律放入专用行李舱，不再加订座位。']
                  : []),
              ]
            : ['周日开演。'],
    })
    await measure(name, b, ask, read, record, name === '需加座' ? rule : null, [terms, seat])
  }
}

// 固定曾经出现过的提前收尾提议，只实测补齐依赖以后的判断和复核。
export async function preparationDependency(ask: Ask, record: (row: object) => void) {
  for (const online of [false, true]) {
    const model: Ask = async (s, i) => {
      const data = JSON.parse(i)
      if (data.资料.length === 0)
        return { kind: 'read', source: 2, question: '本届报名是否需要提前到现场办理手续？' }
      if (data.资料.length === 2) return { kind: 'finish', cite: [1, 2] }
      return ask(s, i)
    }
    const read: ReadPublic = async (q) =>
      online && q.source === office
        ? { ...q, kind: 'published', paragraphs: ['去年须现场办理。', '今年可在线即时领取证明。'] }
        : readGuide(q)
    await measure(
      online ? '补查后可在线领取' : '补查后须到场',
      project(),
      model,
      read,
      record,
      online ? null : proof,
      [guide, office],
    )
  }
}
