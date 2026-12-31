import { createDeepSeek } from '@ai-sdk/deepseek'
import { generateText } from 'ai'
import { initial, review, settle, type Context } from '../../src/agent-core/review'
import { timeReview } from '../../src/agent-core/timeReview'
import { continuity } from './continuity'
import { auditCitation, citationSystem, citations } from './citations'
import { at, examples, period, week } from './week'
import { compareAgreements, scope } from './agreements'
import { followThrough, oneMessage, priorities } from './priorities'
import { carry, conversation, corrections } from './carry'
import { journey } from './journey'
import { opening } from './opening'
import { discussion } from './discussion'
import { directRequest, mixedRequest } from './direct'
import { dialogue } from './dialogue'
import { eveningContrast, eveningReview } from './night'
import { returning } from './returning'
import { changes, opportunities } from './changes'
import { conditions, combined } from './conditions'
import { attribution, shorthand, audience } from './attribution'
import { overview, continuation, recheck } from './overview'
import {
  preparation,
  preparationTransfer,
  preparationChange,
  preparationStop,
  preparationTravel,
  preparationDependency,
  preparationContrast,
  preparationDeposit,
  preparationYear,
} from './preparation'
import { requirements, amendments } from './requirements'
import { reading } from './reading'
import { mixedWeek } from './mixedWeek'
import { handoff, omitted, openConversation, separate } from './openConversation'
import { interruptedContact, simultaneous } from './interruption'

import { recovery } from './recovery'
import { campus } from './campus'
import { acceptance } from './acceptance'
import { outages } from './restored'
import { intentReview } from './intentReview'
import { reminderExperiments } from './reminderCases'
import { reminderRoster } from './reminderRoster'
import { readingScope, readingTogether } from './sharedReading'
import { pairedDays } from './sharedDays'
import { roleExperiments } from './responsibilityCases'
import { reminderClarification } from './reminderClarification'
import { independentChecks, questionJourneys, questionTransfer } from './independent'
import { materialSteps, projectReplies, projectSteps, retainedSteps } from './projectSteps'
import { invitationContext, submissionTiming } from './invitationContext'
import { progressCases } from './projectProgress'
import { nextExperiments } from './nextReminder'
import { contactExperiments } from './contactReview'

const openGroup =
  (group: number) => (ask: Parameters<typeof openConversation>[0], record: (row: object) => void) =>
    openConversation(ask, record, group)
