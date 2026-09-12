import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  extractSemestersJson,
  parseSemesters,
  stripTrailingCommas,
} from './semesters.js'
import { FudanAuthError, FudanParseError, FudanValidationError } from '../errors.js'

/**
 * 学期日期解析器的单测。
 *
 * ⚠️ fixture 是**占位结构**，不是真实响应样本。
 *
 * 这组测试的重点只有一件事：**学期起始日是「第几周」的唯一依据，绝不能估算。**
 * 旧项目的 `compute_semester_start()` 就是估算出来的，已确认是事故源头。
 */

function fixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../__fixtures__/${name}`, import.meta.url)), 'utf8')
}

describe('parseSemesters —— 正常数据', () => {
  it('从课表页里解析出 2 个学期', () => {
    const semesters = parseSemesters(fixture('course-table.html'))
    expect(semesters).toHaveLength(2)

    expect(semesters[0]).toEqual({
      id: 'PLACEHOLDER-SEMESTER',
      name: '2025-2026学年第二学期',
      startDate: '2026-03-02',
      endDate: '2026-06-21',
      weekCount: 16,
    })

    expect(semesters[1]?.startDate).toBe('2025-09-15')
    expect(semesters[1]?.weekCount).toBe(17)
  })

  it('fixture 里带尾随逗号（教务页面是手写 JS 字面量）也能解析', () => {
    // 这是真实现象：页面不是 JSON.stringify 的输出，允许尾随逗号。
    // fixture 里的形态是 `JSON.parse(\n  '[…]',\n)` —— 字符串后面跟了一个逗号。
    expect(fixture('course-table.html')).toContain("]',")
    expect(() => parseSemesters(fixture('course-table.html'))).not.toThrow()
  })

  it('`JSON.parse(…,` 结尾带尾随逗号、且跨多行（fixture 的实际形态）也能解析', () => {
    const html = [
      '<script>',
      '  var semesters = JSON.parse(',
      `    '[{"id":"S1","name":"某学期","startDate":"2026-03-02","endDate":"2026-06-21","weekCount":16}]',`,
      '  )',
      '</script>',
    ].join('\n')
    const semesters = parseSemesters(html)
    expect(semesters).toHaveLength(1)
    expect(semesters[0]?.startDate).toBe('2026-03-02')
  })

  it('**注释里出现的同名文本不会被当成取值**', () => {
    // 课表页的 HTML 注释里常写着 `var semesters = JSON.parse(...)` 这类说明，
    // 不跳注释的搜索会先命中它，报出的错还完全对不上原因。
    const html = [
      '<!-- 关键是保留 `var semesters = JSON.parse(...)` 这一段的结构 -->',
      '<script>var semesters = JSON.parse(\'[{"id":"S1","name":"某学期","startDate":"2026-03-02","endDate":"2026-06-21"}]\');</script>',
    ].join('\n')
    const semesters = parseSemesters(html)
    expect(semesters[0]?.id).toBe('S1')
  })
})

describe('parseSemesters —— logon 页必须抛认证失败', () => {
  it('SSO 跳转页 → FudanAuthError', () => {
    expect(() => parseSemesters(fixture('logon-redirect.html'))).toThrowError(FudanAuthError)
  })
})

describe('parseSemesters —— 找不到 semesters 绝不估算日期', () => {
  it('页面里没有 `var semesters` → 抛错', () => {
    let caught: unknown
    try {
      parseSemesters('<html><body>课表页但没有学期变量</body></html>')
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(FudanParseError)
    expect((caught as Error).message).toContain('绝不估算')
  })

  it('空响应 → 抛错', () => {
    expect(() => parseSemesters('')).toThrowError(FudanParseError)
  })

  it('semesters 是空数组 → 抛错（「一个学期都没有」不等于「没有学期」）', () => {
    expect(() => parseSemesters('<script>var semesters = [];</script>')).toThrowError(
      FudanValidationError,
    )
  })

  it('semesters 不是数组 → 抛错', () => {
    expect(() => parseSemesters('<script>var semesters = {"a":1};</script>')).toThrowError(
      FudanParseError,
    )
  })
})

describe('parseSemesters —— 字段缺失与不合理取值', () => {
  function htmlWith(json: string): string {
    return `<script>var semesters = JSON.parse('${json.replace(/'/g, "\\'")}');</script>`
  }

  it('缺 startDate → 抛错并指明字段名', () => {
    const json = '[{"id":"S1","name":"某学期","endDate":"2026-06-21"}]'
    expect(() => parseSemesters(htmlWith(json))).toThrowError(/startDate/)
  })

  it('缺 id → 抛错并指明字段名', () => {
    const json = '[{"name":"某学期","startDate":"2026-03-02","endDate":"2026-06-21"}]'
    expect(() => parseSemesters(htmlWith(json))).toThrowError(/id/)
  })

  it('结束日早于起始日 → 抛错（会让全学期的课都错位）', () => {
    const json = '[{"id":"S1","name":"某学期","startDate":"2026-06-21","endDate":"2026-03-02"}]'
    expect(() => parseSemesters(htmlWith(json))).toThrowError(FudanValidationError)
  })

  it('日期不存在（2 月 30 日）→ 抛错', () => {
    const json = '[{"id":"S1","name":"某学期","startDate":"2026-02-30","endDate":"2026-06-21"}]'
    expect(() => parseSemesters(htmlWith(json))).toThrowError(/不存在的日期/)
  })

  it('日期写法不是 YYYY-MM-DD → 抛错', () => {
    const json = '[{"id":"S1","name":"某学期","startDate":"2026/03/02","endDate":"2026-06-21"}]'
    expect(() => parseSemesters(htmlWith(json))).toThrowError(FudanParseError)
  })

  it('缺 weekCount → 留 null（不猜一个数）', () => {
    const json = '[{"id":"S1","name":"某学期","startDate":"2026-03-02","endDate":"2026-06-21"}]'
    const semesters = parseSemesters(htmlWith(json))
    expect(semesters[0]?.weekCount).toBeNull()
  })

  it('weekCount 是 0 → 抛错', () => {
    const json =
      '[{"id":"S1","name":"某学期","startDate":"2026-03-02","endDate":"2026-06-21","weekCount":0}]'
    expect(() => parseSemesters(htmlWith(json))).toThrowError(FudanValidationError)
  })
})

