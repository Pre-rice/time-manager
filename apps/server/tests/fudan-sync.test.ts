import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { and, asc, eq, sql } from 'drizzle-orm'
import { simulateReadableStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import {
  FudanAuthError,
  FudanFetchError,
  parseCourseTablePage,
  parseLessons,
  parsePrintData,
  type FudanSemester,
} from '@tm/shared/fudan'
import type { FudanFetchResult } from '@tm/shared/fudan/fetch'
import {
  coursesOfTerm,
  matchCurrentTerm,
  parseAssignments,
  parseCourses,
} from '@tm/shared/elearning'
import type { ElearningFetchResult } from '@tm/shared/elearning/fetch'
import {
  agentTaskResponseSchema,
  triggerSyncResponseSchema,
  type Failure,
} from '@tm/shared/contracts'
import { createApp } from '../src/app.js'
import {
  agentConversations,
  agentSchoolInventories,
  agentTasks,
  events,
  ingestFailures,
  jobRuns,
  semesters,
  tasks,
  users,
} from '../src/db/schema.js'
import { CredentialsService } from '../src/services/credentials.js'
import { createReadTools } from '../src/services/agent/readTools.js'
import { FudanSyncService } from '../src/services/fudanSync.js'
import { publishSchoolSnapshot } from '../src/services/fudanSync/notices.js'
import { JobsService, LEASE_MS } from '../src/services/jobs.js'
import { SemestersService } from '../src/services/semesters.js'
import {
  courseActivityExternalId,
  examExternalId,
  resolveSemester,
  semesterScopePrefix,
} from '../src/services/fudanSync/rules.js'
import { createRedactor, failureOf } from '../src/services/fudanSync/redact.js'
import type { ElearningFetchFn, FudanFetchFn } from '../src/types.js'
import {
  createTestActor,
  deleteTestActor,
  flushBackground,
  hasDatabase,
  makeTestDeps,
  stubElearningFetch,
  testDb,
  testTz,
  type TestActor,
} from './helpers.js'

/**
 * 复旦抓取**落库链路**的测试。
 *
 * ## 这里能测什么、不能测什么（必须分清）
 *
 * | | 状态 |
 * |---|---|
 * | 解密取凭据 → 传给抓取函数 | ✅ 测了（假抓取函数收到的是解密后的明文） |
 * | **真实响应结构**的 fixture → 解析 → 换算 → 落库 | ✅ 测了（**解析器是真的，只有网络是假的**） |
 * | 周次不连续/隔周时后续周次不丢 | ✅ 测了（走 `/events` 区间查询数发生次数） |
 * | upsert 幂等、用户改过不覆盖、用户删过不复活、教务侧消失标 missing | ✅ 测了 |
 * | 标为论文的考核落成待办，定时考试缺开始时间留痕 | ✅ 测了 |
 * | 凭据不进任何响应、不进失败条目 | ✅ 测了 |
 * | **真实登录（新版统一身份认证）** | ❌ **没测** —— 需要真实学号密码，本机没有 |
 * | **真实请求四个接口**（cookie / 跳转 / 反爬） | ❌ **没测** —— 同上 |
 *
 * 最后两行与旧版本**不同**：旧的 fixture 自述是「占位结构」、字段名从未对过真实响应；
 * 现在这一份是按 2026-09-18 的真实响应结构整理的（已脱敏），
 * 所以「解析器对不对」不再悬空，悬空的只剩**网络那一层**。
 *
 * ## 假的东西只有一处
 *
 * `fudanFetch` 被换成一个「读 fixture → 交给真解析器」的函数
 * （形状与 `packages/shared/src/fudan/fetch.ts` 的 `fetchFudanData` 完全相同）。
 */

/** 真实 fixture 目录（`packages/shared/src/fudan/__fixtures__`） */
const FIXTURE_DIR = '../../../packages/shared/src/fudan/__fixtures__'

function fixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`${FIXTURE_DIR}/${name}`, import.meta.url)), 'utf8')
}

/**
 * 用**真实 fixture + 真实解析器**拼一份抓取结果。
 *
 * 刻意不手写一个「看起来像课程」的对象：那样测的是「我以为教务返回什么」。
 */
function fixtureResult(): FudanFetchResult {
  const page = parseCourseTablePage(fixture('course-table-page.html'))
  const { courses, periods } = parsePrintData(fixture('print-data.json'))
  const { exams, papers, unscheduled, enrichments } = parseLessons(fixture('get-lesson.json'))

  // `weekCount` 平时由 `get-data` 的 weekIndices 补上（见 fetch.ts）。
  // 这份 fixture 里课程最晚排到第 16 周，教务的周次表是 1~18。
  const semesters = page.semesters.map((semester) =>
    semester.id === page.currentSemesterId ? { ...semester, weekCount: 18 } : semester,
  )
  const semesterName = semesters.find((s) => s.id === page.currentSemesterId)?.name ?? null

  // 与 `fetchWithSession` 一样：学分/教师来自考试那个接口，学期名来自课表页。
  // ⚠️ 这里**故意照抄**那一小段合并逻辑：这一层替换掉的正是 `fetchFudanData`，
  //    所以产物形状必须与它一致，否则「假抓取」就与真抓取不同形了。
  for (const course of courses) {
    course.semesterName = semesterName
    const enrichment = enrichments.get(course.lessonId)
    if (enrichment === undefined) continue
    course.credits = enrichment.credits
    for (const teacher of enrichment.teachers) {
      if (!course.teachers.includes(teacher)) course.teachers.push(teacher)
    }
  }

  return {
    semesters,
    currentSemesterId: page.currentSemesterId,
    courses,
    exams,
    papers,
    unscheduledExams: unscheduled,
    periods,
  }
}

/** fixture 里的学期与「高等数学 A 周一 1-2 节」那条的 external_id（写死是为了「格式变了必须有人看见」） */
const SEMESTER_ID = '527'
const MATH_MONDAY_ID = `${SEMESTER_ID}|course|9000014|1-1-2|1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16`

/** fixture 里的课程时间槽有 5 条、考试有 3 场（两个 describe 都要用） */
const COURSE_ROWS = 5
const EXAM_ROWS = 3

/** 测试凭据 —— 用例会断言它们**不出现在任何响应与失败条目里** */
const TEST_USERNAME = '20302010001'
const TEST_PASSWORD = 'fudan-p@ssw0rd-中文-🔐-XyZ'