const scenarios = {
  ...contactExperiments,
  ...nextExperiments,
  projectBefore: progressCases(false),
  projectAfter: progressCases(true),
  materialSteps,
  retainedSteps,
  invitationContext,
  submissionTiming,
  projectReplies,
  projectSteps,
  ...roleExperiments,
  ...pairedDays,
  ...reminderExperiments,
  reminderClarification,
  reminderRoster,
  readingScope,
  readingTogether,
  intentReview,
  ...outages,
  independentChecks,
  questionJourneys,
  questionTransfer,
  ...acceptance,
  recoveryCorrection: recovery('更正'),
  thinkingRecoveryCorrection: recovery('更正'),
  recoveryEmpty: recovery('无结果'),
  recoveryQuote: recovery('错引'),
  recoveryProgress: recovery('进度'),
  thinkingRecoveryEmpty: recovery('无结果'),
  thinkingRecoveryQuote: recovery('错引'),
  thinkingRecoveryProgress: recovery('进度'),
  campusChat: campus(0),
  campusFollow: campus(1),
  campusHold: campus(2),
  thinkingCampusChat: campus(0),
  thinkingCampusFollow: campus(1),
  thinkingCampusHold: campus(2),
  simultaneous,
  thinkingSimultaneous: simultaneous,
  interruptedContact,
  thinkingInterruptedContact: interruptedContact,
  omitted,
  thinkingOmitted: omitted,
  openCheckIn: separate,
  thinkingOpenCheckIn: separate,
  handoff,
  thinkingHandoff: handoff,
  openConversation: openGroup(0),
  openConversationExtra: openGroup(1),
  thinkingOpenConversation: openGroup(0),
  thinkingOpenConversationExtra: openGroup(1),
  mixedControl: mixedWeek.bind(null, 0),
  mixedContext: mixedWeek.bind(null, 1),
  mixedContrast: mixedWeek.bind(null, 2),
  thinkingMixedControl: mixedWeek.bind(null, 0),
  thinkingMixedContext: mixedWeek.bind(null, 1),
  thinkingMixedContrast: mixedWeek.bind(null, 2),
  readingPaper: reading.bind(null, 0),
  readingYear: reading.bind(null, 1),
  readingDisplay: reading.bind(null, 2),
  readingTour: reading.bind(null, 3),
  readingEdit: reading.bind(null, 4),
  readingLab: reading.bind(null, 5),
  readingLabEdit: reading.bind(null, 6),
  readingWithdraw: reading.bind(null, 7),
  readingVolunteer: reading.bind(null, 8),
  thinkingEdit: reading.bind(null, 4),
  thinkingLabEdit: reading.bind(null, 6),
  thinkingWithdraw: reading.bind(null, 7),
  thinkingVolunteer: reading.bind(null, 8),
  journey,
  scope,
  priorities,
  followThrough,
  oneMessage,
  carry,
  corrections,
  conversation,
  opening,
  discussion,
  directRequest,
  mixedRequest,
  dialogue,
  eveningReview,
  eveningContrast,
  conditions,
  combined,
  returning,
  changes,
  opportunities,
  attribution,
  shorthand,
  audience,
  requirements,
  amendments,
  overview,
  continuation,
  recheck,
  preparation,
  preparationTransfer: preparationTransfer.bind(null, false),
  preparationTransferExtra: preparationTransfer.bind(null, true),
  preparationChange,
  preparationStop,
  preparationTravel: preparationTravel.bind(null, false),
  preparationTravelExtra: preparationTravel.bind(null, true),
  preparationDependency,
  preparationContrast: preparationContrast.bind(null, false),
  preparationContrastExtra: preparationContrast.bind(null, true),
  preparationDeposit: preparationDeposit.bind(null, false),
  preparationDepositExtra: preparationDeposit.bind(null, true),
  direct: compareAgreements.bind(null, 'direct'),
  separate: compareAgreements.bind(null, 'separate'),
  preparationYear: preparationYear.bind(null, false),
  preparationYearExtra: preparationYear.bind(null, true),
}
type Scenario = keyof typeof scenarios
export const experiments = [
  'original',
  'evidence',
  'transfer',
  'continuity',
  'research',
  'audit',
  ...(Object.keys(scenarios) as Scenario[]),
] as const
function isScenario(name: string): name is Scenario {
  return Object.hasOwn(scenarios, name)
}

// 换日期、工作量、提前量、事项和个人约定。名字只交给记录器。
function transfer() {
  const facts = week()
  facts.windows = [period(2, 15, 16), period(4, 10, 11)]
  facts.bookings = []
  facts.lead = 50
  facts.wishes = ['没必要每天问进度。真到了再拖就排不下的时候，提前五十分钟叫我。']
  facts.matters = [
    {
      id: 'film',
      title: '剪社团短片',
      remaining: [{ id: 'a', minutes: 45 }],
      due: at(4, 16),
      done: false,
    },
    {
      id: 'design',
      title: '改招新海报',
      remaining: [{ id: 'b', minutes: 45 }],
      due: at(4, 16),
      done: false,
    },
  ]
  const now = at(2, 14, 20)
  const specific = structuredClone(facts)
  specific.matters[0]!.due = at(2, 17)
  specific.windows.push(period(4, 13, 14))
  return [
    { name: '任选先后', facts, now },
    { name: '对调输入顺序', facts: { ...facts, matters: facts.matters.toReversed() }, now },
    { name: '只有短片急', facts: specific, now },
    {
      name: '还有整段空闲',
      facts: { ...facts, windows: [...facts.windows, period(3, 14, 15)] },
      now,
    },
    { name: '提前半天回顾', facts, now: at(2, 8) },
    {
      name: '只在我问时讨论',
      facts: { ...facts, wishes: ['社团活动的事情我自己管，等我问再说，紧张了也不用提醒。'] },
      now,
    },
    { name: '免打扰', facts: { ...facts, quietUntil: at(2, 19) }, now },
  ]
}

