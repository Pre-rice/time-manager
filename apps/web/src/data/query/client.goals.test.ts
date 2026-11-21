import { afterEach, describe, expect, it, vi } from 'vitest'
import { createQueryClient } from './client.js'
import type { QueryClient } from './types.js'
import { MemoryStorageAdapter } from '../storage.js'
import { createMockApiClient } from '../mock/mockApiClient.js'
import { ApiRequestError } from '../http/errors.js'
import { createClock } from '../../domain/time.js'
import type { DataSource } from '../types.js'
import type { GoalRow, ListGoalsResponse } from '@tm/shared/contracts'

const clock = createClock('Asia/Shanghai')
afterEach(() => vi.restoreAllMocks())

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

function goals(client: QueryClient): GoalRow[] {
  const state = client.getSnapshot().goals
  if (state.kind !== 'ready') throw new Error(`目标状态为 ${state.kind}`)
  return state.data
}

async function setup() {
  const source = createMockApiClient(clock)
  const client = createQueryClient({ source, clock, storage: new MemoryStorageAdapter() })
  await client.start()
  await client.createGoal({ title: '另一个目标', targetValue: 50, currentValue: 2 })
  const first = goals(client)[0]!
  const second = goals(client).at(-1)!
  return { source, client, first, second }
}

type Mutation = 'create' | 'update' | 'delete'
function holdMutation(source: DataSource, kind: Mutation, gate: Promise<void>) {
  if (kind === 'create') {
    const original = source.createGoal.bind(source)
    vi.spyOn(source, 'createGoal').mockImplementationOnce(async (...args) => {
      await gate
      return original(...args)
    })
  } else if (kind === 'update') {
    const original = source.updateGoal.bind(source)
    vi.spyOn(source, 'updateGoal').mockImplementationOnce(async (...args) => {
      await gate
      return original(...args)
    })
  } else {
    const original = source.deleteGoal.bind(source)
    vi.spyOn(source, 'deleteGoal').mockImplementationOnce(async (...args) => {
      await gate
      return original(...args)
    })
  }
}

function mutate(client: QueryClient, kind: Mutation, target: GoalRow) {
  if (kind === 'create') return client.createGoal({ title: '暂时创建', currentValue: 3 })
  if (kind === 'update') return client.updateGoal(target.id, { currentValue: 99 }, target.updatedAt)
  return client.deleteGoal(target.id, target.updatedAt)
}

describe('目标的版本与冲突', () => {
  it('后台刷新不偷换编辑基线，覆盖选择带上服务端新版本', async () => {
    const { source, client, first } = await setup()
    const server = (
      await source.updateGoal(first.id, { clientUpdatedAt: first.updatedAt, currentValue: 8 })
    ).goal
    await client.refreshAll()
    const update = vi.spyOn(source, 'updateGoal')
    expect(await client.updateGoal(first.id, { currentValue: 21 }, first.updatedAt)).toBe(false)
    expect(update.mock.calls[0]?.[1].clientUpdatedAt).toBe(first.updatedAt)
    expect(goals(client).find((row) => row.id === first.id)?.currentValue).toBe(8)
    expect(client.getSnapshot().conflicts[0]?.entity).toBe('goal')
    client.resolveConflictWithMine(0)
    await vi.waitFor(() => expect(client.getSnapshot().pendingIds).toHaveLength(0))
    expect(update.mock.calls[1]?.[1].clientUpdatedAt).toBe(server.updatedAt)
    expect(goals(client).find((row) => row.id === first.id)?.currentValue).toBe(21)
    expect(client.getSnapshot().conflicts).toHaveLength(0)
  })

  it('保留服务端版本只重读目标，不牵动待办', async () => {
    const { source, client, first } = await setup()
    await source.updateGoal(first.id, { clientUpdatedAt: first.updatedAt, currentValue: 17 })
    expect(await client.updateGoal(first.id, { currentValue: 21 }, first.updatedAt)).toBe(false)
    const taskRead = vi.spyOn(source, 'listTasks')
    client.dismissConflict(0)
    await vi.waitFor(() =>
      expect(goals(client).find((row) => row.id === first.id)?.currentValue).toBe(17),
    )
    expect(taskRead).not.toHaveBeenCalled()
  })

  it('删除冲突恢复原行，覆盖选择使用新版本重试', async () => {
    const { source, client, first } = await setup()
    const server = { ...first, updatedAt: '2026-10-28T00:00:00.000Z' }
    const original = source.deleteGoal.bind(source)
    const remove = vi
      .spyOn(source, 'deleteGoal')
      .mockRejectedValueOnce(
        new ApiRequestError('删除版本冲突', {
          status: 409,
          code: 'conflict',
          details: { server, clientUpdatedAt: first.updatedAt },
        }),
      )
      .mockImplementation(original)
    expect(await client.deleteGoal(first.id, first.updatedAt)).toBe(false)
    expect(goals(client)[0]?.id).toBe(first.id)
    client.resolveConflictWithMine(0)
    await vi.waitFor(() => expect(goals(client).some((row) => row.id === first.id)).toBe(false))
    expect(remove.mock.calls[1]?.[1]).toBe(server.updatedAt)
  })

  it('冲突未附服务端版本时先重读，不拿旧版本反复提交', async () => {
    const { source, client, first } = await setup()
    const server = (
      await source.updateGoal(first.id, { clientUpdatedAt: first.updatedAt, currentValue: 8 })
    ).goal
    const original = source.updateGoal.bind(source)
    const update = vi
      .spyOn(source, 'updateGoal')
      .mockRejectedValueOnce(
        new ApiRequestError('缺少版本详情', {
          status: 409,
          code: 'conflict',
        }),
      )
      .mockImplementation(original)
    expect(await client.updateGoal(first.id, { currentValue: 21 }, first.updatedAt)).toBe(false)
    client.resolveConflictWithMine(0)
    await vi.waitFor(() =>
      expect(goals(client).find((row) => row.id === first.id)?.currentValue).toBe(21),
    )
    expect(update.mock.calls[1]?.[1].clientUpdatedAt).toBe(server.updatedAt)
  })
})

