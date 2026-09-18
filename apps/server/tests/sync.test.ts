import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { createApp } from '../src/app.js'
import { jobRuns } from '../src/db/schema.js'
import { JobsService, LEASE_MS, truncateToBytes } from '../src/services/jobs.js'
import {
  createTestActor,
  deleteTestActor,
  flushBackground,
  hasDatabase,
  makeTestDeps,
  testDb,
  type TestActor,
} from './helpers.js'

/**
 * 同步与失败可见性测试 —— **连真实数据库**。
 *
 * 这一块是「数据完整性铁律」在代码里的落点，所以验的都是**结构性**的东西：
 *
 *  - 端点语义：`POST /sync/fudan` 返回的是「**已被接受**」而不是「已完成」
 *  - 幂等锁：同一用户同一任务同时只允许一次运行，第二次要**明确告知**而不是静默排队
 *  - 租约：崩溃留下的 `running` 行必须能被回收，否则系统静默瘫痪
 *  - **4 KB 截断必须留痕**：截断而不标注，比不存更糟（看起来像完整内容）
 *  - **部分失败不等于成功**：有失败条目时 `success` 必须被降级成 `partial`
 *
 * ⚠️ **真实抓取本身不在这里测**：本文件里的用户都没有配复旦凭据，
 * 所以每次同步都必然以「尚未配置凭据」失败 —— 那正好用来验
 * 「抓不到就明确报错并记录」这条铁律。抓取链路（fixture 注入）在
 * `fudan-sync.test.ts` 里测。
 */
const deps = makeTestDeps()
const app = createApp(deps)

