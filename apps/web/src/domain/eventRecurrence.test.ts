import { describe, expect, it } from 'vitest'
import { expandOccurrences } from '@tm/shared/recurrence'
import type { EventRow } from '@tm/shared/contracts'
import { createClock } from './time.js'
import {
  buildRepeat,
  endSummary,
  formatIcsUtc,
  freqLabel,
  occurrenceIndexOf,
  parseRepeat,
  repeatSummary,
  seriesIdentity,
  weekdayCodeOf,
  type RepeatState,
} from './eventRecurrence.js'

/**
 * 「重复」那一行的换算测试。
 *
 * 这一层的错**不会报错**，只会让用户排出来的次数与他想的不一样，
 * 所以每条都得钉住。重点三条：
 *   1. `RDATE` / `EXDATE` 附加行在重建时必须原样保留（丢了就是丢数据）
 *   2. 「到某天截止」的 `UNTIL` 真的**含那一天**（实测展开，不是只看字符串）
 *   3. 界面上表达不了的规则（无穷、`FREQ=YEARLY`、带 `DTSTART` 的历史数据）
 *      必须落成 `custom` 而不是被硬套进某个预设
 */

const clock = createClock('Asia/Shanghai')
const TZID = 'Asia/Shanghai'

/** 2026-09-14 是周一 */
const MONDAY = '2026-09-14'

function state(partial: Partial<RepeatState>): RepeatState {
  return {
    freq: 'weekly',
    bydays: ['MO'],
    end: { kind: 'count', count: 10 },
    startDate: MONDAY,
    extras: [],
    raw: null,
    ...partial,
  }
}

/** 造一条源记录交给展开器（只用到五个字段） */
function source(
  rrule: string | null,
  startAtIso: string,
): Pick<EventRow, 'id' | 'startAt' | 'durationMin' | 'rrule' | 'tzid'> {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    startAt: startAtIso,
    durationMin: 95,
    rrule,
    tzid: TZID,
  }
}

describe('频率与结束逻辑：界面 ↔ RRULE', () => {
  it('五档频率各自生成正确的 RRULE（周级带 BYDAY）', () => {
    expect(buildRepeat(state({ freq: 'none' }), clock)).toBeNull()
    expect(buildRepeat(state({ freq: 'daily' }), clock)).toBe('RRULE:FREQ=DAILY;COUNT=10')
    expect(buildRepeat(state({ freq: 'weekly' }), clock)).toBe(
      'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=10',
    )
    expect(buildRepeat(state({ freq: 'biweekly' }), clock)).toBe(
      'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO;COUNT=10',
    )
    expect(buildRepeat(state({ freq: 'monthly' }), clock)).toBe('RRULE:FREQ=MONTHLY;COUNT=10')
  })

  it('周几多选按「一→日」排序，与点击顺序无关', () => {
    const a = buildRepeat(state({ bydays: ['FR', 'MO', 'WE'] }), clock)
    const b = buildRepeat(state({ bydays: ['WE', 'FR', 'MO'] }), clock)
    expect(a).toBe('RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=10')
    expect(a).toBe(b)
  })

  it('每周一天都没选 → 抛错，不替用户猜一天', () => {
    expect(() => buildRepeat(state({ bydays: [] }), clock)).toThrow(/至少要选一个日子/)
  })

  it('次数不是正整数 → 抛错', () => {
    expect(() => buildRepeat(state({ end: { kind: 'count', count: 0 } }), clock)).toThrow(
      /不小于 1 的整数/,
    )
    expect(() => buildRepeat(state({ end: { kind: 'count', count: 2.5 } }), clock)).toThrow(
      /不小于 1 的整数/,
    )
  })

  it('往返：生成的规则解析回来还是同一份状态', () => {
    for (const s of [
      state({ freq: 'daily' }),
      state({ freq: 'weekly', bydays: ['MO', 'TH'] }),
      state({ freq: 'biweekly', bydays: ['SU'] }),
      state({ freq: 'monthly' }),
      state({ freq: 'weekly', end: { kind: 'until', date: '2026-11-16' } }),
    ]) {
      const built = buildRepeat(s, clock)
      const back = parseRepeat(built, s.startDate, clock)
      expect(back.freq).toBe(s.freq)
      // `BYDAY` 只对周级有意义：每天 / 每月上的 bydays 是残留值，不参与生成
      if (s.freq === 'weekly' || s.freq === 'biweekly') {
        expect(back.bydays).toEqual(s.bydays)
      }
      expect(back.end).toEqual(s.end)
    }
  })
})

