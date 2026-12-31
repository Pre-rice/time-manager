import type { experiments } from './comparison'
import { projectReplyCount, projectStepCount } from './projectSteps'

// 组内固定分母。实验单位有整段经历、独立条件和连续对话中的一句，不把不同单位相加。
const panel = new Map<(typeof experiments)[number], number>([
  ['contactProject', 4],
  ['contactQuiet', 4],
  ['contactProgress', 4],
  ['nextFeedback', 3],
  ['nextHandover', 3],
  ['nextTransfer', 3],
  ['projectBefore', 12],
  ['projectAfter', 12],
  ['daysNormal', 1],
  ['daysSpare', 1],
  ['daysOnce', 1],
  ['daysDown', 1],
  ['daysVague', 1],
  ['daysScope', 1],
  ['daysScopeRestored', 1],
  ['daysMixed', 2],
  ['daysInterrupted', 2],
  ['daysRestarted', 2],
  ['messageAlert', 1],
  ['messageWithdrawal', 1],
  ['intentReview', 12],
  ['reminderScope', 5],
  ['reminderQueue', 1],
  ['reminderClarification', 4],
  ['reminderRoster', 3],
  ['readingScope', 6],
  ['readingTogether', 6],
  ['togetherHandover', 4],
  ['togetherPersonal', 4],
  ['togetherRoommate', 4],
  ['rolesHandover', 4],
  ['rolesPersonal', 4],
  ['rolesRoommate', 4],
  ['recheck', 6],
  ['opportunities', 4],
  ['requirements', 12],
  ['readingWithdraw', 2],
  ['mixedControl', 2],
  ['campusChat', 4],
  ['campusFollow', 4],
  ['campusHold', 2],
])

export function score(group: (typeof experiments)[number], rows: object[]) {
  const materials = group === 'retainedSteps' || group === 'materialSteps'
  if (group === 'invitationContext' || group === 'submissionTiming' || materials) {
    const count = (visible: boolean) => {
      const results = rows.filter((r) => 'visible' in r && r.visible === visible && 'match' in r)
      if (results.length > 6) throw Error('评测规模变化，请核对版本')
      const outcomes = {
        supported: 0,
        quiet: 0,
        unwanted: 0,
        missed: 0,
        wrongQuote: 0,
        wrongStep: 0,
        invalid: 0,
        other: 0,
      }
      if (materials)
        for (const row of results) {
          if (
            'outcome' in row &&
            typeof row.outcome === 'string' &&
            Object.hasOwn(outcomes, row.outcome)
          )
            outcomes[row.outcome as keyof typeof outcomes]++
          else outcomes.other++
        }
      return {
        matches: results.filter((r) => 'match' in r && r.match === true).length,
        unreached: 6 - results.length,
        ...(materials && { outcomes }),
      }
    }
    return {
      group,
      masked: count(false),
      visible: count(true),
      ...(materials && { quality: '待逐条核对' }),
    }
  }
  if (group === 'projectSteps' || group === 'projectReplies') {
    const expected = group === 'projectSteps' ? projectStepCount : projectReplyCount
    const results = rows.filter((r) => 'routeMatch' in r)
    return {
      group,
      expected,
      unreached: expected - results.length,
      routeMatches: results.filter((r) => r.routeMatch === true).length,
      quality: '待逐条核对',
    }
  }
  const expected = panel.get(group)
  if (!expected) return
  const results = rows.filter((r) => 'match' in r)
  if (results.length > expected) throw Error('评测规模变化，请核对版本')
  const passed = results.filter((row) =>
    group.startsWith('days') ? 'complete' in row && row.complete === true : row.match === true,
  ).length
  return {
    panel: 1,
    group,
    expected,
    passed,
    failed: results.length - passed,
    unreached: expected - results.length,
    ...((group.startsWith('next') || group.startsWith('contact')) && {
      comparable: results.filter((r) => 'comparable' in r && r.comparable).length,
      baseline: results.filter((r) => 'baseline' in r && r.baseline).length,
      moreCalls: results.filter((r) => 'moreCalls' in r && r.moreCalls).length,
    }),
    ...((group === 'projectBefore' || group === 'projectAfter') && {
      invalid: results.filter((r) => 'invalid' in r && r.invalid).length,
      wrongGoal: results.filter((r) => 'wrongGoal' in r && r.wrongGoal).length,
      unwanted: results.filter((r) => 'unwanted' in r && r.unwanted).length,
      missing: results.filter((r) => 'missing' in r && r.missing).length,
      prevented: results.filter((r) => 'prevented' in r && r.prevented).length,
      lost: results.filter((r) => 'lost' in r && r.lost).length,
      missingRepeat: results.filter((r) => 'missingRepeat' in r && r.missingRepeat).length,
      ambiguous: results.filter(
        (r) => 'expected' in r && r.expected === 'unclear' && 'unwanted' in r && r.unwanted,
      ).length,
      invitationCalls: results.reduce(
        (sum, r) => sum + ('calls' in r && typeof r.calls === 'number' ? r.calls : 0),
        0,
      ),
      baselineCalls: results.reduce(
        (sum, r) =>
          sum + ('baselineCalls' in r && typeof r.baselineCalls === 'number' ? r.baselineCalls : 0),
        0,
      ),
      choices: results.filter((r) => 'clicked' in r && r.clicked).length,
      afterChoice: results.filter((r) => 'correct' in r && r.correct).length,
    }),
  }
}
