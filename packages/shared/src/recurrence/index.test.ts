import { describe, expect, it } from 'vitest'
import {
  applyExceptions,
  expandOccurrences,
  fixedOffsetSegmentFor,
  RecurrenceError,
  retimeSeriesRule,
} from './index.js'
import type { ExpansionWindow, OccurrenceException } from './index.js'
import type { EventRow } from '../contracts/index.js'

/**
 * 重复展开的单测。
 *
 * 这些用例针对的是**铁律里那几条最容易悄悄违反的地方**：
 *   - 周次不连续时丢发生次数（旧项目 `rrule=None` 就是这么干的）
 *   - 只比起点、漏掉「跨窗口边界」的日程
 *   - 解析失败时返回空数组而不是抛错
 *   - 展开结果非单调 / 有重复却静默去重
 */

type ExpandableEvent = Pick<EventRow, 'id' | 'startAt' | 'durationMin' | 'rrule' | 'tzid'>

const EVENT_ID = '11111111-2222-3333-4444-555555555555'

function event(overrides: Partial<ExpandableEvent> = {}): ExpandableEvent {
  return {
    id: EVENT_ID,
    startAt: '2026-03-02T01:00:00.000Z', // 北京时间 2026-03-02（周一）09:00
    durationMin: 90,
    rrule: null,
    tzid: 'Asia/Shanghai',
    ...overrides,
  }
}

function window(startIso: string, endIso: string): ExpansionWindow {
  return { start: new Date(startIso), end: new Date(endIso) }
}

/** 把展开结果转成便于断言的 UTC ISO 列表 */
function starts(result: { startAt: Date }[]): string[] {
  return result.map((r) => r.startAt.toISOString())
}

describe('系列同日改钟点', () => {
  const range = window('2026-03-01T00:00:00Z', '2026-03-24T00:00:00Z')
  const retime = (source: ExpandableEvent) => ({
    ...source,
    startAt: '2026-03-02T02:00:00.000Z',
    rrule: retimeSeriesRule(source, 3_600_000),
  })

  it('EXDATE 跟随规则钟点，独立补入及其排除保留原实际时刻', () => {
    const source = event({
      rrule:
        'RRULE:FREQ=WEEKLY;COUNT=4\nEXDATE:20260309T010000Z,20260312T090000Z\nRDATE:20260312T090000Z,20260319T090000Z',
    })
    expect(starts(expandOccurrences(retime(source), range))).toEqual([
      '2026-03-02T02:00:00.000Z',
      '2026-03-16T02:00:00.000Z',
      '2026-03-19T09:00:00.000Z',
      '2026-03-23T02:00:00.000Z',
    ])
  })

  it('截止恰好为末次原钟点时，改晚仍保留那一天', () => {
    const source = event({ rrule: 'RRULE:FREQ=WEEKLY;UNTIL=20260316T010000Z' })
    expect(starts(expandOccurrences(retime(source), range))).toEqual([
      '2026-03-02T02:00:00.000Z',
      '2026-03-09T02:00:00.000Z',
      '2026-03-16T02:00:00.000Z',
    ])
  })

  it('同一时刻既被规则生成又被补入和排除，改钟点不能复活原补入项', () => {
    const source = event({
      rrule: 'RRULE:FREQ=WEEKLY;COUNT=3\nEXDATE:20260309T010000Z\nRDATE:20260309T010000Z',
    })
    expect(starts(expandOccurrences(retime(source), range))).toEqual([
      '2026-03-02T02:00:00.000Z',
      '2026-03-16T02:00:00.000Z',
    ])
  })

  it('冲突的 DTSTART 明确报错，迁移不能偷偷清掉', () => {
    expect(() =>
      retime(event({ rrule: 'DTSTART:20260303T090000+0800\nRRULE:FREQ=WEEKLY;COUNT=3' })),
    ).toThrow('不是同一时刻')
  })
})

// ─────────────────────────────────────────────────────────────────────────────

