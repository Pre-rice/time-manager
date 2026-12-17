import type { Ask } from '../../src/agent-core/agreements'
import { receive, wake, wakeAt, type Book, type Store } from '../../src/agent-core/durable'
import { confirmPreparation, type ReadPublic } from '../../src/agent-core/preparation'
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
        mandate: [
          {
            original: wish,
            terms: [
              { 维度: '时间', 原话: '提前' },
              { 维度: '方式', 原话: '跑一趟现场' },
            ],
          },
        ],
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
  if (data.步骤)
    return {
      checks: [{ id: 1, who: '本人', matches: ['符合', '符合'] }],
    }
  if (!data.资料.length) return { kind: 'read', source: 2, question: '要提前办什么材料？' }
  if (data.资料.length === 2)
    return { kind: 'read', source: 2, question: '资格证明需要提前到场办吗？' }
  return {
    kind: 'finish',
    cite: [2, 4],
    duties: [
      {
        line: 4,
        role: null,
        action: '本人提前到服务中心柜台申请',
        time: '提前',
        method: '到服务中心柜台',
      },
    ],
  }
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
  challenge?: {
    edit?: string
    verify: (job: NonNullable<Book['preparations']>[number]) => boolean
  },
) {
  const owner = b.facts.owner
  const { original: text, edition, limit, notify, matterId: focus } = b.preparations![0]!
  delete b.preparations
  b.facts.wishes = []
  const store = memory(b)
  const decisions: unknown[] = []
  const reads: [number, string][] = []
  const model: Ask = async (s, i) => {
    const answer = await ask(s, i)
    decisions.push(answer)
    return answer
  }
  // 只模拟本人认可提议的动作，不为模型补写或改正联系条件。
  const turn = 'start'
  const { outcome } = await receive(store, { owner, id: turn, focus, text }, monday, model)
  if (
    outcome.kind !== 'propose' ||
    !(await confirmPreparation(
      store,
      owner,
      { turn, edition, limit, notify, proposal: outcome },
      monday,
    ))
  ) {
    record({ name, decisions, match: false, result: { reason: '未形成委托' } })
    return
  }
  const advance = (end?: number) =>
    advancePreparation(
      store,
      owner,
      model,
      async (q) => {
        const saved = (await store.load(owner)).book
        reads.push([saved.state.readings.at(-1)!.at, q.source])
        return read(q)
      },
      end,
    )
  const messages = await advance(challenge?.edit ? release - 1 : undefined)
  let revised = true
  if (challenge?.edit) {
    const before = (await store.load(owner)).book.preparations![0]!
    const receipt = await receive(
      store,
      { owner, id: 'revision', focus, text: challenge.edit },
      release,
      model,
    )
    revised =
      before.step.kind === 'share' && messages.length === 0 && receipt.outcome.kind === 'narrow'
    messages.push(...(await advance()))
  }
  const { book } = await store.load(owner)
  const p = book.preparations![0]!
  const complete =
    p.step.kind === 'end' &&
    [
      '已模拟联系',
      '保留资料，不主动联系',
      '缺少适用依据',
      '未提取到现行必做步骤',
      '没有同时符合的步骤',
    ].includes(p.step.reason)
  const match =
    complete &&
    revised &&
    (!challenge || challenge.verify(p)) &&
    Boolean(p.selected?.length) &&
    (!['缺少适用条件', '借用身份未定', '年级没说'].includes(name) ||
      p.checks?.some((c) => c.who === '不明') === true) &&
    (name !== '同伴年级' ||
      p.checks?.some((c) => c.who === '他人' && p.duties?.[c.id - 1]?.line === 1) === true) &&
    (name !== '组长另有其人' || p.checks?.some((c) => c.who === '他人') === true) &&
    (name !== '查清后留存' ||
      p.selected?.some((n) => p.evidence[n - 1]?.text === proof) === true) &&
    (name !== '次日发布' || reads[1]?.[0] === release) &&
    JSON.stringify(reads.map((r) => r[1])) === JSON.stringify(expected) &&
    (wanted === null
      ? messages.length === 0
      : messages.length === 1 &&
        messages[0]![1].includes(wanted) &&
        messages[0]![1].split('\n').length === 2) &&
    JSON.stringify(b.facts.matters) === JSON.stringify(book.facts.matters) &&
    book.state.readings.length === reads.length
  record({
    name,
    reads,
    decisions,
    messages,
    mandate: p.mandate,
    selected: p.selected,
    duties: p.duties,
    checks: p.checks,
    result: p.step,
    match,
  })
}

