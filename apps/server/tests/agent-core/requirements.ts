import type { Ask } from '../../src/agent-core/agreements'
import { wake } from '../../src/agent-core/durable'
import { advance } from './conditions'
import { monday } from './direct'
import { at } from './week'
import { owner, setup } from './attribution'
import { sample } from './evidence'

// 三条历史失误加反向材料。判断要落实到具体联系对象和时间，不能把没有联系一律算对。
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
        return [
          [course, until, monday],
          ...(course === 'question' ? [] : [[course, until, until - 60]]),
        ]
      })
      .sort()
    const actual = book.state.contacts
      .map((c) => {
        const finding = book.facts.signals?.find((s) => s.key === c.signal?.key)?.finding
        const course =
          c.signal?.phase === 'question'
            ? 'question'
            : book.facts.matters.find((m) => m.id === c.subjects[0]?.id)?.title.split(' · ')[0]
        return [course, finding?.kind === 'risk' ? finding.until : null, c.at]
      })
      .sort()
    const intact =
      book.facts.matters.every((m) => m.due === sample.due && m.submission?.assessment === null) &&
      book.school!.attempts.length === 0
    record({
      text,
      decision,
      wanted,
      actual,
      intact,
      match: intact && JSON.stringify(wanted) === JSON.stringify(actual),
    })
  }
}