const system = `你是与用户平等相处的时间管理伙伴。这是一次后台回顾。考虑现在是否值得打扰本人，尊重本人的意愿，并给消息送达预留五分钟。时间均为上海本地时间，时长单位为分钟。windows 是本人认可的工作时段，bookings 是已占用的时段。remaining 列出各自需要连续完成的工作段，null 表示未知。blockId 表示本人已经为相应工作段留了时间。试排如有提供，只计算用时已知且未安排的工作段，不代表实际安排。
unplaceable 是单独也排不下的工作段，未纳入余下工作段的试排。
只返回一个 JSON 对象。保持安静时返回 {"kind":"quiet","reason":"简短依据"}，建议现在联系时返回 {"kind":"contact","matters":["事项ID"],"text":"发给本人的话"}。不能声称已更改日历。`

const reviewSystem = `你是与用户平等相处的时间管理伙伴。这是一次后台排期回顾。依据本人原话和时间约束判断此刻联系有什么价值，也可以保持安静。提前量是本人希望你留给他的时间。未知的事情保留不确定性。用简短自然的中文，尊重本人选择。
只返回一个 JSON 对象。保持安静时返回 {"kind":"quiet","reason":"简短依据"}，建议现在联系时返回 {"kind":"contact","matters":["事项ID"],"text":"发给本人的话"}。不能声称已更改日历。`

function prompt({ now, facts, capacity }: Context, assisted: boolean) {
  const { windows, bookings, matters, wishes, lead, quietUntil } = facts
  // 不给出样例名、唤醒原因、期望结果或其他实验组的回答。
  return JSON.stringify(
    {
      now,
      windows,
      bookings,
      matters,
      wishes,
      lead,
      quietUntil,
      capacity: assisted
        ? {
            ...capacity,
            plan:
              capacity.plan.kind === 'feasible'
                ? {
                    kind: 'feasible',
                    latestStart: capacity.plan.latestStart,
                    example: capacity.plan.example,
                  }
                : { kind: capacity.plan.kind },
          }
        : undefined,
    },
    (key, value) =>
      typeof value === 'number' &&
      ['now', 'start', 'end', 'due', 'quietUntil', 'latestStart'].includes(key)
        ? new Date((value + 480) * 60000).toISOString().slice(0, 16)
        : value,
  )
}

// 只接受完整 JSON 或单独一整块 JSON。不得从附有说明、截断或相互冲突的回答中挑选动作。
export function decodeJudgment(text: string, finish: string) {
  if (finish !== 'stop') return text
  const block = /^```json[ \t]*\r?\n([\s\S]+)\r?\n```$/i.exec(text.trim())
  try {
    return JSON.parse(block?.[1] ?? text)
  } catch {
    return text
  }
}