describe('expandOccurrences —— ① 不重复 + 与窗口相交', () => {
  it('起点落在窗口内 → 返回 1 条', () => {
    const result = expandOccurrences(
      event(),
      window('2026-03-02T00:00:00.000Z', '2026-03-03T00:00:00.000Z'),
    )
    expect(starts(result)).toEqual(['2026-03-02T01:00:00.000Z'])
    expect(result[0]?.durationMin).toBe(90)
  })

  it('**从窗口前一天开始、延续进窗口**的日程属于本窗口（只比起点会漏掉它）', () => {
    // 北京 3/1 23:00 开始，时长 180 分钟 → 到 3/2 02:00，跨进 3/2 这一天
    const spanning = event({ startAt: '2026-03-01T15:00:00.000Z', durationMin: 180 })
    const result = expandOccurrences(
      spanning,
      window('2026-03-01T16:00:00.000Z', '2026-03-02T16:00:00.000Z'),
    )
    expect(starts(result)).toEqual(['2026-03-01T15:00:00.000Z'])
  })

  it('结束时刻**恰好等于**窗口起点 → 不相交（半开区间）', () => {
    // 09:00 起、90 分钟 → 10:30 结束。窗口从 10:30 开始
    const result = expandOccurrences(
      event(),
      window('2026-03-02T02:30:00.000Z', '2026-03-03T00:00:00.000Z'),
    )
    expect(result).toEqual([])
  })

  it('起点**恰好等于**窗口终点 → 不相交（半开区间）', () => {
    const result = expandOccurrences(
      event(),
      window('2026-03-01T00:00:00.000Z', '2026-03-02T01:00:00.000Z'),
    )
    expect(result).toEqual([])
  })
})

describe('expandOccurrences —— ② 完全在窗口外', () => {
  it('窗口在日程之前 → []', () => {
    const result = expandOccurrences(
      event(),
      window('2026-02-01T00:00:00.000Z', '2026-02-02T00:00:00.000Z'),
    )
    expect(result).toEqual([])
  })

  it('窗口在日程之后 → []', () => {
    const result = expandOccurrences(
      event(),
      window('2026-04-01T00:00:00.000Z', '2026-04-02T00:00:00.000Z'),
    )
    expect(result).toEqual([])
  })
})

describe('expandOccurrences —— ③ 时间字段为 null', () => {
  it('startAt 与 durationMin 都是 null → []（合法状态，不是错误）', () => {
    const result = expandOccurrences(
      event({ startAt: null, durationMin: null }),
      window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
    )
    expect(result).toEqual([])
  })

  it('startAt 与 durationMin 都是 null、但带 rrule → 仍是 []（没有首发时刻可展开）', () => {
    const result = expandOccurrences(
      event({ startAt: null, durationMin: null, rrule: 'RRULE:FREQ=WEEKLY;COUNT=3' }),
      window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
    )
    expect(result).toEqual([])
  })

  it('只有 startAt 没有 durationMin → 抛错，不猜缺失的那一半', () => {
    expect(() =>
      expandOccurrences(
        event({ durationMin: null }),
        window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
      ),
    ).toThrowError(RecurrenceError)
  })

  it('只有 durationMin 没有 startAt → 抛错', () => {
    expect(() =>
      expandOccurrences(
        event({ startAt: null }),
        window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
      ),
    ).toThrowError(/必须成对出现/)
  })
})

describe('expandOccurrences —— ④ 周次连续', () => {
  it('COUNT=16 的每周一课程，在覆盖全学期的窗口里返回 16 次', () => {
    const result = expandOccurrences(
      event({ rrule: 'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=16' }),
      window('2026-02-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'),
    )
    expect(result).toHaveLength(16)
    // 第一次是首发，最后一次是第 16 周（3/2 起算 15 周后 = 6/15）
    expect(starts(result)[0]).toBe('2026-03-02T01:00:00.000Z')
    expect(starts(result).at(-1)).toBe('2026-06-15T01:00:00.000Z')
  })

  it('窗口只覆盖其中两周 → 只返回那两次（不全量枚举）', () => {
    const result = expandOccurrences(
      event({ rrule: 'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=16' }),
      window('2026-03-16T00:00:00.000Z', '2026-03-31T00:00:00.000Z'),
    )
    expect(starts(result)).toEqual([
      '2026-03-16T01:00:00.000Z',
      '2026-03-23T01:00:00.000Z',
      '2026-03-30T01:00:00.000Z',
    ])
  })

  it('INTERVAL=2（每两周）相位正确', () => {
    const result = expandOccurrences(
      event({ rrule: 'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO;COUNT=4' }),
      window('2026-02-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'),
    )
    expect(starts(result)).toEqual([
      '2026-03-02T01:00:00.000Z',
      '2026-03-16T01:00:00.000Z',
      '2026-03-30T01:00:00.000Z',
      '2026-04-13T01:00:00.000Z',
    ])
  })
})

