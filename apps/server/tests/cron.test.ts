import { readFileSync } from 'node:fs'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { eq, inArray } from 'drizzle-orm'
import { parseCourseTablePage, parseLessons, parsePrintData } from '@tm/shared/fudan'
import { triggerSyncResponseSchema, type TriggerSyncResponse } from '@tm/shared/contracts'
import { createApp } from '../src/app.js'
import { events, ingestFailures, jobRuns } from '../src/db/schema.js'
import { CredentialsService } from '../src/services/credentials.js'
import { DailySyncService } from '../src/services/dailySync.js'
import { JobsService, LEASE_MS } from '../src/services/jobs.js'
import type { Database } from '../src/db/client.js'
import type { FudanFetchFn } from '../src/types.js'
import {
  createTestActor,
  deleteTestActor,
  flushBackground,
  hasDatabase,
  makeTestDeps,
  testDb,
  testEnv,
  type TestActor,
} from './helpers.js'

const CRON_SECRET = 'cron-integration-test-'.repeat(3)
const cronHeaders = { authorization: `Bearer ${CRON_SECRET}` }
const env = { ...testEnv, CRON_SECRET }
const forbiddenDb = new Proxy(
  {},
  {
    get(_target, key) {
      throw new Error(`调度鉴权失败时不得访问数据库：${String(key)}`)
    },
  },
) as Database

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('每日入口鉴权（拒绝时不触碰数据库）', () => {
  const app = createApp(makeTestDeps(forbiddenDb, { env }))

  it('未配置密钥明确返回 503，不借用会话密钥', async () => {
    const unconfigured = createApp(makeTestDeps(forbiddenDb, { env: testEnv }))
    const response = await unconfigured.request('/api/cron/daily', { headers: cronHeaders })
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: { code: 'cron_not_configured' } })
  })

  it('无密钥、错密钥、Cookie 均不能触发 daily 或用户任务', async () => {
    for (const headers of [
      {},
      { authorization: `Bearer ${'x'.repeat(CRON_SECRET.length)}` },
      { authorization: 'invalid' },
      { cookie: `session=${CRON_SECRET}` },
    ]) {
      const daily = await app.request('/api/cron/daily', { headers })
      expect(daily.status).toBe(401)
      expect(daily.headers.get('Cache-Control')).toBe('no-store')
      expect(await daily.text()).not.toContain(CRON_SECRET)
      const worker = await app.request('/api/cron/fudan', { method: 'POST', headers })
      expect(worker.status).toBe(401)
    }
  })

  it('用户任务只接受明确 UUID，校验失败不进入服务层', async () => {
    const response = await app.request('/api/cron/fudan', {
      method: 'POST',
      headers: { ...cronHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ userId: 'invalid', host: 'https://untrusted.invalid' }),
    })
    expect(response.status).toBe(400)
  })
})

function fixtureResult(): ReturnType<FudanFetchFn> {
  const fixture = (name: string) =>
    readFileSync(
      new URL(`../../../packages/shared/src/fudan/__fixtures__/${name}`, import.meta.url),
      'utf8',
    )
  const page = parseCourseTablePage(fixture('course-table-page.html'))
  const { courses, periods } = parsePrintData(fixture('print-data.json'))
  const { exams } = parseLessons(fixture('get-lesson.json'))
  return Promise.resolve({
    currentSemesterId: page.currentSemesterId,
    semesters: page.semesters.map((semester) => ({ ...semester, weekCount: 18 })),
    courses,
    exams,
    // 本用例验证成功派发；不定时考试的部分失败在 fudan-sync.test.ts 单独验证。
    unscheduledExams: [],
    periods,
  })
}

