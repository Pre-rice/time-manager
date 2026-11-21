import { describe, expect, it } from 'vitest'
import { createQueryClient } from './client.js'
import { createMockApiClient } from '../mock/mockApiClient.js'
import { ApiRequestError, ContractViolationError } from '../http/errors.js'
import { MemoryStorageAdapter } from '../storage.js'
import { createClock } from '../../domain/time.js'
import { CONTRACT_SCHEMA_VERSION } from '@tm/shared/contracts'

const clock = createClock('Asia/Shanghai')
const setup = () => {
  const source = createMockApiClient(clock)
  const client = createQueryClient({ source, clock, storage: new MemoryStorageAdapter() })
  return { client, source }
}

describe('助手请求的账号边界与真实失败', () => {
  it.each(['schoolInventory', 'schoolSubmission'] as const)(
    '学校入口%s透传失败，退出后的迟到结果不能进入下个账号',
    async (method) => {
      const { client, source } = setup()
      await client.start()
      const error = new Error('学校入口真实失败')
      source.assistant[method] = async () => {
        throw error
      }
      const id = crypto.randomUUID()
      const request = () =>
        method === 'schoolInventory'
          ? client.assistant.schoolInventory('527', id, 20)
          : client.assistant.schoolSubmission(id, id, 'approve', '2026-11-17T00:00:00Z')
      await expect(request()).rejects.toBe(error)
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      source.assistant[method] = async () => {
        await held
        throw error
      }
      const rejected = expect(request()).rejects.toMatchObject({ name: 'AbortError' })
      await client.logout()
      release()
      await rejected
    },
  )
  it.each(['conversations', 'createConversation'] as const)(
    '退出后迟到的%s响应失效，不带入下个账号',
    async (method) => {
      const { client, source } = setup()
      await client.start()
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      const conversation = {
        id: crypto.randomUUID(),
        title: '旧账号主题',
        isMain: false,
        createdAt: new Date().toISOString(),
      }
      source.assistant.conversations = async () => {
        await held
        return [conversation]
      }
      source.assistant.createConversation = async () => {
        await held
        return conversation
      }
      const response =
        method === 'conversations'
          ? client.assistant.conversations()
          : client.assistant.createConversation({ title: '旧账号主题', requestId: conversation.id })
      const rejected = expect(response).rejects.toMatchObject({ name: 'AbortError' })
      await client.logout()
      release()
      await rejected
    },
  )

  it('原位编辑读取真实当前值，列表缓存不能冒充当前待办或目标', async () => {
    const { client, source } = setup()
    await client.start()
    const task = (await source.createTask({ title: '待办旧值' })).task
    const goal = (await source.createGoal({ title: '目标旧值', targetValue: 10 })).goal
    await client.refreshAll()
    await source.updateTask(task.id, { title: '待办新值', clientUpdatedAt: task.updatedAt })
    await source.updateGoal(goal.id, { currentValue: 7, clientUpdatedAt: goal.updatedAt })
    expect((await client.loadSourceTask(task.id))?.title).toBe('待办新值')
    expect((await client.loadSourceGoal(goal.id))?.currentValue).toBe(7)
  })

  it.each(['task', 'goal'] as const)(
    '退出后迟到的%s原位读取不能打开旧账号编辑器',
    async (entity) => {
      const { client, source } = setup()
      await client.start()
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      if (entity === 'task')
        source.listTasks = async () => {
          await held
          return {
            tasks: [],
            cachedAt: new Date().toISOString(),
            schemaVersion: CONTRACT_SCHEMA_VERSION,
          }
        }
      else
        source.listGoals = async () => {
          await held
          return {
            goals: [],
            cachedAt: new Date().toISOString(),
            schemaVersion: CONTRACT_SCHEMA_VERSION,
          }
        }
      const response =
        entity === 'task' ? client.loadSourceTask('old') : client.loadSourceGoal('old')
      const rejected = expect(response).rejects.toMatchObject({ name: 'AbortError' })
      await client.logout()
      release()
      await rejected
    },
  )

  it('助手401同样清除过期会话，不保留已登录状态', async () => {
    const { client, source } = setup()
    await client.start()
    source.assistant.conversation = async () => {
      throw new ApiRequestError('会话过期', { status: 401, code: 'unauthorized' })
    }
    await expect(client.assistant.conversation()).rejects.toThrow('会话过期')
    expect(client.getSnapshot().session).toMatchObject({ kind: 'ready', data: null })
  })

  it.each([false, true])('退出后迟到的助手响应不能回填旧历史（请求失败：%s）', async (failed) => {
    const { client, source } = setup()
    await client.start()
    let release!: () => void
    const held = new Promise<void>((done) => {
      release = done
    })
    source.assistant.conversation = async () => {
      await held
      if (failed) throw new Error('旧账号请求失败')
      return { tasks: [], nextBefore: null }
    }
    const response = client.assistant.conversation()
    const rejected = expect(response).rejects.toMatchObject({ name: 'AbortError' })
    await client.logout()
    release()
    await rejected
    expect(client.getSnapshot().session).toMatchObject({ kind: 'ready', data: null })
  })

  it('契约错误保持原样抛出；演示源明确拒绝假扮助手或保存凭据', async () => {
    const { client, source } = setup()
    const error = new ContractViolationError('助手响应格式错误', ['tasks字段缺失'])
    source.assistant.conversation = async () => {
      throw error
    }
    await expect(client.assistant.conversation()).rejects.toBe(error)
    await expect(client.assistant.saveCredential({ apiKey: 'not-a-real-key' })).rejects.toThrow(
      '演示',
    )
  })

  it.each(['revise', 'apply', 'edit'] as const)(
    '退出后迟到的%s结果不能进入下一个账号',
    async (method) => {
      const { client, source } = setup()
      await client.start()
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      source.assistant[method] = async () => {
        await held
        throw new Error('旧账号结果')
      }
      const id = '00000000-0000-4000-8000-000000000001'
      const version = '2026-11-02T00:00:00.000Z'
      const plan = [{ kind: 'create' as const, id, input: { title: '旧账号安排' } }]
      const operation =
        method === 'revise'
          ? client.assistant.revise(id, { plan, clientUpdatedAt: version })
          : method === 'apply'
            ? client.assistant.apply(id, version)
            : client.assistant.edit(id, { plan, message: '修改', requestId: id })
      const rejected = expect(operation).rejects.toMatchObject({ name: 'AbortError' })
      await client.logout()
      release()
      await rejected
      expect(client.getSnapshot().session).toMatchObject({ kind: 'ready', data: null })
    },
  )
})