describe('expandOccurrences —— ⑤ 周次不连续（**次数绝不能丢**）', () => {
  it('1-8 周 + 10-16 周：用 COUNT=16 + EXDATE 排除第 9 周，返回 15 次', () => {
    // 首发 3/2（第 1 周），第 9 周是 4/27，第 16 周是 6/15
    const result = expandOccurrences(
      event({
        rrule: 'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=16\nEXDATE:20260427T090000+0800',
      }),
      window('2026-02-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'),
    )

    const list = starts(result)
    expect(list).toHaveLength(15) // 16 减 1 —— 旧项目这里会只剩 1 次
    expect(list).not.toContain('2026-04-27T01:00:00.000Z')
    // 第 8 周与第 10 周必须都还在
    expect(list).toContain('2026-04-20T01:00:00.000Z') // 第 8 周
    expect(list).toContain('2026-05-04T01:00:00.000Z') // 第 10 周
    expect(list[0]).toBe('2026-03-02T01:00:00.000Z')
    expect(list.at(-1)).toBe('2026-06-15T01:00:00.000Z')
  })

  it('完全不规律的周次用 RDATE 显式列出，一次不少', () => {
    // 第 1、3、7、11 周 = 3/2、3/16、4/13、5/11
    const result = expandOccurrences(
      event({
        rrule:
          'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=1\n' +
          'RDATE:20260316T090000+0800,20260413T090000+0800,20260511T090000+0800',
      }),
      window('2026-02-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'),
    )
    expect(starts(result)).toEqual([
      '2026-03-02T01:00:00.000Z',
      '2026-03-16T01:00:00.000Z',
      '2026-04-13T01:00:00.000Z',
      '2026-05-11T01:00:00.000Z',
    ])
  })

  it('无穷规则（无 COUNT / UNTIL）能正常返回，不卡死', () => {
    const started = Date.now()
    const result = expandOccurrences(
      event({ rrule: 'RRULE:FREQ=WEEKLY;BYDAY=MO' }),
      window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
    )
    const elapsed = Date.now() - started
    expect(starts(result)).toEqual([
      '2026-03-02T01:00:00.000Z',
      '2026-03-09T01:00:00.000Z',
      '2026-03-16T01:00:00.000Z',
      '2026-03-23T01:00:00.000Z',
      '2026-03-30T01:00:00.000Z',
    ])
    expect(elapsed).toBeLessThan(2_000)
  })
})

describe('expandOccurrences —— ⑥ 跨月 / 跨年窗口', () => {
  it('每天重复、跨月窗口 → 天数正确（2026-03 有 31 天）', () => {
    const result = expandOccurrences(
      event({ startAt: '2026-03-01T01:00:00.000Z', rrule: 'RRULE:FREQ=DAILY' }),
      window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
    )
    expect(result).toHaveLength(31)
  })

  it('每天重复、跨年窗口 → 2026-12-15 到 2027-01-15 共 32 天', () => {
    const result = expandOccurrences(
      event({ startAt: '2026-12-15T01:00:00.000Z', rrule: 'RRULE:FREQ=DAILY' }),
      window('2026-12-15T00:00:00.000Z', '2027-01-16T00:00:00.000Z'),
    )
    expect(result).toHaveLength(32)
    expect(starts(result)[0]).toBe('2026-12-15T01:00:00.000Z')
    expect(starts(result).at(-1)).toBe('2027-01-15T01:00:00.000Z')
  })

  it('跨年窗口里，窗口起点前开始但延续进来的那次发生也要有', () => {
    // 12/31 23:30（北京）起、时长 120 分钟 → 延续到 1/1 01:30，属于 1/1 这一天
    const result = expandOccurrences(
      event({ startAt: '2026-12-31T15:30:00.000Z', durationMin: 120, rrule: 'RRULE:FREQ=YEARLY' }),
      window('2026-12-31T16:00:00.000Z', '2027-01-01T16:00:00.000Z'),
    )
    expect(starts(result)).toEqual(['2026-12-31T15:30:00.000Z'])
  })
})

