import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseCourseTablePage } from './course-table-page.js'
import { FudanParseError } from '../errors.js'

function fixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../__fixtures__/${name}`, import.meta.url)), 'utf8')
}

const html = fixture('course-table-page.html')

describe('parseCourseTablePage', () => {
  it('解出一段真正的 JSON 学期列表（含从 JS 字符串里反转义的那一步）', () => {
    const page = parseCourseTablePage(html)

    expect(page.semesters).toHaveLength(3)
    expect(page.semesters[0]).toEqual({
      id: '527',
      name: '2026-2027学年1学期', // fixture 里写的是 \u5B66… 这样的转义
      startDate: '2026-09-06',
      endDate: '2027-01-09',
      weekCount: null, // 周次表要另外取，见 fetch.ts
    })
    expect(page.semesters[1]?.id).toBe('505')
    expect(page.semesters[2]?.id).toBe('504')
  })

  it('★ 当前学期取自 `currentSemester.id`（真实页面的 <option> 一个都不带 selected）', () => {
    const page = parseCourseTablePage(html)
    expect(page.currentSemesterId).toBe('527') // 嵌套的 calendarAssoc.id=1 被「能对上学期列表」筛掉
    expect(page.personId).toBe('900003')
    expect(page.studentIds).toEqual(['900002'])
    expect(page.weekStartOnSunday).toBe(true)
  })

  it('currentSemester 的 id 对不上学期列表，且没有 selected → 抛错（不替它挑一个）', () => {
    const broken = html.replace("'id':527", "'id':999")
    expect(() => parseCourseTablePage(broken)).toThrowError(/判断不出当前是哪个学期/)
  })

  it('有 selected 时也能认出当前学期（老版本的兜底路径）', () => {
    const withSelected = html
      .replace("'id':527", "'id':999")
      .replace('<option value="505">', '<option value="505" selected="selected">')
    expect(parseCourseTablePage(withSelected).currentSemesterId).toBe('505')
  })

  it('currentSemester 里两个 id 都能对上学期列表 → 抛错（有歧义不挑）', () => {
    // 把学期 504 改成 id=1 —— 这样 `currentSemester` 里嵌套的 calendarAssoc.id=1
    // 也变成了「能对上学期列表」的候选，出现歧义
    const ambiguous = html.replace('\\"id\\":504', '\\"id\\":1')
    expect(ambiguous).not.toBe(html)
    expect(() => parseCourseTablePage(ambiguous)).toThrowError(/都能对上学期列表/)
  })

  it('缺 var semesters → 抛错并带上原文片段，而不是当成「没有学期」', () => {
    // ⚠️ 用 replaceAll：fixture 的**说明注释**里也写着同一段文本，
    //    只替换第一处会打在注释上，脚本里那份还在（`parseCourseTablePage`
    //    会先剔掉注释，所以那个测试就假通过了）
    const broken = html.replaceAll('var semesters = JSON.parse(', 'var other = null; //(')
    expect(() => parseCourseTablePage(broken)).toThrowError(FudanParseError)
    expect(() => parseCourseTablePage(broken)).toThrowError(/找不到/)
  })

  it('semesters 里的 JSON 坏了 → 抛错（不是静默返回空列表）', () => {
    const broken = html.replace('\\"id\\":527', '\\"id\\":')
    expect(() => parseCourseTablePage(broken)).toThrowError(/不是合法 JSON/)
  })
})
