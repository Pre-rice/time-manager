import { describe, expect, it } from 'vitest'
import {
  conflictViewFrom,
  looksLikeEventRow,
  parseCalendarMarker,
  parseEventOccurrence,
  parseGoalRow,
  parseTaskRow,
  rememberOccurrenceVersions,
} from './rows.js'

/**
 * 缓存行校验与冲突视图的单测。
 *
 * 这一层合并前只在 web 侧存在（移动端整份信任自己的缓存），所以**当时没有测试**。
 * 合并后它成了三端共用的东西，必须有。
 */

const taskRow = {
  id: '00000000-0000-4000-8000-000000000001',
  title: '写测试',
  description: null,
  location: null,
  deadline: null,
  isImportant: false,
  status: 'todo',
  source: 'manual',
  externalId: null,
  userModified: false,
  missingFromSource: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

const occurrence = {
  id: 'e1@2026-03-02T01:00:00.000Z',
  sourceEventId: '00000000-0000-4000-8000-0000000000e1',
  title: '高等数学',
  description: null,
  location: '六教 201',
  type: 'class',
  isAllDay: false,
  isImportant: false,
  startAt: '2026-03-02T01:00:00.000Z',
  durationMin: 100,
  tzid: 'Asia/Shanghai',
  rrule: null,
  source: 'fudan',
  userModified: false,
  missingFromSource: false,
  parentEventId: null,
  parentTaskId: null,
}

describe('parseTaskRow / parseGoalRow：直接过契约 schema', () => {
  it('合格的行原样通过', () => {
    expect(parseTaskRow(taskRow)?.title).toBe('写测试')
  })

  it('缺字段或类型不对 → null（不返回半成品）', () => {
    expect(parseTaskRow({ ...taskRow, id: 123 })).toBeNull()
    expect(parseTaskRow({ ...taskRow, status: '不存在的状态' })).toBeNull()
    expect(parseTaskRow(null)).toBeNull()
    expect(parseTaskRow('字符串')).toBeNull()
  })

  it('枚举取值不合法 → null（防止把别的版本的状态当成本版本的认识）', () => {
    expect(parseGoalRow({ id: 'x', title: 't', currentValue: '不是数字' })).toBeNull()
  })
})

describe('parseCalendarMarker：只钉必需字段', () => {
  it('四个必需字段齐 → 通过', () => {
    expect(
      parseCalendarMarker({
        id: 'm1',
        date: '2026-10-01',
        kind: 'holiday',
        label: '国庆节',
      })?.label,
    ).toBe('国庆节')
  })

  it('少任何一个 → null', () => {
    expect(parseCalendarMarker({ id: 'm1', date: '2026-10-01', kind: 'holiday' })).toBeNull()
    expect(parseCalendarMarker({ id: 'm1', kind: 'holiday', label: 'x' })).toBeNull()
    expect(parseCalendarMarker({})).toBeNull()
  })
})

describe('parseEventOccurrence：只钉「没有它就没法渲染」的字段', () => {
  it('六个必需字段齐 → 通过', () => {
    expect(parseEventOccurrence(occurrence)?.title).toBe('高等数学')
  })

  it('少必需字段 → null', () => {
    for (const field of ['id', 'sourceEventId', 'title', 'startAt', 'durationMin', 'type']) {
      const broken = { ...occurrence, [field]: undefined }
      expect(parseEventOccurrence(broken), `去掉 ${field} 应当不合格`).toBeNull()
    }
  })

  it('**多**一个未声明字段仍然通过 —— 展开产物将来可能扩展，不该因此判废整份缓存', () => {
    const extended = { ...occurrence, 服务端新加的字段: '随便什么' }
    expect(parseEventOccurrence(extended)).not.toBeNull()
  })

  it('带 updatedAt 时把源记录版本记下来（这是提交写操作时的冲突基线）', () => {
    const seen: [string, string][] = []
    parseEventOccurrence({ ...occurrence, updatedAt: '2026-02-02T00:00:00.000Z' }, (id, at) =>
      seen.push([id, at]),
    )
    expect(seen).toEqual([[occurrence.sourceEventId, '2026-02-02T00:00:00.000Z']])
  })

  it('不带 updatedAt 时不记、也不报错（它本来就是可选的宽松字段）', () => {
    const seen: [string, string][] = []
    const parsed = parseEventOccurrence(occurrence, (id, at) => seen.push([id, at]))
    expect(parsed).not.toBeNull()
    expect(seen).toEqual([])
  })
})

describe('rememberOccurrenceVersions', () => {
  it('只记带 updatedAt 的那些，其余跳过', () => {
    const seen = new Map<string, string>()
    rememberOccurrenceVersions(
      [
        { ...occurrence, updatedAt: '2026-02-02T00:00:00.000Z' },
        { ...occurrence, sourceEventId: 'other', id: 'other@x' },
      ] as never,
      (id, at) => seen.set(id, at),
    )
    expect([...seen.keys()]).toEqual([occurrence.sourceEventId])
  })
})

describe('looksLikeEventRow：宽松判断（用于冲突响应里的服务端现值）', () => {
  it('必需三个字段在即通过', () => {
    expect(looksLikeEventRow({ id: 'a', title: 't', updatedAt: 'now' })).toBe(true)
  })

  it('缺 updatedAt → 不通过（没有版本就没法比较，不能当有效值）', () => {
    expect(looksLikeEventRow({ id: 'a', title: 't' })).toBe(false)
    expect(looksLikeEventRow(null)).toBe(false)
    expect(looksLikeEventRow([])).toBe(false)
  })
})

describe('conflictViewFrom：拿不到就如实说，不编一份差异', () => {
  const serverRow = {
    ...taskRow,
    id: 'srv',
    title: '服务端版',
    updatedAt: '2026-03-01T00:00:00.000Z',
  }
  const fallback = '2026-01-01T00:00:00.000Z'

  it('标准形状：server / client / fields 都取出来', () => {
    const view = conflictViewFrom(
      { server: serverRow, client: fallback, fields: ['title'] },
      fallback,
    )
    expect(view.server?.title).toBe('服务端版')
    expect(view.clientUpdatedAt).toBe(fallback)
    expect(view.fields).toEqual(['title'])
  })

  it('服务端把基线放在 clientUpdatedAt 里也认（契约允许两种写法）', () => {
    const view = conflictViewFrom({ server: serverRow, clientUpdatedAt: fallback }, null)
    expect(view.clientUpdatedAt).toBe(fallback)
  })

  it('details 不是对象 → server 为 null、fields 为空、客户端基线用回退值', () => {
    for (const bad of [null, undefined, '字符串', 42]) {
      const view = conflictViewFrom(bad, fallback)
      expect(view).toEqual({ server: null, clientUpdatedAt: fallback, fields: [] })
    }
  })

  it('server 形状不对 → 如实置 null，而不是硬塞进去', () => {
    const view = conflictViewFrom({ server: { 只有: '一个字段' } }, fallback)
    expect(view.server).toBeNull()
  })

  it('fields 里混进非字符串 → 只留字符串（不把 undefined 当字段名）', () => {
    const view = conflictViewFrom({ fields: ['title', 1, null, 'startAt'] }, fallback)
    expect(view.fields).toEqual(['title', 'startAt'])
  })

  it('fields 不是数组 → 空数组（判定不了就不猜）', () => {
    expect(conflictViewFrom({ fields: 'title' }, fallback).fields).toEqual([])
  })
})