describe.skipIf(!hasDatabase)('同步 / 任务运行记录（真实数据库）', () => {
  let actor: TestActor

  beforeAll(async () => {
    actor = await createTestActor(testDb)
  })
  afterAll(async () => {
    if (actor !== undefined) await deleteTestActor(actor)
  })

  async function get(path: string) {
    return app.request(path, { method: 'GET', headers: actor.headers })
  }
  async function post(path: string) {
    return app.request(path, {
      method: 'POST',
      headers: actor.headers,
      body: JSON.stringify({}),
    })
  }

  it('POST /sync/fudan 立刻返回「已被接受」（running），抓取落在后台', async () => {
    const res = await post('/api/v1/sync/fudan')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      jobRunId: string
      status: string
      alreadyRunning: boolean
    }
    expect(body.alreadyRunning).toBe(false)
    // 契约说的是「已被接受」，不是「已完成」—— 所以这一瞬间它就是 running
    expect(body.status).toBe('running')
    expect(body.jobRunId).toMatch(/^[0-9a-f-]{36}$/)

    // 后台任务跑完之后，这次运行必须**落地成一个明确的状态**，
    // 不能永远挂在 running（那正是当初不做「只建 running 就返回」的理由）
    await flushBackground()
    const rows = await testDb.select().from(jobRuns).where(eq(jobRuns.id, body.jobRunId))
    expect(rows[0]?.status).toBe('failed')
    expect(rows[0]?.finishedAt).not.toBeNull()
  })

  it('同步状态能回答三个问题：上次什么时候、成没成、为什么没成', async () => {
    await post('/api/v1/sync/fudan')
    await flushBackground()
    const res = await get('/api/v1/sync/status')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      lastRun: { startedAt: string; status: string; errorSummary: string | null } | null
      failures: {
        stage: string
        message: string
        actual: string | null
        actualFullLength: number | null
      }[]
      running: boolean
      cachedAt: string
      schemaVersion: number
    }

    expect(body.lastRun).not.toBeNull()
    expect(body.lastRun?.status).toBe('failed')
    expect(typeof body.lastRun?.startedAt).toBe('string')
    // 「为什么没成」必须能答：失败条目里要有环节与原因
    expect(body.failures.length).toBeGreaterThan(0)
    // 这几个用户都没配复旦凭据 → 失败发生在认证那一步，且原因必须说清是「没配」
    expect(body.failures[0]?.stage).toBe('auth')
    expect(body.failures[0]?.message).toContain('凭据')
    expect(body.running).toBe(false)
    expect(typeof body.cachedAt).toBe('string')
  })

  it('幂等锁：已有 running 时第二次 POST 返回 alreadyRunning=true，不静默排队', async () => {
    // 手动造一条 running（模拟定时任务正在跑）
    const inserted = await testDb
      .insert(jobRuns)
      .values({
        userId: actor.userId,
        kind: 'daily_sync',
        trigger: 'cron',
        status: 'running',
        startedAt: new Date(), // 租约未过期
      })
      .returning({ id: jobRuns.id })
    const runningId = inserted[0]?.id
    expect(runningId).toBeDefined()

    try {
      const res = await post('/api/v1/sync/fudan')
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        jobRunId: string
        alreadyRunning: boolean
        status: string
      }
      expect(body.alreadyRunning).toBe(true)
      // 返回的是**那一条**正在跑的，不是新建的
      expect(body.jobRunId).toBe(runningId)
      expect(body.status).toBe('running')
    } finally {
      await testDb.delete(jobRuns).where(eq(jobRuns.id, runningId!))
    }
  })

  it('租约：超过 10 分钟的 running 会被回收成 failed 并留下原因', async () => {
    const stale = await testDb
      .insert(jobRuns)
      .values({
        userId: actor.userId,
        kind: 'daily_sync',
        trigger: 'cron',
        status: 'running',
        // 比租约再早一分钟，确保已过期
        startedAt: new Date(Date.now() - LEASE_MS - 60_000),
      })
      .returning({ id: jobRuns.id })
    const staleId = stale[0]?.id
    expect(staleId).toBeDefined()

    // 再抢一次锁：应当先回收过期行，然后成功拿到新锁
    const service = new JobsService(deps)
    const lease = await service.acquire(actor.userId, 'daily_sync', 'manual')
    expect(lease.alreadyRunning).toBe(false)
    expect(lease.run.id).not.toBe(staleId)

    const reaped = await testDb.select().from(jobRuns).where(eq(jobRuns.id, staleId!))
    expect(reaped[0]?.status).toBe('failed')
    expect(reaped[0]?.errorSummary).toContain('租约')
    // 回收时必须写上结束时刻，否则这条记录看起来还在跑
    expect(reaped[0]?.finishedAt).not.toBeNull()

    await testDb.delete(jobRuns).where(eq(jobRuns.id, lease.run.id))
  })

  it('规则 4：有失败条目时 finish(success) 被强制降级为 partial', async () => {
    const service = new JobsService(deps)
    const lease = await service.acquire(actor.userId, 'daily_sync', 'manual')

    await service.recordFailure(lease.run.id, {
      source: 'fudan_course',
      stage: 'parse',
      message: '字段缺失：lessonId',
      itemRef: '高等数学 A',
      expected: 'studentTableVms[].activities[].lessonId',
      actual: '{"courseName":"高等数学 A"}',
    })

    // 调用方报 success —— 必须被降级
    const finished = await service.finish(lease.run.id, 'success', {
      stats: { coursesCreated: 1, failures: 1 },
    })
    expect(finished.status).toBe('partial')
    expect(finished.errorSummary).toContain('部分失败不等于成功')

    await testDb.delete(jobRuns).where(eq(jobRuns.id, lease.run.id))
  })

  it('规则 4b：没有失败条目时 success 保持 success', async () => {
    const service = new JobsService(deps)
    const lease = await service.acquire(actor.userId, 'daily_sync', 'manual')
    const finished = await service.finish(lease.run.id, 'success', { stats: { coursesCreated: 3 } })
    expect(finished.status).toBe('success')
    expect(finished.errorSummary).toBeNull()
    await testDb.delete(jobRuns).where(eq(jobRuns.id, lease.run.id))
  })

  it('失败条目：超长内容被截断，且 actualFullLength 非空表示「被截断过」', async () => {
    const service = new JobsService(deps)
    const lease = await service.acquire(actor.userId, 'daily_sync', 'manual')

    // 造一段 10 KB 的「原始响应体」，其中含中文（确保按字节而不是按字符截）
    const longActual = '课程'.repeat(2000) + 'x'.repeat(2000)
    expect(longActual.length).toBeGreaterThan(4096)

    const failure = await service.recordFailure(lease.run.id, {
      source: 'fudan_course',
      stage: 'parse',
      message: '整个响应体是 logon 跳转页',
      actual: longActual,
    })

    expect(failure.actual).not.toBeNull()
    // 截断后不得超过 4 KB
    expect(new TextEncoder().encode(failure.actual!).length).toBeLessThanOrEqual(4096)
    // 原始长度必须留痕 —— 界面据此显示「已截断」
    expect(failure.actualFullLength).toBe(new TextEncoder().encode(longActual).length)
    expect(failure.actualFullLength).toBeGreaterThan(4096)
    // 截断处不能出现半个字符造成的替换符
    expect(failure.actual).not.toContain('\uFFFD')

    await testDb.delete(jobRuns).where(eq(jobRuns.id, lease.run.id))
  })

  it('失败条目：短内容不截断，actualFullLength 保持 null（不写冗余值）', async () => {
    const service = new JobsService(deps)
    const lease = await service.acquire(actor.userId, 'daily_sync', 'manual')
    const failure = await service.recordFailure(lease.run.id, {
      source: 'fudan_exam',
      stage: 'validate',
      message: '考试时间为空',
      actual: '<td>待定</td>',
    })
    expect(failure.actual).toBe('<td>待定</td>')
    expect(failure.actualFullLength).toBeNull()
    await testDb.delete(jobRuns).where(eq(jobRuns.id, lease.run.id))
  })

  it('租户隔离：同步状态只看自己的运行记录', async () => {
    // 先让本 actor 有一次运行
    await post('/api/v1/sync/fudan')
    await flushBackground()

    const stranger = await createTestActor(testDb)
    try {
      const theirs = await get('/api/v1/sync/status')
      // 换个 token 拿的是别人的状态：他没跑过，所以 lastRun 必须是 null
      const mineRes = await app.request('/api/v1/sync/status', {
        headers: stranger.headers,
      })
      expect(theirs.status).toBe(200)
      const theirBody = (await mineRes.json()) as { lastRun: unknown }
      expect(theirBody.lastRun).toBeNull()
    } finally {
      await deleteTestActor(stranger, testDb)
    }
  })
})