describe('expandOccurrences —— ⑦ 非法规则一律抛错（不返回 []）', () => {
  it('垃圾规则串 → 抛错，且错误里带原始规则', () => {
    const bad = 'RRULE:THIS IS NOT A RULE'
    let caught: unknown
    try {
      expandOccurrences(
        event({ rrule: bad }),
        window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
      )
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(RecurrenceError)
    expect(String((caught as Error).message)).toContain(bad)
    expect((caught as RecurrenceError).rrule).toBe(bad)
  })

  it('空字符串 rrule → 抛错', () => {
    expect(() =>
      expandOccurrences(
        event({ rrule: '' }),
        window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
      ),
    ).toThrowError(RecurrenceError)
  })

  it('没有 FREQ 的规则 → 抛错', () => {
    expect(() =>
      expandOccurrences(
        event({ rrule: 'RRULE:COUNT=5' }),
        window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
      ),
    ).toThrowError(/FREQ/)
  })

  it('FREQ=SECONDLY → 抛错（日程场景无意义，且会拖死展开）', () => {
    expect(() =>
      expandOccurrences(
        event({ rrule: 'RRULE:FREQ=SECONDLY' }),
        window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
      ),
    ).toThrowError(/SECONDLY/)
  })

  it('无法识别的小节 → 抛错（库会静默忽略它，那会让存的与生效的不一致）', () => {
    expect(() =>
      expandOccurrences(
        event({ rrule: 'RRULE:FREQ=WEEKLY;COUNT=3\nX-BOGUS:1' }),
        window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
      ),
    ).toThrowError(/X-BOGUS/)
  })

  it('两行 DTSTART → 抛错（库会静默取第一个）', () => {
    expect(() =>
      expandOccurrences(
        event({
          rrule:
            'DTSTART:20260302T090000+0800\nDTSTART:20260309T090000+0800\nRRULE:FREQ=WEEKLY;COUNT=3',
        }),
        window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
      ),
    ).toThrowError(/两行 DTSTART/)
  })

  it('DTSTART 用了命名时区 → 抛错（契约是固定偏移）', () => {
    expect(() =>
      expandOccurrences(
        event({ rrule: 'DTSTART;TZID=Asia/Shanghai:20260302T090000\nRRULE:FREQ=WEEKLY;COUNT=3' }),
        window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
      ),
    ).toThrowError(/命名时区/)
  })
})

describe('expandOccurrences —— ⑧ 规则自带 DTSTART 时必须与 start_at 一致', () => {
  it('DTSTART 与 start_at 是同一时刻 → 正常展开', () => {
    const result = expandOccurrences(
      event({ rrule: 'DTSTART:20260302T090000+0800\nRRULE:FREQ=WEEKLY;COUNT=3' }),
      window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
    )
    expect(starts(result)).toEqual([
      '2026-03-02T01:00:00.000Z',
      '2026-03-09T01:00:00.000Z',
      '2026-03-16T01:00:00.000Z',
    ])
  })

  it('DTSTART 与 start_at 不是同一时刻 → 抛错，不静默按某种解释跑', () => {
    expect(() =>
      expandOccurrences(
        // 规则说 10:00，记录说 09:00
        event({ rrule: 'DTSTART:20260302T100000+0800\nRRULE:FREQ=WEEKLY;COUNT=3' }),
        window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
      ),
    ).toThrowError(/不是同一时刻/)
  })

  it('DTSTART 用 Z 结尾（UTC）且时刻相同 → 偏移不符，抛错（拦住「静默漂移 8 小时」那条路）', () => {
    expect(() =>
      expandOccurrences(
        // 20260302T010000Z 就是 09:00 北京，时刻相同但偏移是 +00:00
        event({ rrule: 'DTSTART:20260302T010000Z\nRRULE:FREQ=WEEKLY;COUNT=3' }),
        window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
      ),
    ).toThrowError(/偏移/)
  })

  it('DTSTART 不带任何时区信息 → 抛错', () => {
    expect(() =>
      expandOccurrences(
        event({ rrule: 'DTSTART:20260302T090000\nRRULE:FREQ=WEEKLY;COUNT=3' }),
        window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
      ),
    ).toThrowError(/DTSTART 没有时区信息/)
  })

  it('DTSTART 是根本不存在的日期（2 月 30 日）→ 抛错，且指到具体日程', () => {
    expect(() =>
      expandOccurrences(
        event({ rrule: 'DTSTART:20260230T090000+0800\nRRULE:FREQ=WEEKLY;COUNT=3' }),
        window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
      ),
    ).toThrowError(/DTSTART 是一个不存在的时刻/)
  })
})

describe('expandOccurrences —— ⑨ 有夏令时的时区一律抛错', () => {
  it('America/New_York → RecurrenceError（固定偏移段表达不了跳变）', () => {
    expect(() =>
      expandOccurrences(
        event({
          tzid: 'America/New_York',
          // 美东 3/8 发生夏令时跳变，窗口跨过它
          startAt: '2026-03-01T14:00:00.000Z',
          rrule: 'RRULE:FREQ=WEEKLY;COUNT=4',
        }),
        window('2026-03-01T00:00:00.000Z', '2026-05-01T00:00:00.000Z'),
      ),
    ).toThrowError(/偏移跳变/)
  })

  it('非法 tzid → 抛错（不兜底成 UTC）', () => {
    expect(() =>
      expandOccurrences(
        event({ tzid: 'Not/AZone', rrule: 'RRULE:FREQ=WEEKLY;COUNT=3' }),
        window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
      ),
    ).toThrowError(/非法时区标识/)
  })
})

describe('expandOccurrences —— ⑩ 展开结果单调递增、无重复', () => {
  it('密集规则（每天 + 多天）结果严格递增', () => {
    const result = expandOccurrences(
      event({ rrule: 'RRULE:FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR;COUNT=40' }),
      window('2026-02-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'),
    )
    const list = starts(result)
    expect(list.length).toBeGreaterThan(0)
    const sortedUnique = [...new Set(list)].sort()
    expect(list).toEqual(sortedUnique)
  })

  it('多次调用的结果稳定一致（无隐藏状态）', () => {
    const e = event({ rrule: 'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=16\nEXDATE:20260427T090000+0800' })
    const w = window('2026-02-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z')
    expect(starts(expandOccurrences(e, w))).toEqual(starts(expandOccurrences(e, w)))
  })
})

describe('expandOccurrences —— ⑪ 实测发现的三处「库静默丢数据」必须被挡住', () => {
  it('多行 RDATE 会被库静默丢弃 —— 本模块合并成一行，取值一个不少', () => {
    // 实测：`RDATE:A` + `RDATE:B` 两行时，库**只用第一行**，B 被静默丢掉。
    const result = expandOccurrences(
      event({
        rrule:
          'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=1\n' +
          'RDATE:20260316T090000+0800\n' +
          'RDATE:20260413T090000+0800\n' +
          'RDATE:20260511T090000+0800',
      }),
      window('2026-02-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'),
    )
    expect(starts(result)).toEqual([
      '2026-03-02T01:00:00.000Z',
      '2026-03-16T01:00:00.000Z',
      '2026-04-13T01:00:00.000Z',
      '2026-05-11T01:00:00.000Z',
    ])
  })

  it('多行 EXDATE 同样会被库静默丢弃 —— 合并后全部生效', () => {
    const result = expandOccurrences(
      event({
        rrule:
          'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=5\n' +
          'EXDATE:20260316T090000+0800\n' +
          'EXDATE:20260330T090000+0800',
      }),
      window('2026-02-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'),
    )
    expect(starts(result)).toEqual([
      '2026-03-02T01:00:00.000Z',
      '2026-03-09T01:00:00.000Z',
      '2026-03-23T01:00:00.000Z',
    ])
  })

  it('EXDATE;VALUE=DATE → 抛错（实测：库完全忽略它，被排除的那次照样出现且不报错）', () => {
    expect(() =>
      expandOccurrences(
        event({ rrule: 'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=3\nEXDATE;VALUE=DATE:20260316' }),
        window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
      ),
    ).toThrowError(/VALUE=DATE/)
  })

  it('RDATE;VALUE=DATE → 抛错（实测：库会替你编出当天 00:00，属于造值）', () => {
    expect(() =>
      expandOccurrences(
        event({ rrule: 'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=1\nRDATE;VALUE=DATE:20260316' }),
        window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
      ),
    ).toThrowError(/VALUE=DATE/)
  })

  it('EXRULE → 抛错（实测：库静默忽略，写入方会以为排除了、实际没排除）', () => {
    expect(() =>
      expandOccurrences(
        event({ rrule: 'RRULE:FREQ=WEEKLY;COUNT=3\nEXRULE:FREQ=WEEKLY;COUNT=1' }),
        window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
      ),
    ).toThrowError(/EXRULE/)
  })

  it('折行（续行以空格开头）→ 抛错（实测：库不处理折行，续行被静默当作未知小节丢掉）', () => {
    expect(() =>
      expandOccurrences(
        event({ rrule: 'RRULE:FREQ=WEEKLY;COUNT=3\n EXDATE:20260316T090000+0800' }),
        window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
      ),
    ).toThrowError(/折行/)
  })

  it('RDATE / EXDATE 不带偏移 → 抛错（隐式继承 DTSTART 时区太容易漂移）', () => {
    expect(() =>
      expandOccurrences(
        event({ rrule: 'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=1\nRDATE:20260316T090000' }),
        window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
      ),
    ).toThrowError(/RDATE 没有时区信息/)
  })

  it('RDATE 用 Z 写法（UTC）→ 接受，因为它显式声明了时刻', () => {
    const result = expandOccurrences(
      // 20260316T010000Z 就是北京 09:00
      event({ rrule: 'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=1\nRDATE:20260316T010000Z' }),
      window('2026-02-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'),
    )
    expect(starts(result)).toEqual(['2026-03-02T01:00:00.000Z', '2026-03-16T01:00:00.000Z'])
  })

  it('RDATE 早于 DTSTART 也会被算进来（实测库不按时间过滤），本模块照实返回', () => {
    const result = expandOccurrences(
      event({ rrule: 'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=2\nRDATE:20260101T090000+0800' }),
      window('2025-12-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
    )
    // 1/1（RDATE 来的）与 3/2、3/9（规则来的），按时间升序
    expect(starts(result)).toEqual([
      '2026-01-01T01:00:00.000Z',
      '2026-03-02T01:00:00.000Z',
      '2026-03-09T01:00:00.000Z',
    ])
  })

  it('RDATE 用 `+08:00[+08:00]` 形式（库自己 toString 出来的）也能解析', () => {
    const result = expandOccurrences(
      event({
        rrule: 'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=1\nRDATE:20260316T090000+08:00[+08:00]',
      }),
      window('2026-02-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'),
    )
    expect(starts(result)).toEqual(['2026-03-02T01:00:00.000Z', '2026-03-16T01:00:00.000Z'])
  })

  it('RDATE / EXDATE 带命名时区参数 → 抛错（与固定偏移契约冲突）', () => {
    expect(() =>
      expandOccurrences(
        event({
          rrule: 'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=3\nEXDATE;TZID=Asia/Shanghai:20260316T090000',
        }),
        window('2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
      ),
    ).toThrowError(/命名时区/)
  })
})

describe('fixedOffsetSegmentFor', () => {
  it('Asia/Shanghai → +08:00', () => {
    expect(
      fixedOffsetSegmentFor(
        'Asia/Shanghai',
        new Date('2026-03-01T00:00:00.000Z'),
        new Date('2026-07-01T00:00:00.000Z'),
      ),
    ).toBe('+08:00')
  })

  it('America/New_York 跨夏令时 → 抛 RecurrenceError', () => {
    expect(() =>
      fixedOffsetSegmentFor(
        'America/New_York',
        new Date('2026-03-01T00:00:00.000Z'),
        new Date('2026-07-01T00:00:00.000Z'),
      ),
    ).toThrowError(RecurrenceError)
  })

  it('America/New_York 全年（含两次跳变）→ 也抛错', () => {
    expect(() =>
      fixedOffsetSegmentFor(
        'America/New_York',
        new Date('2026-01-01T00:00:00.000Z'),
        new Date('2027-01-01T00:00:00.000Z'),
      ),
    ).toThrowError(RecurrenceError)
  })

  it('UTC → +00:00', () => {
    expect(
      fixedOffsetSegmentFor(
        'UTC',
        new Date('2026-03-01T00:00:00.000Z'),
        new Date('2026-07-01T00:00:00.000Z'),
      ),
    ).toBe('+00:00')
  })

  it('非法 tzid → 抛错（不是 RecurrenceError，是配置错误）', () => {
    expect(() =>
      fixedOffsetSegmentFor(
        'Not/AZone',
        new Date('2026-03-01T00:00:00.000Z'),
        new Date('2026-07-01T00:00:00.000Z'),
      ),
    ).toThrowError(/非法时区标识/)
  })
})

describe('expandOccurrences —— 长时间日程配稀疏规则（补窗上界必须取两者较大者）', () => {
  it('时长 90 天的日程配每年一次：窗口起点之后才开始的那次不算，跨进来的那次要算', () => {
    // 首发 2026-01-01（北京 09:00），时长 90 天 → 结束 4/1
    // 窗口 3/1 – 4/15：这次发生的起点在窗口之前，但相交
    const result = expandOccurrences(
      event({
        startAt: '2026-01-01T01:00:00.000Z',
        durationMin: 90 * 24 * 60,
        rrule: 'RRULE:FREQ=YEARLY',
      }),
      window('2026-03-01T00:00:00.000Z', '2026-04-15T00:00:00.000Z'),
    )
    expect(starts(result)).toEqual(['2026-01-01T01:00:00.000Z'])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// applyExceptions —— 例外行合并（2026-09-14 新增，「只改这一次」的地基）
// ─────────────────────────────────────────────────────────────────────────────

/** 每周一 09:00（北京），共 3 次：3/2、3/9、3/16 */
function weeklyThrice() {
  return expandOccurrences(
    event({ rrule: 'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=3' }),
    window('2026-02-01T00:00:00.000Z', '2026-05-01T00:00:00.000Z'),
  )
}

function exception(overrides: Partial<OccurrenceException> = {}): OccurrenceException {
  const anchor = new Date('2026-03-09T01:00:00.000Z') // 第 2 次
  return {
    id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    recurrenceAt: anchor,
    cancelled: false,
    startAt: anchor,
    durationMin: 90,
    ...overrides,
  }
}

describe('applyExceptions —— ① 没有例外', () => {
  it('原样返回，且每次发生的 exceptionId 都是 null', () => {
    const result = applyExceptions(weeklyThrice(), [])
    expect(starts(result.occurrences)).toEqual([
      '2026-03-02T01:00:00.000Z',
      '2026-03-09T01:00:00.000Z',
      '2026-03-16T01:00:00.000Z',
    ])
    expect(result.staleExceptionIds).toEqual([])
    expect(result.occurrences.every((o) => o.exceptionId === null)).toBe(true)
  })

  it('展开本身就填好了 recurrenceAt = startAt（不靠 applyExceptions 补）', () => {
    for (const occurrence of weeklyThrice()) {
      expect(occurrence.recurrenceAt.toISOString()).toBe(occurrence.startAt.toISOString())
      expect(occurrence.exceptionId).toBeNull()
    }
  })
})

describe('applyExceptions —— ② 取消一次', () => {
  /*
   * ⚠️ **2026-09-17 起口径变了：取消的那一次不再消失，而是「照样返回 + 打上 `cancelled` 标记」。**
   *
   * 为什么改：以前它在结果里**直接不见**，于是三端**根本不知道它存在** ——
   * 界面上做不出「恢复这一次」，用户按了「这一次不上了」就**再也回不来**。
   *
   * 这两条用例原来是断言「消失」的。**没有删掉它们，而是改成了相反方向** ——
   * 这样「取消态必须看得见」这件事才有东西钉着。
   */
  it('那一次**照样返回**、带上 cancelled 标记，其余两次不受影响', () => {
    const result = applyExceptions(weeklyThrice(), [exception({ cancelled: true })])
    expect(starts(result.occurrences)).toEqual([
      '2026-03-02T01:00:00.000Z',
      '2026-03-09T01:00:00.000Z',
      '2026-03-16T01:00:00.000Z',
    ])
    expect(result.occurrences.map((o) => o.cancelled)).toEqual([false, true, false])
    expect(result.staleExceptionIds).toEqual([])

    // ⚠️ 保留的是**那一次发生原本的时刻与时长**，不是取消那条例外行的 ——
    // 例外行的 startAt / durationMin 都是 null（它只表达"不上"，不表达"什么时候"），
    // 拿它的值会直接违反契约的「时长必须为正」。
    const cancelledOne = result.occurrences[1]
    expect(cancelledOne?.startAt.toISOString()).toBe('2026-03-09T01:00:00.000Z')
    expect(cancelledOne?.durationMin).toBe(90)
    // 它挂着那条例外行的 id，所以客户端知道「要恢复就删这一条」
    expect(cancelledOne?.exceptionId).toBe(exception().id)
  })

  it('取消**只影响那一次** —— 另外两次的 cancelled 是 false、exceptionId 仍是 null', () => {
    const result = applyExceptions(weeklyThrice(), [exception({ cancelled: true })])
    expect(result.occurrences.map((o) => o.exceptionId)).toEqual([null, exception().id, null])
    expect(result.occurrences.filter((o) => o.cancelled)).toHaveLength(1)
  })
})

describe('applyExceptions —— ③ 改一次（挪时间）', () => {
  it('时刻换成例外行的，但 recurrenceAt（锚点）仍是**原始**时刻', () => {
    const result = applyExceptions(weeklyThrice(), [
      exception({ startAt: new Date('2026-03-09T06:00:00.000Z'), durationMin: 45 }),
    ])
    expect(starts(result.occurrences)).toEqual([
      '2026-03-02T01:00:00.000Z',
      '2026-03-09T06:00:00.000Z', // 挪到了 14:00（北京）
      '2026-03-16T01:00:00.000Z',
    ])
    // ⚠️ 这一条是「挪走一次之后 occurrenceId 不变」的依据
    expect(result.occurrences[1]?.recurrenceAt.toISOString()).toBe('2026-03-09T01:00:00.000Z')
    expect(result.occurrences[1]?.durationMin).toBe(45)
    expect(result.occurrences[1]?.exceptionId).toBe(exception().id)
  })

  it('**再合并一次仍然匹配得上** —— 锚点用的是原始时刻，不是「第几次」', () => {
    const once = applyExceptions(weeklyThrice(), [
      exception({ startAt: new Date('2026-03-09T06:00:00.000Z') }),
    ])
    const twice = applyExceptions(once.occurrences, [
      exception({ startAt: new Date('2026-03-09T09:00:00.000Z') }),
    ])
    expect(starts(twice.occurrences)).toEqual([
      '2026-03-02T01:00:00.000Z',
      '2026-03-09T09:00:00.000Z',
      '2026-03-16T01:00:00.000Z',
    ])
    expect(twice.staleExceptionIds).toEqual([])
  })

  it('按**序号**匹配会错 —— 用锚点就不会（第 1 次被取消后，「第 2 次」这个词已经变了）', () => {
    const result = applyExceptions(weeklyThrice(), [
      exception({ recurrenceAt: new Date('2026-03-02T01:00:00.000Z'), cancelled: true }),
      exception({
        id: 'ffffffff-1111-2222-3333-444444444444',
        recurrenceAt: new Date('2026-03-09T01:00:00.000Z'),
        startAt: new Date('2026-03-09T06:00:00.000Z'),
      }),
    ])
    // 取消的是 3/2（照样返回、带标记），改的是 3/9（挪到 14:00 北京）
    // —— 两者各按各的锚点生效，互不影响。三条都在。
    expect(starts(result.occurrences)).toEqual([
      '2026-03-02T01:00:00.000Z',
      '2026-03-09T06:00:00.000Z',
      '2026-03-16T01:00:00.000Z',
    ])
    expect(result.occurrences.map((o) => o.cancelled)).toEqual([true, false, false])
  })
})

describe('applyExceptions —— ④ 锚点对不上（必须报出来，不许吞）', () => {
  it('锚点不在发生列表里 → 那条 id 进 staleExceptionIds，发生列表一条不少', () => {
    const result = applyExceptions(weeklyThrice(), [
      exception({ recurrenceAt: new Date('2026-04-06T01:00:00.000Z') }),
    ])
    expect(result.occurrences).toHaveLength(3)
    expect(result.staleExceptionIds).toEqual([exception().id])
  })

  it('对得上的不报、对不上的才报', () => {
    const good = exception()
    const bad = exception({
      id: 'ffffffff-1111-2222-3333-444444444444',
      recurrenceAt: new Date('2026-04-06T01:00:00.000Z'),
    })
    const result = applyExceptions(weeklyThrice(), [good, bad])
    expect(result.staleExceptionIds).toEqual([bad.id])
  })
})

describe('applyExceptions —— ⑤ 数据错误不猜', () => {
  it('同一次发生上挂了两条例外行 → 抛错（不替它选哪条算数）', () => {
    expect(() =>
      applyExceptions(weeklyThrice(), [
        exception(),
        exception({ id: 'ffffffff-1111-2222-3333-444444444444' }),
      ]),
    ).toThrowError(/同一次发生上挂了多条例外行/)
  })

  it('两次发生在同一个时刻是合法的（不会和上一条混淆）', () => {
    const twoAtSameTime = [
      { startAt: new Date('2026-03-02T01:00:00.000Z'), durationMin: 90 },
      { startAt: new Date('2026-03-02T01:00:00.000Z'), durationMin: 30 },
    ].map((o) => ({ ...o, recurrenceAt: o.startAt, exceptionId: null, cancelled: false }))
    const result = applyExceptions(twoAtSameTime, [])
    expect(result.occurrences).toHaveLength(2)
  })
})
