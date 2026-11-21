import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { serve } from '@hono/node-server'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq, sql } from 'drizzle-orm'
import type { AgentLocalOperation } from '@tm/shared/contracts'
import { createApp, createDepsFromEnv } from '../src/app.js'
import {
  agentAutomationRuns,
  agentDevices,
  agentExecutions,
  agentExecutionOutput,
  agentExecutionReceipts,
  agentTasks,
  users,
} from '../src/db/schema.js'
import { AgentAutomationsService } from '../src/services/agent/automations.js'
import { AgentTasksService } from '../src/services/agent/tasks.js'
import { CredentialsService } from '../src/services/credentials.js'
import { runnerConfigSchema } from '../src/runner/runtime.js'

// 显式验收：真实HTTP、Neon、编译runner、用户指定文件及Windows Job；学校系统不参与。
process.loadEnvFile(new URL('../../../.env', import.meta.url))
const { values } = parseArgs({
  options: { evidence: { type: 'string' }, model: { type: 'boolean' } },
})
assert(values.evidence, '须指定项目外 --evidence 目录')
assert.equal(process.platform, 'win32')
const evidence = resolve(values.evidence)
await mkdir(evidence, { recursive: true })
const root = await mkdtemp(join(tmpdir(), 'tm-automation-smoke-'))
const workspace = join(root, '用户指定目录')
await mkdir(workspace)
const deps = createDepsFromEnv()
deps.env = { ...deps.env, AGENT_STORAGE_ROOT: join(root, 'hosted') }
const apiKey = values.model ? process.env['TM_AGENT_SMOKE_KEY'] : 'automation-smoke-not-a-real-key'
assert(apiKey, '--model 须通过临时环境变量提供验收key，不读取用户正式账号凭据')
delete process.env['TM_AGENT_SMOKE_KEY']
const secrets = [
  apiKey,
  deps.env.DATABASE_URL,
  deps.env.SESSION_SECRET,
  deps.env.CREDENTIAL_MASTER_KEY,
]
const redact = (text: string) =>
  secrets.reduce((value, key) => value.replaceAll(key, '[凭据已隐藏]'), text)
const pending = new Set<Promise<unknown>>()
const backgroundErrors: string[] = []
deps.background = (task) => {
  pending.add(task)
  void task
    .catch((cause) => {
      backgroundErrors.push(redact(String(cause)))
    })
    .finally(() => pending.delete(task))
}
let queue: AgentLocalOperation[] = []
let modelCalls = 0
if (!values.model)
  deps.agentModel = new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      modelCalls++
      const last = JSON.stringify(prompt.at(-1))
      assert(!last.includes('error-json'), `工具报错，验收不冒充成功：${last}`)
      const operation = queue.shift()
      return {
        content: operation
          ? [
              {
                type: 'tool-call',
                toolCallId: randomUUID(),
                toolName: 'local_tool',
                input: JSON.stringify(operation),
              },
            ]
          : [{ type: 'text', text: '已按指定路径处理并回读文件，保留来源和交付版本。' }],
        finishReason: {
          unified: operation ? 'tool-calls' : 'stop',
          raw: operation ? 'tool-calls' : 'stop',
        },
        warnings: [],
        usage: {
          inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 7, text: 7, reasoning: 0 },
        },
      }
    },
  })
