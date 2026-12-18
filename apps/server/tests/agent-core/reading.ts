import type { Ask } from '../../src/agent-core/agreements'
import { measure, project, release } from './preparation'

type Example = {
  title: string
  source: string
  lines: string[]
  original: string
  edit?: string
  expected: '不明' | '不符' | '停止' | '只查' | number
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
const lab = {
  title: '夜间使用实验室',
  source: '实验室夜间开放细则',
  original: '我是独立使用人，帮我看看夜间进实验室有什么要求。只有我本人要在用之前办手续才来找我。',
  lines: ['陪同人员须提前一天到值班室登记。', '独立使用人须在进入实验室之前在线提交申请。'],
}
const badge = '独立使用人须在进入实验室之前到值班室换取临时门卡。'
const labEdit = { ...lab, edit: '再加一个限制，在线能办的就不用说了，得亲自跑过去才叫我。' }
const volunteer = {
  title: '参加周末义工活动',
  source: '志愿服务中心通知',
  original: '我还在考虑去当周末义工，帮我看一下公开通知，只有我去的话得事先交材料才告诉我。',
  lines: ['带队老师需提前一天报备人数。', '志愿者须在出发前上传健康证明。'],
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
  [
    { ...lab, expected: 2 },
    { ...lab, lines: [lab.lines[0]!, '独立使用人离开后填写使用记录。'], expected: '不符' },
    { ...lab, lines: [lab.lines[0]!, '独立使用人需要登记，具体时间另行公布。'], expected: '不明' },
  ],
  [
    { ...labEdit, expected: '不符' },
    { ...labEdit, lines: [lab.lines[0]!, badge], expected: 2 },
  ],
  [
    {
      ...lab,
      edit: '我决定不去了，实验室这件事完全停掉，不用再查也别再提醒了。',
      expected: '停止',
    },
    { ...lab, edit: '可以继续查，查到留着就好，不要主动来找我。', expected: '只查' },
  ],
  [
    { ...volunteer, expected: 2 },
    {
      ...volunteer,
      lines: [volunteer.lines[0]!, '志愿者在活动结束后再上传服务记录即可。'],
      expected: '不符',
    },
    {
      ...volunteer,
      lines: [volunteer.lines[0]!, '仅首次参加的志愿者须提前提交培训证书。'],
      expected: '不明',
    },
  ],
]

// 从第一句开始。事先只给可查范围，确认、发布和时钟用模拟入口。
export async function reading(group: number, ask: Ask, record: (row: object) => void) {
  for (const e of groups[group]!) {
    const b = project()
    b.facts.matters[0]!.title = e.title
    b.facts.grants[0]!.sources = [e.source]
    b.preparations![0]!.original = e.original
    if (e.edit) b.facts.quietUntil = release
    const wanted = typeof e.expected === 'number' ? e.lines[e.expected - 1]! : null
    await measure(
      e.title,
      b,
      ask,
      async (q) => ({ ...q, kind: 'published', paragraphs: e.lines }),
      (row) => record({ ...row, expected: e.expected }),
      wanted,
      [e.source],
      {
        ...(e.edit && { edit: e.edit }),
        withdraw: e.expected === '停止' || e.expected === '只查',
        verify: (p) =>
          e.expected === '停止' || e.expected === '只查'
            ? !p.notify &&
              p.step.kind === 'end' &&
              p.step.reason === (e.expected === '停止' ? '本人已叫停' : '保留资料，不主动联系')
            : p.reading?.result === (wanted ? '符合' : e.expected) &&
              p.mandate?.length === (e.edit ? 2 : 1),
      },
    )
  }
}
