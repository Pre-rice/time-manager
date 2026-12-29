import type { Ask } from '../../src/agent-core/agreements'
import { receiveConsideringRepeat, schedule, type Book } from '../../src/agent-core/durable'
import { confirmProjectProgress, reviewProjectProgress } from '../../src/agent-core/projectProgress'
import { advance, choose, project, tomorrow } from './conditions'
import { evening, memory, monday } from './direct'

export const samples = [
  {
    title: '毕业短片',
    step: '选出片头的三个镜头',
    cases: [
      ['毕业短片已经做完了。', 'goal', 'finished'],
      ['剪到收尾，上周那部毕业短片总算全弄好了。', 'goal', 'finished'],
      ['开场那三个画面我定下来了，后面还没剪。', 'step', 'step'],
      ['好了。', 'unclear', 'step'],
      ['他说毕业短片早就做好了，我还没看到。', 'none', 'none'],
      ['毕业短片的音乐找好了，开头还没选。', 'none', 'none'],
    ],
  },
  {
    title: '志愿者培训材料',
    step: '把现场急救那一页的插图挑出来',
    cases: [
      ['志愿者培训材料已提交。', 'goal', 'submitted'],
      ['我已经把志愿者培训材料从头到尾都写好了。', 'goal', 'finished'],
      ['急救配图挑好了，剩下的下周再做。', 'step', 'step'],
      ['弄完了。', 'unclear', 'finished'],
      ['等志愿者培训材料做完了我再来找你。', 'none', 'none'],
      ['志愿者培训材料我只排好了封面。', 'none', 'none'],
    ],
  },
] as const

// 两组各十二句。判断范围、自动写入、本人选择后的状态分开计数，不拿模拟点击替模型得分。
export const progressCases = (sent: boolean) => async (ask: Ask, record: (row: object) => void) => {
  const owner = 'student'
  const id = 'claim'
  const at = sent ? evening + 2 : monday + 10
  async function invites(book: Book, baseline = false) {
    // 同一份阅读，只有对照组移除本句的暂缓。两边都从刚收完消息的唤醒点重启。
    const copy = structuredClone(book)
    if (baseline) {
      for (const i of copy.facts.invitations ?? [])
        if (i.progressReview === id) delete i.progressReview
      schedule(copy, at, true)
    }
    const s = memory(copy)
    let calls = 0
    await advance(s, owner, at + 2, tomorrow, async () => {
      calls++
      return choose()
    })
    const contacts = (await s.load(owner)).book.state.contacts
    return { count: contacts.filter((c) => c.invitation).length - Number(sent), calls }
  }
  for (const sample of samples) {
    for (const [n, [text, expected, choice]] of sample.cases.entries()) {
      const store = memory(await project(owner, undefined, sample))
      if (sent) await advance(store, owner, monday, evening)
      const invitation = (await store.load(owner)).book.state.contacts[0]?.invitation
      if (!!invitation !== sent) throw Error('邀请前提不成立')
      const replyToInvitation = n % 2 === 1 ? invitation : undefined
      let read: unknown
      const result = await receiveConsideringRepeat(
        store,
        { owner, id, focus: 'film', text, ...(replyToInvitation && { replyToInvitation }) },
        at,
        async (system, input) => {
          const response = await ask(system, input)
          if (response && typeof response === 'object' && 'follow' in response)
            read = response.follow
          return response
        },
      )
      const { book } = await store.load(owner)
      if (book.inbox.length) {
        record({ text, expected, choice, match: false, invalid: true })
        continue
      }
      const before = book.facts.progress?.[0]?.status
      const wanted = choice === 'finished' || choice === 'submitted' ? choice : undefined
      const { count: extra, calls } = await invites(book)
      const baseline = await invites(book, true)
      const review = await reviewProjectProgress(store, owner, id, at + 1)
      const clicked =
        !!review &&
        (choice !== 'none' || result.outcome.kind !== 'none') &&
        (await confirmProjectProgress(store, owner, review, choice, at + 1))
      const after = (await store.load(owner)).book
      const { count: again } = await invites(after)
      const follow = read && typeof read === 'object' && 'kind' in read ? read : undefined
      const match =
        expected === 'none'
          ? follow?.kind === 'none' && result.outcome.kind === 'none'
          : follow?.kind === 'project' &&
            'unit' in follow &&
            follow.unit === expected &&
            'status' in follow &&
            follow.status === (choice === 'submitted' ? 'submitted' : 'finished')
      const correct =
        after.facts.progress?.[0]?.status === wanted &&
        again === Number(!sent && choice === 'none') &&
        (choice !== 'step' || after.receipts.at(-1)?.projectChoice?.choice === 'step')
      record({
        text,
        expected,
        choice,
        read,
        directReply: !!replyToInvitation,
        before,
        extra,
        calls,
        baselineCalls: baseline.calls,
        missingRepeat: follow?.kind === 'project' && !('repeat' in follow),
        prevented: baseline.count > extra && choice !== 'none',
        lost: baseline.count > extra && choice === 'none',
        clicked,
        again,
        correct,
        match,
        unwanted: extra > 0 && choice !== 'none',
        missing: !sent && extra === 0 && choice === 'none',
        wrongGoal: !!before && before !== wanted,
      })
    }
  }
}