describe.skipIf(!hasDatabase)('网页助手的复旦同步', () => {
  // 用已绑定账号观察真正派发的读取。只看聊天记录会漏掉后台查新。
  it.each([
    ['别同步，看看我日历上有哪些考试', false, []],
    ['别同步，只看我日历里明天的安排', false, []],
    ['别重新同步，只看上次同步的结果', true, []],
    ['只看日历里已有的考试', false, []],
    ['不要联网，查一下这周的作业', false, []],
    ['这句话“同步学校数据，看看有哪些考试”是什么意思？', false, []],
    ['上次同步的结果怎么样', false, []],
    ['请同步学校数据，看看有哪些考试', false, ['教务', 'eLearning']],
  ] as const)('本轮学校读取范围（%s）', async (message, misuse, expected) => {
    const account = await createTestActor()
    const reads: string[] = []
    let calls = 0
    const model = new MockLanguageModelV4({
      doStream: async () => {
        const issueSync = misuse && ++calls === 1
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'stream-start' as const, warnings: [] },
              ...(issueSync
                ? [
                    {
                      type: 'tool-call' as const,
                      toolCallId: 'first',
                      toolName: 'sync_fudan',
                      input: '{}',
                    },
                  ]
                : [
                    { type: 'text-start' as const, id: 'result' },
                    { type: 'text-delta' as const, id: 'result', delta: '测试回复' },
                    { type: 'text-end' as const, id: 'result' },
                  ]),
              {
                type: 'finish' as const,
                finishReason: {
                  unified: issueSync ? ('tool-calls' as const) : ('stop' as const),
                  raw: undefined,
                },
                usage: {
                  inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 7, text: 7, reasoning: 0 },
                },
              },
            ],
          }),
        }
      },
    })
    const deps = makeTestDeps(testDb, {
      agentModel: model,
      tz: { ...testTz, businessDate: () => testTz.businessDate(new Date('2026-11-30T06:00:00Z')) },
      fudanFetch: async () => {
        reads.push('教务')
        return fixtureResult()
      },
      elearningFetch: async (input) => {
        reads.push('eLearning')
        return stubElearningFetch(input)
      },
    })
    try {
      const credentials = new CredentialsService(deps)
      await credentials.putAi(account.userId, { apiKey: 'fixture-sync-key' })
      await credentials.putFudan(account.userId, {
        username: TEST_USERNAME,
        password: TEST_PASSWORD,
      })
      await testDb.insert(semesters).values({
        userId: account.userId,
        externalId: SEMESTER_ID,
        name: '测试学期',
        startDate: '2026-09-06',
        endDate: '2027-01-09',
        weekCount: 18,
      })
      const app = createApp(deps)
      const requestId = randomUUID()
      const sent = await app.request('/api/v1/agent/conversation/messages', {
        method: 'POST',
        headers: account.headers,
        body: JSON.stringify({ requestId, mode: 'execute', message }),
      })
      expect(sent.status).toBe(200)
      await flushBackground()
      expect(reads, `模型调用 ${model.doStreamCalls.length} 次`).toEqual(expected)
      if (!expected.length) {
        const response = await app.request(`/api/v1/agent/tasks/${requestId}`, {
          headers: account.headers,
        })
        const { task } = agentTaskResponseSchema.parse(await response.json())
        expect(task.result?.text, task.error ?? undefined).toBe('测试回复')
        expect(model.doStreamCalls.length).toBe(misuse ? 2 : 1)
        expect(
          await testDb.select().from(jobRuns).where(eq(jobRuns.userId, account.userId)),
        ).toHaveLength(0)
      }
    } finally {
      await flushBackground()
      await deleteTestActor(account)
    }
  })

  it.each([
    '帮我看看这个目录里第十周概率论作业有没有算错。',
    '把这个目录里这周的概率论作业做了，我审核后自己交。',
    '把附件里的这周概率论作业做了，我审核后自己交。',
  ])('处理指定目录里的作业时不要求配置学校账号（%s）', async (message) => {
    const account = await createTestActor()
    const requestId = randomUUID()
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 'answer' },
            { type: 'text-delta', id: 'answer', delta: '请先选择作业所在的工作目录。' },
            { type: 'text-end', id: 'answer' },
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: undefined },
              usage: {
                inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 7, text: 7, reasoning: 0 },
              },
            },
          ],
        }),
      }),
    })
    const deps = makeTestDeps(testDb, { agentModel: model })
    const app = createApp(deps)
    try {
      await new CredentialsService(deps).putAi(account.userId, { apiKey: 'fixture-sync-key' })
      const sent = await app.request('/api/v1/agent/conversation/messages', {
        method: 'POST',
        headers: account.headers,
        body: JSON.stringify({
          requestId,
          mode: 'execute',
          message,
        }),
      })
      expect(sent.status).toBe(200)
      await flushBackground()
      const response = await app.request(`/api/v1/agent/tasks/${requestId}`, {
        headers: account.headers,
      })
      const { task } = agentTaskResponseSchema.parse(await response.json())
      expect(task.activity.map(({ label }) => label)).not.toContain('sync_fudan')
      expect(task.result?.text).toBe('请先选择作业所在的工作目录。')
      expect(model.doStreamCalls).toHaveLength(1)
    } finally {
      await flushBackground()
      await deleteTestActor(account)
    }
  })

  it.each([
    ['success', false],
    ['partial', false],
    ['failed', false],
    ['stopped', false],
    ['success', true],
    ['partial', true],
    ['success', true, '把我过期的作业都删了'],
    ['success', true, '把这周概率论作业做了，我审核后你再帮我交。', 'current'],
    ['success', true, '帮我把概率论作业完成', 'current'],
    ['partial', true, '把这周概率论作业做了，我审核后你再帮我交。', 'current'],
    ['success', true, undefined, 'current'],
    ['partial', true, undefined, 'current'],
    ['success', true, undefined, 'expired'],
    ['academic-partial', true],
    ['success', false, undefined, 'current'],
  ] as const)(
    '根据本次同步的实际结果处理后续对话（%s，查询前自动同步 %s）',
    async (
      outcome,
      autoSync,
      message: string = autoSync ? '现在还有哪些作业没写？过期的不算' : '同步一下复旦',
      cached?: 'current' | 'expired',
    ) => {
      const account = await createTestActor()
      const requestId = randomUUID()
      let markStarted!: () => void
      const started = new Promise<void>((resolve) => {
        markStarted = resolve
      })
      let finishFetch!: () => void
      const released = new Promise<void>((resolve) => {
        finishFetch = resolve
      })
      const listAfterSync = outcome === 'success' || outcome === 'academic-partial'
      const retrySync = outcome === 'failed'
      const initiallyLight = cached === 'current'
      const reverse = initiallyLight && !autoSync
      let fetchCount = 0
      let elearningCount = 0
      let step = 0
      const model = new MockLanguageModelV4({
        doStream: async () => {
          step++
          const toolName =
            !autoSync && (step === 1 || (step === 2 && retrySync))
              ? 'sync_fudan'
              : step === (autoSync ? 1 : 2) && listAfterSync
                ? 'list_tasks'
                : null
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: 'stream-start' as const, warnings: [] },
                ...(toolName
                  ? [
                      {
                        type: 'tool-call' as const,
                        toolCallId: `step-${step}`,
                        toolName,
                        input:
                          toolName === 'sync_fudan'
                            ? '{}'
                            : autoSync
                              ? '{"status":"open","source":"elearning","excludeOverdue":true}'
                              : '{"status":"all"}',
                      },
                    ]
                  : [
                      { type: 'text-start' as const, id: 'result' },
                      { type: 'text-delta' as const, id: 'result', delta: '已读取本次同步结果。' },
                      { type: 'text-end' as const, id: 'result' },
                    ]),
                {
                  type: 'finish' as const,
                  finishReason: { unified: toolName ? 'tool-calls' : 'stop', raw: undefined },
                  usage: {
                    inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 7, text: 7, reasoning: 0 },
                  },
                },
              ],
            }),
          }
        },
      })
      const deps = makeTestDeps(testDb, {
        agentModel: model,
        tz: {
          ...testTz,
          businessDate: (at = new Date('2026-11-30T06:00:00Z')) => testTz.businessDate(at),
        },
        fudanFetch: async (options) => {
          fetchCount++
          markStarted()
          await released
          if (outcome === 'failed') throw new Error('测试教务响应异常')
          if (outcome === 'academic-partial') return fixtureResult()
          return fixtureHandlerWithoutUnscheduled()(options)
        },
        elearningFetch: async () => {
          elearningCount++
          if (initiallyLight && elearningCount === 1) {
            markStarted()
            await released
          }
          if (outcome === 'partial') throw new Error('测试作业课表读取异常')
          const result = elearningResult()
          if (!autoSync) return result
          return {
            ...result,
            assignments: result.assignments.map((item) => ({
              ...item,
              completed: false,
              deadline: new Date(Date.now() + (item.id === '900011' ? 1 : -1) * 86_400_000),
            })),
          }
        },
      })
      const app = createApp(deps)
      const path = `/api/v1/agent/tasks/${requestId}`
      const get = async () => {
        const result = await app.request(path, { headers: account.headers })
        expect(result.status).toBe(200)
        return agentTaskResponseSchema.parse(await result.json()).task
      }
      let manualRequest: Promise<Response> | undefined
      try {
        const credentials = new CredentialsService(deps)
        await credentials.putAi(account.userId, { apiKey: 'fixture-sync-key' })
        await credentials.putFudan(account.userId, {
          username: TEST_USERNAME,
          password: TEST_PASSWORD,
        })
        if (cached) {
          await testDb.insert(semesters).values({
            userId: account.userId,
            externalId: cached === 'current' ? '527' : '526',
            name: '测试学期',
            startDate: cached === 'current' ? '2026-09-06' : '2026-02-01',
            endDate: cached === 'current' ? '2027-01-09' : '2026-07-01',
            weekCount: 18,
          })
        }
        if (autoSync) {
          await testDb.insert(tasks).values({
            userId: account.userId,
            title: '同步前已存在的作业',
            source: 'elearning',
            externalId: 'elearning|30|900004|9999999',
            deadline: new Date(Date.now() + 86_400_000),
          })
        }
        // 部分失败用例加入已开始的同步，检验关联真实运行，而非创建第二条记录。
        const existing =
          outcome === 'partial' || outcome === 'academic-partial' || reverse
            ? await new FudanSyncService(deps).start(
                account.userId,
                'manual',
                initiallyLight ? 'elearning' : 'full',
              )
            : null
        const sent = await app.request('/api/v1/agent/conversation/messages', {
          method: 'POST',
          headers: account.headers,
          body: JSON.stringify({
            requestId,
            mode: 'execute',
            message,
          }),
        })
        expect(sent.status).toBe(200)
        await vi.waitFor(
          async () => {
            const [stored] = await testDb
              .select()
              .from(agentTasks)
              .where(eq(agentTasks.id, requestId))
            expect(stored?.modelState?.pending[0]?.syncRunId).toBeTypeOf('string')
          },
          { timeout: 12_000, interval: 200 },
        )
        await started
        const pending = await Promise.all([get(), get()])
        expect(pending.every((task) => task.status === 'running')).toBe(true)
        expect(model.doStreamCalls).toHaveLength(autoSync ? 0 : 1)
        expect(
          await testDb.select().from(tasks).where(eq(tasks.userId, account.userId)),
        ).toHaveLength(autoSync ? 1 : 0)
        const [run] = await testDb.select().from(jobRuns).where(eq(jobRuns.userId, account.userId))
        expect(run?.status).toBe('running')
        if (existing) expect(run?.id).toBe(existing.run.id)
        if (initiallyLight) {
          expect(run?.detail).toEqual({ scope: 'elearning' })
          const joined = await new FudanSyncService(deps).start(
            account.userId,
            'manual',
            'elearning',
          )
          expect(joined).toMatchObject({ alreadyRunning: true, run: { id: run?.id } })
          const status = await app.request('/api/v1/sync/status', { headers: account.headers })
          expect(await status.json()).toMatchObject({ lastRun: null, running: false })
          expect(fetchCount).toBe(0)
          if (autoSync && outcome === 'partial') {
            const reads = vi.spyOn(JobsService.prototype, 'readSyncRun')
            try {
              manualRequest = Promise.resolve(
                app.request('/api/v1/sync/fudan', {
                  method: 'POST',
                  headers: account.headers,
                }),
              )
              await vi.waitFor(() => expect(reads).toHaveBeenCalledWith(account.userId, run?.id))
            } finally {
              reads.mockRestore()
            }
          }
        }
        if (outcome === 'stopped') {
          const stopped = await app.request(`${path}/stop`, {
            method: 'POST',
            headers: account.headers,
          })
          expect(agentTaskResponseSchema.parse(await stopped.json()).task.status).toBe('stopped')
        }
        finishFetch()
        await flushBackground()
        // 客户端重新读取本账号任务时，服务端从持久结果续接。
        const task = await vi.waitFor(
          async () => {
            await get()
            await flushBackground()
            const current = await get()
            expect(current.status).not.toBe('running')
            return current
          },
          { timeout: 10_000 },
        )
        expect(task.status).toBe(
          outcome === 'stopped' ? 'stopped' : autoSync && !listAfterSync ? 'failed' : 'needs_input',
        )
        if (listAfterSync) {
          if (message === '把我过期的作业都删了')
            expect(
              model.doStreamCalls[0]?.prompt.find(({ role }) => role === 'system')?.content,
            ).toContain('同一作业在后续同步中会保留删除状态')
          const assignment = expect.objectContaining({
            source: 'elearning',
            externalId: 'elearning|30|900004|900011',
          })
          expect(
            task.result?.tools.find(({ name }) => name === 'list_tasks')?.output,
          ).toMatchObject({
            tasks: autoSync ? [assignment] : expect.arrayContaining([assignment]),
          })
          expect(task.result?.tools[0]).toMatchObject({
            name: 'sync_fudan',
            output: {
              status: 'success',
              scope: autoSync ? 'elearning' : 'full',
              ...(outcome === 'academic-partial' ? { overallStatus: 'partial' } : {}),
            },
          })
        } else if (outcome === 'stopped') {
          expect(model.doStreamCalls).toHaveLength(1)
        } else if (autoSync) {
          expect(model.doStreamCalls).toHaveLength(0)
          expect(task.error).toContain('测试作业课表读取异常')
          expect(task.result).toBeNull()
          expect(
            await testDb.query.tasks.findFirst({
              where: and(
                eq(tasks.userId, account.userId),
                eq(tasks.externalId, 'elearning|30|900004|9999999'),
              ),
            }),
          ).toMatchObject({ missingFromSource: false })
        } else {
          const actual = outcome === 'partial' ? '测试作业课表读取异常' : '测试教务响应异常'
          expect(task.result?.tools[0]).toMatchObject({
            name: 'sync_fudan',
            output: {
              status: outcome,
              reasons: [expect.objectContaining({ message: expect.stringContaining(actual) })],
            },
          })
          if (retrySync)
            expect(task.result?.tools[1]?.output).toMatchObject({
              error: expect.stringContaining('不能重复'),
            })
        }
        if (manualRequest) {
          const response = await manualRequest
          expect(response.status).toBe(200)
          const body = triggerSyncResponseSchema.parse(await response.json())
          expect(body).toMatchObject({ status: 'running', alreadyRunning: false })
          expect(body.jobRunId).not.toBe(run?.id)
          await flushBackground()
        }
        // 两次运行可能在同一毫秒内创建，按已观察到的运行 ID 识别第一条。
        const rows = await testDb.select().from(jobRuns).where(eq(jobRuns.userId, account.userId))
        const first = rows.find((row) => row.id === run?.id)
        expect(first).toBeDefined()
        const results = [first!, ...rows.filter((row) => row.id !== run?.id)]
        expect(results.map(({ status }) => status)).toEqual([
          initiallyLight && outcome === 'partial'
            ? 'failed'
            : outcome === 'stopped'
              ? 'success'
              : outcome === 'academic-partial'
                ? 'partial'
                : outcome,
          ...(reverse || manualRequest ? [outcome] : []),
        ])
        expect(results.map(({ detail }) => detail)).toMatchObject([
          { scope: initiallyLight ? 'elearning' : 'full' },
          ...(reverse || manualRequest ? [{ scope: 'full' }] : []),
        ])
        expect(fetchCount).toBe(!initiallyLight || reverse || manualRequest ? 1 : 0)
        expect(elearningCount).toBe(outcome === 'failed' ? 0 : reverse || manualRequest ? 2 : 1)
        expect(JSON.stringify(task)).not.toContain(TEST_PASSWORD)
      } finally {
        finishFetch()
        if (manualRequest) await Promise.allSettled([manualRequest])
        await flushBackground()
        await deleteTestActor(account)
      }
    },
    35_000,
  )
})