describe('「到某天截止」真的含那一天（实测展开，不看字符串）', () => {
  it('截止日当天的发生算在内，次日的不算', () => {
    const startAt = clock.fromBusinessDateTime(MONDAY, 10 * 60)
    const rrule = buildRepeat(
      state({ bydays: ['MO'], end: { kind: 'until', date: '2026-11-16' } }),
      clock,
    )
    expect(rrule).toContain('UNTIL=')

    const occurrences = expandOccurrences(source(rrule, startAt.toISOString()), {
      start: clock.fromBusinessDateTime(MONDAY, 0),
      end: clock.fromBusinessDateTime('2026-12-31', 0),
    })
    const days = occurrences.map((o) => clock.businessDate(o.startAt))
    // 9/14 起每周一，到 11/16 共 10 次；11/23 不能出现
    expect(days[0]).toBe(MONDAY)
    expect(days[days.length - 1]).toBe('2026-11-16')
    expect(days).toHaveLength(10)
  })

  it('formatIcsUtc 写的是 UTC 形态（RFC 5545 对 UNTIL 的要求）', () => {
    // 与 `buildRepeat` 同一算法：业务日结束那一刻 = 次日 00:00 减 1 秒
    const nextDayStart = clock.businessDayRange('2026-11-16').end
    const end = new Date(nextDayStart.getTime() - 1000)
    expect(clock.formatTime(end)).toBe('23:59')
    expect(formatIcsUtc(end)).toBe('20261116T155959Z')
  })
})

describe('附加行原样保留（丢了就是丢数据）', () => {
  const withExdate = `RRULE:FREQ=WEEKLY;BYDAY=WE;COUNT=16\nEXDATE:20260930T073000Z`

  it('解析时把 EXDATE 收进 extras，不并进规则主体', () => {
    const parsed = parseRepeat(withExdate, '2026-09-16', clock)
    expect(parsed.freq).toBe('weekly')
    expect(parsed.bydays).toEqual(['WE'])
    expect(parsed.extras).toEqual(['EXDATE:20260930T073000Z'])
  })

  it('改了频率再回写，EXDATE 仍在（这是「改一次重复就丢掉停课」那个 bug 的反面）', () => {
    const parsed = parseRepeat(withExdate, '2026-09-16', clock)
    const rebuilt = buildRepeat({ ...parsed, freq: 'biweekly' }, clock)
    expect(rebuilt).toBe('RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=WE;COUNT=16\nEXDATE:20260930T073000Z')
  })

  it('没动过规则时原样回写（含 EXDATE 的规则也能保存）', () => {
    const parsed = parseRepeat(withExdate, '2026-09-16', clock)
    expect(buildRepeat(parsed, clock)).toBe(withExdate)
  })
})

describe('界面上表达不了的规则一律 custom（不硬套预设）', () => {
  const cases: [string, string][] = [
    ['无穷规则（既无 COUNT 也无 UNTIL）', 'RRULE:FREQ=WEEKLY;BYDAY=MO'],
    ['FREQ=YEARLY', 'RRULE:FREQ=YEARLY;COUNT=3'],
    ['WEEKLY 但 INTERVAL=3', 'RRULE:FREQ=WEEKLY;INTERVAL=3;BYDAY=MO;COUNT=3'],
    ['带 DTSTART 的历史数据', 'DTSTART:20260914T100000+0800\nRRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=3'],
    ['COUNT 与 UNTIL 同时存在', 'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=3;UNTIL=20261116T155959Z'],
    ['不认识的键（BYMONTHDAY）', 'RRULE:FREQ=MONTHLY;BYMONTHDAY=14;COUNT=3'],
    ['每天却带 BYDAY', 'RRULE:FREQ=DAILY;BYDAY=MO;COUNT=3'],
    ['两个 RRULE 行', 'RRULE:FREQ=DAILY;COUNT=3\nRRULE:FREQ=WEEKLY;COUNT=3'],
  ]

  for (const [name, rule] of cases) {
    it(`${name} → custom，且原样回写`, () => {
      const parsed = parseRepeat(rule, MONDAY, clock)
      expect(parsed.freq).toBe('custom')
      expect(buildRepeat(parsed, clock)).toBe(rule)
    })
  }

  it('custom 的摘要如实说「自定义规则 / 自定义结束」，不编次数', () => {
    const parsed = parseRepeat('RRULE:FREQ=YEARLY;COUNT=3', MONDAY, clock)
    expect(seriesIdentity(parsed)).toBe('自定义规则 · 自定义结束')
  })
})

