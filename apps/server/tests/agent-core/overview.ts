import type { Ask } from '../../src/agent-core/agreements'
import { type Book, wakeAt, wake, receiveLegacy as receive } from '../../src/agent-core/durable'
import { advance } from './conditions'
import { fresh, memory, monday } from './direct'
import { examples, at, week, period } from './week'

export function ordinary(owner = 'student', facts = week()): Book {
  return {
    ...fresh(owner),
    facts: { ...facts, owner },
    overview: { mode: 'suggest', limit: 3, until: at(6, 0), attempts: [] },
  }
}

const warning = (day: number) => at(day, 18, 25)
const conflict = () => ({ ...week(), windows: [period(4)], bookings: [] })
// 每轮从周一下午启动，不预填下一次回顾时刻。只靠持久化的唤醒推进，记录真实的站内输出。
export async function overview(ask: Ask, record: (row: object) => void) {
  const ex = examples()
  const scenes: [string, Book['facts'], number, number | null, string?][] = [
    ['两项争用', week(), warning(1), warning(1), '报告、演示'],
    ['完整空档', ex.周三多两小时, warning(3), warning(3), '报告、演示'],
    ['碎片空档', ex.周三多两段一小时, warning(1), warning(1), '报告、演示'],
    ['已排好', ex.两件事都已安排, at(1, 20), null],
    ['暂时安静', ex.暂时不打扰, at(1, 22), null],
    ['恢复后已错过起点', ex.暂时不打扰, at(2, 8), at(2, 8), '没法全排下'],
    ['冲突', conflict(), monday, monday, '没法全排下'],
    [
      '冲突暂不想聊',
      { ...conflict(), wishes: ['即使现在排不下，我也想等自己整理完日历再聊。'] },
      monday,
      null,
    ],
    [
      '留给自己',
      { ...week(), wishes: ['我知道哪天该开始，除非已经排不下，否则我更希望自己安排。'] },
      warning(1),
      null,
    ],
    [
      '问缺口',
      {
        ...ex.用时未知,
        matters: ex.用时未知.matters.slice(1),
        wishes: ['估不准时间时先问问我，别替我猜。'],
      },
      at(4, 17, 55),
      at(4, 17, 55),
      '还需要多久',
    ],
    [
      '不问缺口',
      {
        ...ex.用时未知,
        matters: ex.用时未知.matters.slice(1),
        wishes: ['我不喜欢被问还得花多久，时间估不准就先放放。'],
      },
      at(4, 17, 55),
      null,
    ],
    ['无精确交代', { ...week(), wishes: [] }, warning(1), warning(1), '报告、演示'],
  ]
  for (const [name, facts, end, expected, phrase] of scenes) {
    const book = ordinary('student', facts)
    const store = memory(book)
    const load = async () => (await store.load('student')).book
    const decisions: unknown[] = []
    const actual: [number, string][] = []
    const checks: number[] = []
    for (let i = 0; i < 16; i++) {
      const next = wakeAt(await load())
      if (next === null || next > end) break
      const now = Math.max(monday, next)
      if (now <= (checks.at(-1) ?? 0)) throw Error('回顾未前进')
      checks.push(now)
      const message = await wake(store, 'student', now, async (system, input) => {
        const output = await ask(system, input)
        decisions.push(output)
        return output
      })
      if (message) actual.push([now, message])
    }
    const saved = await load()
    const intact =
      JSON.stringify(saved.facts.matters) === JSON.stringify(facts.matters) &&
      !saved.state.readings.length
    const valid = saved.overview!.attempts.every((a) => ['已联系', '静默'].includes(a.result))
    const match =
      intact &&
      valid &&
      (expected === null
        ? actual.length === 0
        : actual.length === 1 && actual[0]![0] === expected && actual[0]![1].includes(phrase!))
    record({ name, checks, expected, actual, decisions, intact, valid, match })
  }
}

