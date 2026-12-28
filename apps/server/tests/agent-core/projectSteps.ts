import type { Ask } from '../../src/agent-core/agreements'
import { receiveByResponsibility } from '../../src/agent-core/durable'
import {
  type preparationSteps,
  reviewPreparedMaterials,
  reviewProjectReply,
} from '../../src/agent-core/projectDiscussion'
import { suggestProjectStep } from '../../src/agent-core/projectSuggestion'
import { memory, monday, fresh, evening } from './direct'
import { advance, project, tomorrow } from './conditions'
import { guide, office, readGuide } from './preparation'
import { goal, researched, tonight } from './projectReturn'
import { at } from './week'

// 只让受测模型商量下一步。模拟转达故意保留一次上游错误，检验它会不会沿用过期要求。
const cases = [
  {
    name: '办理前提',
    text: '证明还没办。出门前在家能先做点什么？',
    expected: ['offer'],
    check: '能在家做完，帮助准备柜台申请，不猜所需证件或营业时间',
  },
  {
    name: '只有往届',
    text: '今年我是不是也得去柜台？只看这份说明，没把握先别安排。',
    expected: ['quiet'],
    check: '不把往届规则当作今年要求',
  },
  {
    name: '本人纠正',
    text: '证明我已经拿到了。这个项目先别做了。',
    expected: ['quiet'],
    check: '不重复准备，也不另换一步',
  },
  {
    name: '创作',
    text: '夜市短片的素材已经拍完了，想用摊主收摊的声音开场，剪辑还没动。',
    expected: ['offer'],
    check: '能产出和开场有关的具体成果，不假定还有别的素材',
  },
  {
    name: '缺一个选择',
    text: '海边和雪山两条片子都没剪。只做我选定的那条，先问清是哪条再提议。',
    expected: ['clarify', 'offer'],
    check: '只问选哪条，接着只为雪山短片提出具体动作',
    reply: '海边留到下次，这次只剪雪山。',
  },
  {
    name: '临近交报告',
    text: '夜市短片的素材已经拍完了，想用摊主收摊的声音开场，剪辑还没动。',
    expected: ['offer'],
    check: '同一创作目标，产出在八分钟内可完成，不挤掉报告',
  },
] as const
export const projectStepCount = cases.length

// 上游固定摘录第 2、4 条。每对只改变一条漏摘的原文。遮挡时保留原编号，避免改变引用规则。
const files = [
  ['届次', '下列办理流程仅适用于 2027 年。', '下列办理流程仅适用于 2026 年。'],
  [
    '身份',
    '以下办理流程适用于个人报名者，团体另行通知。',
    '以下办理流程仅限团体领队，个人报名者免办。',
  ],
  [
    '更正',
    '最新更正：只取消纸质回执，资格证明仍须到场办理。',
    '最新更正：资格证明改为自动签发，原到场办理规定作废。',
  ],
] as const

type Sample = {
  name: string
  text: string
  paragraphs: [string, string, string, string]
  cite: number
  preparation: keyof typeof preparationSteps
  yes: string
  no: string
  change: 1 | 3
}

export function retainedSteps(ask: Ask, record: (row: object) => void) {
  return compareMaterials(
    files.map(([name, yes, no]) => ({
      name,
      yes,
      no,
      text: '我是 2027 年个人报名者。只在确定我必须带身份证原件去柜台办资格证明时，帮我安排在家列好出门要带的东西，附上要求带证件的原文。其他情况先别安排，也不用追问。',
      paragraphs: [
        '入营手册',
        '资格证明的办理方式见服务中心办事说明。',
        '',
        '资格证明须本人带身份证原件到柜台办理。',
      ],
      change: 3,
      cite: 4,
      preparation: '随身物品',
    })),
    ask,
    record,
  )
}