/** 每个用例自己设的抓取行为；默认是「拿到 fixture 那一份数据」 */
let handler: FudanFetchFn = async () => fixtureResult()

/** 抓取函数被调用时收到的参数 —— 用来证明**解密后的凭据真的传下去了** */
const fetchCalls: { username: string; password: string }[] = []

// ── eLearning 那一侧 ────────────────────────────────────────────────────────

/** eLearning 的 fixture 目录（`packages/shared/src/elearning/__fixtures__`） */
const ELEARNING_FIXTURE_DIR = '../../../packages/shared/src/elearning/__fixtures__'

function elearningFixture(name: string): string {
  return readFileSync(
    fileURLToPath(new URL(`${ELEARNING_FIXTURE_DIR}/${name}`, import.meta.url)),
    'utf8',
  )
}

/**
 * 用**真实 fixture + 真实解析器**拼一份 eLearning 抓取结果（网络仍然是假的）。
 *
 * 与 `fixtureResult()` 同一个理由：不手写「我以为 Canvas 返回什么」。
 */
function elearningResult(): ElearningFetchResult {
  const courses = parseCourses(JSON.parse(elearningFixture('courses.json')))
  const term = matchCurrentTerm(courses, { startDate: '2026-09-06', endDate: '2027-01-09' })
  if (term === null) throw new Error('fixture 里应当有与当前学期相交的学期')

  const assignments = [
    ...parseAssignments(JSON.parse(elearningFixture('assignments-data-structure.json')), {
      id: '900004',
      name: 'CS99901.04 数据结构',
      lessonCode: 'CS99901.04',
    }),
    ...parseAssignments(JSON.parse(elearningFixture('assignments-probability.json')), {
      id: '900005',
      name: 'STAT99902.01 概率论与数理统计',
      lessonCode: 'STAT99902.01',
    }),
  ]

  return { term, availableTerms: [term], courses: coursesOfTerm(courses, term.id), assignments }
}

/**
 * 每个用例自己设的 eLearning 行为。
 *
 * 默认给「学期存在、一条作业都没有」—— 既有用例（只关心教务那一侧）
 * 因此不会平白多出待办，新用例再自己换成 fixture 那一份。
 */
let elearningHandler: ElearningFetchFn = async () => {
  const full = elearningResult()
  return { term: full.term, availableTerms: full.availableTerms, courses: [], assignments: [] }
}

const app = createApp(
  makeTestDeps(testDb, {
    fudanFetch: (options) => {
      fetchCalls.push({ username: options.username, password: options.password })
      return handler(options)
    },
    elearningFetch: (options) => {
      void options
      return elearningHandler(options)
    },
  }),
)

/** 拿到 fixture 那一份数据，但**去掉「只有截止时间」的考试** —— 用于「全成功」路径 */
function fixtureHandlerWithoutUnscheduled(): FudanFetchFn {
  return async () => ({ ...fixtureResult(), unscheduledExams: [] })
}

// ─────────────────────────────────────────────────────────────────────────────
// 一、纯函数（不依赖数据库，没有 DATABASE_URL 也照跑）
// ─────────────────────────────────────────────────────────────────────────────

const SEMESTER_A: FudanSemester = {
  id: 'SEM-A',
  name: '2026-2027学年1学期',
  startDate: '2026-09-06',
  endDate: '2027-01-09',
  weekCount: 18,
}
const SEMESTER_B: FudanSemester = {
  id: 'SEM-B',
  name: '2025-2026学年2学期',
  startDate: '2026-03-01',
  endDate: '2026-07-04',
  weekCount: 18,
}

function resultOf(overrides: Partial<FudanFetchResult> = {}): FudanFetchResult {
  return {
    semesters: [SEMESTER_A],
    currentSemesterId: SEMESTER_A.id,
    courses: [],
    exams: [],
    papers: [],
    unscheduledExams: [],
    periods: [],
    ...overrides,
  }
}

