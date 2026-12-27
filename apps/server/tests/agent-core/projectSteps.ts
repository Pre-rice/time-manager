import type { Ask } from '../../src/agent-core/agreements'
import { suggestProjectStep } from '../../src/agent-core/projectSuggestion'
import { memory, monday, fresh } from './direct'
import { office, readGuide } from './preparation'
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