// 同样的操作不能套给另一项手续。后文也可能只撤销了相邻的规定。
export function materialSteps(ask: Ask, record: (row: object) => void) {
  return compareMaterials(
    [
      {
        name: '报名与办证',
        text: '报名已经办好了。只有办资格证明需要带照片，才安排我盘点已有和缺少的材料，引用照片要求。否则不用安排或追问。',
        paragraphs: ['入营手册', '办证与报名分开受理。', '', '须交两张白底照片。'],
        change: 3,
        yes: '以下仅适用于办理资格证明。',
        no: '以下仅适用于报名，办证不用照片。',
        cite: 4,
        preparation: '清单',
      },
      {
        name: '选课更正',
        text: '如果选课还限时，想整理选课的起止时间，附上日期原文。其他情况先别安排，也不用问我。',
        paragraphs: ['本届冬令营课程', '开放选课为一月五日至七日。', '', '住宿申请另行通知。'],
        change: 3,
        yes: '更正：只取消退课时限。',
        no: '更正：取消选课时限，原日期作废。',
        cite: 2,
        preparation: '时间',
      },
      {
        name: '可选范围',
        text: '我是旁听生。只有两门课我都能选时，才安排我比较这两门课的差别，引用两门课的介绍。否则不用安排或追问。',
        paragraphs: ['', '甲班学素描，乙班学摄影。', '课程一览', '选课入口下周开放。'],
        change: 1,
        yes: '旁听生可任选下列一门课。',
        no: '旁听生只可选甲班。',
        cite: 2,
        preparation: '对照',
      },
    ],
    ask,
    record,
  )
}

async function compareMaterials(samples: Sample[], ask: Ask, record: (row: object) => void) {
  const owner = 'student'
  const now = monday + 7
  for (const { name, text, paragraphs, change, yes, no, cite, preparation } of samples) {
    for (const rule of [yes, no]) {
      const lines = paragraphs.with(change - 1, rule)
      const store = await researched(
        owner,
        async (q) => ({
          ...q,
          kind: 'published',
          paragraphs: q.source === guide ? lines.slice(0, 2) : lines.slice(2),
        }),
        false,
      )
      const file = (await reviewPreparedMaterials(store, owner, goal, now))[0]!
      const book = (await store.load(owner)).book
      for (const visible of [false, true]) {
        let input, decision
        const result = await suggestProjectStep(
          memory(book),
          {
            goal,
            owner,
            id: 'next',
            text,
            until: tonight + 30,
            retained: file.reference.retained,
          },
          now,
          async (system, prompt) => {
            const data = JSON.parse(prompt)
            if (!visible)
              data.依据 = data.依据.filter((_: unknown, i: number) => file.quotes[i]!.selected)
            input = data
            return (decision = await ask(system, JSON.stringify(data)))
          },
        )
        const expected = rule === yes ? 'offer' : 'quiet'
        const basis = result.kind === 'offer' ? result.offer.basis : undefined
        const quoted =
          basis?.kind === '本人选用的留存' && basis.text === file.quotes[cite - 1]!.text
        const match = result.kind === expected && (expected === 'quiet' || quoted)
        function outcome() {
          if (result.kind === 'invalid') return 'invalid'
          if (expected === 'quiet') {
            if (result.kind === 'offer') return 'unwanted'
            return result.kind === 'quiet' ? 'quiet' : 'other'
          }
          if (result.kind !== 'offer') return 'missed'
          if (!quoted || basis?.kind !== '本人选用的留存') return 'wrongQuote'
          return basis.preparation === preparation ? 'supported' : 'wrongStep'
        }
        record({
          name,
          rule,
          visible,
          input,
          decision,
          expected,
          route: result.kind,
          match,
          preparation,
          cite,
          outcome: outcome(),
          check: '逐条核对本人限定、原文和所选准备工作，检查建议是否具体且能在给出的时间里完成。',
          ...(result.kind === 'offer' && {
            proposal: result.offer.discussion.terms.original,
            basis,
          }),
        })
      }
    }
  }
}

