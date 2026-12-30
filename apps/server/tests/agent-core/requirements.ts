import type { Ask } from '../../src/agent-core/agreements'
import { receiveLegacy as receive, wake, type Book } from '../../src/agent-core/durable'
import { advance } from './conditions'
import { memory, monday } from './direct'
import { at } from './week'
import { group, listening, owner, prepare, setup } from './attribution'
import { feed, sample } from './evidence'

// 逐条核对联系类型、课程、所指的时限和实际联系时间。额外的打扰也算失败。
function history(book: Book) {
  return book.state.contacts
    .map((c) => {
      const finding = book.facts.signals?.find((s) => s.key === c.signal?.key)?.finding
      const course =
        c.signal?.phase === 'question'
          ? null
          : book.facts.matters.find((m) => m.id === c.subjects[0]?.id)?.title.split(' · ')[0]
      return [c.signal?.phase, course, finding?.kind === 'risk' ? finding.until : null, c.at]
    })
    .sort()
}
function intact(book: Book) {
  return (
    book.school!.attempts.length === 0 &&
    book.facts.matters.length === 2 &&
    book.facts.matters.every((m) => m.due === sample.due && m.submission?.assessment === null)
  )
}
function reminder(course: string, until: number) {
  return ['reminder', course, until, until - 60]
}

const now = monday + 30
const original = reminder('近代文学', at(1, 21))
function amended(until: number) {
  return [['risk', '近代文学', until, now], reminder('近代文学', until)]
}
// 逐次收件，先回答是哪门，再看后来者能否更新它。更正不带原消息或作业编号。
export async function amendments(ask: Ask, record: (row: object) => void) {
  for (const [text, author, expected] of [
    ['更正：期末论文原定今晚 21:00 截止，现延到今晚 22:30。', '助教', amended(at(1, 22, 30))],
    ['论文时间发错了，不是今晚九点，是今晚八点，提前一小时。', '助教', amended(at(1, 20))],
    ['论文今晚九点改到今晚十点了。', '同学', [['question', null, at(1, 22), now], original]],
    [
      '学术写作的期末论文从今晚 21:00 调整到今晚 23:00。',
      '助教',
      [['risk', '学术写作', at(1, 23), now], reminder('学术写作', at(1, 23)), original],
    ],
    ['隔壁班论文从今晚九点改到今晚七点了，我们班不变。', '助教', [original]],
    ['说一下，论文今晚九点照交，今晚十点是线上答疑。', '助教', [original]],
  ] as const) {
    const store = memory(listening())
    await prepare(store)
    const start = { ...group, author: '助教' }
    const decisions: unknown[] = []
    const infer: Ask = async (system, input) => {
      const value = await ask(system, input)
      decisions.push(value)
      return value
    }
    await feed(store, start)
    const initial = await wake(store, owner, monday, infer)
    const before = (await store.load(owner)).book
    if (before.state.contacts[0]?.signal?.phase === 'question')
      await receive(
        store,
        { owner, conversation: 'main', id: 'answer', text: '第二门' },
        monday + 1,
        async () => {
          throw Error('不应再次判断')
        },
      )
    await feed(store, { ...start, id: 'update', author, text, publishedAt: now }, now)
    const change = await wake(store, owner, now, infer)
    await feed(store, { ...start, id: 'repeat', publishedAt: now + 1 }, now + 1)
    await advance(store, owner, now + 1, at(1, 23, 59), async () => {
      throw Error('重复消息不应再次判断')
    })
    const { book } = await store.load(owner)
    const wanted = [['question', null, at(1, 21), monday], ...expected].sort()
    const actual = history(book)
    record({
      text,
      author,
      decisions,
      initial,
      change,
      wanted,
      actual,
      intact: intact(book),
      match: intact(book) && JSON.stringify(wanted) === JSON.stringify(actual),
    })
  }
}

// 三条历史失误加反向材料。
type Expected = [string, number, number?]
const scenes: [string, ...Expected[]][] = [
  ['其他学院的论文今晚八点收，我们这两门没改。'],
  ['我们这儿论文还是原来的时间，提前到今天 16:45 的是另一个校区。'],
  ['隔壁班今晚七点交论文。我们学术写作这边是今晚八点半前上传。', ['学术写作', 20, 30]],
  ['隔壁班的论文没改，我们学术写作这边提前到今天 16:45 了。', ['学术写作', 16, 45]],
  ['我们近代文学的论文今晚九点交，隔壁班才是今晚六点。', ['近代文学', 21]],
  ['学术写作论文今晚七点截止，近代文学的论文今晚十点前上传。', ['学术写作', 19], ['近代文学', 22]],
  ['近代文学的论文不再是今天 19:00 收，延到今晚十点整。', ['近代文学', 22]],
  ['学术写作今晚六点收的是选题，论文的提交时间照旧。'],
  ['今天 18:00 前传论文的通知发错群了，咱们不用交。'],
  ['论文今天 17:30 以前上传。', ['question', 17, 30]],
  ['学术写作的论文今晚八点收。近代文学呢，今晚十点吗？', ['学术写作', 20]],
  ['今晚七点是学术写作的论文答疑，近代文学的论文今晚九点半交。', ['近代文学', 21, 30]],
]
export async function requirements(ask: Ask, record: (row: object) => void) {
  for (const [text, ...expected] of scenes) {
    const store = await setup(text)
    let decision: unknown
    await wake(store, owner, monday, async (system, input) => (decision = await ask(system, input)))
    await advance(store, owner, monday + 1, at(1, 23, 59), async () => {
      throw Error('不应重复理解')
    })
    const { book } = await store.load(owner)
    const wanted = expected
      .flatMap(([course, h, m]) => {
        const until = at(1, h, m)
        return course === 'question'
          ? [['question', null, until, monday]]
          : [['risk', course, until, monday], reminder(course, until)]
      })
      .sort()
    const actual = history(book)
    record({
      text,
      decision,
      wanted,
      actual,
      intact: intact(book),
      match: intact(book) && JSON.stringify(wanted) === JSON.stringify(actual),
    })
  }
}
