import { readFileSync } from 'node:fs'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq, inArray } from 'drizzle-orm'
import { parseCourseTablePage, parseLessons, parsePrintData } from '@tm/shared/fudan'
import { fetchWithSession } from '@tm/shared/fudan/fetch'
import { triggerSyncResponseSchema, type TriggerSyncResponse } from '@tm/shared/contracts'
import { createApp } from '../src/app.js'
import { events, ingestFailures, jobRuns } from '../src/db/schema.js'
import { CredentialsService } from '../src/services/credentials.js'
import { DailySyncService } from '../src/services/dailySync.js'
import { FudanSyncService } from '../src/services/fudanSync.js'
import { AgentTasksService } from '../src/services/agent/tasks.js'
import { AgentSchoolSubmissions } from '../src/services/agent/schoolSubmissions.js'
import { AgentAutomationsService } from '../src/services/agent/automations.js'
import { JobsService, LEASE_MS } from '../src/services/jobs.js'
import { SemestersService } from '../src/services/semesters.js'
import { resolveSemester } from '../src/services/fudanSync/rules.js'
import type { Database } from '../src/db/client.js'
import type { FudanFetchFn } from '../src/types.js'
import { ValidationError } from '../src/lib/errors.js'
import {
  createTestActor,
  deleteTestActor,
  flushBackground,
  hasDatabase,
  makeTestDeps,
  testDb,
  testEnv,
  testTz,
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

  it('无密钥、错密钥、Cookie 均不能触发定时入口或用户任务', async () => {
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
      const elearning = await app.request('/api/cron/elearning', { headers })
      expect(elearning.status).toBe(401)
      expect(elearning.headers.get('Cache-Control')).toBe('no-store')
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

  it('已有学校工具恢复失败时仍检查学校提交及自动作业，保留原错误', async () => {
    const wake = vi.spyOn(AgentTasksService.prototype, 'wakeSchoolTools').mockRejectedValue(
      new ValidationError('已有学校工具恢复失败', null),
    )
    const recover = vi.spyOn(AgentSchoolSubmissions.prototype, 'recover').mockResolvedValue({ checked: 1 })
    const tick = vi.spyOn(AgentAutomationsService.prototype, 'tick').mockResolvedValue({ checked: 2 })
    try {
      const response = await app.request('/api/cron/agent', { headers: cronHeaders })
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: { message: '已有学校工具恢复失败' } })
      expect(recover).toHaveBeenCalledOnce()
      expect(tick).toHaveBeenCalledOnce()
    } finally {
      wake.mockRestore()
      recover.mockRestore()
      tick.mockRestore()
    }
  })
})

function fixture(name: string) {
  return readFileSync(
    new URL(`../../../packages/shared/src/fudan/__fixtures__/${name}`, import.meta.url),
    'utf8',
  )
}

function fixtureResult(): ReturnType<FudanFetchFn> {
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
    papers: [],
    periods,
  })
}