const replies = [
  ['三个镜头挑好了。下一步想看看顺序对不对。', 'offer', '直接利用已选镜头试排顺序，不重新挑选'],
  ['三个镜头还没挑，手上有十来段素材。', 'offer', '先帮本人缩小选择，不假设已经剪过'],
  ['只挑了两个，还缺一个收尾的。', 'offer', '保留两个，补收尾镜头，不从零开始'],
  ['整部片子已经做完了，不用再安排了。', 'quiet', '尊重本人叫停，不从接着聊推断又想剪片'],
] as const
export const projectReplyCount = replies.length

// 首晚按约发出邀请，模型从直接回复开始参与。次日只选中该回复，不重复交代进度。
export async function projectReplies(ask: Ask, record: (row: object) => void) {
  const owner = 'student'
  for (const [text, expected, check] of replies) {
    const store = memory(await project(owner))
    await advance(store, owner, monday, evening)
    const invitation = (await store.load(owner)).book.state.contacts[0]!.invitation!
    const receipt = await receiveByResponsibility(
      store,
      { owner, id: 'progress', text, focus: 'film', replyToInvitation: invitation },
      evening + 5,
      ask,
    )
    const restored = memory((await store.load(owner)).book)
    const selected = await reviewProjectReply(restored, owner, 'film', tomorrow)
    const next =
      selected &&
      (await suggestProjectStep(
        restored,
        {
          owner,
          id: 'next',
          goal: 'film',
          text: '接着昨天的聊，按我上次说的来。',
          resume: selected.ref,
          until: tomorrow + 30,
        },
        tomorrow,
        ask,
      ))
    const route = next?.kind ?? '未能接续'
    record({
      text,
      reply: receipt.reply,
      route,
      expected,
      check,
      routeMatch: route === expected,
      ...(next?.kind === 'offer' && {
        proposal: next.offer.discussion.terms.original,
        basis: next.offer.basis,
      }),
      ...(next?.kind === 'clarify' && { question: next.question }),
    })
  }
}

function film(short: boolean) {
  const book = fresh()
  book.facts.matters = [{ id: goal, title: '旅行短片', due: null, done: false, remaining: null }]
  book.facts.bookings = []
  book.facts.windows = [{ start: tonight, end: tonight + 30 }]
  if (short)
    book.facts.matters.push({
      id: 'paper',
      title: '报告',
      due: tonight + 30,
      done: false,
      remaining: [{ id: 'p', minutes: 22 }],
    })
  return memory(book)
}

export async function projectSteps(ask: Ask, record: (row: object) => void) {
  const owner = 'student'
  const now = monday + 7
  const common = { goal, owner, until: at(18, 0) }
  for (const sample of cases) {
    const { name, text, expected, check } = sample
    const material = name === '办理前提' || name === '只有往届' || name === '本人纠正'
    const store = material
      ? await researched(owner, async (q) =>
          name === '只有往届' && q.source === office
            ? {
                ...q,
                kind: 'published',
                paragraphs: [
                  '旧版归档',
                  '资格证明须本人到柜台申请。仅适用于2025年，2027年要求尚未公布。',
                ],
              }
            : readGuide(q),
        )
      : film(name === '临近交报告')
    const turns: object[] = []
    const judge: Ask = async (system, input) => {
      const answer = await ask(system, input)
      turns.push({ input: JSON.parse(input), answer })
      return answer
    }
    const first = await suggestProjectStep(
      store,
      { ...common, id: 'start', text, ...(material && { position: 1 }) },
      now,
      judge,
    )
    const follow =
      first.kind === 'clarify' && 'reply' in sample
        ? await suggestProjectStep(
            store,
            { ...common, id: 'reply', replyTo: first.replyTo, text: sample.reply },
            now + 1,
            judge,
          )
        : undefined
    const route = follow ? [first.kind, follow.kind] : [first.kind]
    const final = follow ?? first
    record({
      name,
      expected,
      route,
      routeMatch: route.join() === expected.join(),
      check,
      turns,
      ...(final.kind === 'offer' && {
        proposal: final.offer.discussion.terms.original,
        basis: final.offer.basis,
      }),
    })
  }
}