describe('摘要文案', () => {
  it('频率框只写「每周」，摘要里带周几', () => {
    const s = state({ freq: 'weekly', bydays: ['MO'] })
    expect(freqLabel(s.freq)).toBe('每周')
    expect(repeatSummary(s)).toBe('每周一')
    expect(seriesIdentity(s)).toBe('每周一 · 共 10 次')
  })

  it('每两周 / 每天 / 每月', () => {
    expect(repeatSummary(state({ freq: 'biweekly', bydays: ['MO'] }))).toBe('每两周的周一')
    expect(repeatSummary(state({ freq: 'daily' }))).toBe('每天')
    expect(repeatSummary(state({ freq: 'monthly' }))).toBe('每月')
  })

  it('结束逻辑两种文案', () => {
    expect(endSummary(state({ end: { kind: 'count', count: 10 } }))).toBe('共 10 次')
    expect(endSummary(state({ end: { kind: 'until', date: '2026-11-16' } }))).toBe('到 11月16日')
  })
})

describe('星期码', () => {
  it('日期串 → BYDAY，不受运行环境时区影响', () => {
    expect(weekdayCodeOf('2026-09-14')).toBe('MO')
    expect(weekdayCodeOf('2026-09-19')).toBe('SA')
    expect(weekdayCodeOf('2026-09-20')).toBe('SU')
  })
})

describe('「第几次发生」', () => {
  it('从源记录首发算起，而不是当前窗口里的下标', () => {
    const startAt = clock.fromBusinessDateTime(MONDAY, 10 * 60).toISOString()
    const src = source('RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=10', startAt)
    // 第 1 次就是首发
    expect(occurrenceIndexOf(src, startAt)).toBe(1)
    // 第 4 次 = 首发后三周
    const fourth = clock.fromBusinessDateTime('2026-10-05', 10 * 60).toISOString()
    expect(occurrenceIndexOf(src, fourth)).toBe(4)
  })

  it('EXDATE 排掉的那一次不计入次数（序号按实际发生算）', () => {
    const startAt = clock.fromBusinessDateTime('2026-09-16', 15 * 60 + 30)
    const skipped = clock.fromBusinessDateTime('2026-09-30', 15 * 60 + 30)
    const rrule = `RRULE:FREQ=WEEKLY;BYDAY=WE;COUNT=16\nEXDATE:${formatIcsUtc(skipped)}`
    const src = source(rrule, startAt.toISOString())
    // 10/07 是 9/16 之后的第 4 个周三，但 9/30 被排除了 → 它是第 3 次
    expect(
      occurrenceIndexOf(src, clock.fromBusinessDateTime('2026-10-07', 15 * 60 + 30).toISOString()),
    ).toBe(3)
  })

  it('没有重复规则 / 锚点对不上 → 抛错，不返回一个编出来的序号', () => {
    const startAt = clock.fromBusinessDateTime(MONDAY, 10 * 60).toISOString()
    expect(() => occurrenceIndexOf(source(null, startAt), startAt)).toThrow(/没有重复规则/)
    const src = source('RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=10', startAt)
    // 周二不是这条规则的任何一次
    const tuesday = clock.fromBusinessDateTime('2026-09-15', 10 * 60).toISOString()
    expect(() => occurrenceIndexOf(src, tuesday)).toThrow(/对不上/)
  })
})
