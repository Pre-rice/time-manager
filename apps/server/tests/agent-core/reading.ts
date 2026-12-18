import type { Ask } from '../../src/agent-core/agreements'
import { receive } from '../../src/agent-core/durable'
import { confirmPreparation } from '../../src/agent-core/preparation'
import { readTogether } from '../../src/agent-core/reading'
import { memory, monday } from './direct'
import { advancePreparation, project } from './preparation'

type Example = {
  title: string
  source: string
  lines: string[]
  original: string
  edit?: string
  expected: '不明' | '不符' | number
}
const paper = '作者须在截稿前寄出纸质稿。'
const submission = {
  title: '校刊投稿',
  source: '校刊征稿启事',
  original: '帮我查一下投稿要求。只有我得在截稿前寄出纸质稿才找我。',
}
const year = {
  title: '书院研习活动',
  source: '书院研习活动通知',
  lines: ['仅本科一年级同学须提前到书院领取纸质听课证。', '其他年级凭校园卡入场。'],
}
const listen = '帮忙查一下活动通知。如果我得提前去领证，才告诉我。'
const display = {
  title: '艺术节布展',
  source: '艺术节布展须知',
  lines: [
    '参展人须在开展前三天在线上传展签。',
    '参展人须于开展当天到展厅签到。',
    '领队须在开展前一天到展厅领取门卡。',
  ],
}
const member = '我是普通参展人，领队另有其人。帮忙看看布展须知。'
const trip = '只有我得在开展之前去一趟展厅才叫我。'
const tour = {
  title: '参观天文台',
  source: '天文台开放夜须知',
  original: '我是访客，查下开放夜须知，只有我自己必须付钱才说。',
  lines: ['讲解员须缴纳培训费。', '访客可自费租用望远镜。'],
}
const added = {
  ...submission,
  original: '帮我查一下投稿要求。只有我得在截稿前交东西才找我。',
  edit: '再加个条件，还得是要求寄纸质稿才叫我。',
}
const groups: Example[][] = [
  [
    { ...submission, lines: [paper], expected: 1 },
    { ...submission, lines: ['作者须在入选后寄出纸质稿。截稿后才评选。'], expected: '不符' },
    { ...submission, lines: ['作者须寄出纸质稿，寄送时间另行通知。'], expected: '不明' },
  ],
  [
    { ...year, original: '我读大一。' + listen, expected: 1 },
    { ...year, original: '我已经大三了，一起去的室友是本科一年级。' + listen, expected: '不符' },
    { ...year, original: '我也打算去听。' + listen, expected: '不明' },
  ],
  [
    { ...display, original: member + trip, expected: '不符' },
    { ...display, original: member + '我只想知道开展前是不是得在线交什么。', expected: 1 },
    { ...display, original: '我是参展人，也是领队。帮忙看看布展须知。' + trip, expected: 3 },
  ],
  [
    { ...tour, expected: '不符' },
    { ...tour, lines: [...tour.lines, '访客均须支付接驳费。'], expected: 3 },
    {
      ...tour,
      lines: [...tour.lines, '访客均须支付接驳费。', '修订：接驳费用由主办方承担，访客无需支付。'],
      expected: '不符',
    },
  ],
  [
    { ...added, lines: [paper], expected: 1 },
    { ...added, lines: ['作者须在截稿前上传电子稿。'], expected: '不符' },
  ],
]

// 资料事先齐全，排除选源和等待发布的影响。旧方案从原话生成条件，不能手填正确答案。
async function separate(e: Example, ask: Ask) {
  const b = project()
  const { owner } = b.facts
  delete b.preparations
  b.facts.wishes = []
  b.facts.matters[0]!.title = e.title
  b.facts.grants[0]!.sources = [e.source]
  const store = memory(b)
  const turn = { id: 'first', owner, focus: 'project', text: e.original }
  const { outcome } = await receive(store, turn, monday, ask)
  if (
    outcome.kind !== 'propose' ||
    !(await confirmPreparation(
      store,
      owner,
      { turn: turn.id, edition: '2027年', limit: 3, notify: true, proposal: outcome },
      monday,
    ))
  )
    return
  if (e.edit) {
    const r = await receive(store, { ...turn, id: 'edit', text: e.edit }, monday, ask)
    if (r.outcome.kind !== 'narrow') return
  }
  const { book, revision } = await store.load(owner)
  const p = book.preparations![0]!
  p.evidence = e.lines.map((text) => ({ source: e.source, text }))
  book.state.readings.push({
    grant: p.grant,
    matterId: p.matterId,
    source: e.source,
    at: monday,
    material: null,
    purpose: 'preparation',
  })
  await store.save(owner, revision, book)
  const messages = await advancePreparation(store, owner, ask, async () => {
    throw Error('不应查新')
  })
  const job = (await store.load(owner)).book.preparations![0]!
  const reason = job.step.kind === 'end' ? job.step.reason : undefined
  const result =
    reason === '已模拟联系'
      ? '符合'
      : reason === '缺少适用依据'
        ? '不明'
        : reason === '没有同时符合的步骤' || reason === '未提取到现行必做步骤'
          ? '不符'
          : undefined
  const cite = messages.flatMap(([, text]) =>
    e.lines.flatMap((line, i) => (text.includes(line) ? [i + 1] : [])),
  )
  return { reason, result, cite }
}

export async function reading(group: number, ask: Ask, record: (row: object) => void) {
  for (const e of groups[group]!) {
    for (const mode of ['直读', '分步']) {
      const decisions: unknown[] = []
      const model: Ask = async (s, i) => {
        const output = await ask(s, i)
        decisions.push(output)
        return output
      }
      const verdict =
        mode === '直读'
          ? await readTogether(
              model,
              e.title,
              '2027年',
              e.edit ? [e.original, e.edit] : [e.original],
              e.lines.map((text) => ({ source: e.source, text })),
            )
          : await separate(e, model)
      const match =
        typeof e.expected === 'number'
          ? verdict?.result === '符合' &&
            verdict.cite.length === 1 &&
            verdict.cite[0] === e.expected
          : verdict?.result === e.expected
      record({ mode, expected: e.expected, decisions, verdict, match })
    }
  }
}
