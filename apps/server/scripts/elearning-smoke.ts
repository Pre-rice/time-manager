import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { createDepsFromEnv } from '../src/app.js'
import {
  credentials,
  agentArtifacts,
  agentMaterials,
  agentTasks,
  events,
  tasks,
} from '../src/db/schema.js'
import { CredentialsService } from '../src/services/credentials.js'
import { SemestersService } from '../src/services/semesters.js'
import { authenticate, ELEARNING_TARGET } from '../../../packages/shared/src/fudan/auth.js'
import { fetchWithElearningSession } from '@tm/shared/elearning/fetch'
import { AgentMaterialsService } from '../src/services/agent/materials.js'
import { AgentTasksService } from '../src/services/agent/tasks.js'
import { MaterialFileStore } from '../src/services/agent/materialFiles.js'
import { homedir } from 'node:os'
import { join } from 'node:path'

// 显式运行才访问学校；--materials 核验本应用资料，--model 另调用真实模型。
// 不修改学校数据；临时任务及文件仅按本次生成的 ID 清理，凭据与签名地址不输出。
process.loadEnvFile(new URL('../../../.env', import.meta.url))
const deps = createDepsFromEnv()
const secretValues = [
  deps.env.DATABASE_URL,
  deps.env.CREDENTIAL_MASTER_KEY,
  deps.env.SESSION_SECRET,
]
const redact = (value: string) =>
  secretValues.reduce((text, secret) => text.replaceAll(secret, '[已隐藏凭据]'), value)
