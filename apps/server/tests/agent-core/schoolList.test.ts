import { expect, it } from 'vitest'
import { reviewSubmissions, inboxStatus } from '../../src/agent-core/handoff'
import { observeSchoolList } from '../../src/agent-core/inquiry'
import { matterId } from '../../src/agent-core/submission'
import { memory, monday } from './direct'
import { blank, coverage, feed, sample, task } from './evidence'
import { owner, termId, pages, scan } from './schoolList'
import { at } from './week'

const started = monday + 1,
  ended = monday + 6
const review = (s: ReturnType<typeof memory>) => reviewSubmissions(s, owner, ended)
it('第 101 份缺状态仍能看到今天较早的关门时间，区分空课、受限、学期未标和其他学期', async () => {
  const s = memory(blank())
  await feed(s, { ...coverage, courseId: '413' })
  const seen: string[] = []
  const result = pages('', seen)
  const before = await s.load(owner)
  await observeSchoolList(s, owner, () => ended, { owner, termId, started, result })
  expect(seen).toEqual([
    '/api/v1/courses',
    '/courses2',
    '/api/v1/courses/412/assignments',
    '/assignments2',
    '/api/v1/courses/413/assignments',
  ])
  const after = await s.load(owner)
  expect(after.book.facts).toEqual(before.book.facts)
  expect(after.book.school).toEqual(before.book.school)
  expect(JSON.stringify(after)).not.toContain('不可保存')
  const v = await review(s)
  expect(v.scan?.complete).toMatchObject({
    total: 101,
    courses: [{ count: 101 }, { count: 0 }],
    restricted: 1,
    unassigned: 1,
  })
  expect(v.rows).toHaveLength(101)
  expect(v.today).toMatchObject([
    {
      title: '学术写作 · 期末论文',
      platform: '未核实',
      evidence: { due: at(1, 23), lock: at(1, 21), period: { started, ended } },
    },
  ])
  expect(v.gaps).toHaveLength(1)
  expect(v.withoutTasks).toEqual([])
  expect(v.text).toContain('入口关闭时间为 2026-12-14 21:00')
  expect(v.text).toContain('早于应交时间 2026-12-14 23:00')
  expect(v.text.match(/期末论文/g)).toHaveLength(1)
  expect(v.text).toContain('「统计学」当时未列出作业')
  expect(v.text).toContain('访问受限')
  expect(v.text).not.toMatch(/未提交|上学期|101 份作业均显示已提交/)
  const closed = await reviewSubmissions(s, owner, at(1, 21))
  expect(closed.betweenDeadlines).toMatchObject([{ platform: '未核实' }])
  expect(closed.text).toContain('平台没给出提交状态')
  expect(closed.text).not.toContain('未提交')
  expect((await inboxStatus(s, owner, ended)).submissions).toEqual(v.rows)
  expect(await s.load(owner)).toEqual(after)
  expect(await s.due(ended)).toEqual([])
})
it('第二页失败只记录缺口，保留上次完整清单，恢复后同样内容也更新时段', async () => {
  const s = memory(blank())
  const result = pages('断页')
  expect(
    await observeSchoolList(s, owner, () => started, { owner, termId, started: monday, result }),
  ).toBe('未读完')
  await expect(result).rejects.toThrow('不可保存的合成错误')
  expect((await review(s)).text).toContain('可能有遗漏')
  expect((await review(s)).rows).toEqual([])
  await scan(s, 'unsubmitted', started)
  await scan(s, '断页', started + 1)
  const v = await review(s)
  expect(v.scan).toMatchObject({ failed: true, complete: { started, total: 101 } })
  expect(v.today[0]?.platform).toBe('未提交')
  expect(v.text).toContain('可能有遗漏')
  expect(JSON.stringify(await s.load(owner))).not.toContain('不可保存')
  await scan(s, 'unsubmitted', started + 2)
  expect((await review(s)).scan).toMatchObject({
    failed: false,
    complete: { started: started + 2 },
  })
})
it('旧清单晚到，含已交的记录不覆盖逐项重开和提前，平台样本先到也不重复列出', async () => {
  for (const named of [true, false]) {
    const s = memory(blank())
    if (named) await feed(s, task)
    await feed(s, { ...sample, submitted: true })
    await feed(s, { ...sample, revision: 2, checked: started + 1, due: at(1, 18) }, started + 1)
    await scan(s, 'submitted', started, ended)
    const v = await review(s)
    expect(v.today).toMatchObject([
      { due: at(1, 18), platform: '未提交', evidence: { checked: started + 1 } },
    ])
    expect(v.unmatched).toEqual([])
    expect(v.rows).toHaveLength(101)
    expect(v.text).toContain('18:00')
    expect(v.text).not.toContain('21:00')
    await scan(s, 'submitted', started + 2, ended)
    expect((await review(s)).today).toEqual([])
    expect((await s.load(owner)).book.school?.samples[0]?.reopened).toBe(2)
  }
})
it('单项已交与翻页途中的未交矛盾，保留可能有风险的时限，读完之后再核实才解除', async () => {
  const s = memory(blank())
  await feed(s, task)
  await feed(s, { ...sample, submitted: true, checked: started }, started)
  await scan(s, 'unsubmitted', started, ended)
  const v = await review(s)
  expect(v.today).toMatchObject([
    { due: at(1, 21), platform: '未核实', evidence: { conflict: { checked: started } } },
  ])
  expect(v.text).toContain('同期清单显示未交')
  expect(v.text).not.toContain('均显示已提交')
  const closed = await reviewSubmissions(s, owner, at(1, 22))
  expect(closed.betweenDeadlines).toMatchObject([{ evidence: { conflict: { checked: started } } }])
  expect(closed.text).toContain('同期清单显示未交')
  expect(closed.text).toContain('21:00')
  expect(closed.text).toContain('23:00')
  expect(closed.text).not.toContain('12-17')
  expect(closed.text.match(/期末论文/g)).toHaveLength(1)
  await feed(s, { ...sample, submitted: true, checked: ended + 1, revision: 2 }, ended + 1)
  const later = await reviewSubmissions(s, owner, ended + 1)
  expect(later.today).toEqual([])
  expect(later.gaps).toEqual([])
})
it('一份逐项记录不在本次清单中，不因清单内全交就隐去时限', async () => {
  const s = memory(blank())
  const extra = { ...task, assignmentId: '500', title: '读书报告' }
  await feed(s, extra)
  await feed(s, { ...sample, assignmentId: '500', due: at(1, 19) })
  await scan(s, 'submitted', started)
  const v = await review(s)
  expect(v.today).toMatchObject([{ title: '学术写作 · 读书报告', outsideList: true }])
  expect(v.text).toContain('19:00')
  expect(v.text).toContain('未出现在这次清单中')
  expect(v.text).not.toContain('均显示已提交')
})
it('清单更新不能把缺失或新枚举状态猜成未交，不能把旧的已交沿用到新清单', async () => {
  const s = memory(blank())
  await feed(s, task)
  await feed(s, { ...sample, submitted: true })
  await scan(s, 'pending_review', started)
  expect((await review(s)).today[0]?.platform).toBe('未核实')
  await scan(s, 'unsubmitted', started + 1)
  expect((await review(s)).today[0]?.platform).toBe('未提交')
  await feed(s, { ...task, revision: 2 }, ended)
  const v = await review(s)
  expect(v.today[0]?.platform).toBe('未核实')
  expect(v.gaps).toEqual([{ matterId: matterId(task), reason: '没有查阅授权' }])
})
it('拒绝混账号、混学期、重复、未来和乱序输入，换学期后不沿用旧清单', async () => {
  const s = memory(blank())
  await scan(s, 'unsubmitted', started)
  const before = await s.load(owner)
  const result = await pages('submitted')
  const input = { owner, termId, started: started + 1, result: Promise.resolve(result) }
  for (const change of [
    { owner: 'another' },
    { termId: 'other' },
    { started: ended + 1 },
    {
      result: Promise.resolve({
        ...result,
        assignments: [...result.assignments, result.assignments[0]!],
      }),
    },
    {
      result: Promise.resolve({
        ...result,
        courses: result.courses.map((c) => ({ ...c, term: null })),
      }),
    },
  ]) {
    await expect(
      observeSchoolList(s, owner, () => ended, { ...input, ...change }),
    ).rejects.toThrow()
  }
  expect(await scan(s, 'submitted', monday, ended)).toBe('未采用')
  expect(await s.load(owner)).toEqual(before)
  await observeSchoolList(s, owner, () => ended, { ...input, termId: '31', result: pages('断页') })
  expect((await review(s)).rows).toEqual([])
})
