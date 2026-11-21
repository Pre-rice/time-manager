import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { once } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, writeFile, rm, copyFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { serve } from '@hono/node-server'
import { MockLanguageModelV4 } from 'ai/test'
import { eq, sql } from 'drizzle-orm'
import {
  agentTaskResponseSchema,
  agentFileAccessSchema,
  type AgentLocalOperation,
  type AgentTask,
} from '@tm/shared/contracts'
import { createApp, createDepsFromEnv } from '../src/app.js'
import { users, agentWorkItems, agentExecutions, agentExecutionReceipts } from '../src/db/schema.js'
import { AgentWorksService } from '../src/services/agent/works.js'
import { AgentDevicesService } from '../src/services/agent/devices.js'
import { AgentExecutionsService } from '../src/services/agent/executions.js'
import { AgentDeliveriesService } from '../src/services/agent/deliveries.js'
import { CredentialsService } from '../src/services/credentials.js'
import { runnerConfigSchema } from '../src/runner/runtime.js'
import { protectRunnerCredential } from '../src/runner/storage.js'

// 显式运行：模型为可控替身；HTTP、Neon、文件、编译runner和Windows Job均为真实实现。
process.loadEnvFile(new URL('../../../.env', import.meta.url))
const { values } = parseArgs({
  options: {
    runtime: { type: 'string' },
    'presentation-skill': { type: 'string' },
    evidence: { type: 'string' },
    'file-access': { type: 'string' },
  },
})
assert(
  values.runtime && values['presentation-skill'] && values.evidence,
  '须指定 --runtime、--presentation-skill 和 --evidence',
)
assert.equal(process.platform, 'win32')
const runtime = resolve(values.runtime)
const skill = resolve(values['presentation-skill'])
const evidence = resolve(values.evidence)
const fileAccess = agentFileAccessSchema.parse(values['file-access'] ?? 'workspace-write')
await mkdir(evidence, { recursive: true })
const root = await mkdtemp(join(tmpdir(), 'tm-tools-smoke-'))
const workspace = join(root, '用户指定目录')
await mkdir(workspace)
const deps = createDepsFromEnv()
deps.env = { ...deps.env, AGENT_STORAGE_ROOT: join(root, 'hosted') }
const secrets = [deps.env.DATABASE_URL, deps.env.SESSION_SECRET, deps.env.CREDENTIAL_MASTER_KEY]
const redact = (text: string) =>
  secrets.reduce((result, secret) => result.replaceAll(secret, '[凭据已隐藏]'), text)
const username = `tools-smoke-${randomUUID()}`
let userId: string | null = null
let queue: AgentLocalOperation[] = []
let modelCalls = 0
deps.agentModel = new MockLanguageModelV4({
  doGenerate: async ({ prompt }) => {
    modelCalls++
    const last = JSON.stringify(prompt.at(-1))
    assert(!last.includes('error-json'), `工具失败，不假装完成：${last}`)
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
        : [
            {
              type: 'text',
              text: `已读取材料并检查文件。[下载演示](${last.match(/\/api\/v1\/agent\/artifacts\/[a-f0-9-]+\/download/)?.[0] ?? ''})`,
            },
          ],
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
let lostOutput = 0
let lostResult = 0
let temporaryRenew = 0
let lostArtifact = 0
let recoveringArtifact: string | null = null
let recoveryRenewals = 0
let recoveryTransferMs = 0
const app = createApp(deps)
const server = serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: async (request) => {
    const path = new URL(request.url).pathname
    if (path.endsWith('/artifact') && lostArtifact === 1 && recoveringArtifact === null) {
      recoveringArtifact = path.split('/').at(-2)!
      const started = Date.now()
      // 超过设备的30秒租约，证明恢复传输时控制通道仍在续租。
      await delay(35_000)
      recoveryTransferMs = Date.now() - started
    }
    if (path.endsWith('/renew') && temporaryRenew === 0) {
      const body = (await request.clone().json()) as { attemptId?: string }
      if (body.attemptId && lostOutput > 0) {
        temporaryRenew++
        return new Response('验收注入：短暂503', { status: 503 })
      }
    }
    const response = await app.fetch(request)
    if (path.endsWith('/renew') && response.ok && recoveringArtifact === path.split('/').at(-2))
      recoveryRenewals++
    if (path.endsWith('/artifact') && response.ok && lostArtifact === 0) {
      lostArtifact++
      return new Response('验收注入：文件已保存，上传响应丢失', { status: 503 })
    }
    if (path.endsWith('/output') && response.ok && lostOutput === 0) {
      lostOutput++
      return new Response('验收注入：日志已保存，响应丢失', { status: 503 })
    }
    if (path.endsWith('/result') && response.ok && lostResult === 0) {
      lostResult++
      return new Response('验收注入：结果已保存，响应丢失', { status: 503 })
    }
    return response
  },
})
const serverCwd = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const childEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    /^(systemroot|windir|path|pathext|comspec|userprofile|appdata|localappdata|temp|tmp|programfiles|programdata)$/i.test(
      key,
    ),
  ),
)
const ps = (value: string) => `'${value.replaceAll("'", "''")}'`
const run = async (program: string, args: string[], cwd = workspace) =>
  promisify(execFile)(program, args, {
    cwd,
    windowsHide: true,
    env: childEnvironment,
    timeout: 120_000,
  })