const argument = (name: string) => {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}
try {
  const configured = await deps.db
    .select({ userId: credentials.userId })
    .from(credentials)
    .where(eq(credentials.kind, 'fudan'))
  const selected = argument('--user-id')
  assert(
    selected || configured.length === 1,
    `复旦凭据账号数为${configured.length}，请用 --user-id 明确指定账号`,
  )
  const userId = selected ?? configured[0]!.userId
  const payload = await new CredentialsService(deps).getFudanPayload(userId)
  assert(payload, '指定账号未配置复旦凭据')
  secretValues.push(payload.username, payload.password)
  const semester = await new SemestersService(deps).get(userId)
  assert(semester, '指定账号没有当前学期记录')
  const session = await authenticate({ ...payload, target: ELEARNING_TARGET })
  secretValues.push(session.cookieHeader())
  const result = await fetchWithElearningSession(session, semester)
  const checked: unknown[] = []
  let chosen: { courseId: string; assignmentId: string; fileId: string } | undefined
  let fileProbe: unknown = null
  for (const assignment of result.assignments.slice(-8).reverse()) {
    const raw = (await session.fetchJson(
      `${session.target.baseUrl}/api/v1/courses/${assignment.courseId}/assignments/${assignment.id}`,
      '核对真实作业详情',
    )) as Record<string, unknown>
    assert(
      raw['id'] !== undefined && typeof raw['description'] === 'string',
      '作业详情缺少 id 或教师正文',
    )
    const description = raw['description']
    const ids = [
      ...new Set(
        [...description.matchAll(/\/(?:api\/v1\/)?(?:courses\/\d+\/)?files\/(\d+)/g)].map(
          (match) => match[1]!,
        ),
      ),
    ]
    checked.push({
      courseId: assignment.courseId,
      assignmentId: assignment.id,
      fields: Object.keys(raw),
      descriptionChars: description.length,
      fileIds: ids,
    })
    if (ids.length === 0) continue
    const metadata = (await session.fetchJson(
      `${session.target.baseUrl}/api/v1/files/${ids[0]}`,
      '核对真实附件元信息',
    )) as Record<string, unknown>
    assert(typeof metadata['url'] === 'string', '文件元信息缺少下载地址')
    const download = new URL(metadata['url'])
    const sameOrigin = download.origin === new URL(session.target.baseUrl).origin
    assert(sameOrigin, '下载首跳位于外域，需要先核对允许的下载目标')
    const response = await fetch(download, {
      headers: { cookie: session.cookieHeader() },
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    })
    const location = response.headers.get('location')
    fileProbe = {
      fileId: ids[0],
      fields: Object.keys(metadata),
      declaredSize: metadata['size'],
      declaredType: metadata['content-type'],
      firstHop: {
        origin: download.origin,
        path: download.pathname,
        status: response.status,
        contentType: response.headers.get('content-type'),
        length: response.headers.get('content-length'),
        redirectOrigin: location ? new URL(location, download).origin : null,
        redirectPath: location ? new URL(location, download).pathname : null,
      },
    }
    chosen = { courseId: assignment.courseId, assignmentId: assignment.id, fileId: ids[0]! }
    await response.body?.cancel()
    assert(
      response.ok || [301, 302, 303, 307, 308].includes(response.status),
      `附件首跳 HTTP ${response.status}`,
    )
    break
  }
  assert(checked.length > 0, '当前学期没有可验证作业')
  assert(fileProbe, '所查作业未找到可验证的 Canvas 文件引用')
  let materials: unknown = null
  if (process.argv.includes('--materials') || process.argv.includes('--model')) {
    assert(chosen)
    const requestId = randomUUID(),
      token = randomUUID()
    const liveDeps = { ...deps, elearningAuthenticate: async () => session }
    const service = new AgentMaterialsService(liveDeps)
    const before = JSON.stringify({
      events: await deps.db.select().from(events).where(eq(events.userId, userId)),
      tasks: await deps.db.select().from(tasks).where(eq(tasks.userId, userId)),
    })
    try {
      const target = `${ELEARNING_TARGET.baseUrl}/courses/${chosen.courseId}/assignments/${chosen.assignmentId}`
      let model: unknown = null
      if (process.argv.includes('--model')) {
        const service = new AgentTasksService(liveDeps)
        let result = await service.start(userId, {
          requestId,
          mode: 'execute',
          message: `这是一轮作业资料获取验收。请读取这份作业的教师正文，并下载正文直接引用的附件文件${chosen.fileId}：${target}。返回教师要求、正文原件和附件的本应用下载链接；明确说明附件内部尚未读取。不要修改任何日程或待办，不要执行作业程序，也不要上传或提交。`,
        })
        while (result.status === 'running') {
          await new Promise((resolve) => setTimeout(resolve, 1000))
          result = await service.get(userId, requestId)
        }
        assert.equal(
          result.status,
          'needs_input',
          redact(JSON.stringify({ status: result.status, error: result.error })),
        )
        assert(result.result?.tools.some((item) => item.name === 'get_assignment'))
        assert(result.result?.tools.some((item) => item.name === 'download_assignment_file'))
        assert(
          /\]\(\/api\/v1\/agent\/artifacts\/[a-f0-9-]+\/download\)/.test(result.result?.text ?? ''),
          '原件必须通过可点击 Markdown 链接交付',
        )
        assert.equal(result.changedEventIds.length, 0)
        assert(result.result)
        model = {
          status: result.status,
          model: result.result.model,
          tools: result.result.tools.map((item) => item.name),
          usage: result.result.usage,
          text: result.result.text,
        }
      } else {
        await deps.db.insert(agentTasks).values({
          id: requestId,
          userId,
          status: 'running',
          mode: 'execute',
          messages: [{ requestId, role: 'user', text: '[资料验收临时任务]', mode: 'execute' }],
          runToken: token,
          runExpiresAt: new Date(Date.now() + 120000),
        })
        const signal = AbortSignal.timeout(60_000)
        const run = {
          taskId: requestId,
          token,
          signal,
          assertActive: () => signal.throwIfAborted(),
        }
        const material = await service.acquire(userId, target, run)
        await service.download(userId, material.id, chosen.fileId, run)
      }
      const [snapshot] = await deps.db
        .select()
        .from(agentMaterials)
        .where(and(eq(agentMaterials.userId, userId), eq(agentMaterials.taskId, requestId)))
      assert(snapshot)
      const files = await deps.db
        .select()
        .from(agentArtifacts)
        .where(and(eq(agentArtifacts.userId, userId), eq(agentArtifacts.materialId, snapshot.id)))
      const file = files.find((item) => item.fileId === chosen!.fileId)
      assert(file?.state === 'saved' && file.sha256)
      const original = await service.downloadSaved(userId, file.id)
      const hash = createHash('sha256')
      const reader = original.stream.getReader()
      let head: Uint8Array | undefined
      while (true) {
        const part = await reader.read()
        if (part.done) break
        head ??= part.value.subarray(0, 5)
        hash.update(part.value)
      }
      assert.equal(hash.digest('hex'), file.sha256)
      assert(Buffer.from(head!).equals(Buffer.from('%PDF-')))
      const after = JSON.stringify({
        events: await deps.db.select().from(events).where(eq(events.userId, userId)),
        tasks: await deps.db.select().from(tasks).where(eq(tasks.userId, userId)),
      })
      assert.equal(after, before, '作业资料流程不得改动业务日程和待办')
      materials = {
        sourceId: snapshot.sourceId,
        teacherTextChars: snapshot.detail.text.length,
        files: files.map((item) => ({
          fileId: item.fileId,
          size: item.size,
          sha256: item.sha256,
          state: item.state,
        })),
        originalReadBack: true,
        model,
        businessUnchanged: true,
      }
    } finally {
      const snapshots = await deps.db
        .select({ id: agentMaterials.id })
        .from(agentMaterials)
        .where(and(eq(agentMaterials.userId, userId), eq(agentMaterials.taskId, requestId)))
      const base =
        process.platform === 'win32'
          ? (process.env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local'))
          : join(homedir(), '.local', 'share')
      const store = new MaterialFileStore(
        deps.env.AGENT_STORAGE_ROOT ?? join(base, 'TimeManager', 'artifacts'),
      )
      for (const snapshot of snapshots) {
        const files = await deps.db
          .select()
          .from(agentArtifacts)
          .where(and(eq(agentArtifacts.materialId, snapshot.id), eq(agentArtifacts.userId, userId)))
        for (const file of files) await store.remove(userId, file.id)
      }
      await deps.db
        .delete(agentTasks)
        .where(and(eq(agentTasks.id, requestId), eq(agentTasks.userId, userId)))
      assert.equal(
        (await deps.db.select().from(agentTasks).where(eq(agentTasks.id, requestId))).length,
        0,
      )
    }
  }
  const evidence = {
    checkedAt: new Date().toISOString(),
    courseCount: result.courses.length,
    assignmentCount: result.assignments.length,
    checked,
    fileProbe,
    materials,
  }
  const output = argument('--output')
  if (output) {
    await mkdir(resolve(output), { recursive: true })
    await writeFile(
      resolve(output, 'source-probe.json'),
      redact(JSON.stringify(evidence, null, 2)),
      'utf8',
    )
  }
  console.log(redact(JSON.stringify(evidence)))
} catch (error) {
  console.error(redact(error instanceof Error ? `${error.name}: ${error.message}` : String(error)))
  process.exitCode = 1
}