describe('extractSemestersJson', () => {
  it('抠出 JSON.parse(...) 里的内容', () => {
    const html = `<script>var semesters = JSON.parse('[{"id":"A"}]');</script>`
    expect(extractSemestersJson(html)).toBe('[{"id":"A"}]')
  })

  it('也接受直接字面量写法', () => {
    const html = `<script>var semesters = [{"id":"A"}];</script>`
    expect(extractSemestersJson(html)).toBe('[{"id":"A"}]')
  })

  it('两种都不是 → 抛错', () => {
    const html = `<script>var semesters = fetchSomething();</script>`
    expect(() => extractSemestersJson(html)).toThrowError(FudanParseError)
  })
})

describe('stripTrailingCommas —— 只去格式噪音，不改数据', () => {
  it('去掉数组与对象里的尾随逗号', () => {
    expect(stripTrailingCommas('[{"a":1},]')).toBe('[{"a":1}]')
    expect(stripTrailingCommas('{"a":1,}')).toBe('{"a":1}')
  })

  it('**不动字符串内部的 ,] 与 ,}**（那是数据，不是噪音）', () => {
    expect(stripTrailingCommas('{"a":"x,]y"}')).toBe('{"a":"x,]y"}')
    expect(stripTrailingCommas('{"a":"x,}y"}')).toBe('{"a":"x,}y"}')
  })

  it('转义引号不会让扫描错位', () => {
    expect(stripTrailingCommas('{"a":"he said \\"x,]\\"",}')).toBe('{"a":"he said \\"x,]\\""}')
  })

  it('正常的 JSON 原样返回', () => {
    const json = '[{"a":[1,2],"b":{"c":3}}]'
    expect(stripTrailingCommas(json)).toBe(json)
  })
})