describe.skipIf(!hasDatabase)('每日同步编排（真实数据库，学校网络用 fixture）', () => {
  const actors: TestActor[] = []
  const globalRuns = new Set<string>()
  let fetchHandler: FudanFetchFn = fixtureResult
  const deps = makeTestDeps(testDb, { env, fudanFetch: (options) => fetchHandler(options) })
  const app = createApp(deps)

  beforeAll(async () => {
    for (let index = 0; index < 2; index++) {
      const actor = await createTestActor()
      actors.push(actor)
      await new CredentialsService(deps).putFudan(actor.userId, {
        username: `cron-test-school-${index}`,
        password: 'cron-test-school-password',
      })
    }
  })
  afterEach(async () => {
    await flushBackground()
    vi.restoreAllMocks()
    fetchHandler = fixtureResult
  })
  afterAll(async () => {
    for (const actor of actors) await deleteTestActor(actor)
    // 全局运行不属于测试用户；仅删除本套件记下的精确 ID。
    if (globalRuns.size) await testDb.delete(jobRuns).where(inArray(jobRuns.id, [...globalRuns]))
  })

  async function globalLease() {
    const lease = await new JobsService(deps).acquire(null, 'daily_sync', 'cron')
    expect(lease.alreadyRunning).toBe(false)
    globalRuns.add(lease.run.id)
    return lease.run.id
  }
  async function worker(userId: string): Promise<TriggerSyncResponse> {
    const response = await app.request('/api/cron/fudan', {
      method: 'POST',
      headers: { ...cronHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ userId }),
    })
    expect(response.status).toBe(200)
    return triggerSyncResponseSchema.parse(await response.json())
  }

  it('全局入口响应后仍执行，重复触发只返回同一个运行', async () => {
    const gate = deferred()
    const entered = deferred()
    const run = vi.spyOn(DailySyncService.prototype, 'run').mockImplementation(async (id) => {
      globalRuns.add(id)
      entered.resolve()
      await gate.promise
      return new JobsService(deps).finish(id, 'success', { stats: { users: 0, accepted: 0 } })
    })
    try {
      const response = await app.request('/api/cron/daily', { headers: cronHeaders })
      const body = (await response.json()) as { jobRunId: string; status: string; scope: string }
      expect(response.status).toBe(200)
      expect(body).toMatchObject({ status: 'running', scope: 'dispatch' })
      await entered.promise
      const second = await app.request('/api/cron/daily', { headers: cronHeaders })
      expect(await second.json()).toMatchObject({ jobRunId: body.jobRunId, alreadyRunning: true })
      expect(run).toHaveBeenCalledTimes(1)
    } finally {
      gate.resolve()
      await flushBackground()
    }
  })

  it('用户任务先响应，手动同步遇到同一租约不再抓取，最终结果和日程真实落库', async () => {
    const actor = actors[0]!
    const gate = deferred()
    const entered = deferred()
    const fetch = vi.fn(async () => {
      entered.resolve()
      await gate.promise
      return fixtureResult()
    })
    fetchHandler = fetch
    let accepted: TriggerSyncResponse
    try {
      accepted = await worker(actor.userId)
      expect(accepted).toMatchObject({ status: 'running', alreadyRunning: false })
      await entered.promise
      const repeated = await worker(actor.userId)
      expect(repeated).toMatchObject({ jobRunId: accepted.jobRunId, alreadyRunning: true })
      const manual = await app.request('/api/v1/sync/fudan', {
        method: 'POST',
        headers: actor.headers,
      })
      expect(await manual.json()).toMatchObject({
        jobRunId: accepted.jobRunId,
        alreadyRunning: true,
      })
      const running = await app.request('/api/v1/sync/status', { headers: actor.headers })
      expect(await running.json()).toMatchObject({ running: true, lastRun: { trigger: 'cron' } })
    } finally {
      gate.resolve()
      await flushBackground()
    }
    expect(fetch).toHaveBeenCalledTimes(1)
    const status = await app.request('/api/v1/sync/status', { headers: actor.headers })
    expect(await status.json()).toMatchObject({
      running: false,
      failures: [],
      lastRun: { status: 'success', trigger: 'cron', stats: { courseEvents: 5, examEvents: 3 } },
    })
    const rows = await testDb.select().from(events).where(eq(events.userId, actor.userId))
    expect(rows).toHaveLength(8)
  })

  it('平台中断留下的运行，状态轮询会按租约标记失败并结束同步中', async () => {
    const actor = actors[0]!
    const [stale] = await testDb
      .insert(jobRuns)
      .values({
        userId: actor.userId,
        kind: 'daily_sync',
        trigger: 'cron',
        status: 'running',
        startedAt: new Date(Date.now() - LEASE_MS - 60_000),
      })
      .returning()
    const response = await app.request('/api/v1/sync/status', { headers: actor.headers })
    const body = (await response.json()) as { running: boolean }
    expect(body.running).toBe(false)
    const rows = await testDb.select().from(jobRuns).where(eq(jobRuns.id, stale!.id))
    expect(rows[0]?.status).toBe('failed')
    expect(rows[0]?.errorSummary).toContain('租约')
    expect(rows[0]?.finishedAt).not.toBeNull()
  })

  it('派发响应不等待学校取数；一个用户抓取失败不妨碍另一用户完成', async () => {
    const gate = deferred()
    const started = new Set<string>()
    const bothStarted = deferred()
    fetchHandler = async (options) => {
      started.add(options.username)
      if (started.size === 2) bothStarted.resolve()
      await gate.promise
      if (options.username.endsWith('-0')) throw new Error('测试注入：学校响应格式错误')
      return fixtureResult()
    }
    const id = await globalLease()
    const stagger = vi.fn(async () => {})
    try {
      const result = await new DailySyncService(deps, {
        listUsers: async () => actors.map((actor) => actor.userId),
        dispatch: worker,
        stagger,
      }).run(id)
      expect(result.status).toBe('success')
      expect(result.stats).toMatchObject({ users: 2, accepted: 2, dispatchFailures: 0 })
      await bothStarted.promise
      expect(stagger).toHaveBeenCalledTimes(1)
    } finally {
      gate.resolve()
      await flushBackground()
    }
    const results = await Promise.all(
      actors.map((actor) => new JobsService(deps).status(actor.userId)),
    )
    expect(results[0]?.lastRun?.status).toBe('failed')
    expect(results[0]?.failures[0]?.message).toContain('测试注入：学校响应格式错误')
    expect(results[1]?.lastRun?.status).toBe('success')
  })

  it('一个用户派发失败仍派发其余用户，保留原始错误并脱敏调度密钥', async () => {
    const id = await globalLease()
    const visited: string[] = []
    const result = await new DailySyncService(deps, {
      listUsers: async () => actors.map((actor) => actor.userId),
      stagger: async () => {},
      dispatch: async (userId) => {
        visited.push(userId)
        if (userId === actors[0]!.userId) throw new Error(`HTTP 502 原始内容 ${CRON_SECRET}`)
        return worker(userId)
      },
    }).run(id)
    expect(visited).toEqual(actors.map((actor) => actor.userId))
    expect(result).toMatchObject({ status: 'partial', stats: { accepted: 1, dispatchFailures: 1 } })
    const failures = await testDb
      .select()
      .from(ingestFailures)
      .where(eq(ingestFailures.jobRunId, id))
    expect(failures[0]?.actual).toContain('HTTP 502 原始内容')
    expect(JSON.stringify(failures)).not.toContain(CRON_SECRET)
  })

  it('枚举失败不会伪装成零用户成功，也不尝试派发', async () => {
    const id = await globalLease()
    const dispatch = vi.fn()
    const result = await new DailySyncService(deps, {
      listUsers: async () => {
        throw new Error('测试注入：枚举数据库不可用')
      },
      dispatch,
    }).run(id)
    expect(result.status).toBe('failed')
    expect(result.errorSummary).toContain('枚举数据库不可用')
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('确实没有配置凭据的用户时，明确记录零派发', async () => {
    const id = await globalLease()
    const dispatch = vi.fn()
    const result = await new DailySyncService(deps, { listUsers: async () => [], dispatch }).run(id)
    expect(result).toMatchObject({
      status: 'success',
      stats: { users: 0, accepted: 0, dispatchFailures: 0 },
    })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('HTTP 派发使用配置地址，携带独立鉴权且禁止跟随重定向', async () => {
    const id = await globalLease()
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('上游错误正文', { status: 502 }))
    const result = await new DailySyncService(deps, {
      listUsers: async () => [actors[0]!.userId],
    }).run(id)
    const [url, init] = fetch.mock.calls[0]!
    expect(String(url)).toBe(`${new URL(env.PUBLIC_BASE_URL).origin}/api/cron/fudan`)
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: cronHeaders })
    expect(result.status).toBe('failed')
    const failures = await testDb
      .select()
      .from(ingestFailures)
      .where(eq(ingestFailures.jobRunId, id))
    expect(failures[0]?.actual).toContain('HTTP 502：上游错误正文')
  })

  it.each([
    '<html>登录页</html>',
    '{}',
    JSON.stringify({
      jobRunId: '6d770423-7d2a-48d6-8d64-d01c16b6ad20',
      status: 'success',
      alreadyRunning: false,
    }),
  ])('HTTP 200 内容不符合接受约定时必须记录失败：%s', async (raw) => {
    const id = await globalLease()
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(raw))
    const result = await new DailySyncService(deps, {
      listUsers: async () => [actors[0]!.userId],
    }).run(id)
    expect(result.status).toBe('failed')
    expect(result.stats).toMatchObject({ accepted: 0, dispatchFailures: 1 })
    const failures = await testDb
      .select()
      .from(ingestFailures)
      .where(eq(ingestFailures.jobRunId, id))
    expect(failures[0]?.actual).toContain(raw)
  })
})