const app = createApp(deps)
const server = serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch })
const serverCwd = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const childEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    /^(systemroot|windir|path|pathext|comspec|userprofile|appdata|localappdata|temp|tmp|programfiles|programdata)$/i.test(
      key,
    ),
  ),
)
const ps = (value: string) => `'${value.replaceAll("'", "''")}'`
let child: ReturnType<typeof spawn> | null = null
let childDone: Promise<unknown> | null = null
let runnerOutput = ''
let runnerError = ''
const startRunner = (config: string, onceOnly = false) => {
  child = spawn(
    process.execPath,
    ['dist/runner.js', 'run', '--config', config, ...(onceOnly ? ['--once'] : [])],
    { cwd: serverCwd, windowsHide: true, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  child.stdout!.setEncoding('utf8').on('data', (value: string) => {
    runnerOutput += value
  })
  child.stderr!.setEncoding('utf8').on('data', (value: string) => {
    runnerError += value
  })
  childDone = once(child, 'close')
}
const stopRunner = async () => {
  child?.kill()
  await childDone
  child = null
  childDone = null
}
// 下列上限仅防止验收设施挂住，不传给产品命令或自动规则。
const waitFor = async (condition: () => Promise<boolean>, label: string, budget = 600_000) => {
  const started = Date.now()
  while (!(await condition())) {
    assert(Date.now() - started < budget, `验收设施等待失败：${label}；${redact(runnerError)}`)
    assert.equal(backgroundErrors.length, 0, backgroundErrors.join('\n'))
    if (child?.exitCode !== null && child?.exitCode !== undefined)
      throw new Error(`runner提前结束：${redact(runnerError)}`)
    await delay(500)
  }
}
const username = `automation-smoke-${randomUUID()}`
let userId: string | null = null
await writeFile(join(root, 'test-owner.json'), JSON.stringify({ userId, username }))
const report: Record<string, unknown> = {
  model: values.model ? 'DeepSeek' : '协议替身',
  schoolAccess: false,
}
try {
  if (!server.listening) await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const origin = `http://127.0.0.1:${address.port}`
  const registration = await fetch(`${origin}/api/v1/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: randomUUID() }),
  })
  if (!registration.ok) throw new Error(`验收账号登记失败：${redact(await registration.text())}`)
  const account = (await registration.json()) as { user: { id: string }; token: string }
  userId = account.user.id
  secrets.push(account.token)
  await writeFile(join(root, 'test-owner.json'), JSON.stringify({ userId, username }))
  await new CredentialsService(deps).putAi(userId, { apiKey })
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${account.token}` }
  const bind = spawn(
    process.execPath,
    [
      'dist/runner.js',
      'bind',
      '--server',
      origin,
      '--session-stdin',
      '--home',
      join(root, 'agent-home'),
      '--workspace',
      workspace,
      '--file-access',
      'workspace-write',
    ],
    { cwd: serverCwd, windowsHide: true, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  let bindingOutput = ''
  let bindingError = ''
  bind.stdout!.setEncoding('utf8').on('data', (value: string) => {
    bindingOutput += value
  })
  bind.stderr!.setEncoding('utf8').on('data', (value: string) => {
    bindingError += value
  })
  const bound = once(bind, 'close')
  bind.stdin!.end(account.token)
  const [code] = await bound
  assert.equal(code, 0, redact(bindingError))
  const configPath = (JSON.parse(bindingOutput) as { configPath: string }).configPath
  const config = runnerConfigSchema.parse(JSON.parse(await readFile(configPath, 'utf8')))
  const target = { deviceId: config.deviceId, workspaceId: config.workspaces[0]!.id }
  const inputFile = {
    title: '自动处理验收',
    items: [
      { name: '阅读', minutes: 25 },
      { name: '整理', minutes: 35 },
    ],
  }
  await writeFile(join(workspace, '输入.json'), JSON.stringify(inputFile), 'utf8')
  const program =
    'const fs=require("node:fs");const x=JSON.parse(fs.readFileSync("输入.json","utf8"));fs.writeFileSync("计划.json",JSON.stringify({title:x.title,totalMinutes:x.items.reduce((s,i)=>s+i.minutes,0)}));'
  // Windows PowerShell 5.1 传给原生命令的内联代码会丢失引号，验收使用真实程序文件。
  await writeFile(join(workspace, '生成计划.cjs'), program, 'utf8')
  queue = [
    { type: 'read_file', path: '输入.json', offset: 0, length: 12_000 },
    { type: 'run_command', command: `& ${ps(process.execPath)} ${ps('生成计划.cjs')}` },
    { type: 'read_file', path: '计划.json', offset: 0, length: 12_000 },
    { type: 'publish_file', path: '计划.json', contentType: 'application/json' },
  ]
  await deps.db
    .update(agentDevices)
    .set({ lastSeenAt: new Date(0) })
    .where(and(eq(agentDevices.id, target.deviceId), eq(agentDevices.userId, userId)))
  const ruleId = randomUUID()
  const created = await fetch(`${origin}/api/v1/agent/automations`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: ruleId,
      definition: {
        sourceText:
          '设备上线后自动读取输入.json，计算总分钟数，在本目录生成计划.json，回读核验后提供下载，不提交学校。',
        instruction:
          '自动读取工作区输入.json，使用实际Node命令计算items的minutes总和。生成计划.json，内容必须为{title:原title,totalMinutes:计算结果}。回读核验后publish_file登记application/json交付。输出只在这个指定工作区。不要调用其他程序，不上传或提交学校，不修改日程或长期记忆。',
        startAt: new Date(Date.now() - 60_000).toISOString(),
        startBefore: null,
        executionTarget: target,
        allowedAction: 'prepare_local',
        modelSteps: 24,
      },
    }),
  })
  const createdBody = await created.text()
  assert(created.ok, redact(createdBody))
  const automations = new AgentAutomationsService(deps)
  await automations.tick({ userId })
  let saved = await automations.get(userId, ruleId)
  const runId = saved.runs[0]!.id
  assert.equal(saved.runs[0]!.status, 'waiting')
  assert.equal(saved.runs[0]!.reason, '等待指定设备上线')
  assert.equal(modelCalls, 0)
  assert.equal(
    (await deps.db.select().from(agentTasks).where(eq(agentTasks.userId, userId))).length,
    0,
  )
  console.log('离线等待通过：无模型任务；启动真实编译runner')
  const started = Date.now()
  startRunner(configPath)
  await waitFor(async () => {
    saved = await automations.get(userId!, ruleId)
    const run = saved.runs[0]!
    if (['interrupted', 'expired', 'revoked'].includes(run.status))
      throw new Error(`自动运行失败：${run.reason}`)
    return run.status === 'finished'
  }, '设备上线后自动处理与发布')
  const task = await new AgentTasksService(deps).get(userId, runId)
  assert(task.result, task.error ?? '没有模型结果')
  const actual = JSON.parse(await readFile(join(workspace, '计划.json'), 'utf8'))
  assert.deepEqual(actual, { title: inputFile.title, totalMinutes: 60 })
  const executions = await deps.db
    .select()
    .from(agentExecutions)
    .where(eq(agentExecutions.userId, userId))
  const publication = executions.find(
    (row) => row.spec.kind === 'local_tool' && row.spec.operation.type === 'publish_file',
  )
  assert(publication)
  assert(executions.every((row) => row.status === 'succeeded' && row.endedAt))
  const download = await fetch(`${origin}/api/v1/agent/artifacts/${publication.id}/download`, {
    headers,
  })
  assert(download.ok)
  const downloaded = Buffer.from(await download.arrayBuffer())
  const local = await readFile(join(workspace, '计划.json'))
  assert.equal(
    createHash('sha256').update(downloaded).digest('hex'),
    createHash('sha256').update(local).digest('hex'),
  )
  report.run = {
    id: runId,
    durationMs: Date.now() - started,
    status: saved.runs[0]!.status,
    taskStatus: task.status,
    executionSteps: executions.length,
    usage: task.result.usage,
    actual,
    sha256: createHash('sha256').update(local).digest('hex'),
  }
  await stopRunner()
  const beforeReconnect = modelCalls
  startRunner(configPath, true)
  await childDone
  assert.equal(child!.exitCode, 0, redact(runnerError))
  child = null
  childDone = null
  assert.equal(modelCalls, beforeReconnect)
  assert.equal(
    (await deps.db.select().from(agentTasks).where(eq(agentTasks.userId, userId))).length,
    1,
  )
  assert.equal(
    (await deps.db.select().from(agentExecutions).where(eq(agentExecutions.userId, userId))).length,
    executions.length,
  )
  report.reconnectDidNotReplay = true
  console.log('自动处理、实际文件核验、鉴权下载及重连去重通过')
  if (!values.model) {
    const program =
      'require("node:fs").writeFileSync("自动运行.pid",String(process.pid));setInterval(()=>{},1000)'
    await writeFile(join(workspace, '持续运行.cjs'), program, 'utf8')
    queue = [{ type: 'run_command', command: `& ${ps(process.execPath)} ${ps('持续运行.cjs')}` }]
    const stopRule = await automations.create(userId, {
      id: randomUUID(),
      definition: {
        instruction: '执行验收用长命令，等待用户停止',
        sourceText: '运行长命令，验收规则撤销和进程结束',
        startAt: new Date(Date.now() - 60_000).toISOString(),
        startBefore: null,
        executionTarget: target,
        allowedAction: 'prepare_local',
        modelSteps: 8,
      },
    })
    startRunner(configPath)
    await waitFor(async () => {
      try {
        return /^\d+$/.test(await readFile(join(workspace, '自动运行.pid'), 'utf8'))
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw cause
      }
    }, '自动命令实际启动')
    const pid = Number(await readFile(join(workspace, '自动运行.pid'), 'utf8'))
    process.kill(pid, 0)
    await automations.revoke(userId, stopRule.rule.id)
    await waitFor(
      async () => (await automations.get(userId!, stopRule.rule.id)).runs[0]!.status === 'revoked',
      '规则撤销后确认所有进程结束',
    )
    assert.throws(() => process.kill(pid, 0), '真实Node子进程须已结束')
    const stoppedTask = await new AgentTasksService(deps).get(userId, stopRule.runs[0]!.id)
    assert.equal(stoppedTask.status, 'stopped')
    const [stopped] = await deps.db
      .select()
      .from(agentExecutions)
      .where(
        and(
          eq(agentExecutions.userId, userId),
          eq(agentExecutions.workItemId, stoppedTask.workItemId!),
        ),
      )
    assert.equal(stopped!.status, 'stopped')
    assert(stopped!.endedAt)
    const [receipt] = await deps.db
      .select()
      .from(agentExecutionReceipts)
      .where(
        and(
          eq(agentExecutionReceipts.userId, userId),
          eq(agentExecutionReceipts.executionId, stopped!.id),
        ),
      )
    // 撤销后的回执只作停止证据，不能写入正式工具结果。
    assert.equal(receipt!.accepted, false)
    assert.equal(receipt!.payload.outcome, 'stopped')
    assert.equal(receipt!.payload.processesEnded, true)
    report.stop = {
      taskStatus: stoppedTask.status,
      executionStatus: stopped!.status,
      processesEnded: receipt!.payload.processesEnded,
      resultAccepted: receipt!.accepted,
      processNoLongerExists: true,
    }
    console.log('自动规则撤销通过：真实长命令与Node子进程结束')
  }
  report.passed = true
} catch (cause) {
  report.passed = false
  report.error = redact(cause instanceof Error ? (cause.stack ?? cause.message) : String(cause))
  if (userId) {
    const output = await deps.db
      .select()
      .from(agentExecutionOutput)
      .where(eq(agentExecutionOutput.userId, userId))
      .orderBy(
        agentExecutionOutput.executionId,
        agentExecutionOutput.stream,
        agentExecutionOutput.offset,
      )
    await writeFile(
      join(evidence, '失败日志.json'),
      JSON.stringify(
        output.map((row) => ({
          executionId: row.executionId,
          stream: row.stream,
          offset: row.offset,
          text: redact(Buffer.from(row.data, 'base64').toString('utf8')),
        })),
        null,
        2,
      ),
      'utf8',
    )
  }
  process.exitCode = 1
} finally {
  if (!userId) {
    const [registered] = await deps.db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.username, username))
    userId = registered?.id ?? null
  }
  if (userId) {
    const rows = await deps.db
      .select({ id: agentAutomationRuns.ruleId })
      .from(agentAutomationRuns)
      .where(eq(agentAutomationRuns.userId, userId))
    for (const row of rows) await new AgentAutomationsService(deps).revoke(userId, row.id)
  }
  await stopRunner()
  while (pending.size) await Promise.allSettled([...pending])
  await writeFile(join(evidence, 'runner.log'), redact(runnerOutput + '\n' + runnerError), 'utf8')
  const owner = JSON.parse(await readFile(join(root, 'test-owner.json'), 'utf8')) as {
    userId: string
    username: string
  }
  assert(owner.userId === null || owner.userId === userId)
  assert.equal(owner.username, username)
  if (userId)
    await deps.db.delete(users).where(and(eq(users.id, userId), eq(users.username, username)))
  report.remainingAccounts = (
    await deps.db.execute(
      sql`select count(*)::int as n from users where id = ${userId}::uuid or username = ${username}`,
    )
  ).rows[0]!['n']
  assert.equal(report.remainingAccounts, 0)
  await new Promise<void>((done, fail) => server.close((error) => (error ? fail(error) : done())))
  const distance = relative(resolve(tmpdir()), resolve(root))
  assert(
    distance &&
      !distance.startsWith('..') &&
      !distance.includes(':') &&
      /^tm-automation-smoke-/.test(distance),
    '清理目标必须是本次临时根目录',
  )
  await rm(root, { recursive: true, force: true })
  report.temporaryRootRemoved = true
  report.backgroundErrors = backgroundErrors
  await writeFile(join(evidence, '验收.json'), JSON.stringify(report, null, 2), 'utf8')
  console.log(JSON.stringify(report))
}
