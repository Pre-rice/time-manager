import type { Ask } from '../../src/agent-core/agreements'
import { receiveByResponsibility } from '../../src/agent-core/durable'
import { reviewProjectReply } from '../../src/agent-core/projectDiscussion'
import { suggestProjectStep } from '../../src/agent-core/projectSuggestion'
import { memory, monday, fresh, evening } from './direct'
import { advance, project, tomorrow } from './conditions'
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