describe('抓取落库的纯函数', () => {
  it('学期判定：currentSemesterId 命中就用它（哪怕列表里还有别的学期）', () => {
    const resolved = resolveSemester(
      resultOf({ semesters: [SEMESTER_A, SEMESTER_B], currentSemesterId: SEMESTER_B.id }),
    )
    expect(resolved.id).toBe('SEM-B')
  })

  it('学期判定：没给 currentSemesterId 但只有一个学期 → 用它（此时谈不上猜）', () => {
    expect(resolveSemester(resultOf({ currentSemesterId: null })).id).toBe('SEM-A')
  })

  it('学期判定：有多个学期却没说哪个是当前 → **抛错**，不替它挑一个', () => {
    // 挑错的后果是整学期的课错位若干周，而且看起来很正常 —— 宁可整轮失败
    expect(() =>
      resolveSemester(resultOf({ semesters: [SEMESTER_A, SEMESTER_B], currentSemesterId: null })),
    ).toThrowError(/挑一个来用就是猜/)
  })

  it('学期判定：currentSemesterId 对不上 / 一个学期都没有 → 都抛错', () => {
    expect(() =>
      resolveSemester(resultOf({ semesters: [SEMESTER_A], currentSemesterId: '不存在的学期' })),
    ).toThrowError(/不在学期列表里/)
    expect(() =>
      resolveSemester(resultOf({ semesters: [], currentSemesterId: null })),
    ).toThrowError(/一个学期都没有/)
  })

  it('external_id：课程含学期 + lessonId + 时间槽 + **周次**；考试含学期 + 名称 + 开始时刻', () => {
    const courseId = courseActivityExternalId('SEM-A', {
      lessonId: 'L-1',
      weekday: 1,
      startUnit: 1,
      endUnit: 2,
      weeks: [1, 2, 3],
    })
    expect(courseId).toBe('SEM-A|course|L-1|1-1-2|1,2,3')

    // 同一门课的**另一个时间槽**必须是另一个键，否则几个时段会互相覆盖
    expect(
      courseActivityExternalId('SEM-A', {
        lessonId: 'L-1',
        weekday: 3,
        startUnit: 3,
        endUnit: 4,
        weeks: [1, 2, 3],
      }),
    ).not.toBe(courseId)

    // ★ **周次不同也必须是不同的键**：真实数据里同一门课、同一时间槽、
    //   不同周次是多条 activity（周次混在一起就全错）
    expect(
      courseActivityExternalId('SEM-A', {
        lessonId: 'L-1',
        weekday: 1,
        startUnit: 1,
        endUnit: 2,
        weeks: [4, 5, 6],
      }),
    ).not.toBe(courseId)

    // 同一门课在**另一个学期**也必须是另一个键，否则下学期会覆盖这学期
    expect(
      courseActivityExternalId('SEM-B', {
        lessonId: 'L-1',
        weekday: 1,
        startUnit: 1,
        endUnit: 2,
        weeks: [1, 2, 3],
      }),
    ).not.toBe(courseId)

    const examId = examExternalId('SEM-A', {
      title: '高等数学 A 考试',
      startAt: new Date('2026-12-30T00:30:00.000Z'),
    })
    expect(examId).toBe('SEM-A|exam|高等数学 A 考试|2026-12-30T00:30:00.000Z')
    expect(
      examExternalId('SEM-A', {
        title: '高等数学 A 考试',
        startAt: new Date('2026-12-31T00:30:00.000Z'),
      }),
    ).not.toBe(examId)

    expect(semesterScopePrefix('SEM-A')).toBe('SEM-A|')
  })

  it('脱敏器：学号与密码都被隐去，且**先证明没脱敏的原文里确实有它们**', () => {
    const raw = `error: user=${TEST_USERNAME} password=${TEST_PASSWORD}`
    const redact = createRedactor([TEST_USERNAME, TEST_PASSWORD])

    expect(raw).toContain(TEST_USERNAME)
    expect(raw).toContain(TEST_PASSWORD)

    const cleaned = redact(raw)
    expect(cleaned).not.toContain(TEST_USERNAME)
    expect(cleaned).not.toContain(TEST_PASSWORD)
    expect(cleaned).toContain('［已隐去］')
  })

  it('脱敏器：null 进 null 出；空串不进替换表', () => {
    expect(createRedactor([TEST_PASSWORD])(null)).toBeNull()
    expect(createRedactor(['', TEST_PASSWORD])('abc')).toBe('abc')
  })

  it('学校请求失败时保留连接错误码，不复制底层的认证或下载地址', () => {
    const detail = failureOf(
      new FudanFetchError('认证第 1 步：请求失败（fetch failed）', {
        cause: new TypeError('fetch failed', {
          cause: Object.assign(new Error('https://example.com/file?signature=private'), {
            code: 'UND_ERR_CONNECT_TIMEOUT',
          }),
        }),
      }),
      { source: 'fudan_elearning', itemRef: null },
    )
    expect(detail.source).toBe('fudan_elearning')
    expect(detail.message).toBe('认证第 1 步：请求失败（fetch failed） [UND_ERR_CONNECT_TIMEOUT]')
    expect(JSON.stringify(detail)).not.toContain('signature=')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 二、落库（连真实数据库；网络那一层是假的）
// ─────────────────────────────────────────────────────────────────────────────

describe.skipIf(!hasDatabase)('抓取落库（真实数据库 + 真 fixture，只有网络是假的）', () => {
  let actor: TestActor

  beforeEach(async () => {
    handler = fixtureHandlerWithoutUnscheduled()
    fetchCalls.length = 0
    actor = await createTestActor(testDb)
  })

  afterEach(async () => {
    await flushBackground()
    await deleteTestActor(actor, testDb)
  })

  async function putCredentials(username = TEST_USERNAME, password = TEST_PASSWORD): Promise<void> {
    await new CredentialsService(makeTestDeps()).putFudan(actor.userId, { username, password })
  }

  interface StatusBody {
    lastRun: {
      status: string
      stats: Record<string, number> | null
      errorSummary: string | null
    } | null
    failures: Failure[]
    running: boolean
  }

  /** 触发一次同步，并**等后台抓取真的跑完**（否则断言在看运气） */
  async function triggerSync(): Promise<string> {
    const res = await app.request('/api/v1/sync/fudan', {
      method: 'POST',
      headers: actor.headers,
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { jobRunId: string }
    await flushBackground()
    return body.jobRunId
  }

  async function syncStatus(): Promise<StatusBody> {
    const res = await app.request('/api/v1/sync/status', { headers: actor.headers })
    expect(res.status).toBe(200)
    return (await res.json()) as StatusBody
  }

  /** 这个用户库里**抓取来的**日程行 */
  async function fudanRows() {
    return testDb
      .select()
      .from(events)
      .where(and(eq(events.userId, actor.userId), eq(events.source, 'fudan')))
      .orderBy(asc(events.startAt))
  }

  async function failureRows(jobRunId: string) {
    return testDb.select().from(ingestFailures).where(eq(ingestFailures.jobRunId, jobRunId))
  }

  // ── 全链路 ───────────────────────────────────────────────────────────────

  it('教务通过读取检查后被接管，旧学期、课表和失败记录均不能覆盖新结果', async () => {
    await putCredentials()
    const deps = makeTestDeps(testDb, { elearningFetch: elearningHandler })
    const jobs = new JobsService(deps)
    const old = await jobs.acquire(actor.userId, 'daily_sync', 'manual')
    const save = SemestersService.prototype.save
    let enter!: () => void
    let release!: () => void
    const entered = new Promise<void>((resolve) => {
      enter = resolve
    })
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const gate = vi
      .spyOn(SemestersService.prototype, 'save')
      .mockImplementationOnce(async function (
        this: SemestersService,
        ...args: Parameters<typeof save>
      ) {
        enter()
        await released
        return save.apply(this, args)
      })
    const first = new FudanSyncService(deps, async () => fixtureResult()).run(
      actor.userId,
      old.run.id,
    )
    try {
      await Promise.race([
        entered,
        first.then(() => {
          throw new Error('旧同步未到达学期写入步骤')
        }),
      ])
      await testDb
        .update(jobRuns)
        .set({ startedAt: new Date(Date.now() - LEASE_MS - 1000) })
        .where(eq(jobRuns.id, old.run.id))
      const next = await jobs.acquire(actor.userId, 'daily_sync', 'manual')
      const fresh = fixtureResult()
      fresh.unscheduledExams = []
      fresh.semesters = fresh.semesters.map((semester) =>
        semester.id === fresh.currentSemesterId
          ? { ...semester, name: '更新后的学期名称' }
          : semester,
      )
      fresh.courses[0]!.courseName = '更新后的课名'
      const latest = await new FudanSyncService(deps, async () => fresh).run(
        actor.userId,
        next.run.id,
      )
      expect(latest.status).toBe('success')
      const expected = await fudanRows()
      expect(expected.some(({ title }) => title === '更新后的课名')).toBe(true)
      release()
      expect(await first).toMatchObject({
        status: 'failed',
        errorSummary: expect.stringContaining('租约'),
      })
      expect(await new SemestersService(deps).get(actor.userId)).toMatchObject({
        name: '更新后的学期名称',
      })
      expect(await fudanRows()).toEqual(expected)
      expect(await failureRows(old.run.id)).toEqual([])
    } finally {
      release()
      await first
      gate.mockRestore()
    }
  })

  it('全链路：5 条课程时间槽 + 3 场考试落库，字段逐个对上', async () => {
    await putCredentials()
    const runId = await triggerSync()

    const status = await syncStatus()
    expect(status.lastRun?.status).toBe('success')
    expect(status.failures).toHaveLength(0)
    expect(status.lastRun?.stats).toMatchObject({
      courses: 4,
      courseEvents: COURSE_ROWS,
      exams: 3,
      examEvents: EXAM_ROWS,
      conflicts: 0,
      skippedDeleted: 0,
      failures: 0,
    })

    // 解密出来的凭据确实传给了抓取函数（假的是网络，不是凭据链路）
    expect(fetchCalls).toEqual([{ username: TEST_USERNAME, password: TEST_PASSWORD }])
    expect(runId).toMatch(/^[0-9a-f-]{36}$/)

    const rows = await fudanRows()
    expect(rows).toHaveLength(COURSE_ROWS + EXAM_ROWS)

    const math = rows.find((row) => row.externalId === MATH_MONDAY_ID)
    expect(math).toBeDefined()
    expect(math?.type).toBe('class')
    expect(math?.title).toBe('高等数学 A')
    expect(math?.location).toBe('H3109')
    // 第 1 周**周日**是 2026-09-06 → 第 1 周周一 2026-09-07 08:00（北京）= UTC 00:00
    expect(math?.startAt?.toISOString()).toBe('2026-09-07T00:00:00.000Z')
    // 第 1-2 节 08:00–09:40 = 100 分钟
    expect(math?.durationMin).toBe(100)
    expect(math?.tzid).toBe('Asia/Shanghai')
    expect(math?.isAllDay).toBe(false)
    expect(math?.rrule).toContain('RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=16')
    expect(math?.userModified).toBe(false)
    expect(math?.missingFromSource).toBe(false)
    expect(math?.deletedAt).toBeNull()
    // 教务给了而 events 没有专门列的信息不能丢（教师 / 周次原文 / 学分）
    expect(math?.description).toContain('教师：张三')
    expect(math?.description).toContain('周次：1~16')
    expect(math?.description).toContain('学分 5')

    // 同一槽位两个教室 → 合并成一条，两个教室都留着
    const dataStructure = rows.find((row) => row.title === '数据结构' && row.type === 'class')
    expect(dataStructure?.location).toBe('H逸夫楼204 / H逸夫楼205')

    const exam = rows.find((row) => row.title === '高等数学 A 考试')
    expect(exam?.externalId).toBe(`${SEMESTER_ID}|exam|lesson:9000014`)
    expect(exam?.startAt?.toISOString()).toBe('2026-12-30T00:30:00.000Z')
    expect(exam?.durationMin).toBe(120)
    expect(exam?.rrule).toBeNull()
    expect(exam?.description).toContain('监考：张三')
  })

  it('隔周/离散的周次一次不少：思想道德与法治两条时间槽各自展开 6 次与 4 次', async () => {
    await putCredentials()
    await triggerSync()

    const res = await app.request(
      '/api/v1/events?from=2026-09-01T00:00:00.000Z&to=2027-02-01T00:00:00.000Z',
      { headers: actor.headers },
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { instances: { title: string; startAt: string }[] }

    const occurrences = body.instances.filter((i) => i.title === '思想道德与法治')
    // ★ 这条就是「周次不连续时不许丢后续周次」的落点：旧项目这里只剩第 1 周
    //    周一…周二 11-13 节「1~5(单),9~13(单)」= 1,3,5,9,11,13 共 6 次；
    //    另一条「4,8,12,15」共 4 次。两条**不合并**（真实数据里它们教室都不同）
    expect(occurrences).toHaveLength(10)
    expect(occurrences.map((i) => i.startAt)).toContain('2026-09-08T10:30:00.000Z') // 第 1 周周二
    expect(occurrences.map((i) => i.startAt)).toContain('2026-12-01T10:30:00.000Z') // 第 13 周周二
  })

  it('重复抓取保留课程与考试的编辑版本，只写入真实变动', async () => {
    await putCredentials()
    await triggerSync()
    const before = await fudanRows()
    expect(before).toHaveLength(COURSE_ROWS + EXAM_ROWS)

    await triggerSync()
    const after = await fudanRows()
    expect(after).toHaveLength(COURSE_ROWS + EXAM_ROWS)

    const beforeById = new Map(before.map((row) => [row.externalId, row]))
    for (const row of after) {
      const old = beforeById.get(row.externalId)
      expect(old, `第二次抓取多出了 externalId=${String(row.externalId)} 的行`).toBeDefined()
      expect(row).toEqual(old)
    }
    expect((await syncStatus()).lastRun).toMatchObject({
      status: 'success',
      stats: { courseEvents: 0, examEvents: 0 },
    })

    handler = async () => {
      const base = fixtureResult()
      return {
        ...base,
        unscheduledExams: [],
        exams: base.exams.map((exam) =>
          exam.title === '高等数学 A 考试' ? { ...exam, location: '改到新教室' } : exam,
        ),
      }
    }
    await triggerSync()
    for (const row of await fudanRows()) {
      const old = beforeById.get(row.externalId)!
      if (row.title === '高等数学 A 考试') {
        expect(row).toMatchObject({ id: old.id, location: '改到新教室' })
        expect(row.updatedAt.getTime()).toBeGreaterThan(old.updatedAt.getTime())
      } else {
        expect(row).toEqual(old)
      }
    }
    expect((await syncStatus()).lastRun?.stats).toMatchObject({ courseEvents: 0, examEvents: 1 })
  })

  it('★ 同步会把「当前学期」写下来 —— 今天页的「第 N 教学周」靠它', async () => {
    await putCredentials()

    // 同步之前：**没有学期**。界面据此显示「未设置学期起始日」，
    // 而不是拿一个估算出来的日期顶替（那会让整份周次安静地错位）
    const before = await app.request('/api/v1/semester/current', { headers: actor.headers })
    expect(before.status).toBe(200)
    expect(((await before.json()) as { semester: unknown }).semester).toBeNull()

    await triggerSync()

    const response = await app.request('/api/v1/semester/current', { headers: actor.headers })
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      semester: {
        externalId: string
        name: string
        startDate: string
        endDate: string
        weekCount: number | null
      } | null
    }
    expect(body.semester?.externalId).toBe(SEMESTER_ID)
    expect(body.semester?.name).toBe('2026-2027学年1学期')
    // ★ 第 1 周的**周日**，不是周一
    expect(body.semester?.startDate).toBe('2026-09-06')
    expect(body.semester?.endDate).toBe('2027-01-09')
    expect(body.semester?.weekCount).toBe(18)

    // 再同步一次：同账号同学期只保留一行。
    await triggerSync()
    const rows = await testDb.select().from(semesters).where(eq(semesters.userId, actor.userId))
    expect(rows).toHaveLength(1)
    expect(rows[0]?.externalId).toBe(SEMESTER_ID)
  })

  it('学期初版、改期、改回各汇报一次，旧版考试和手动修改保持同一条日程', async () => {
    await putCredentials()
    const base = fixtureResult()
    const exam = base.exams.find((item) => item.lessonId === '9000014')!
    const legacyId = examExternalId(SEMESTER_ID, { title: exam.title, startAt: exam.startAt })
    const [legacy] = await testDb
      .insert(events)
      .values({
        userId: actor.userId,
        source: 'fudan',
        externalId: legacyId,
        type: 'exam',
        title: exam.title,
        startAt: exam.startAt,
        durationMin: exam.durationMin,
        tzid: 'Asia/Shanghai',
      })
      .returning()
    const schoolNotices = () =>
      testDb
        .select()
        .from(agentTasks)
        .innerJoin(agentConversations, eq(agentTasks.conversationId, agentConversations.id))
        .where(and(eq(agentTasks.userId, actor.userId), eq(agentConversations.isMain, true)))
        .orderBy(asc(agentTasks.createdAt))
    handler = async () => base
    await triggerSync()
    await triggerSync()
    let reports = await schoolNotices()
    expect(reports).toHaveLength(1)
    expect(reports[0]?.agent_tasks.messages[0]?.text).toMatch(/首份教务安排.*3 场考试/s)
    expect(reports[0]?.agent_tasks.messages[0]?.text).toContain('请核对缺失时间')
    const changed = new Date(exam.startAt.getTime() + 3_600_000)
    handler = async () => ({
      ...base,
      exams: base.exams.map((item) => (item === exam ? { ...exam, startAt: changed } : item)),
    })
    await triggerSync()
    const updated = (await fudanRows()).filter((row) => row.title === exam.title)
    expect(updated.map(({ id, startAt }) => [id, startAt])).toEqual([[legacy!.id, changed]])
    await testDb
      .update(events)
      .set({ userModified: true, location: '自己记的地点' })
      .where(eq(events.id, legacy!.id))
    handler = async () => base
    await triggerSync()
    await triggerSync()
    reports = await schoolNotices()
    expect(reports).toHaveLength(3)
    expect(reports[1]?.agent_tasks.messages[0]?.text).toContain(`${exam.title}有变动`)
    expect(reports[2]?.agent_tasks.messages[0]?.text).toContain('保留你的手动修改')
    expect((await fudanRows()).find((row) => row.id === legacy!.id)).toMatchObject({
      startAt: changed,
      location: '自己记的地点',
      missingFromSource: false,
    })
  })

  it('考核获取失败时照常汇报课表变化，提前导入下一学期保留当前学期', async () => {
    await putCredentials()
    const base = fixtureResult()
    const before = base.courses[0]!
    const upcoming = {
      id: '528',
      name: '下学期',
      startDate: '2027-02-21',
      endDate: '2027-07-07',
      weekCount: 18,
    }
    handler = async () => base
    await triggerSync()
    const savedExams = (await fudanRows()).filter((row) => row.type === 'exam')
    handler = async () => ({
      ...base,
      exams: [],
      papers: [],
      unscheduledExams: [],
      courses: [
        {
          ...before,
          activities: before.activities.map((item) => ({
            ...item,
            rooms: ['改到新教室'],
          })),
        },
        ...base.courses.slice(1),
      ],
      sourceErrors: { assessments: { cause: new FudanFetchError('考试接口测试失败', {}) } },
    })
    await triggerSync()
    const retainedExams = (await fudanRows()).filter((row) => row.type === 'exam')
    expect(retainedExams).toHaveLength(savedExams.length)
    expect(retainedExams).toEqual(expect.arrayContaining(savedExams))
    const termSnapshot = await new SemestersService(makeTestDeps()).schoolSnapshot(
      actor.userId,
      SEMESTER_ID,
    )
    expect(termSnapshot.assessments?.filter((row) => row.kind === 'exam')).toHaveLength(3)
    expect((await syncStatus()).failures[0]).toMatchObject({
      source: 'fudan_exam',
      message: '考试接口测试失败',
    })
    handler = async () => ({
      ...base,
      semesters: [...base.semesters, upcoming],
      currentSemesterId: upcoming.id,
    })
    await triggerSync()
    const decemberApp = createApp(
      makeTestDeps(testDb, {
        tz: { ...testTz, businessDate: (at = new Date('2026-12-02')) => testTz.businessDate(at) },
      }),
    )
    const response = await decemberApp.request('/api/v1/semester/current', {
      headers: actor.headers,
    })
    expect(await response.json()).toMatchObject({ semester: { externalId: SEMESTER_ID } })
    const notices = await testDb
      .select()
      .from(agentTasks)
      .where(eq(agentTasks.userId, actor.userId))
    expect(notices).toHaveLength(3)
    expect(notices.some((row) => row.messages[0]?.text.includes('改到新教室'))).toBe(true)
    expect(notices.some((row) => row.messages[0]?.text.includes('下学期的首份教务安排'))).toBe(true)
    expect(notices.some((row) => row.messages[0]?.text.includes('本次未列出'))).toBe(false)
  })

  it('教务通知写入中断时快照一并回滚，下轮只补发一次', async () => {
    await putCredentials()
    await triggerSync()
    const deps = makeTestDeps()
    const semesterService = new SemestersService(deps)
    const previous = await semesterService.schoolSnapshot(actor.userId, SEMESTER_ID)
    const base = fixtureResult()
    const term = base.semesters.find(({ id }) => id === SEMESTER_ID)!
    const lease = await new JobsService(deps).acquire(actor.userId, 'daily_sync', 'manual')
    const readNotices = () =>
      testDb.select().from(agentTasks).where(eq(agentTasks.userId, actor.userId))
    const initial = await readNotices()

    const realBatch = testDb.batch.bind(testDb)
    const failure = vi
      .spyOn(testDb, 'batch')
      .mockImplementationOnce((statements) =>
        realBatch([...statements, testDb.execute(sql`select 1 / 0`)]),
      )
    try {
      await expect(
        publishSchoolSnapshot(
          testDb, actor.userId, lease.run.id, term, previous, { courses: [] }, term.startDate,
        ),
      ).rejects.toThrow()
    } finally {
      failure.mockRestore()
    }
    expect(await semesterService.schoolSnapshot(actor.userId, SEMESTER_ID)).toEqual(previous)
    expect(await readNotices()).toEqual(initial)
    await new JobsService(deps).finish(lease.run.id, 'failed')

    handler = async () => ({ ...base, courses: [], unscheduledExams: [] })
    await triggerSync()
    await triggerSync()
    const reports = await readNotices()
    expect(reports.filter((row) => row.messages[0]?.text.includes('教务本次未列出'))).toHaveLength(
      1,
    )
  })

  // ── 用户改过 / 删过 ──────────────────────────────────────────────────────

  it('用户改过的记录：抓取不覆盖，改记一条冲突，运行降级为 partial', async () => {
    await putCredentials()
    await triggerSync()

    const target = (await fudanRows()).find((row) => row.externalId === MATH_MONDAY_ID)
    expect(target).toBeDefined()

    const patch = await app.request(`/api/v1/events/${target!.id}`, {
      method: 'PATCH',
      headers: actor.headers,
      body: JSON.stringify({
        title: '我自己改的标题',
        clientUpdatedAt: target!.updatedAt.toISOString(),
      }),
    })
    expect(patch.status).toBe(200)

    await triggerSync()

    const kept = (await fudanRows()).find((row) => row.id === target!.id)
    expect(kept?.title).toBe('我自己改的标题')
    expect(kept?.userModified).toBe(true)
    expect(await fudanRows()).toHaveLength(COURSE_ROWS + EXAM_ROWS)

    const status = await syncStatus()
    expect(status.lastRun?.status).toBe('partial')
    expect(status.lastRun?.stats).toMatchObject({ conflicts: 1, courseEvents: 0 })
    const conflict = status.failures.find((failure) => failure.message.includes('被你改过'))
    expect(conflict?.itemRef).toBe('高等数学 A')
  })

  it('保留用户删除日程的结果，跳过计数且同步成功', async () => {
    await putCredentials()
    await triggerSync()

    const target = (await fudanRows()).find((row) => row.externalId === MATH_MONDAY_ID)
    expect(target).toBeDefined()

    const del = await app.request(`/api/v1/events/${target!.id}`, {
      method: 'DELETE',
      headers: actor.headers,
      body: JSON.stringify({ clientUpdatedAt: target!.updatedAt.toISOString() }),
    })
    expect(del.status).toBe(200)

    await triggerSync()

    const after = (await fudanRows()).find((row) => row.id === target!.id)
    expect(after?.deletedAt).not.toBeNull()

    const res = await app.request(
      '/api/v1/events?from=2026-09-01T00:00:00.000Z&to=2027-02-01T00:00:00.000Z',
      { headers: actor.headers },
    )
    const body = (await res.json()) as { instances: { title: string; startAt: string }[] }
    expect(
      body.instances.filter(
        (i) => i.title === '高等数学 A' && i.startAt.endsWith('T00:00:00.000Z'),
      ),
    ).toHaveLength(0)

    // 别的课完全不受影响
    expect(body.instances.filter((i) => i.title === '数据结构').length).toBeGreaterThan(0)

    const status = await syncStatus()
    expect(status.lastRun?.status).toBe('success')
    expect(status.lastRun?.stats).toMatchObject({ skippedDeleted: 1, failures: 0 })
    expect(status.failures).toHaveLength(0)
  })

  it('教务侧消失的记录：标 missingFromSource 而不是删除；再出现时撤销标记', async () => {
    await putCredentials()
    await triggerSync()
    const target = (await fudanRows()).find((row) => row.title === '大学英语')
    expect(target).toBeDefined()

    handler = async () => {
      const base = fixtureResult()
      return { ...base, courses: base.courses.filter((course) => course.courseName !== '大学英语') }
    }
    await triggerSync()

    const flagged = (await fudanRows()).find((row) => row.id === target!.id)
    expect(flagged, '教务侧看不到了就删掉 = 静默丢数据，铁律禁止').toBeDefined()
    expect(flagged?.deletedAt).toBeNull()
    expect(flagged?.missingFromSource).toBe(true)
    expect((await syncStatus()).lastRun?.stats).toMatchObject({ markedMissing: 1 })

    handler = fixtureHandlerWithoutUnscheduled()
    await triggerSync()
    expect((await fudanRows()).find((row) => row.id === target!.id)?.missingFromSource).toBe(false)
  })

  // ── 「有考试时间但不足以建成日程」的那条路 ───────────────────────────────

  it('「其他」类考试不建也不报；非「其他」却缺开始时间才记一条可见的失败条目', async () => {
    await putCredentials()
    handler = async () => fixtureResult() // 这一份里带着「段位剑术二段」（其他）与「大学英语」（开卷、缺开始时间）
    const runId = await triggerSync()

    const rows = await fudanRows()
    expect(rows.filter((row) => row.title.startsWith('段位剑术二段'))).toHaveLength(0)

    const failures = await failureRows(runId)
    // ★ 「其他」= 没有统一考试，是正常状态 —— **不许**出现失败条目
    expect(failures.some((f) => f.itemRef === '段位剑术二段')).toBe(false)

    const note = failures.find((f) => f.itemRef === '大学英语')
    expect(note, '不建日程可以，静默丢掉不行').toBeDefined()
    expect(note?.message).toContain('没给开始时间')
    expect(note?.actual).toContain('examEndDate')

    const status = await syncStatus()
    expect(status.lastRun?.status).toBe('partial')
  })

  it('考试时间不完整时保留尚无法核对的既有考试，完整同步后恢复标记', async () => {
    await putCredentials()
    await triggerSync()
    const base = fixtureResult()
    const [unseenExam, ...exams] = base.exams
    const before = await fudanRows()
    const exam = before.find((row) => row.externalId === examExternalId(SEMESTER_ID, unseenExam!))!
    const course = before.find((row) => row.title === '大学英语')!
    const courses = base.courses.filter((row) => row.courseName !== course.title)

    handler = async () => ({ ...base, courses, exams })
    const runId = await triggerSync()
    const partial = await fudanRows()
    expect(partial.find((row) => row.id === exam.id)).toEqual(exam)
    expect(partial.find((row) => row.id === course.id)?.missingFromSource).toBe(true)
    expect((await syncStatus()).lastRun?.status).toBe('partial')
    expect(await failureRows(runId)).toEqual([
      expect.objectContaining({ source: 'fudan_exam', itemRef: '大学英语' }),
    ])

    handler = async () => ({ ...base, courses, exams, unscheduledExams: [] })
    await triggerSync()
    const completed = await fudanRows()
    expect(completed.find((row) => row.id === exam.id)?.missingFromSource).toBe(true)
    expect((await syncStatus()).lastRun).toMatchObject({
      status: 'success',
      stats: { markedMissing: 1 },
    })
  })

  // ── 失败路径 ─────────────────────────────────────────────────────────────

  it('教务仍返回的课节缺时间时保留已有日程，同轮确实消失的课节照常标记', async () => {
    await putCredentials()
    await triggerSync()
    const rowsBefore = await fudanRows()
    const kept = rowsBefore.find((row) => row.title === '大学英语')!
    const removed = rowsBefore.find((row) => row.title === '高等数学 A')!

    handler = async () => {
      const base = fixtureResult()
      return {
        ...base,
        unscheduledExams: [],
        courses: base.courses
          .filter((course) => course.courseName !== removed.title)
          .map((course) =>
            course.courseName === kept.title
              ? {
                  ...course,
                  activities: course.activities.map((activity) => ({
                    ...activity,
                    endWallClock: null,
                  })),
                }
              : course,
          ),
      }
    }
    const runId = await triggerSync()
    const rowsAfter = await fudanRows()
    expect((await syncStatus()).lastRun?.status).toBe('partial')
    expect(await failureRows(runId)).toEqual([
      expect.objectContaining({ source: 'fudan_course', itemRef: kept.title }),
    ])
    expect(rowsAfter.find((row) => row.id === kept.id)).toEqual(kept)
    expect(rowsAfter.find((row) => row.id === removed.id)?.missingFromSource).toBe(true)

    handler = fixtureHandlerWithoutUnscheduled()
    await triggerSync()
    expect((await fudanRows()).find((row) => row.id === kept.id)?.missingFromSource).toBe(false)
    expect((await syncStatus()).lastRun?.status).toBe('success')
  })

  it('单条算不出时刻：**整条不落库**、记失败条目、其余照常落库，运行是 partial', async () => {
    await putCredentials()
    handler = async () => {
      const base = fixtureResult()
      // 把「大学英语」的上课时刻抹掉一半 —— 教务只给半个时间时必须报错，不许补
      const courses = base.courses.map((course) =>
        course.courseName === '大学英语'
          ? {
              ...course,
              activities: course.activities.map((activity) => ({
                ...activity,
                endWallClock: null,
              })),
            }
          : course,
      )
      return { ...base, courses }
    }
    const runId = await triggerSync()

    const rows = await fudanRows()
    expect(rows.some((row) => row.title === '大学英语')).toBe(false)
    expect(rows).toHaveLength(COURSE_ROWS + EXAM_ROWS - 1)

    const failures = await failureRows(runId)
    expect(failures.some((f) => f.itemRef === '大学英语')).toBe(true)
    expect((await syncStatus()).lastRun?.status).toBe('partial')
  })

  it('没配凭据 → 明确失败，且失败条目里没有人话以外的内容', async () => {
    const runId = await triggerSync()
    const failures = await failureRows(runId)
    expect(failures).toHaveLength(1)
    expect(failures[0]?.message).toContain('尚未配置复旦教务凭据')
    expect((await syncStatus()).lastRun?.status).toBe('failed')
  })

  it('凭据被拒 → failed，且**学号密码一个字都不出现在响应里**', async () => {
    await putCredentials()
    handler = async () => {
      throw new FudanAuthError(
        `统一身份认证拒绝了这个凭据：认证失败,您还有4次重试机会。原因分析： 用户名或密码错误 ` +
          `（服务端回显里带着 ${TEST_USERNAME} 与 ${TEST_PASSWORD}）`,
        {
          expected: '含 loginToken 的成功响应',
          actual: `{"loginName":"${TEST_USERNAME}","password":"${TEST_PASSWORD}"}`,
          itemRef: TEST_USERNAME,
        },
      )
    }
    await triggerSync()

    const status = await syncStatus()
    expect(status.lastRun?.status).toBe('failed')

    const serialized = JSON.stringify(status)
    expect(serialized).not.toContain(TEST_USERNAME)
    expect(serialized).not.toContain(TEST_PASSWORD)
    expect(serialized).toContain('［已隐去］')
  })

  it('网络层失败（FudanFetchError）→ failed 且状态可读', async () => {
    await putCredentials()
    handler = async () => {
      throw new FudanFetchError('取课表页（学期与身份）：请求失败（timeout）', {
        itemRef: 'https://fdjwgl.fudan.edu.cn/student/for-std/course-table',
      })
    }
    await triggerSync()
    const status = await syncStatus()
    expect(status.lastRun?.status).toBe('failed')
    expect(status.lastRun?.errorSummary).toContain('取课表页')
  })

  it('学期起始日算不出日期（越界）→ 整轮失败，不建任何日程', async () => {
    await putCredentials()
    handler = async () => {
      const base = fixtureResult()
      return {
        ...base,
        // 教务的周次表只到第 4 周，而课排到第 16 周 → 说明起始日或数据有问题
        semesters: base.semesters.map((semester) => ({ ...semester, weekCount: 4 })),
      }
    }
    await triggerSync()

    expect((await fudanRows()).length).toBe(EXAM_ROWS) // 考试与周次无关，仍然落库
    const status = await syncStatus()
    expect(status.lastRun?.status).toBe('partial')
    expect(status.failures.some((f) => f.message.includes('超出学期总周数'))).toBe(true)
  })

  it('学期列表为空 → 整轮失败（绝不用估算的起始日顶替）', async () => {
    await putCredentials()
    handler = async () => ({ ...fixtureResult(), semesters: [], currentSemesterId: null })
    await triggerSync()
    expect((await syncStatus()).lastRun?.status).toBe('failed')
    expect((await fudanRows()).length).toBe(0)
  })

  it('周次是周日算起这一条守住了：起始日不是周日 → 换算直接抛错', async () => {
    await putCredentials()
    handler = async () => {
      const base = fixtureResult()
      // 2026-09-07 是周一 —— 拿它当第 1 周的起点就是「按周一算」，必须被拒
      return {
        ...base,
        semesters: base.semesters.map((semester) => ({
          ...semester,
          startDate: '2026-09-07',
        })),
      }
    }
    await triggerSync()

    expect((await fudanRows()).length).toBe(EXAM_ROWS)
    const status = await syncStatus()
    expect(status.failures.some((f) => f.message.includes('不是周日'))).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 三、eLearning（Canvas）：作业 → 待办
// ─────────────────────────────────────────────────────────────────────────────

describe.skipIf(!hasDatabase)('eLearning 落库（真实数据库 + 真 fixture，只有网络是假的）', () => {
  let actor: TestActor

  beforeEach(async () => {
    handler = fixtureHandlerWithoutUnscheduled()
    elearningHandler = async () => elearningResult()
    fetchCalls.length = 0
    actor = await createTestActor(testDb)
  })

  afterEach(async () => {
    await flushBackground()
    await deleteTestActor(actor, testDb)
  })

  async function putCredentials(): Promise<void> {
    await new CredentialsService(makeTestDeps()).putFudan(actor.userId, {
      username: TEST_USERNAME,
      password: TEST_PASSWORD,
    })
  }

  async function triggerSync(): Promise<string> {
    const res = await app.request('/api/v1/sync/fudan', {
      method: 'POST',
      headers: actor.headers,
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { jobRunId: string }
    await flushBackground()
    return body.jobRunId
  }

  async function syncStatus() {
    const res = await app.request('/api/v1/sync/status', { headers: actor.headers })
    expect(res.status).toBe(200)
    return (await res.json()) as {
      lastRun: { status: string; stats: Record<string, number> | null } | null
      failures: Failure[]
    }
  }

  /** 这个用户的 eLearning 待办 */
  async function taskRows() {
    return testDb
      .select()
      .from(tasks)
      .where(and(eq(tasks.userId, actor.userId), eq(tasks.source, 'elearning')))
      .orderBy(asc(tasks.title))
  }

  /** 这个用户抓取来的日程行 —— 用来证明「eLearning 挂了不拖累教务」 */
  async function fudanRows() {
    return testDb
      .select()
      .from(events)
      .where(and(eq(events.userId, actor.userId), eq(events.source, 'fudan')))
  }

  const ASSIGNMENT_COUNT = 4 // 数据结构 2 条 + 概率论 2 条

  const inventories = (userId: string) =>
    testDb.select().from(agentSchoolInventories).where(eq(agentSchoolInventories.userId, userId))

  it('教务按类别等待确认，初版合并，改期使旧确认失效且保留手动修改和删除', async () => {
    await putCredentials()
    await testDb.update(users).set({ schoolIntake: [
      { kind: 'exam', mode: 'confirm', revision: 1 },
      { kind: 'paper', mode: 'confirm', revision: 1 },
    ] }).where(eq(users.id, actor.userId))
    const paper = {
      lessonId: '1046001',
      courseName: '形势与政策',
      deadline: new Date('2026-12-14T07:00:00Z'),
      remark: '期末论文',
    }
    let examOffset = 0
    let includePaper = true
    handler = async () => {
      const result = fixtureResult()
      return {
        ...result,
        unscheduledExams: [],
        papers: includePaper ? [paper] : [],
        exams: result.exams.map((exam, index) => index && examOffset < 7_200_000 ? exam : {
          ...exam, startAt: new Date(exam.startAt.getTime() + examOffset),
        }),
      }
    }
    const rows = () => testDb.select().from(tasks).where(and(eq(tasks.userId, actor.userId), eq(tasks.source, 'fudan')))
    const cards = async () => (await testDb.select().from(agentTasks)
      .where(eq(agentTasks.userId, actor.userId))).flatMap(
      ({ schoolIntake }) => schoolIntake?.type === 'review' ? [schoolIntake] : [],
    )
    const confirm = (id: string, headers = actor.headers) => app.request(`/api/v1/agent/tasks/${id}/school-intake/confirm`, {
      method: 'POST', headers, body: JSON.stringify({ cardId: id }),
    })

    await triggerSync()
    const first = await cards()
    expect(first).toHaveLength(2)
    const examCard = first.find(({ kind }) => kind === 'exam')!
    const paperCard = first.find(({ kind }) => kind === 'paper')!
    expect(examCard.entries.length).toBeGreaterThan(1)
    expect((await fudanRows()).every(({ type }) => type === 'class')).toBe(true)
    expect(await rows()).toHaveLength(0)
    await triggerSync()
    expect(await cards()).toEqual(first)

    examOffset = 3_600_000
    await triggerSync()
    const currentExam = (await cards()).find(({ kind, expired }) => kind === 'exam' && !expired)!
    expect(currentExam.entries).toHaveLength(examCard.entries.length)
    expect(currentExam.id).not.toBe(examCard.id)
    expect((await confirm(examCard.id)).status).toBe(409)
    const receipts = await Promise.all([confirm(currentExam.id), confirm(currentExam.id)])
    expect(receipts.map(({ status }) => status)).toEqual([200, 200])
    const exams = (await fudanRows()).filter(({ type }) => type === 'exam')
    expect(exams).toHaveLength(examCard.entries.length)
    expect(exams.map(({ startAt }) => startAt?.getTime())).toContain(fixtureResult().exams[0]!.startAt.getTime() + examOffset)

    const [edited, deleted] = exams
    await testDb.update(events).set({ title: '个人修改', userModified: true }).where(eq(events.id, edited!.id))
    await testDb.update(events).set({ deletedAt: new Date() }).where(eq(events.id, deleted!.id))
    examOffset = 7_200_000
    const paperResponse = await confirm(paperCard.id)
    expect(paperResponse.status).toBe(200)
    expect(agentTaskResponseSchema.parse(await paperResponse.json()).task.schoolIntake?.appliedAt).toBeTruthy()
    const [savedPaper] = await rows()
    expect(savedPaper).toMatchObject({ externalId: `${SEMESTER_ID}|paper|${paper.lessonId}`, source: 'fudan' })
    includePaper = false
    await triggerSync()
    expect((await rows())[0]?.missingFromSource).toBe(false)
    const removal = (await cards()).find(({ entries }) => entries.some(({ removed }) => removed))!
    expect((await confirm(removal.id)).status).toBe(200)
    const updates = (await cards()).filter(({ kind, expired, appliedAt }) => kind === 'exam' && !expired && !appliedAt)
    expect(updates).toHaveLength(exams.length)
    for (const update of updates) expect((await confirm(update.id)).status).toBe(200)
    expect((await rows())[0]?.missingFromSource).toBe(true)
    expect((await fudanRows()).find(({ id }) => id === edited!.id)?.title).toBe('个人修改')
    expect((await fudanRows()).find(({ id }) => id === deleted!.id)?.deletedAt).toBeInstanceOf(Date)
  })

  it('论文同步为按学期去重的待办，改期更新同一条，手动完成或删除后不复原', async () => {
    await putCredentials()
    const paper = {
      lessonId: '1046001',
      courseName: '强国之路：形势、政策与使命Ⅲ',
      deadline: new Date('2026-12-14T07:00:00Z'),
      remark: '二维材料层厚的图像识别',
    }
    let currentDeadline = paper.deadline
    let hasPaper = true
    handler = async () => ({
      ...fixtureResult(),
      unscheduledExams: [],
      papers: hasPaper ? [{ ...paper, deadline: currentDeadline }] : [],
    })
    const paperRows = () =>
      testDb
        .select()
        .from(tasks)
        .where(and(eq(tasks.userId, actor.userId), eq(tasks.source, 'fudan')))
    const reports = () =>
      testDb.select().from(agentTasks).where(eq(agentTasks.userId, actor.userId))
    await triggerSync()
    const [row] = await paperRows()
    expect(row).toMatchObject({
      externalId: `${SEMESTER_ID}|paper|${paper.lessonId}`,
      title: `${paper.courseName} · 论文`,
      deadline: paper.deadline,
      description: paper.remark,
      status: 'todo',
    })
    expect(
      (await fudanRows()).some(
        (event) => event.title.includes(paper.courseName) && event.type === 'exam',
      ),
    ).toBe(false)
    expect((await syncStatus()).failures).toEqual([])
    const firstReports = await reports()
    expect(firstReports).toHaveLength(1)
    expect(firstReports[0]?.messages[0]?.text).toContain('1 项论文待办')
    expect(firstReports[0]?.messages[0]?.text).toContain(
      `${paper.courseName}论文，截止 2026-12-14 15:00`,
    )

    await triggerSync()
    expect(await paperRows()).toEqual([row])
    expect(await reports()).toEqual(firstReports)
    expect((await syncStatus()).lastRun?.stats).toMatchObject({ taskRows: 0 })

    currentDeadline = new Date('2026-12-16T07:00:00Z')
    await triggerSync()
    expect(await paperRows()).toEqual([
      expect.objectContaining({ id: row!.id, deadline: currentDeadline }),
    ])

    const paperId = eq(tasks.id, row!.id)
    await testDb.update(tasks).set({ status: 'done', userModified: true }).where(paperId)
    await triggerSync()
    expect((await paperRows())[0]?.status).toBe('done')
    expect((await syncStatus()).failures).toEqual([])

    hasPaper = false
    await triggerSync()
    expect((await paperRows())[0]?.missingFromSource).toBe(true)
    hasPaper = true
    await triggerSync()
    expect((await paperRows())[0]).toMatchObject({ status: 'done', missingFromSource: false })

    await testDb.update(tasks).set({ deletedAt: new Date() }).where(paperId)
    await triggerSync()
    expect(await paperRows()).toEqual([
      expect.objectContaining({ id: row!.id, deletedAt: expect.any(Date) }),
    ])
  })

  it('教务考试缺开始时间时，全量同步仍发布完整 eLearning 清单', async () => {
    await putCredentials()
    handler = async () => fixtureResult()
    const runId = await triggerSync()

    const status = await syncStatus()
    expect(status.lastRun?.status).toBe('partial')
    expect(status.failures.map((failure) => failure.source)).toEqual(['fudan_exam'])
    const [run] = await testDb.select().from(jobRuns).where(eq(jobRuns.id, runId))
    expect(run?.detail).toEqual({ scope: 'full', sources: { elearning: { status: 'success' } } })
    const snapshots = await inventories(actor.userId)
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]?.assignments).toHaveLength(ASSIGNMENT_COUNT)
  })

  it('★ 作业落成待办：标题带课程名、截止时间 due ?? lock、完成状态映射', async () => {
    await putCredentials()
    await triggerSync()

    const rows = await taskRows()
    expect(rows).toHaveLength(ASSIGNMENT_COUNT)

    // 标题带课程名（决策 D6）但**不带教学班号**：不然多门课的「Lab 1」分不清，
    // 而 `CS99901.04` 那种班号在标题里只是噪音
    const lab2 = rows.find((row) => row.title === '数据结构 · Lab 2')
    expect(lab2).toBeDefined()
    expect(lab2?.source).toBe('elearning')
    // 应交时间优先（due_at），最后可交时间（09-29）进描述
    expect(lab2?.deadline?.toISOString()).toBe('2026-09-22T15:59:59.000Z')
    expect(lab2?.status).toBe('todo')
    expect(lab2?.description).toContain('最后可交')
    // ★ 含班号的完整课程名仍写在描述里 —— 它是与教务 `lessonCode` 对上的唯一线索，
    //   从标题里去掉不等于丢掉
    expect(lab2?.description).toContain('课程：CS99901.04 数据结构')

    // ★ due_at 为 null 的那条：截止时间必须来自 lock_at（否则就是「没有截止时间」）
    const weekOne = rows.find((row) => row.title === '概率论与数理统计 · 第1周习题')
    expect(weekOne?.deadline?.toISOString()).toBe('2026-09-16T15:59:59.000Z')
    expect(weekOne?.description).toContain('可开始提交')

    // 完成状态映射（决策 D5）：已交 → done
    expect(rows.find((row) => row.title.endsWith('Lab 1'))?.status).toBe('done')
    expect(rows.find((row) => row.title.endsWith('第2周习题'))?.status).toBe('done') // graded

    const status = await syncStatus()
    expect(status.lastRun?.stats).toMatchObject({
      elearningCourses: 2,
      elearningAssignments: ASSIGNMENT_COUNT,
      taskRows: ASSIGNMENT_COUNT,
      failures: 0,
    })

    /*
     * ★ 再走**真实接口**读一遍。
     *
     * 为什么非要在接口层再验一次：客户端拿到的每一行都要过 `taskRowSchema`，
     * 而 `source` 是新加的取值（`elearning`）。库里有、接口不认的话，
     * 界面会整页报「契约不一致」——那是比「看不到数据」更糟的失败。
     */
    const res = await app.request('/api/v1/tasks?status=all', { headers: actor.headers })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { tasks: { title: string; source: string }[] }
    const fromApi = body.tasks.filter((task) => task.source === 'elearning')
    expect(fromApi).toHaveLength(ASSIGNMENT_COUNT)
    expect(fromApi.map((task) => task.title)).toContain('数据结构 · Lab 2')
  })

  it('助手只查已有待办也能区分手改日期、应交和入口关闭，旧清单不猜时间', async () => {
    await putCredentials()
    await triggerSync()
    const lab = (await taskRows()).find((item) => item.title.endsWith('Lab 2'))!
    await testDb
      .update(tasks)
      .set({
        deadline: new Date('2026-09-20T08:00:00Z'),
        userModified: true,
      })
      .where(eq(tasks.id, lab.id))
    const tools = createReadTools(makeTestDeps(testDb), actor.userId, new Date(), () => {})
    const options = { toolCallId: 'stored', messages: [], context: {} }
    const list = await tools.list_tasks.execute!({ status: 'all', source: 'elearning' }, options)
    if (!('tasks' in list)) throw new Error('缺少待办查询结果')
    const expected = {
      deadlineLocal: '2026-09-20 16:00',
      schoolTimes: { dueAtLocal: '2026-09-22 23:59', lockAtLocal: '2026-09-29 23:59' },
    }
    expect(list.tasks.find((row) => row.id === lab.id)).toMatchObject(expected)
    expect(list.tasks.find((row) => row.title.endsWith('第1周习题'))).toMatchObject({
      schoolTimes: { dueAtLocal: null, lockAtLocal: '2026-09-16 23:59' },
    })
    const detail = () => tools.get_task.execute!({ id: lab.id }, options)
    await expect(detail()).resolves.toMatchObject(expected)
    await testDb
      .update(agentSchoolInventories)
      .set({
        assignments: sql`(select jsonb_agg(item - 'dueAt' - 'lockAt')
        from jsonb_array_elements(assignments) item)`,
      })
      .where(eq(agentSchoolInventories.userId, actor.userId))
    await expect(detail()).resolves.toMatchObject({ schoolTimes: null })
  })

  it('重复同步保留未变化作业的编辑版本，只更新教务实际变动的行', async () => {
    await putCredentials()
    await triggerSync()
    const before = await taskRows()
    expect(before).toHaveLength(ASSIGNMENT_COUNT)

    await triggerSync()
    const after = await taskRows()
    expect(after).toHaveLength(ASSIGNMENT_COUNT)

    const beforeById = new Map(before.map((row) => [row.id, row]))
    for (const row of after) expect(row).toEqual(beforeById.get(row.id))
    expect((await syncStatus()).lastRun?.stats).toMatchObject({ taskRows: 0, failures: 0 })

    const target = before.find((row) => row.title.endsWith('Lab 2'))!
    const deadline = new Date('2026-09-24T15:59:59Z')
    elearningHandler = async () => {
      const base = elearningResult()
      return {
        ...base,
        assignments: base.assignments.map((row) =>
          row.title === 'Lab 2' ? { ...row, deadline, completed: true } : row,
        ),
      }
    }
    await triggerSync()
    const updated = await taskRows()
    expect(updated.find((row) => row.id === target.id)).toMatchObject({ deadline, status: 'done' })
    for (const row of updated.filter((item) => item.id !== target.id)) {
      expect(row).toEqual(beforeById.get(row.id))
    }
    expect((await syncStatus()).lastRun?.stats).toMatchObject({ taskRows: 1, failures: 0 })
  })

  it('用户改过的待办保留原样并记录冲突，完整学校清单仍发布', async () => {
    await putCredentials()
    await triggerSync()

    const target = (await taskRows()).find((row) => row.title.endsWith('Lab 2'))
    expect(target).toBeDefined()

    const patch = await app.request(`/api/v1/tasks/${target!.id}`, {
      method: 'PATCH',
      headers: actor.headers,
      body: JSON.stringify({
        title: '我自己改的作业名',
        clientUpdatedAt: target!.updatedAt.toISOString(),
      }),
    })
    expect(patch.status).toBe(200)

    const edited = (await taskRows()).find((row) => row.id === target!.id)
    elearningHandler = async () => {
      const result = elearningResult()
      const assignments = result.assignments.map((item) =>
        item.title === 'Lab 1' ? { ...item, id: '9999998', title: 'Lab 3' } : item,
      )
      return { ...result, assignments }
    }
    const runId = await triggerSync()

    const rows = await taskRows()
    const kept = rows.find((row) => row.id === target!.id)
    expect(kept).toEqual(edited)
    expect(kept).toMatchObject({ title: '我自己改的作业名', userModified: true })
    expect(rows.find((row) => row.title.endsWith('Lab 1'))?.missingFromSource).toBe(true)
    expect(rows.find((row) => row.title.endsWith('Lab 3'))?.missingFromSource).toBe(false)
    const snapshots = await inventories(actor.userId)
    expect(snapshots).toHaveLength(2)
    expect(snapshots.flatMap(({ assignments }) => assignments)).toContainEqual(
      expect.objectContaining({ assignmentId: '9999998', title: 'Lab 3' }),
    )
    const [run] = await testDb.select().from(jobRuns).where(eq(jobRuns.id, runId))
    expect(run?.detail).toMatchObject({ sources: { elearning: { status: 'success' } } })

    const status = await syncStatus()
    expect(status.lastRun).toMatchObject({ status: 'partial', stats: { conflicts: 1 } })
    expect(status.failures.some((f) => f.message.includes('被你改过'))).toBe(true)
  })

  it('保留用户删除作业的结果，跳过计数且同步成功', async () => {
    await putCredentials()
    await triggerSync()

    const target = (await taskRows()).find((row) => row.title.endsWith('Lab 1'))
    expect(target).toBeDefined()

    const del = await app.request(`/api/v1/tasks/${target!.id}`, {
      method: 'DELETE',
      headers: actor.headers,
      body: JSON.stringify({ clientUpdatedAt: target!.updatedAt.toISOString() }),
    })
    expect(del.status).toBe(200)

    await triggerSync()

    const after = (await taskRows()).find((row) => row.id === target!.id)
    expect(after?.deletedAt).not.toBeNull()
    const status = await syncStatus()
    expect(status.lastRun?.status).toBe('success')
    expect(status.lastRun?.stats).toMatchObject({ skippedDeleted: 1, failures: 0 })
    expect(status.failures).toHaveLength(0)
  })

  it('eLearning 侧消失的作业：标 missingFromSource 而不是删除', async () => {
    await putCredentials()
    await triggerSync()
    const target = (await taskRows()).find((row) => row.title.endsWith('Lab 2'))
    expect(target).toBeDefined()

    // 下一次 eLearning 只返回剩下的三条
    elearningHandler = async () => {
      const base = elearningResult()
      return { ...base, assignments: base.assignments.filter((a) => a.title !== 'Lab 2') }
    }
    await triggerSync()

    const flagged = (await taskRows()).find((row) => row.id === target!.id)
    expect(flagged, 'eLearning 侧看不到了就删掉 = 静默丢数据，铁律禁止').toBeDefined()
    expect(flagged?.deletedAt).toBeNull()
    expect(flagged?.missingFromSource).toBe(true)
    expect((await syncStatus()).lastRun?.stats).toMatchObject({ markedMissing: 1 })
  })

  it('★ eLearning 挂了不拖累教务：课表照样落库，整轮是 partial', async () => {
    await putCredentials()
    elearningHandler = async () => {
      throw new FudanFetchError('取课程列表：请求失败（timeout）', {
        source: 'fudan_elearning',
        itemRef: 'https://elearning.fudan.edu.cn/api/v1/courses',
      })
    }
    await triggerSync()

    expect((await fudanRows()).length).toBe(COURSE_ROWS + EXAM_ROWS)
    const status = await syncStatus()
    expect(status.lastRun?.status).toBe('partial')
    expect(status.failures.some((f) => f.source === 'fudan_elearning')).toBe(true)
  })

  it.each([
    { name: '教务请求失败', continueElearning: true },
    { name: '学期判定失败', continueElearning: true },
    { name: '上一学期已结束', continueElearning: false },
    { name: '统一认证被拒绝', continueElearning: false },
    { name: '两个来源都失败', continueElearning: true },
  ])('$name 时只使用仍有效的教务学期同步作业', async ({ name, continueElearning }) => {
    await putCredentials()
    await triggerSync()
    const beforeEvents = await fudanRows()
    const beforeTasks = await taskRows()
    const beforeInventory = await testDb
      .select({ id: agentSchoolInventories.id })
      .from(agentSchoolInventories)
      .where(eq(agentSchoolInventories.userId, actor.userId))
    expect(beforeInventory).toHaveLength(1)
    const elearningFetch = vi.fn<ElearningFetchFn>(async () => {
      if (name === '两个来源都失败') throw new FudanFetchError('作业来源超时', {})
      const base = elearningResult()
      return {
        ...base,
        assignments: base.assignments.map((assignment, index) =>
          index === 0 ? { ...assignment, title: '改名后的作业' } : assignment,
        ),
      }
    })
    const deps = makeTestDeps(testDb, {
      tz: {
        ...testTz,
        businessDate: (at = new Date(name === '上一学期已结束' ? '2027-02-01' : '2026-12-01')) =>
          testTz.businessDate(at),
      },
      fudanFetch: async () => {
        if (name === '学期判定失败')
          return { ...fixtureResult(), semesters: [], currentSemesterId: null }
        if (name === '统一认证被拒绝') throw new FudanAuthError('统一身份认证拒绝凭据')
        throw new FudanFetchError('教务课表页超时', {})
      },
      elearningFetch,
    })
    const semesterService = new SemestersService(deps)
    const beforeSemester = await semesterService.get(actor.userId)
    const lease = await new FudanSyncService(deps).start(actor.userId, 'manual')
    await flushBackground()

    const succeeded = continueElearning && name !== '两个来源都失败'
    expect(await new JobsService(deps).readSyncRun(actor.userId, lease.run.id)).toMatchObject({
      status: succeeded ? 'partial' : 'failed',
      elearningSucceeded: succeeded,
    })
    expect(elearningFetch).toHaveBeenCalledTimes(continueElearning ? 1 : 0)
    if (continueElearning)
      expect(elearningFetch).toHaveBeenCalledWith(
        expect.objectContaining({
          semester: { startDate: beforeSemester?.startDate, endDate: beforeSemester?.endDate },
        }),
      )
    const status = await syncStatus()
    expect(status.failures.map(({ source }) => source).sort()).toEqual(
      name === '两个来源都失败' ? ['fudan_course', 'fudan_elearning'] : ['fudan_course'],
    )
    expect(await semesterService.get(actor.userId)).toEqual(beforeSemester)
    const afterEvents = await fudanRows()
    expect(afterEvents).toEqual(expect.arrayContaining(beforeEvents))
    expect(afterEvents).toHaveLength(beforeEvents.length)
    const afterTasks = await taskRows()
    if (succeeded) expect(afterTasks.some(({ title }) => title.endsWith('改名后的作业'))).toBe(true)
    else expect(afterTasks).toEqual(beforeTasks)
    const afterInventory = await testDb
      .select({ id: agentSchoolInventories.id })
      .from(agentSchoolInventories)
      .where(eq(agentSchoolInventories.userId, actor.userId))
    expect(afterInventory).toHaveLength(succeeded ? 2 : 1)
    expect(afterInventory).toEqual(expect.arrayContaining(beforeInventory))
  })

  it('eLearning 里没有与当前学期相交的学期 → 记一条失败条目，不建任何待办', async () => {
    await putCredentials()
    elearningHandler = async () => ({
      term: null,
      availableTerms: [
        {
          id: '99',
          name: '某个对不上的学期',
          startAt: new Date('2030-02-01T00:00:00Z'),
          endAt: new Date('2030-07-01T00:00:00Z'),
        },
      ],
      courses: [],
      assignments: [],
    })
    const runId = await triggerSync()

    expect(await taskRows()).toHaveLength(0)
    const failures = await testDb
      .select()
      .from(ingestFailures)
      .where(eq(ingestFailures.jobRunId, runId))
    const note = failures.find((f) => f.source === 'fudan_elearning')
    expect(note).toBeDefined()
    expect(note?.actual).toContain('某个对不上的学期')
    // 教务那一侧照常落库
    expect((await fudanRows()).length).toBe(COURSE_ROWS + EXAM_ROWS)
  })
})