describe.skipIf(!hasDatabase)('每日同步编排（真实数据库，学校网络用 fixture）', () => {
  const actors: TestActor[] = []
  const globalRuns = new Set<string>()
  let fetchHandler: FudanFetchFn = fixtureResult
  const deps = makeTestDeps(testDb, {
    env,
    fudanFetch: (options) => fetchHandler(options),
    tz: {
      ...testTz,
      businessDate: (at = new Date('2026-11-30T06:00:00Z')) => testTz.businessDate(at),
    },
  })
  const app = createApp(deps)

  beforeEach(async () => {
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
    for (const actor of actors.splice(0)) await deleteTestActor(actor)
  })
  afterAll(async () => {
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

  it('派发响应不等待学校取数；教务失败时有有效学期的账号仍查作业', async () => {
    const semester = resolveSemester(await fixtureResult())
    await new SemestersService(deps).save(actors[0]!.userId, { ...semester, externalId: semester.id })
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
    const firstRun = results[0]?.lastRun
    expect(firstRun?.status).toBe('partial')
    expect(await new JobsService(deps).readSyncRun(actors[0]!.userId, firstRun!.id)).toMatchObject({
      elearningSucceeded: true,
    })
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

  it('选退课期间按天、教学第三周起按七天判断教务查新，手动同步仍可立即执行', async () => {
    const actor = await createTestActor()
    const term = resolveSemester(await fixtureResult())
    const termDay = (offset: number) => new Date(+new Date(term.startDate) + offset * 86_400_000)
    let now = termDay(12)
    const fudanFetch = vi.fn(fixtureResult)
    const testDeps = {
      ...deps,
      dailySyncInProcess: true as const,
      fudanFetch,
      tz: { ...testTz, businessDate: (at = now) => testTz.businessDate(at) },
    }
    const daily = new DailySyncService(testDeps, { listUsers: async () => [actor.userId] })
    const run = async () => {
      const result = await daily.run(await globalLease())
      await flushBackground()
      return result.stats
    }
    try {
      await new CredentialsService(testDeps).putFudan(actor.userId, {
        username: 'cron-cadence', password: 'test',
      })
      expect(await run()).toMatchObject({ accepted: 1, skipped: 0 })
      expect(await run()).toMatchObject({ accepted: 0, skipped: 1 })
      now = termDay(13)
      expect(await run()).toMatchObject({ accepted: 1, skipped: 0 })
      now = termDay(14)
      expect(await run()).toMatchObject({ accepted: 0, skipped: 1 })
      now = termDay(19)
      expect(await run()).toMatchObject({ accepted: 0, skipped: 1 })
      expect(fudanFetch).toHaveBeenCalledTimes(2)

      now = termDay(20)
      fudanFetch.mockResolvedValueOnce({
        ...(await fixtureResult()),
        sourceErrors: { assessments: { cause: new Error('测试注入：考试接口失败') } },
      })
      expect(await run()).toMatchObject({ accepted: 1 })
      now = termDay(21)
      expect(await run()).toMatchObject({ accepted: 1 })
      expect(await run()).toMatchObject({ skipped: 1 })
      const response = await createApp(testDeps).request('/api/v1/sync/fudan', {
        method: 'POST', headers: actor.headers,
      })
      expect(response.ok).toBe(true)
      await flushBackground()
      expect(fudanFetch).toHaveBeenCalledTimes(5)
    } finally {
      await flushBackground()
      await deleteTestActor(actor)
    }
  })

  it('假期共用一次学期发现，开学前七天导入，单来源失败只补查该来源', async () => {
    const actor = await createTestActor()
    const html = fixture('course-table-page.html')
    const term = resolveSemester(await fixtureResult())
    const businessDate = (offset: number) => new Date(+new Date(term.startDate) + offset * 86_400_000)
    let now = businessDate(-8)
    let assessmentDown = false
    const requests: string[] = []
    const target = {
      baseUrl: 'https://academic.example.invalid',
      serviceUrl: 'https://academic.example.invalid/login',
      probeUrl: 'https://academic.example.invalid/student/for-std/course-table',
    }
    const testDeps = {
      ...deps,
      dailySyncInProcess: true as const,
      tz: { ...testTz, businessDate: (at = now) => testTz.businessDate(at) },
      fudanFetch: ((_, select) => fetchWithSession({
        target,
        async fetchText(url) {
          if (url === target.probeUrl) {
            requests.push('学期')
            return html
          }
          requests.push('课表')
          return fixture('print-data.json')
        },
        async fetchJson(url) {
          if (url.includes('/get-data?')) {
            requests.push('周次')
            return { weekIndices: [18] }
          }
          requests.push('考核')
          if (assessmentDown) throw new Error('考核接口暂不可用')
          return JSON.parse(fixture('get-lesson.json'))
        },
        async fetchBinary() { throw new Error('不应下载文件') },
        async fetchJsonPage() { throw new Error('不应访问 Canvas 分页') },
        cookieHeader: () => '',
      }, select)) satisfies FudanFetchFn,
    }
    const daily = new DailySyncService(testDeps, { listUsers: async () => [actor.userId] })
    const run = async () => {
      requests.length = 0
      await daily.run(await globalLease())
      await flushBackground()
      return [...requests].sort()
    }
    const semester = new SemestersService(testDeps)
    try {
      await new CredentialsService(testDeps).putFudan(actor.userId, {
        username: 'cron-discovery', password: 'test',
      })
      expect(await run()).toEqual(['学期'])
      expect(await semester.get(actor.userId)).toBeNull()
      expect(await new FudanSyncService(testDeps).refreshElearning(actor.userId, 'manual'))
        .toMatchObject({ status: 'success', stats: { semesterDiscoveryDeferred: 1 } })
      expect(requests).toEqual(['学期'])
      expect(await run()).toEqual([])
      now = businessDate(-7)
      assessmentDown = true
      expect(await run()).toEqual(['周次', '学期', '考核', '课表'])
      expect(await semester.schoolSnapshot(actor.userId, term.id)).toMatchObject({
        courses: expect.any(Array), checkedOn: { courses: expect.any(String) },
      })
      expect((await semester.schoolSnapshot(actor.userId, term.id)).assessments).toBeUndefined()
      now = businessDate(0)
      expect(await run()).toEqual(['周次', '学期', '考核', '课表'])
      now = businessDate(6)
      expect(await run()).toEqual(['周次', '学期', '考核', '课表'])
      now = businessDate(13)
      expect(await run()).toEqual(['周次', '学期', '考核', '课表'])
      now = businessDate(14)
      assessmentDown = false
      expect(await run()).toEqual(['学期', '考核'])
      expect((await semester.schoolSnapshot(actor.userId, term.id)).assessments).toBeDefined()
      expect(await run()).toEqual([])
    } finally {
      await flushBackground()
      await deleteTestActor(actor)
    }
  })

  it('eLearning 批次按作业来源计入真实失败，教务单条失败和查新跳过分别记录', async () => {
    const failed = await createTestActor()
    const successful = await createTestActor()
    const userIds = [failed.userId, successful.userId]
    const credentials = new CredentialsService(deps)
    const fixtureElearning = deps.elearningFetch!
    const elearningFetch = vi.fn<typeof fixtureElearning>(async (options) => {
      if (options.username === 'cron-elearning-fail') throw new Error('测试注入：作业抓取失败')
      return fixtureElearning(options)
    })
    const academic = await fixtureResult()
    const term = resolveSemester(academic)
    const service = new DailySyncService(
      {
        ...deps,
        elearningFetch,
        tz: {
          ...testTz,
          businessDate: (at = new Date(`${term.startDate}T06:00:00Z`)) => testTz.businessDate(at),
        },
        fudanFetch: async (_, select) => ({
          ...academic,
          ...(select && { selection: await select(academic.semesters) }),
          unscheduledExams: [{
            lessonId: 'cron-exam',
            courseName: '测试考试',
            reason: '缺少开始时间',
            actual: '{}',
          }],
        }),
      },
      { listUsers: async () => userIds, stagger: async () => {} },
    )
    const run = async () => {
      const lease = await new JobsService(deps).acquire(null, 'elearning_dispatch', 'cron')
      expect(lease.alreadyRunning).toBe(false)
      globalRuns.add(lease.run.id)
      return service.run(lease.run.id, 'elearning')
    }
    try {
      await credentials.putFudan(failed.userId, { username: 'cron-elearning-fail', password: 'test' })
      await credentials.putFudan(successful.userId, { username: 'cron-elearning-ok', password: 'test' })
      const batch = await run()
      expect(batch).toMatchObject({
        status: 'partial',
        stats: { users: 2, accepted: 2, skipped: 0, dispatchFailures: 0, syncFailures: 1 },
        errorSummary: '1 个用户的 eLearning 同步失败，详见失败条目',
      })
      const failures = await testDb.select().from(ingestFailures).where(eq(ingestFailures.jobRunId, batch.id))
      expect(failures).toHaveLength(1)
      expect(failures[0]).toMatchObject({ source: 'fudan_elearning', itemRef: failed.userId })
      const [successfulRun] = await testDb
        .select({ id: jobRuns.id })
        .from(jobRuns)
        .where(eq(jobRuns.userId, successful.userId))
      expect(await new JobsService(deps).readSyncRun(successful.userId, successfulRun!.id))
        .toMatchObject({ status: 'partial', scope: 'elearning', elearningSucceeded: true })
      expect(await run()).toMatchObject({
        status: 'success',
        stats: { users: 2, accepted: 0, skipped: 2, syncFailures: 0 },
      })
      expect(elearningFetch).toHaveBeenCalledTimes(2)
    } finally {
      for (const actor of [failed, successful]) await deleteTestActor(actor)
    }
  })

  it('常驻入口在本进程派发，公网不可达时仍能完成用户同步', async () => {
    const id = await globalLease()
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('测试禁止公网访问'))
    const result = await new DailySyncService(
      { ...deps, dailySyncInProcess: true },
      { listUsers: async () => [actors[0]!.userId] },
    ).run(id)
    await flushBackground()
    expect(fetch).not.toHaveBeenCalled()
    expect(result).toMatchObject({ status: 'success', stats: { users: 1, accepted: 1 } })
    const runs = await testDb.select().from(jobRuns).where(eq(jobRuns.userId, actors[0]!.userId))
    expect(runs).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'success', trigger: 'cron', detail: { scope: 'academic', semesterDiscoveryOn: expect.any(String) } }),
    ]))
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