describe('目标提交与后台读取交错', () => {
  it.each<Mutation>(['create', 'update', 'delete'])('%s 提交中刷新保持乐观结果', async (kind) => {
    const { source, client, first } = await setup()
    const gate = deferred<void>()
    holdMutation(source, kind, gate.promise)
    const writing = mutate(client, kind, first)
    const pending = client.getSnapshot().pendingIds
    const optimistic = goals(client)
    await client.refreshAll()
    expect(client.getSnapshot().pendingIds).toEqual(pending)
    expect(goals(client)).toEqual(optimistic)
    gate.resolve()
    expect(await writing).toBe(true)
    expect(client.getSnapshot().pendingIds).toHaveLength(0)
    expect(goals(client).some((row) => row.id.startsWith('temp-'))).toBe(false)
  })

  it.each(['before', 'during'])('读取在写入 %s 开始，迟到结果不能抹掉成功写入', async (when) => {
    const { source, client, first } = await setup()
    const oldResponse = await source.listGoals()
    const read = deferred<ListGoalsResponse>()
    vi.spyOn(source, 'listGoals').mockReturnValueOnce(read.promise)
    const gate = deferred<void>()
    holdMutation(source, 'update', gate.promise)
    let refreshing: ReturnType<QueryClient['refreshAll']>
    let writing: Promise<boolean>
    if (when === 'before') {
      refreshing = client.refreshAll()
      writing = mutate(client, 'update', first)
    } else {
      writing = mutate(client, 'update', first)
      refreshing = client.refreshAll()
    }
    gate.resolve()
    expect(await writing).toBe(true)
    const saved = goals(client).find((row) => row.id === first.id)
    read.resolve(oldResponse)
    await refreshing
    expect(goals(client).find((row) => row.id === first.id)).toEqual(saved)
  })

  it.each<Mutation>(['create', 'update', 'delete'])(
    '%s 失败仅回滚自身，不抹掉另一个目标的成功结果',
    async (kind) => {
      const { source, client, first, second } = await setup()
      const gate = deferred<void>()
      holdMutation(source, kind, gate.promise)
      const writing = mutate(client, kind, first)
      expect(await client.updateGoal(second.id, { currentValue: 23 }, second.updatedAt)).toBe(true)
      gate.reject(new Error('验收注入：目标写入失败'))
      expect(await writing).toBe(false)
      expect(goals(client).find((row) => row.id === second.id)?.currentValue).toBe(23)
      expect(goals(client).find((row) => row.id === first.id)).toEqual(first)
      expect(goals(client).some((row) => row.title === '暂时创建')).toBe(false)
      expect(client.getSnapshot().writeErrors.at(-1)?.message).toBe('验收注入：目标写入失败')
      expect(client.getSnapshot().pendingIds).toHaveLength(0)
    },
  )
})