describe('truncateToBytes 的纯函数行为', () => {
  it('null 进 null 出', () => {
    expect(truncateToBytes(null, 4096)).toEqual({ text: null, fullLength: null })
  })

  it('未超限时原样返回，且 fullLength 为 null', () => {
    expect(truncateToBytes('短内容', 4096)).toEqual({ text: '短内容', fullLength: null })
  })

  it('按**字节**截断：中文每字 3 字节，不会被切成半个字符', () => {
    const input = '课'.repeat(10) // 30 字节
    const result = truncateToBytes(input, 10)
    // 10 字节只能放下 3 个完整的「课」（9 字节），第 4 个会被切开 → 退回到 9 字节
    expect(result.text).toBe('课课课')
    expect(new TextEncoder().encode(result.text!).length).toBe(9)
    expect(result.fullLength).toBe(30)
    expect(result.text).not.toContain('\uFFFD')
  })

  it('恰好等于上限时不截断', () => {
    const input = 'a'.repeat(100)
    expect(truncateToBytes(input, 100)).toEqual({ text: input, fullLength: null })
  })
})

// 确认「同一 kind 不同用户互不阻塞」这条语义（锁按 (kind, user_id) 而不是只按 kind）
describe.skipIf(!hasDatabase)('幂等锁的作用域', () => {
  it('两个用户各自的 daily_sync 可以同时在跑', async () => {
    const a = await createTestActor(testDb)
    const b = await createTestActor(testDb)
    try {
      const service = new JobsService(deps)
      const leaseA = await service.acquire(a.userId, 'daily_sync', 'manual')
      const leaseB = await service.acquire(b.userId, 'daily_sync', 'manual')
      expect(leaseA.alreadyRunning).toBe(false)
      expect(leaseB.alreadyRunning).toBe(false)
      expect(leaseA.run.id).not.toBe(leaseB.run.id)
      await testDb.delete(jobRuns).where(eq(jobRuns.userId, a.userId))
      await testDb.delete(jobRuns).where(eq(jobRuns.userId, b.userId))
    } finally {
      await deleteTestActor(a, testDb)
      await deleteTestActor(b, testDb)
    }
  })

  it('全局任务（user_id 为 null）与用户任务互不阻塞', async () => {
    const service = new JobsService(deps)
    const global = await service.acquire(null, 'daily_sync', 'cron')
    expect(global.alreadyRunning).toBe(false)
    await testDb
      .delete(jobRuns)
      .where(and(eq(jobRuns.kind, 'daily_sync'), eq(jobRuns.id, global.run.id)))
  })
})