let child: ReturnType<typeof spawn> | null = null
let childDone: Promise<unknown> | null = null
let runnerOutput = ''
let runnerError = ''
const startRunner = (config: string) => {
  child = spawn(process.execPath, ['dist/runner.js', 'run', '--config', config], {
    cwd: serverCwd,
    windowsHide: true,
    env: childEnvironment,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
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

try {
  if (!server.listening) await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const origin = `http://127.0.0.1:${address.port}`
  const accountResponse = await fetch(`${origin}/api/v1/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: randomUUID() }),
  })
  assert(accountResponse.ok)
  const account = (await accountResponse.json()) as { user: { id: string }; token: string }
  userId = account.user.id
  secrets.push(account.token)
  await writeFile(join(root, 'test-owner.json'), JSON.stringify({ userId, username }))
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${account.token}` }
  const request = async (path: string, body?: unknown): Promise<AgentTask> => {
    const response = await fetch(`${origin}/api/v1${path}`, {
      headers,
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    })
    const text = await response.text()
    assert(response.ok, redact(text))
    return agentTaskResponseSchema.parse(JSON.parse(text)).task
  }
  const python = join(runtime, 'python', 'python.exe')
  const node = join(runtime, 'node', 'bin', 'node.exe')
  const modules = join(runtime, 'node', 'node_modules')
  const skillRoot = join(root, 'skills', '处理文件')
  await mkdir(skillRoot, { recursive: true })
  await writeFile(
    join(skillRoot, 'SKILL.md'),
    `读取PDF使用${python}和pypdf，PPT使用${node}和Artifact Tool。先检查实际文件并渲染，再交付。依赖无需安装，不能扩大权限或提交作业。`,
  )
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
      '--skill-root',
      join(root, 'skills'),
      '--file-access',
      fileAccess,
    ],
    { cwd: serverCwd, windowsHide: true, env: childEnvironment, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  let bindOutput = ''
  let bindError = ''
  bind.stdout.setEncoding('utf8').on('data', (value: string) => {
    bindOutput += value
  })
  bind.stderr.setEncoding('utf8').on('data', (value: string) => {
    bindError += value
  })
  const bound = once(bind, 'close')
  bind.stdin.end(account.token)
  assert.equal((await bound)[0], 0, redact(bindError))
  const configPath = (JSON.parse(bindOutput) as { configPath: string }).configPath
  const config = runnerConfigSchema.parse(JSON.parse(await readFile(configPath, 'utf8')))
  const deviceToken = await protectRunnerCredential(config.protectedCredential, 'unprotect')
  secrets.push(deviceToken)
  const devices = new AgentDevicesService(deps)
  const identity = await devices.authenticate(`Bearer ${deviceToken}`)
  const [device] = await devices.list(userId)
  assert(device)
  await new CredentialsService(deps).putAi(userId, { apiKey: 'smoke-not-a-real-provider-key' })
  const conversation = await new AgentWorksService(deps).main(userId)
  const [work] = await deps.db
    .insert(agentWorkItems)
    .values({ id: randomUUID(), userId, conversationId: conversation.id, goal: '工具验收输入资料' })
    .returning()
  assert(work)
  const executions = new AgentExecutionsService(deps)
  const source = join(root, '来源.pdf')
  const fixture = join(root, 'create-source.py')
  await writeFile(
    fixture,
    `import sys\nfrom reportlab.pdfgen import canvas\nfrom reportlab.pdfbase import pdfmetrics\nfrom reportlab.pdfbase.cidfonts import UnicodeCIDFont\npdfmetrics.registerFont(UnicodeCIDFont('STSong-Light'))\nc=canvas.Canvas(sys.argv[1])\nc.setFont('STSong-Light',24)\nc.drawString(72,760,'时间规划材料')\nc.setFont('STSong-Light',16)\nc.drawString(72,700,'周一阅读，周三练习，周五复盘。')\nc.showPage()\nc.save()\n`,
  )
  await run(python, [fixture, source])
  const sourceBytes = await readFile(source)
  const sourceExecution = await executions.create(userId, {
    id: randomUUID(),
    workItemId: work.id,
    workRevision: work.revision,
    deviceId: device.id,
    toolCallId: randomUUID(),
    spec: {
      kind: 'local_tool',
      workspace: config.workspaces[0]!,
      requiredPrograms: [],
      policy: config.tools!,
      operation: { type: 'publish_file', path: source, contentType: 'application/pdf' },
    },
  })
  const sourceClaim = (await executions.claim(identity)).claim!
  const sourceInput = {
    attemptId: sourceClaim.attemptId,
    name: '来源.pdf',
    contentType: 'application/pdf',
    size: sourceBytes.length,
    sha256: createHash('sha256').update(sourceBytes).digest('hex'),
  }
  await new AgentDeliveriesService(deps).receive(
    identity,
    sourceExecution.id,
    sourceInput,
    new Response(sourceBytes),
    new AbortController().signal,
  )
  assert(
    (
      await executions.result(identity, sourceExecution.id, {
        receiptId: randomUUID(),
        attemptId: sourceClaim.attemptId,
        outcome: 'succeeded',
        processesEnded: true,
        message: '本脚本创建的PDF验收夹具；不是学校取数结果',
        report: device.capabilities,
        toolResult: { type: 'publish_file', value: sourceInput },
        logBytes: { stdout: 0, stderr: 0 },
      })
    ).accepted,
  )
  await writeFile(
    join(workspace, '处理PDF.py'),
    `from pypdf import PdfReader\nfrom pathlib import Path\nr=PdfReader('输入.pdf')\nt='\\n'.join(p.extract_text() for p in r.pages)\nassert '周三练习' in t\nPath('摘录.txt').write_text(t,encoding='utf-8')\nprint('PDF_PAGES='+str(len(r.pages)))\n`,
  )
  const builder = `import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
process.env.RUNTIME_NODE_MODULES=${JSON.stringify(modules)};
const {Presentation,PresentationFile}=await import(pathToFileURL(${JSON.stringify(join(modules, '@oai/artifact-tool/dist/artifact_tool.mjs'))}).href);
const {finalizePresentation}=await import(pathToFileURL(${JSON.stringify(join(skill, 'container_tools/artifact_tool_utils.mjs'))}).href);
const version=process.argv[2];
const p=Presentation.create({slideSize:{width:1280,height:720}});
p.theme.defaultFont='Microsoft YaHei';
for(const [title,body] of [['时间规划','根据材料整理的第'+version+'版'],['本周安排',version==='1'?'周一阅读\\n周三练习\\n周五复盘':'周一阅读\\n周三练习\\n周五复盘并整理错题']]){
 const slide=p.slides.add();slide.background.fill='#FAFAF8';
 for(const [text,top,size,height] of [[title,90,52,100],[body,240,32,300]]){
  const shape=slide.shapes.add({geometry:'textbox',position:{left:90,top,width:1100,height},fill:'none',line:{fill:'none',width:0}});
  shape.text=text;shape.text.style={typeface:'Microsoft YaHei',fontSize:size,color:'#202020'};
 }
}
const staging=path.resolve('验证-'+version);await fs.mkdir(staging,{recursive:true});await fs.mkdir('交付',{recursive:true});
const candidate=path.join(staging,'draft.pptx');await(await PresentationFile.exportPptx(p)).save(candidate);
const finalPath=path.resolve('交付','演示-'+version+'.pptx');
await finalizePresentation({workspaceDir:process.cwd(),candidatePath:candidate,finalPath,pythonExecutable:${JSON.stringify(python)},integrityValidatorPath:${JSON.stringify(join(skill, 'container_tools/inspect_presentation_package_integrity.py'))},layoutValidatorPath:${JSON.stringify(join(skill, 'container_tools/inspect_presentation_layout_geometry.py'))},explicitTotalSlideCount:2,layoutArgs:['--expected-slide-size-emu','12192000,6858000','--validate-heading-fit'],fontPolicy:{basis:'design',families:['Microsoft YaHei']},verifyArtifactToolImport:true,receiptPath:path.join(staging,'validation.json')});
for(let i=0;i<p.slides.items.length;i++){const png=await p.export({slide:p.slides.items[i],format:'png',scale:1});await fs.writeFile(path.join(staging,'slide-'+(i+1)+'.png'),new Uint8Array(await png.arrayBuffer()));}
console.log('PPT_VERIFIED='+version);
`
  await writeFile(join(workspace, '生成演示.mjs'), builder)
  await writeFile(
    join(workspace, '输出日志.cjs'),
    `require('node:fs').appendFileSync('命令次数.txt','1');process.stdout.write('x'.repeat(6*1024*1024));setTimeout(()=>{},8000)`,
  )
  const command = (program: string, args: string[]): AgentLocalOperation => ({
    type: 'run_command',
    command: `& ${ps(program)} ${args.map(ps).join(' ')}; exit $LASTEXITCODE`,
  })
  queue = [
    { type: 'list_skills', offset: 0 },
    { type: 'read_skill', name: '处理文件', offset: 0 },
    {
      type: 'import_artifact',
      artifactId: sourceExecution.id,
      path: '输入.pdf',
      expectedSha256: null,
    },
    command(python, ['处理PDF.py']),
    command(node, ['生成演示.mjs', '1']),
    command(node, ['输出日志.cjs']),
    {
      type: 'publish_file',
      path: '交付/演示-1.pptx',
      contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    },
  ]
  startRunner(configPath)
  const firstId = randomUUID()
  let first = await request('/agent/tasks', {
    requestId: firstId,
    message: '在指定目录读取输入PDF并制作两页演示，保存第一版。',
    mode: 'execute',
  })
  const waitFor = async (id: string, allowedTerminal: string[] = []) => {
    const deadline = Date.now() + 600_000
    let task: AgentTask
    do {
      task = await request(`/agent/tasks/${id}`)
      assert(
        !['failed', 'interrupted'].includes(task.status) || allowedTerminal.includes(task.status),
        redact(JSON.stringify(task)),
      )
      if (task.status !== 'running') return task
      assert(child && child.exitCode === null, redact(runnerError))
      assert(Date.now() < deadline, '验收脚本等待超时；产品命令未设置固定时限')
      await delay(750)
    } while (true)
  }
  first = await waitFor(first.id)
  assert.equal(first.status, 'needs_input')
  assert(first.result?.text.includes('/download'))
  assert.equal(await readFile(join(workspace, '命令次数.txt'), 'utf8'), '1')
  assert.equal(lostOutput, 1)
  assert.equal(lostResult, 1)
  assert.equal(temporaryRenew, 1)
  assert.equal(lostArtifact, 1)
  assert(recoveryTransferMs >= 35_000)
  assert(recoveryRenewals >= 5, '恢复上传期间未持续续租')
  await stopRunner()
  startRunner(configPath)
  queue = [
    command(node, ['生成演示.mjs', '2']),
    {
      type: 'publish_file',
      path: '交付/演示-2.pptx',
      contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    },
  ]
  const second = await request('/agent/tasks', {
    requestId: randomUUID(),
    workItemId: first.workItemId!,
    message: '继续修改刚才的演示，周五增加整理错题，并保留第一版。',
    mode: 'execute',
  })
  const done = await waitFor(second.id)
  assert.equal(done.status, 'needs_input')
  for (const [version, task] of [
    [1, first],
    [2, done],
  ] as const) {
    const url = task.result!.text.match(/\/api\/v1\/agent\/artifacts\/[a-f0-9-]+\/download/)![0]
    const response = await fetch(origin + url, { headers })
    assert(response.ok)
    const bytes = Buffer.from(await response.arrayBuffer())
    const local = await readFile(join(workspace, '交付', `演示-${version}.pptx`))
    assert.equal(
      createHash('sha256').update(bytes).digest('hex'),
      createHash('sha256').update(local).digest('hex'),
    )
    await writeFile(join(evidence, `演示-${version}.pptx`), bytes)
    for (let slide = 1; slide <= 2; slide++)
      await copyFile(
        join(workspace, `验证-${version}`, `slide-${slide}.png`),
        join(evidence, `version-${version}-slide-${slide}.png`),
      )
  }
  await copyFile(source, join(evidence, '输入.pdf'))
  await copyFile(join(workspace, '摘录.txt'), join(evidence, '摘录.txt'))
  // 真实后代保持运行，网页停止必须等Job内全部进程结束。
  await writeFile(
    join(workspace, '持续运行.cjs'),
    `const fs=require('node:fs');const c=require('node:child_process').spawn(process.execPath,['-e',"require('node:fs').writeFileSync('后代.json',JSON.stringify({pid:process.pid}));setInterval(()=>{},1000)"],{stdio:'ignore',detached:true,windowsHide:true});c.unref();fs.writeFileSync('根进程.json',JSON.stringify({pid:process.pid}))`,
  )
  queue = [command(node, ['持续运行.cjs'])]
  const stopping = await request('/agent/tasks', {
    requestId: randomUUID(),
    message: '本轮测试启动可停止的本地命令。',
    mode: 'execute',
  })
  let descendant: number | undefined
  for (let i = 0; i < 150 && !descendant; i++) {
    try {
      descendant = (
        JSON.parse(await readFile(join(workspace, '后代.json'), 'utf8')) as { pid: number }
      ).pid
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT' && !(cause instanceof SyntaxError))
        throw cause
    }
    await delay(200)
  }
  assert(descendant, redact(runnerError))
  process.kill(descendant, 0)
  const beforeStop = modelCalls
  const pending = await request(`/agent/tasks/${stopping.id}/stop`, {})
  assert.equal(pending.status, 'running')
  const stopped = await waitFor(stopping.id)
  assert.equal(stopped.status, 'stopped')
  assert.throws(() => process.kill(descendant!, 0))
  assert.equal(modelCalls, beforeStop)
  await stopRunner()
  // 命令已经产生文件副作用后直接结束宿主；恢复只能报告未知，不能再执行。
  await writeFile(
    join(workspace, '崩溃恢复.cjs'),
    `const fs=require('node:fs');fs.appendFileSync('崩溃命令次数.txt','1');const c=require('node:child_process').spawn(process.execPath,['-e',"require('node:fs').writeFileSync('崩溃后代.json',JSON.stringify({pid:process.pid}));setInterval(()=>{},1000)"],{stdio:'ignore',detached:true,windowsHide:true});c.unref()`,
  )
  queue = [command(node, ['崩溃恢复.cjs'])]
  startRunner(configPath)
  const crashing = await request('/agent/tasks', {
    requestId: randomUUID(),
    message: '验收本地宿主退出后未知命令不得重放。',
    mode: 'execute',
  })
  let crashedDescendant: number | undefined
  for (let i = 0; i < 150 && !crashedDescendant; i++) {
    try {
      crashedDescendant = (
        JSON.parse(await readFile(join(workspace, '崩溃后代.json'), 'utf8')) as { pid: number }
      ).pid
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT' && !(cause instanceof SyntaxError))
        throw cause
    }
    await delay(200)
  }
  assert(crashedDescendant, redact(runnerError))
  process.kill(crashedDescendant, 0)
  const beforeCrash = modelCalls
  await stopRunner()
  assert.throws(() => process.kill(crashedDescendant!, 0))
  startRunner(configPath)
  const unknown = await waitFor(crashing.id, ['interrupted'])
  assert.equal(unknown.status, 'interrupted')
  assert(unknown.error?.includes('未重放'))
  assert.equal(modelCalls, beforeCrash)
  assert.equal(await readFile(join(workspace, '崩溃命令次数.txt'), 'utf8'), '1')
  await stopRunner()
  const receipts = await deps.db
    .select()
    .from(agentExecutionReceipts)
    .where(eq(agentExecutionReceipts.userId, userId))
  const commands = await deps.db
    .select()
    .from(agentExecutions)
    .where(eq(agentExecutions.userId, userId))
  assert(
    receipts.every(
      (receipt, index) =>
        receipts.findIndex((other) => other.executionId === receipt.executionId) === index,
    ),
  )
  for (const secret of secrets)
    assert(!runnerOutput.includes(secret) && !runnerError.includes(secret), 'runner输出出现凭据')
  await writeFile(
    join(evidence, '验收.json'),
    JSON.stringify(
      {
        model: '可控协议替身，未调用真实DeepSeek',
        http: true,
        neon: true,
        compiledRunner: true,
        fileAccess,
        pdfRead: true,
        pptVersions: 2,
        renderedSlides: 4,
        importedInput: true,
        largeLogBytes: 6 * 1024 * 1024,
        lostOutput,
        lostResult,
        temporaryRenew,
        lostArtifact,
        recoveryTransferMs,
        recoveryRenewals,
        commandNotReplayed: true,
        stoppedDescendants: true,
        crashStoppedDescendants: true,
        unknownCommandNotReplayed: true,
        executions: commands.length,
      },
      null,
      2,
    ),
  )
  console.log(
    JSON.stringify({ verified: true, evidence, executions: commands.length, realModel: false }),
  )
} catch (cause) {
  const diagnostic = redact(cause instanceof Error ? (cause.stack ?? cause.message) : String(cause))
  await writeFile(
    join(evidence, `failure-${Date.now()}.log`),
    diagnostic + '\n' + redact(runnerError),
  )
  for (const file of await readdir(root, { recursive: true })) {
    if (
      typeof file !== 'string' ||
      !['stderr', '生成演示.mjs'].includes(file.split(/[\\/]/).at(-1)!)
    )
      continue
    const saved = await readFile(join(root, file), 'utf8')
    if (!saved) continue
    await writeFile(join(evidence, `${randomUUID()}-${file.split(/[\\/]/).at(-1)}`), redact(saved))
    if (file.endsWith('stderr')) console.error(redact(saved).slice(0, 8_000))
  }
  console.error(diagnostic)
  console.error(redact(runnerError))
  process.exitCode = 1
} finally {
  await stopRunner()
  if (userId) await deps.db.delete(users).where(eq(users.id, userId))
  else await deps.db.delete(users).where(eq(users.username, username))
  const remaining = await deps.db.execute(
    sql`select count(*)::int as count from users where username = ${username}`,
  )
  assert.equal(remaining.rows[0]?.['count'], 0)
  if ('closeAllConnections' in server) server.closeAllConnections()
  await new Promise<void>((done, fail) => server.close((cause) => (cause ? fail(cause) : done())))
  assert(resolve(root).startsWith(resolve(tmpdir()) + '\\'))
  await rm(root, { recursive: true, force: true })
  console.log(JSON.stringify({ temporaryAccountRemaining: 0, temporaryHomeRemoved: true }))
}
