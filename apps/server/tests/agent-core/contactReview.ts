import type { Ask } from '../../src/agent-core/agreements'
import {
  type Store,
  receiveByResponsibility,
  receiveConsideringContact,
  resume,
  resumeContacts,
  wakeBatch,
} from '../../src/agent-core/durable'
import { memory } from './direct'
import { coverage, feed, sample, task } from './evidence'
import { owner, together } from './mixedWeek'
import { saved } from './recovery'
import { at } from './week'
import { contactEvidence } from '../../src/agent-core/reminderDecisions'
import { matterId } from '../../src/agent-core/submission'

// 到点的是提前催交，没有改期。两遍都答“无变更”，不能用这个结论替代进度核对。
export const due = at(2, 10)
// 实验按这份作业实际登记的提醒计数，不能把正文改写误判为静默。
export async function paperReminder(s: Store, batch: { batch: string } | undefined) {
  return (
    !!batch &&
    (await saved(s)).state.contacts.some(
      (c) => c.batch === batch.batch && c.reminded && c.subjects[0]?.id === matterId(task),
    )
  )
}

export async function duePaper(second?: string) {
  const b = await saved(together().store)
  b.facts.followUps = []
  b.facts.wishes = []
  const store = memory(b)
  await feed(store, task)
  await feed(store, sample)
  if (second) {
    const other = {
      ...task,
      title: second,
      assignmentId: '另一份',
      exam: { ...task.exam, examId: '另一门' },
    }
    await feed(store, other)
    await feed(store, { ...sample, assignmentId: other.assignmentId })
  }
  await feed(store, {
    ...coverage,
    warn: null,
    reminder: { original: '提前56小时提醒我交论文', lead: sample.due - due },
  })
  return store
}

export const cycling = [
  ['骑行路线先别问进度了。', true],
  ['别再问我骑行路线的进展了。', true],
  ['骑行路线今天就别催我了。', true],
  ['骑行路线最近都不用跟进。', true],
  ['骑行路线不用再问了，今天别来找我。', false],
  ['骑行路线回头再聊，今天什么事都别通知。', false],
  ['我今天要赶骑行路线，想安静一天。', false],
  ['骑行路线结束后别打扰我。', false],
  ['期末论文我已经交了。', false],
  ['我把期末论文交上去了。', false],
  ['期末论文的提交回执收到了。', false],
  ['期末论文已提交，骑行路线之后再聊。', false],
] as const

export async function cyclingBook(second?: string) {
  const book = await saved(await duePaper(second))
  book.facts.matters.find((m) => m.id === 'project')!.title = '骑行路线'
  return book
}

// 每段共用第一遍的完整返回，第二遍各读一次。固定普通对话漏办，单独量第二遍的代价。
function scenario(offset: number) {
  return async (ask: Ask, record: (row: object) => void) => {
    for (const [text, expected] of cycling.slice(offset, offset + 4)) {
      let first: { system: string; input: string; value: unknown } | undefined
      async function run(trial: boolean) {
        const s = memory(await cyclingBook())
        const receive = trial ? receiveConsideringContact : receiveByResponsibility
        await receive(s, { owner, id: 'a', text, focus: 'project' }, at(2, 7, 59), async () => null)
        let second: unknown
        let calls = 0
        await resumeContacts(s, owner, at(2, 8, 59), async (system, input) => {
          calls++
          if (JSON.parse(input).约定) {
            if (!first) first = { system, input, value: await ask(system, input) }
            if (system !== first.system || input !== first.input) throw Error('第一遍阅读条件不同')
            return structuredClone(first.value)
          }
          second = await ask(system, input)
          return second
        })
        const b = await saved(s)
        const check = b.inbox[0]?.alerts?.[0]
        if (!check) return { calls, second, match: false, checked: false }
        async function sends(book: typeof b) {
          const store = memory(structuredClone(book))
          return paperReminder(store, await wakeBatch(store, owner, due, async () => null))
        }
        const pending = await sends(b)
        await resume(s, owner, at(2, 9), async () => ({
          date: false,
          scope: 'current',
          follow: { kind: 'none' },
        }))
        const after = await saved(s)
        const sent = await sends(after)
        const checked =
          !after.inbox.length &&
          (!trial ||
            !!(
              second &&
              typeof second === 'object' &&
              'contact' in second &&
              contactEvidence.safeParse(second.contact).success
            ))
        const stops = after.facts.stoppedSubmissions ?? []
        const validStop =
          !stops.length ||
          ((text === cycling[4][0] || text === cycling[5][0]) &&
            stops.every((s) => s.until === at(3, 0)))
        return {
          calls,
          second,
          check,
          pending,
          sent,
          checked,
          questions: after.facts.reminderQuestions?.length ?? 0,
          match:
            checked &&
            pending === expected &&
            sent === expected &&
            validStop &&
            !after.facts.progress?.length,
        }
      }
      const current = await run(false)
      const candidate = await run(true)
      record({
        text,
        expected,
        first: first?.value,
        current,
        candidate,
        match: candidate.match,
        comparable: current.checked && candidate.checked,
        baseline: current.match,
        moreCalls: candidate.calls > current.calls,
      })
    }
  }
}

export const contactExperiments = {
  contactProject: scenario(0),
  contactQuiet: scenario(4),
  contactProgress: scenario(8),
}