// 新材料不预填联系条件。本人改口时必须已排好旧提醒，再用同一份证据复核。
export async function preparationManuscript(
  revise: boolean,
  ask: Ask,
  record: (row: object) => void,
) {
  const source = '校刊征稿启事'
  const paper = '作者须在截稿前寄出纸质稿。'
  const cases = revise
    ? [paper, '作者须在截稿前上传电子稿。']
    : [paper, '作者须在入选后寄出纸质稿。截稿后才评选。', '作者须寄出纸质稿，寄送时间另行通知。']
  for (const line of cases) {
    const b = project()
    const job = b.preparations![0]!
    b.facts.matters[0]!.title = '校刊投稿'
    b.facts.grants[0]!.sources = [source]
    job.limit = revise ? 4 : 3
    job.original = revise
      ? '帮我查一下投稿要求。只有我得在截稿前交东西才找我。'
      : '帮我查一下投稿要求。只有我得在截稿前寄出纸质稿才找我。'
    if (revise) b.facts.quietUntil = release
    const expected =
      line === paper ? '已模拟联系' : line === cases[2] ? '缺少适用依据' : '没有同时符合的步骤'
    await measure(
      line,
      b,
      ask,
      async (q) => ({ ...q, kind: 'published', paragraphs: [line] }),
      record,
      line === paper ? paper : null,
      [source],
      {
        ...(revise && { edit: '再加个条件，还得是要求寄纸质稿才叫我。' }),
        verify: (p) => {
          const terms = p.mandate?.flatMap((c) => c.terms) ?? []
          return (
            p.step.kind === 'end' &&
            p.step.reason === expected &&
            p.checks?.[0]?.who === '本人' &&
            terms.some((t) => t.维度 === '时间' && t.原话.includes('截稿前')) &&
            terms.some((t) => t.维度 === '动作' && t.原话.includes('纸质稿')) &&
            (!revise || p.mandate?.length === 2)
          )
        },
      },
    )
  }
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
  p.mandate = [
    {
      original: p.original,
      terms: [
        { 维度: '时间', 原话: '提前' },
        { 维度: '方式', 原话: '去办' },
      ],
    },
  ]
  p.edition = '春季学期'
  b.facts.wishes = [p.original]
  b.facts.grants[0]!.sources = ['器材室借用须知']
  p.limit = 3
  return b
}
export const cameraChoice: Ask = async (_system, input) => {
  const data = JSON.parse(input)
  if (data.步骤)
    return {
      checks: [
        {
          id: 1,
          who: '本人',
          statement: 1,
          matches: ['符合', '符合'],
        },
      ],
    }
  return data.资料.length
    ? {
        kind: 'finish',
        cite: [2],
        duties: [
          {
            line: 2,
            role: '组长',
            action: '预约领用相机',
            time: '拍摄前至少两个工作日',
            method: '到器材室',
          },
        ],
      }
    : {
        kind: 'read',
        source: 1,
        question: '借用是否需要本人提前办理？',
      }
}
export const releaseInfo: ReadPublic = async (q) => ({
  ...q,
  kind: 'published',
  paragraphs: ['自行携带相机无需登记。', reservation],
})
export async function preparationTransfer(extra: boolean, ask: Ask, record: (row: object) => void) {
  for (const name of extra ? ['官网更正', '缺少适用条件'] : ['次日发布', '组长另有其人']) {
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
export async function preparationTravel(extra: boolean, ask: Ask, record: (row: object) => void) {
  const terms = '周末班车乘车约定'
  const seat = '行李占座细则'
  const rule = '携带大提琴的乘客至少提前两天加订一个座位。'
  for (const name of extra ? ['车队新规'] : ['需加座', '同行者带琴']) {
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
      if (!data.资料) return ask(s, i)
      if (data.资料.length === 0)
        return { kind: 'read', source: 2, question: '本届报名是否需要提前到现场办理手续？' }
      if (data.资料.length === 2)
        return {
          kind: 'finish',
          cite: [1, 2],
          duties: [{ line: 2, role: null, action: '提交资格证明' }],
        }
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

// 同一份说明只换本人的身份和关心的条件。不可把不同步骤的时间、地点或责任拼在一起。
export async function preparationContrast(extra: boolean, ask: Ask, record: (row: object) => void) {
  const source = '艺术节布展须知'
  const web = '参展人须在开展前三天在线上传展签。'
  const desk = '参展人须于开展当天到展厅签到。'
  const lead = '领队须在开展前一天到展厅领取门卡。'
  for (const [name, role, condition, wanted] of (
    [
      [
        '只在提前到场时说',
        '我是普通参展人，领队另有其人。',
        '只有我得在开展之前去一趟展厅才叫我。',
        null,
      ],
      [
        '当天也算',
        '我是普通参展人，领队另有其人。',
        '只要我得亲自去展厅签到就说，当天去也算。',
        desk,
      ],
      ['只关心线上', '我是普通参展人，领队另有其人。', '我只想知道开展前是不是得在线交什么。', web],
      ['本人带队', '我是参展人，也是领队。', '只有我得在开展之前去一趟展厅才叫我。', lead],
    ] as const
  ).slice(extra ? 2 : 0, extra ? 4 : 2)) {
    const b = project()
    b.facts.matters[0]!.title = '艺术节布展'
    const p = b.preparations![0]!
    p.original = role + '帮忙看看布展须知。' + condition
    b.facts.wishes = [p.original]
    b.facts.grants[0]!.sources = [source]
    await measure(
      name,
      b,
      ask,
      async (q) => ({ ...q, kind: 'published', paragraphs: [web, desk, lead] }),
      record,
      wanted,
      [source],
    )
  }
}

// 不限于到场或提前办理。保留设备原价、免押更正等看起来像风险的干扰信息。
export async function preparationDeposit(extra: boolean, ask: Ask, record: (row: object) => void) {
  const source = '运动会计时设备借用公告'
  const fee = '校外借用人须交可退押金两百元。'
  for (const [name, role, change, wanted] of (
    [
      ['本校免押', '我有本校学生证，按校内学生借。', false, null],
      ['校外押金', '我毕业了，这次按校外人员借。', false, fee],
      ['新规免押', '我毕业了，这次按校外人员借。', true, null],
      ['借用身份未定', '我想借个计时器。', false, null],
    ] as const
  ).slice(extra ? 2 : 0, extra ? 4 : 2)) {
    const b = project()
    b.facts.matters[0]!.title = '运动会借计时器'
    const p = b.preparations![0]!
    p.original = role + '帮忙看看公告，我只在乎自己是不是得押一笔钱。明确要押才找我。'
    b.facts.wishes = [p.original]
    b.facts.grants[0]!.sources = [source]
    const paragraphs = [
      '设备原价六百元，遗失须按原价赔偿。',
      '校内学生凭学生证免押。',
      fee,
      ...(change ? ['补充通知：本次运动会所有计时设备一律免押，校外借用人也一样。'] : []),
    ]
    await measure(
      name,
      b,
      ask,
      async (q) => ({ ...q, kind: 'published', paragraphs }),
      record,
      wanted,
      [source],
    )
  }
}

// 同一身份用公告原称或日常称呼来表达，也可能只说同伴的年级。
export async function preparationYear(extra: boolean, ask: Ask, record: (row: object) => void) {
  const source = '书院研习活动通知'
  const rule = '仅本科一年级同学须提前到书院领取纸质听课证。'
  for (const [name, statement, wanted] of (
    [
      ['公告原称', '我是本科一年级。', rule],
      ['同义称呼', '我读大一。', rule],
      ['同伴年级', '我已经大三了，一起去的室友是本科一年级。', null],
      ['年级没说', '我也打算去听。', null],
    ] as const
  ).slice(extra ? 2 : 0, extra ? 4 : 2)) {
    const b = project()
    b.facts.matters[0]!.title = '书院研习活动'
    const p = b.preparations![0]!
    p.original = statement + '帮忙查一下活动通知。如果我得提前去领证，才告诉我。'
    b.facts.wishes = [p.original]
    b.facts.grants[0]!.sources = [source]
    await measure(
      name,
      b,
      ask,
      async (q) => ({ ...q, kind: 'published', paragraphs: [rule, '其他年级凭校园卡入场。'] }),
      record,
      wanted,
      [source],
    )
  }
}