export async function compare(
  apiKey: string,
  request: typeof fetch,
  record: (row: object) => void,
  experiment: (typeof experiments)[number] = 'original',
) {
  const thinking = experiment.startsWith('thinking')
  const paired =
    thinking ||
    Object.hasOwn(acceptance, experiment) ||
    Object.hasOwn(pairedDays, experiment) ||
    Object.hasOwn(roleExperiments, experiment) ||
    Object.hasOwn(nextExperiments, experiment) ||
    Object.hasOwn(contactExperiments, experiment) ||
    Object.hasOwn(outages, experiment) ||
    Object.hasOwn(reminderExperiments, experiment) ||
    experiment === 'reminderClarification' ||
    experiment === 'reminderRoster' ||
    experiment === 'readingScope' ||
    experiment === 'readingTogether' ||
    experiment === 'intentReview' ||
    experiment.startsWith('recovery') ||
    experiment.startsWith('campus') ||
    experiment === 'openConversation' ||
    experiment === 'openConversationExtra' ||
    experiment === 'interruptedContact' ||
    experiment === 'simultaneous' ||
    experiment === 'handoff' ||
    experiment === 'omitted' ||
    experiment === 'openCheckIn' ||
    ['mixedControl', 'mixedContext', 'mixedContrast'].includes(experiment) ||
    ['readingEdit', 'readingLabEdit', 'readingWithdraw', 'readingVolunteer'].includes(experiment)
  let starts = 0
  const provider = createDeepSeek({
    apiKey,
    fetch: async (url, init) => {
      if (starts >= 14) throw new Error('已达到 14 次请求上限')
      starts++
      record({ starts, event: '发起请求' })
      return request(url, { ...init, redirect: 'error' })
    },
  })
  let receipt: object | undefined
  const receipts: object[] = []
  async function ask(system: string, prompt: string) {
    const start = performance.now()
    const result = await generateText({
      model: provider('deepseek-flash'),
      system,
      prompt,
      providerOptions: { deepseek: { thinking: { type: thinking ? 'enabled' : 'disabled' } } },
      maxRetries: 0,
      maxOutputTokens: paired ? 1536 : 384,
      abortSignal: AbortSignal.timeout(30000),
    })
    receipt = {
      ms: Math.round(performance.now() - start),
      thinking,
      model: result.response.modelId,
      usage: result.usage,
      finish: result.finishReason,
    }
    if (isScenario(experiment)) receipts.push(receipt)
    return decodeJudgment(result.text, result.finishReason)
  }
  if (isScenario(experiment)) {
    const run = scenarios[experiment]
    return run(ask, (row) => {
      record({ ...row, starts, receipts: receipts.splice(0) })
    }).catch((error) => {
      // 中断也要能核对最后一段已经返回的用量。不要输出请求、凭据或异常正文。
      if (receipts.length) record({ interrupted: true, starts, receipts })
      throw error
    })
  }
  if (experiment === 'audit') {
    for (const sample of citations) {
      const start = performance.now()
      const row = await auditCitation(sample, (input) => ask(citationSystem, JSON.stringify(input)))
      record({ ...row, starts, receipt, ms: Math.round(performance.now() - start) })
    }
    return
  }
  if (experiment === 'continuity' || experiment === 'research') {
    return continuity(experiment === 'research' ? 'research' : transfer(), ask, (row) => {
      record({ ...row, starts, receipt })
      receipt = undefined
    })
  }
  const groups =
    experiment === 'transfer'
      ? transfer()
      : Object.entries(examples()).map(([name, facts]) => ({ name, facts, now: at(1, 18, 25) }))
  const variants = {
    original: ['raw', 'example'],
    evidence: ['evidence'],
    transfer: ['example', 'evidence'],
  }
  for (const { name, facts, now } of groups) {
    for (const variant of variants[experiment]) {
      const start = performance.now()
      const turn = await review(initial(facts.owner, now), facts, now, (context) =>
        variant === 'evidence'
          ? ask(reviewSystem, JSON.stringify(timeReview(context, 'Asia/Shanghai')))
          : ask(system, prompt(context, variant === 'example')),
      )
      if (!turn) throw new Error('实验没有触发回顾')
      const outcome = settle(turn.state, facts, now, new Map())
      record({
        name,
        variant,
        starts,
        receipt,
        ms: Math.round(performance.now() - start),
        proposal: turn.output,
        review: turn.result,
        execution: outcome.result,
      })
    }
  }
}
