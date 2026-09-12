import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseExamArrange, parseExamDate, parseExamTimeRange } from './exam.js'
import { FudanAuthError, FudanParseError, FudanValidationError } from '../errors.js'

/**
 * 考试安排解析器的单测。
 *
 * ⚠️ fixture 是**占位结构**，不是真实响应样本（真实样本待用户提供）。
 * 这些测试验证的是行为契约：结构不符就抛错、**绝不硬编码考试时间**。
 */

function fixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../__fixtures__/${name}`, import.meta.url)), 'utf8')
}

describe('parseExamArrange —— 正常数据', () => {
  it('解析出 2 场考试，时间与时长正确', () => {
    const exams = parseExamArrange(fixture('exam-arrange.html'))
    expect(exams).toHaveLength(2)

    const math = exams.find((e) => e.title === '高等数学 A 期末考试')
    expect(math).toBeDefined()
    // 2026-06-15 08:30 北京时间 = 00:30 UTC
    expect(math?.startAt.toISOString()).toBe('2026-06-15T00:30:00.000Z')
    expect(math?.durationMin).toBe(120)
    expect(math?.location).toBe('邯郸校区 第六教学楼 201')
    expect(math?.seat).toBe('12')
    expect(math?.teachers).toEqual(['张三'])

    const linear = exams.find((e) => e.title === '线性代数 期中考试')
    // 2026-04-20 13:30 北京时间 = 05:30 UTC
    expect(linear?.startAt.toISOString()).toBe('2026-04-20T05:30:00.000Z')
    expect(linear?.durationMin).toBe(120)
  })

  it('时长由起止时刻算出，不是硬编码的 120', () => {
    const html = htmlWithRows(['<tr><td>某考试</td><td>2026-06-15</td><td>09:00-09:45</td><td>A</td><td>1</td><td>某师</td></tr>'])
    const exams = parseExamArrange(html)
    expect(exams[0]?.durationMin).toBe(45)
  })
})

describe('parseExamArrange —— logon 页必须抛认证失败', () => {
  it('SSO 跳转页 → FudanAuthError', () => {
    expect(() => parseExamArrange(fixture('logon-redirect.html'))).toThrowError(FudanAuthError)
  })
})

describe('parseExamArrange —— 结构与表头不符必须抛错（不靠猜列名继续）', () => {
  it('页面里没有 <table> → 抛错', () => {
    expect(() => parseExamArrange('<html><body>暂无考试安排</body></html>')).toThrowError(
      FudanParseError,
    )
  })

  it('表格存在但表头列名不对 → 抛错，**并把实际表头写进错误信息**', () => {
    const html = [
      '<table><thead><tr><th>名称</th><th>哪天</th><th>几点</th><th>哪儿</th><th>座</th><th>谁</th></tr></thead>',
      '<tbody><tr><td>某考试</td><td>2026-06-15</td><td>09:00-10:00</td><td>A</td><td>1</td><td>某师</td></tr></tbody></table>',
    ].join('')

    let caught: unknown
    try {
      parseExamArrange(html)
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(FudanParseError)
    const message = (caught as Error).message
    // 必须列出实际表头，人才知道该改什么
    expect(message).toContain('名称')
    expect(message).toContain('哪天')
  })

  it('有表格、有表头、但没有数据行 → 返回 []（这是「确实没有考试」，与失败不同）', () => {
    const html =
      '<table><thead><tr><th>考试名称</th><th>考试日期</th><th>考试时间</th><th>考试地点</th><th>座位号</th><th>监考教师</th></tr></thead><tbody></tbody></table>'
    expect(parseExamArrange(html)).toEqual([])
  })

  it('空响应 → 抛错', () => {
    expect(() => parseExamArrange('')).toThrowError(FudanParseError)
  })
})

describe('parseExamTimeRange —— 解析不出来绝不硬编码默认时刻', () => {
  it('`08:30-10:30` → 正确切分', () => {
    expect(parseExamTimeRange('08:30-10:30', 'p', 'a')).toEqual({
      startWallClock: '08:30',
      endWallClock: '10:30',
    })
  })

  it('`8:30~10:30`（波浪号、单位数小时）也能解析并补零', () => {
    expect(parseExamTimeRange('8:30~10:30', 'p', 'a')).toEqual({
      startWallClock: '08:30',
      endWallClock: '10:30',
    })
  })

  it('`08:30至10:30`（中文「至」）也能解析', () => {
    expect(parseExamTimeRange('08:30至10:30', 'p', 'a')).toEqual({
      startWallClock: '08:30',
      endWallClock: '10:30',
    })
  })

  it('无法识别的写法 → 抛错（**不返回 08:00-10:00**）', () => {
    let caught: unknown
    try {
      parseExamTimeRange('上午', 'p', '原始行')
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(FudanParseError)
    // 错误信息里必须说清「绝不兜底默认时刻」
    expect((caught as Error).message).toContain('默认时刻')
  })

  it('时刻超范围 → 抛错', () => {
    expect(() => parseExamTimeRange('25:00-26:00', 'p', 'a')).toThrowError(FudanValidationError)
  })
})

describe('parseExamDate', () => {
  it('`2026-06-15` 通过', () => {
    expect(parseExamDate('2026-06-15', 'p', 'a')).toBe('2026-06-15')
  })

  it('`2026年6月15日` → 抛错（说明格式与预期不同，先要样本）', () => {
    expect(() => parseExamDate('2026年6月15日', 'p', 'a')).toThrowError(FudanParseError)
  })

  it('`06/15` → 抛错', () => {
    expect(() => parseExamDate('06/15', 'p', 'a')).toThrowError(FudanParseError)
  })
})

describe('parseExamArrange —— 行内字段缺失必须抛错', () => {
  it('考试名为空 → 抛错', () => {
    const html = htmlWithRows([
      '<tr><td></td><td>2026-06-15</td><td>09:00-10:00</td><td>A</td><td>1</td><td>某师</td></tr>',
    ])
    expect(() => parseExamArrange(html)).toThrowError(/考试名称/)
  })

  it('日期写法不对 → 抛错', () => {
    const html = htmlWithRows([
      '<tr><td>某考试</td><td>6月15日</td><td>09:00-10:00</td><td>A</td><td>1</td><td>某师</td></tr>',
    ])
    expect(() => parseExamArrange(html)).toThrowError(FudanParseError)
  })

  it('跨零点的考试（23:30-01:00）→ 抛错，不替它加一天', () => {
    const html = htmlWithRows([
      '<tr><td>某考试</td><td>2026-06-15</td><td>23:30-01:00</td><td>A</td><td>1</td><td>某师</td></tr>',
    ])
    expect(() => parseExamArrange(html)).toThrowError(/跨零点/)
  })

  it('地点/座位/教师为空 → 留 null / 空数组，不编造', () => {
    const html = htmlWithRows([
      '<tr><td>某考试</td><td>2026-06-15</td><td>09:00-10:00</td><td></td><td></td><td></td></tr>',
    ])
    const exams = parseExamArrange(html)
    expect(exams[0]?.location).toBeNull()
    expect(exams[0]?.seat).toBeNull()
    expect(exams[0]?.teachers).toEqual([])
  })

  it('教师列用分隔符连接时能拆开', () => {
    const html = htmlWithRows([
      '<tr><td>某考试</td><td>2026-06-15</td><td>09:00-10:00</td><td>A</td><td>1</td><td>张三/李四、王五</td></tr>',
    ])
    expect(parseExamArrange(html)[0]?.teachers).toEqual(['张三', '李四', '王五'])
  })
})

/** 用给定的数据行拼一个完整的考试安排表 */
function htmlWithRows(rows: string[]): string {
  return [
    '<html><body><table>',
    '<thead><tr>',
    '<th>考试名称</th><th>考试日期</th><th>考试时间</th><th>考试地点</th><th>座位号</th><th>监考教师</th>',
    '</tr></thead><tbody>',
    ...rows,
    '</tbody></table></body></html>',
  ].join('')
}