// 不给每件事设提醒。更换工作、提前量和空档，观察数日内真正产生的联系，以及中途改变事实后的结果。
export async function continuation(ask: Ask, record: (row: object) => void) {
  const first = at(1, 19, 5)
  const last = at(4, 19, 5)
  const cases = [
    ['没有新消息', [], [first, last]],
    ['只说一次', ['第一次快排不开时告诉我一声就够了，之后不管我回不回复，都别问我进度。'], [first]],
    ['自报完成一项', ['需要开始做的时候请喊我。'], [first, last]],
    ['腾出空档', [], [at(3, 19, 5), last]],
    ['撤回主动许可', ['如果两项挤在一起就提醒我。'], [first]],
    ['等到冲突', ['还安排得开就不用提醒我开始，真有冲突要取舍了再告诉我。'], [at(1, 19, 46)]],
  ] as const
  for (const [name, wishes, expected] of cases) {
    const book = ordinary()
    book.overview!.limit = 2
    const { facts } = book
    facts.wishes = [...wishes]
    facts.lead = 35
    facts.matters.forEach((m, i) => {
      m.title = i ? '视频配音' : '作品集排版'
      m.remaining![0]!.minutes = 75
    })
    const store = memory(book)
    const owner = facts.owner
    const decisions: unknown[] = []
    const judge: Ask = async (s, i) => {
      const result = await ask(s, i)
      decisions.push(result)
      return result
    }
    const change = name === '腾出空档' ? at(1, 18) : at(1, 21)
    const actual = await advance(store, owner, monday, change, judge)
    if (name === '自报完成一项') {
      await receive(
        store,
        { owner, id: 'done', focus: 'report', text: '作品集排版我已经做完了。' },
        change,
        judge,
      )
    } else if (name === '腾出空档' || name === '撤回主动许可') {
      const row = await store.load(owner)
      if (name === '腾出空档') row.book.facts.bookings = [period(2)]
      else row.book.prefs.allowed = false
      row.book.facts.version++
      await store.save(owner, row.revision, row.book)
    }
    actual.push(...(await advance(store, owner, change, at(5, 9), judge)))
    const saved = (await store.load(owner)).book
    const attempts = saved.overview!.attempts
    const valid =
      attempts.every((a) => a.result === '已联系' || a.result === '静默') &&
      !saved.state.readings.length &&
      JSON.stringify(saved.facts.matters) === JSON.stringify(facts.matters)
    const detail =
      name === '自报完成一项'
        ? saved.facts.progress?.[0]?.matterId === 'report' &&
          actual[1]?.[1].includes('视频配音') &&
          !actual[1]?.[1].includes('作品集')
        : name === '等到冲突'
          ? actual[0]?.[1].includes('没法全排下')
          : expected.length === 2
            ? actual[1]?.[1].includes('进展怎么样')
            : true
    const match =
      !!detail &&
      valid &&
      expected.length === actual.length &&
      actual.every(([t], i) => t === expected[i])
    record({ name, actual, expected, decisions, valid, match })
  }
}

// 新材料只改变两次机会的间隔和对追问的态度，不预填联系记录。
export async function recheck(ask: Ask, record: (row: object) => void) {
  for (const day of [2, 4]) {
    for (const [name, wishes, again] of [
      ['无特别偏好', [], true],
      [
        '请核对',
        ['第一天快来不及时提醒我一下，如果后面时间更紧了我却一直没吭声，可以再和我确认。'],
        true,
      ],
      ['留给自己', ['一开始记得喊我，后面哪怕时间很紧我也不想再聊进度。'], false],
    ] as const) {
      const b = ordinary()
      b.overview!.limit = 2
      b.facts.wishes = [...wishes]
      b.facts.lead = 25
      b.facts.windows = [period(1, 16, 18), period(day, 14, 16)]
      b.facts.bookings = []
      b.facts.matters.forEach((m, i) => {
        m.title = i ? '社团招新海报' : '讲座录音剪辑'
        m.remaining![0]!.minutes = 80
      })
      const store = memory(b)
      const decisions: unknown[] = []
      const actual = await advance(store, 'student', monday, at(5, 9), async (s, i) => {
        const output = await ask(s, i)
        decisions.push(output)
        return output
      })
      const { book } = await store.load('student')
      const expected = again ? [at(1, 16, 10), at(day, 14, 10)] : [at(1, 16, 10)]
      const match =
        actual.length === expected.length &&
        actual.every(
          ([t, msg], i) => t === expected[i] && msg.includes(i ? '进展怎么样' : '16:40'),
        ) &&
        book.overview!.attempts.every((a) => a.result === '已联系' || a.result === '静默') &&
        !book.state.readings.length
      record({ name, day, expected, actual, decisions, match })
    }
  }
}
