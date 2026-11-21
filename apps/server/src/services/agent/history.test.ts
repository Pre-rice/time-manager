import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { AgentTask } from '@tm/shared/contracts'
import { historyPage, historyRecordPart, recentHistory, recentWorkHistory } from './history.js'

function task(text: string, count = 1) {
  const id = randomUUID()
  return {
    id,
    status: 'preview' as const,
    committedAt: null,
    changedEventIds: [],
    messages: Array.from({ length: count }, (_, index) => ({
      requestId: randomUUID(),
      role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
      text: `${index}:${text}`,
    })),
    plan: [{ kind: 'create', id: randomUUID(), input: { title: '保留原始方案' } }],
  } satisfies Pick<
    AgentTask,
    'id' | 'status' | 'committedAt' | 'messages' | 'changedEventIds' | 'plan'
  >
}

describe('连续历史的上下文预算与完整续读', () => {
  it('失效记忆对应的旧摘要及做法不注入常用索引，完整历史仍可追查', () => {
    const record = {
      ...task('旧约定：报告默认英文', 2),
      summary: '沿用旧约定：报告默认英文。',
      memoryContextStale: true,
    }
    const context = recentWorkHistory([record])
    expect(JSON.stringify(context)).not.toContain('报告默认英文')
    expect(context.at(-1)!.content).toContain('memoryContextStale')
    const original = historyRecordPart(record, 0, (text) => text)
    expect(original.content).toContain('旧约定：报告默认英文')
    expect(JSON.parse(original.content).messages).toEqual([record.messages[0]])
  })

  it('最新一轮超限仍保留最近用户要求和真实状态，明确标记省略且总上下文有界', () => {
    const older = task('更早的约束')
    const latest = task('近期补充'.repeat(1_900), 4)
    const context = recentHistory([older, latest])
    expect(context.reduce((size, entry) => size + entry.content.length, 0)).toBeLessThanOrEqual(
      24_000,
    )
    const record = JSON.parse(context.at(-1)!.content)
    expect(record.id).toBe(latest.id)
    expect(record.status).toBe('preview')
    expect(record.detailsOmitted).toBe(true)
    expect(record.hasUnsavedPlan).toBe(true)
    expect(record.messageCount).toBe(4)
    expect(record.messages).toEqual([latest.messages[2]])
    expect(context.some((entry) => entry.content.includes(older.id))).toBe(true)
  })

  it('超大旧记录压缩成索引后仍保留记忆失效标记，不能把原话当现行约定', () => {
    const record = { ...task('旧要求'.repeat(7_000), 4), memoryContextStale: true }
    const page = historyPage({ tasks: [record], nextBefore: null })
    expect(page.tasks[0]).toMatchObject({
      id: record.id,
      detailsOmitted: true,
      memoryContextStale: true,
    })
    const context = recentHistory([record])
    expect(JSON.parse(context.at(-1)!.content)).toMatchObject({
      id: record.id,
      detailsOmitted: true,
      memoryContextStale: true,
    })
    let offset = 0
    do {
      const part = historyRecordPart(record, offset, (text) => text)
      expect(part).toMatchObject({ memoryContextStale: true })
      if (part.nextOffset === null) break
      offset = part.nextOffset
    } while (true)
  })

  it('历史因字符预算提前续页时，游标指向实际返回的最早记录，不漏不重', () => {
    const records = Array.from({ length: 8 }, (_, index) => task(`${index}${'字'.repeat(7_000)}`))
    const found: string[] = []
    let remaining = records
    while (remaining.length > 0) {
      const page = historyPage({ tasks: remaining, nextBefore: null })
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(22_000)
      found.unshift(...page.tasks.map((record) => record.id))
      if (page.nextBefore === null) break
      expect(page.nextBefore).toBe(page.tasks[0]!.id)
      remaining = records.slice(
        0,
        records.findIndex((record) => record.id === page.nextBefore),
      )
    }
    expect(found).toEqual(records.map((record) => record.id))
    const originalCursor = randomUUID()
    expect(historyPage({ tasks: records.slice(0, 1), nextBefore: originalCursor }).nextBefore).toBe(
      originalCursor,
    )
  })

  it('超大单轮可按位置完整重建原始内容及草稿，脱敏先于分页且错误位置明确拒绝', () => {
    const record = task('完整历史'.repeat(1_995), 4)
    const prefix = historyRecordPart(record, 0, (text) => text).content
    const bodyStart = prefix.indexOf(record.messages[0]!.text.slice(0, 100))
    const secret = 'history-secret-crossing-page-boundary'
    const insertion = 8_000 - bodyStart - Math.floor(secret.length / 2)
    record.messages[0]!.text =
      record.messages[0]!.text.slice(0, insertion) +
      secret +
      record.messages[0]!.text.slice(insertion)
    expect(
      historyRecordPart(record, 0, (text) => text).content.endsWith(
        secret.slice(0, Math.floor(secret.length / 2)),
      ),
    ).toBe(true)
    const sanitize = (text: string) => text.replaceAll(secret, '[已隐藏凭据]')
    let offset = 0
    let content = ''
    do {
      const page = historyRecordPart(record, offset, sanitize)
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(24_000)
      expect(page.offset).toBe(offset)
      content += page.content
      if (page.nextOffset === null) {
        expect(content.length).toBe(page.totalCharacters)
        break
      }
      offset = page.nextOffset
    } while (true)
    const restored = JSON.parse(content)
    expect(content).not.toContain(secret)
    expect(restored.messages).toEqual(JSON.parse(sanitize(JSON.stringify(record.messages))))
    expect(restored.unsavedPlan).toEqual(record.plan)
    expect(() => historyRecordPart(record, content.length + 100, sanitize)).toThrow(
      '记录读取位置超过总长度',
    )
    const empty = historyRecordPart(record, content.length, sanitize)
    expect(empty.content).toBe('')
    expect(empty.nextOffset).toBeNull()
  })
})
