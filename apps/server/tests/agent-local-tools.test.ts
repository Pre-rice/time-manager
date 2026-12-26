import { createHash, randomUUID } from 'node:crypto'
import { Dir, Dirent, ReadStream } from 'node:fs'
import {
  mkdtemp,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
  symlink,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import { agentExecutionSpecSchema } from '@tm/shared/contracts'
import {
  executeLocalTool,
  readToolFile,
  toolPath,
  type ToolEnvironment,
} from '../src/runner/tools.js'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) {
    if (
      dirname(resolve(root)) !== (await realpath(tmpdir())) ||
      !basename(root).startsWith('tm-local-tools-')
    )
      throw new Error('本地工具测试清理路径越界')
    // Windows可能在进程结束后短暂占用目录；有限重试，仍失败时如实报告。
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
async function fixture() {
  // Windows 的 TEMP 可能是短路径，批准范围和文件监听都以真实路径为准。
  const root = await mkdtemp(join(await realpath(tmpdir()), 'tm-local-tools-'))
  roots.push(root)
  const workspace = join(root, 'workspace')
  await mkdir(workspace)
  const environment: ToolEnvironment = {
    workspace: await realpath(workspace),
    stateDirectory: join(root, 'state'),
    policy: { fileAccess: 'workspace-write', approval: 'ask' },
    skillRoots: [join(root, 'skills')],
  }
  const execute = (operation: unknown, signal = new AbortController().signal) => {
    const spec = agentExecutionSpecSchema.parse({
      kind: 'local_tool',
      workspace: { id: randomUUID(), path: environment.workspace },
      requiredPrograms: [],
      policy: environment.policy,
      operation,
      ...(environment.policy.approval === 'ask' &&
      (operation as { type: string }).type === 'run_command'
        ? {
            approval: { id: randomUUID(), scope: `command:${environment.policy.fileAccess}` },
          }
        : {}),
    })
    if (spec.kind !== 'local_tool') throw new Error('测试参数错误')
    return executeLocalTool(environment, spec, signal)
  }
  return { root, workspace, environment, execute }
}
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
const nodeCommand = (program: string) =>
  `& ${quote(process.execPath)} -e ${quote(`eval(Buffer.from('${Buffer.from(program).toString('base64')}','base64').toString())`)}; exit $LASTEXITCODE`
const bundledSkillRoot = fileURLToPath(new URL('../skills', import.meta.url))

describe('真实工作区文件与通用工具', () => {
  it('read_image 解码固定快照；源图随后改变不改变已读版本', async () => {
    const f = await fixture()
    const png = await sharp({
      create: { width: 64, height: 32, channels: 3, background: '#3c7fd1' },
    })
      .png()
      .toBuffer()
    await writeFile(join(f.workspace, '无扩展名'), png)
    const result = await f.execute({ type: 'read_image', path: '无扩展名' })
    expect(result.value).toMatchObject({
      width: 64,
      height: 32,
      contentType: 'image/png',
      size: png.length,
    })
    await writeFile(join(f.workspace, '无扩展名'), '后来修改')
    expect(await readFile(join(f.environment.stateDirectory, 'artifact'))).toEqual(png)
    expect(JSON.stringify(result)).not.toContain(png.toString('base64'))
  })

  it.runIf(process.platform === 'win32')('read_image 支持 Windows 长路径快照', async () => {
    const f = await fixture()
    const state = join(f.environment.stateDirectory, 'a'.repeat(120), 'b'.repeat(120))
    f.environment.stateDirectory = state
    expect(join(state, 'artifact.partial').length).toBeGreaterThanOrEqual(260)
    const png = await sharp({ create: { width: 64, height: 32, channels: 3, background: '#fff' } })
      .png()
      .toBuffer()
    await writeFile(join(f.workspace, 'page.png'), png)

    const result = await f.execute({ type: 'read_image', path: 'page.png' })

    expect(result.value).toMatchObject({
      contentType: 'image/png',
      width: 64,
      height: 32,
      sha256: createHash('sha256').update(png).digest('hex'),
    })
    expect(await readFile(join(state, 'artifact'))).toEqual(png)
  })

  it.each(['伪装扩展名', '只有文件头'])('read_image 拒绝%s，不留下成功快照', async (kind) => {
    const f = await fixture()
    const png = await sharp({ create: { width: 64, height: 32, channels: 3, background: '#fff' } })
      .png()
      .toBuffer()
    await writeFile(
      join(f.workspace, 'bad.png'),
      kind === '伪装扩展名' ? Buffer.from('这不是图片') : png.subarray(0, 40),
    )
    await expect(f.execute({ type: 'read_image', path: 'bad.png' })).rejects.toThrow()
    await expect(stat(join(f.environment.stateDirectory, 'artifact'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
  it('一次写入授权核对真实目标，只允许该路径且不改变基础策略', async () => {
    const f = await fixture()
    const path = join(f.root, '批准.txt')
    const spec = agentExecutionSpecSchema.parse({
      kind: 'local_tool',
      workspace: { id: randomUUID(), path: f.environment.workspace },
      policy: f.environment.policy,
      requiredPrograms: [],
      approval: { id: randomUUID(), scope: path },
      operation: {
        type: 'write_file',
        path,
        content: '批准的内容',
        expectedSha256: null,
        append: false,
      },
    })
    if (spec.kind !== 'local_tool') throw new Error('测试步骤类型错误')
    await executeLocalTool(f.environment, spec, new AbortController().signal)
    expect(await readFile(path, 'utf8')).toBe('批准的内容')
    expect(f.environment.policy.fileAccess).toBe('workspace-write')
    await expect(
      f.execute({ ...spec.operation, path: join(f.root, '未批准.txt') }),
    ).rejects.toThrow('超出')
    await expect(
      executeLocalTool(
        f.environment,
        {
          ...spec,
          operation: {
            ...spec.operation,
            type: 'write_file',
            path: join(f.root, '另一处.txt'),
            content: 'x',
            expectedSha256: null,
            append: false,
          },
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow('批准范围不同')
  })
  it.each([0, 1])('目录分页在读取条目时停止，不因游标%s跳过停止检查', async (offset) => {
    const f = await fixture()
    await writeFile(join(f.workspace, 'input.txt'), '输入')
    const stop = new AbortController()
    const reason = new Error('目录扫描期间停止')
    const iterate = Dir.prototype[Symbol.asyncIterator]
    const spy = vi.spyOn(Dir.prototype, Symbol.asyncIterator).mockImplementation(async function* (
      this: Dir,
    ) {
      for await (const entry of { [Symbol.asyncIterator]: () => iterate.call(this) }) {
        stop.abort(reason)
        yield entry
      }
      return undefined
    })
    try {
      await expect(f.execute({ type: 'list_files', path: '.', offset }, stop.signal)).rejects.toBe(
        reason,
      )
    } finally {
      spy.mockRestore()
    }
  })
  it('技能发现期间停止，不返回成功清单', async () => {
    const f = await fixture()
    await mkdir(join(f.environment.skillRoots[0]!, 'pdf'), { recursive: true })
    await writeFile(join(f.environment.skillRoots[0]!, 'pdf', 'SKILL.md'), '读取PDF')
    const stop = new AbortController()
    const reason = new Error('技能扫描期间停止')
    const isDirectory = Dirent.prototype.isDirectory
    const spy = vi.spyOn(Dirent.prototype, 'isDirectory').mockImplementation(function (
      this: Dirent,
    ) {
      if (this.name === 'pdf') stop.abort(reason)
      return isDirectory.call(this)
    })
    try {
      await expect(f.execute({ type: 'list_skills' }, stop.signal)).rejects.toBe(reason)
    } finally {
      spy.mockRestore()
    }
  })
  it('托管原件按流写入指定路径，SHA不符不发布，已有文件与越界路径受相同权限保护', async () => {
    const f = await fixture()
    const bytes = Buffer.from('原件正文与真实二进制\0')
    let incorrect = false
    f.environment.receiveArtifact = async () => ({
      stream: new Response(bytes).body!,
      size: bytes.length,
      sha256: incorrect ? '0'.repeat(64) : createHash('sha256').update(bytes).digest('hex'),
    })
    const operation = {
      type: 'import_artifact',
      artifactId: randomUUID(),
      path: '原件.pdf',
      expectedSha256: null,
    }
    await f.execute(operation)
    expect(await readFile(join(f.workspace, '原件.pdf'))).toEqual(bytes)
    await expect(f.execute(operation)).rejects.toThrow('已存在')
    await expect(f.execute({ ...operation, path: '../越界.pdf' })).rejects.toThrow('超出')
    incorrect = true
    await expect(f.execute({ ...operation, path: '校验失败.pdf' })).rejects.toThrow('SHA核验失败')
    await expect(stat(join(f.workspace, '校验失败.pdf'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it.each(['data', 'end'])('导入原件在发布前复核的%s时停止，保留目标文件', async (event) => {
    const f = await fixture()
    const path = join(f.workspace, '原件.pdf')
    const original = Buffer.from('原有成果')
    const replacement = Buffer.from('新的原件')
    await writeFile(path, original)
    f.environment.receiveArtifact = async () => ({
      stream: new Response(replacement).body!,
      size: replacement.length,
      sha256: createHash('sha256').update(replacement).digest('hex'),
    })
    const stop = new AbortController()
    const reason = new Error('发布前复核期间停止')
    const emit = ReadStream.prototype.emit
    let reads = 0
    const spy = vi.spyOn(ReadStream.prototype, 'emit').mockImplementation(function (
      this: ReadStream,
      eventName,
      ...args
    ) {
      if (eventName === event && this.path === path && ++reads === 2) stop.abort(reason)
      return emit.call(this, eventName, ...args)
    })
    try {
      await expect(
        f.execute(
          {
            type: 'import_artifact',
            artifactId: randomUUID(),
            path: '原件.pdf',
            expectedSha256: createHash('sha256').update(original).digest('hex'),
          },
          stop.signal,
        ),
      ).rejects.toBe(reason)
      expect(reads).toBe(2)
      expect(await readFile(path)).toEqual(original)
      expect(await (await import('node:fs/promises')).readdir(f.workspace)).toEqual(['原件.pdf'])
    } finally {
      spy.mockRestore()
    }
  })
  it('大于旧20MiB的文件按页读取并给出真实完整指纹', async () => {
    const f = await fixture()
    const file = join(f.workspace, 'large.txt')
    await writeFile(file, '文'.repeat(8 * 1024 * 1024))
    const first = await readToolFile(file, 0, 16_384)
    expect(first.size).toBe(24 * 1024 * 1024)
    expect(first.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(first.text).not.toContain('�')
    expect(first.nextOffset).toBe(Buffer.byteLength(first.text))
    const second = await readToolFile(file, first.nextOffset!, 16_384)
    expect(second.text).not.toContain('�')
    expect(second.sha256).toBeNull()
  })
  it.each(['data', 'end'])('读取完整指纹的%s时可以停止，不返回成功结果', async (event) => {
    const f = await fixture()
    const path = join(f.workspace, 'result.txt')
    await writeFile(path, '原始内容')
    const handle = await open(path, 'r')
    const prototype = Object.getPrototypeOf(handle) as typeof handle
    await handle.close()
    const createReadStream = prototype.createReadStream
    const stop = new AbortController()
    const reason = new Error('读取期间停止')
    const spy = vi.spyOn(prototype, 'createReadStream').mockImplementation(function (
      this: typeof handle,
      options,
    ) {
      const stream = createReadStream.call(this, options)
      stream.once(event, () => stop.abort(reason))
      return stream
    })
    try {
      await expect(f.execute({ type: 'read_file', path: 'result.txt' }, stop.signal)).rejects.toBe(
        reason,
      )
      expect(await readFile(path, 'utf8')).toBe('原始内容')
    } finally {
      spy.mockRestore()
    }
  })
  it('创建、追加与覆盖使用真实指纹；旧指纹不能覆盖用户新内容', async () => {
    const f = await fixture()
    const first = await f.execute({
      type: 'write_file',
      path: 'result.txt',
      content: '第一版',
      expectedSha256: null,
    })
    const hash = (first.value as { sha256: string }).sha256
    await f.execute({
      type: 'write_file',
      path: 'result.txt',
      content: '补充',
      expectedSha256: hash,
      append: true,
    })
    expect(await readFile(join(f.workspace, 'result.txt'), 'utf8')).toBe('第一版补充')
    await expect(
      f.execute({ type: 'write_file', path: 'result.txt', content: '覆盖', expectedSha256: hash }),
    ).rejects.toThrow('内容已变化')
    expect(await readFile(join(f.workspace, 'result.txt'), 'utf8')).toBe('第一版补充')
  })
  it.each([
    ['data', ''],
    ['data', '新内容'],
    ['end', ''],
    ['end', '新内容'],
  ])('写前复核在%s时停止，原文件不因覆盖内容%j而改变', async (event, content) => {
    const f = await fixture()
    const path = join(f.workspace, 'result.txt')
    const original = '必须保留的原始内容'
    await writeFile(path, original)
    const handle = await open(path, 'r')
    const prototype = Object.getPrototypeOf(handle) as typeof handle
    await handle.close()
    const createReadStream = prototype.createReadStream
    const stop = new AbortController()
    const reason = new Error('写前复核期间停止')
    const spy = vi.spyOn(prototype, 'createReadStream').mockImplementation(function (
      this: typeof handle,
      options,
    ) {
      const stream = createReadStream.call(this, options)
      stream.once(event, () => stop.abort(reason))
      return stream
    })
    try {
      await expect(
        f.execute(
          {
            type: 'write_file',
            path: 'result.txt',
            content,
            expectedSha256: createHash('sha256').update(original).digest('hex'),
          },
          stop.signal,
        ),
      ).rejects.toBe(reason)
      expect(stop.signal.aborted).toBe(true)
      expect(await readFile(path, 'utf8')).toBe(original)
    } finally {
      spy.mockRestore()
    }
  })
  it('写入后收到停止保留实际变化并报告不确定，不再截短文件', async () => {
    const f = await fixture()
    const path = join(f.workspace, 'result.txt')
    const original = 'original content'
    await writeFile(path, original)
    const handle = await open(path, 'r')
    const prototype = Object.getPrototypeOf(handle) as typeof handle
    await handle.close()
    const write = prototype.write
    const stop = new AbortController()
    const spy = vi.spyOn(prototype, 'write').mockImplementation(async function (
      this: typeof handle,
      ...args
    ) {
      const result = await write.apply(this, args)
      stop.abort(new Error('写入后停止'))
      return result
    })
    try {
      await expect(
        f.execute(
          {
            type: 'write_file',
            path: 'result.txt',
            content: 'new',
            expectedSha256: createHash('sha256').update(original).digest('hex'),
          },
          stop.signal,
        ),
      ).rejects.toMatchObject({ errorKind: 'uncertain', message: expect.stringContaining('停止') })
      expect(await readFile(path, 'utf8')).toBe('newginal content')
    } finally {
      spy.mockRestore()
    }
  })
  it.each(['data', 'end'])('写入后最终指纹核验的%s时停止，保留成果并报告不确定', async (event) => {
    const f = await fixture()
    const path = join(f.workspace, 'result.txt')
    const original = '原有成果'
    const replacement = '更新后的完整成果'
    await writeFile(path, original)
    const stop = new AbortController()
    const reason = new Error('写入后最终核验期间停止')
    const emit = ReadStream.prototype.emit
    let reads = 0
    const spy = vi.spyOn(ReadStream.prototype, 'emit').mockImplementation(function (
      this: ReadStream,
      eventName,
      ...args
    ) {
      if (eventName === event && this.path === path && ++reads === 2) stop.abort(reason)
      return emit.call(this, eventName, ...args)
    })
    try {
      await expect(
        f.execute(
          {
            type: 'write_file',
            path: 'result.txt',
            content: replacement,
            expectedSha256: createHash('sha256').update(original).digest('hex'),
          },
          stop.signal,
        ),
      ).rejects.toMatchObject({
        errorKind: 'uncertain',
        message: expect.stringContaining(reason.message),
      })
      expect(reads).toBe(2)
      expect(await readFile(path, 'utf8')).toBe(replacement)
    } finally {
      spy.mockRestore()
    }
  })
  it('不向工作区塞隐藏任务目录，写入越界及只读均明确拒绝', async () => {
    const f = await fixture()
    await expect(toolPath(f.environment, '../outside.txt', true)).rejects.toThrow('超出')
    await expect(
      toolPath(
        { ...f.environment, policy: { ...f.environment.policy, fileAccess: 'read-only' } },
        'x.txt',
        true,
      ),
    ).rejects.toThrow('只读')
    await expect(stat(join(f.workspace, '.time-manager'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await toolPath(f.environment, '../outside.txt')).toBe(resolve(f.root, 'outside.txt'))
  })
  it('目录链接解析后仍按真实路径限制写入', async () => {
    const f = await fixture()
    const outside = join(f.root, 'outside')
    await mkdir(outside)
    await symlink(
      outside,
      join(f.workspace, 'link'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    await expect(toolPath(f.environment, 'link/escape.txt', true)).rejects.toThrow('超出')
  })
  it('技能发现、读取保留来源和版本指纹，安装技能不改变授权', async () => {
    const f = await fixture()
    await mkdir(join(f.environment.skillRoots[0]!, 'pdf'), { recursive: true })
    await writeFile(
      join(f.environment.skillRoots[0]!, 'pdf', 'SKILL.md'),
      '使用已安装的PDF工具，不能因此扩大权限。',
    )
    expect((await f.execute({ type: 'list_skills' })).value).toMatchObject({
      skills: [{ name: 'pdf' }],
      nextOffset: null,
    })
    expect((await f.execute({ type: 'read_skill', name: 'pdf' })).value).toMatchObject({
      text: '使用已安装的PDF工具，不能因此扩大权限。',
      sha256: expect.any(String),
    })
    await expect(f.execute({ type: 'read_skill', name: '../evil' })).rejects.toThrow('不存在')
    expect(f.environment.policy.fileAccess).toBe('workspace-write')
  })
  it('内置导出技能默认可见，同名自定义技能保留原有内容', async () => {
    const f = await fixture()
    f.environment.bundledSkillRoot = bundledSkillRoot
    const name = 'markdown-to-pdf'
    expect((await f.execute({ type: 'read_skill', name })).value).toMatchObject({
      path: join(bundledSkillRoot, name, 'SKILL.md'),
    })
    const custom = join(f.environment.skillRoots[0]!, name)
    await mkdir(custom, { recursive: true })
    await writeFile(join(custom, 'SKILL.md'), '自定义导出约定')
    expect((await f.execute({ type: 'list_skills' })).value).toMatchObject({
      skills: [{ name, source: f.environment.skillRoots[0] }],
    })
    expect((await f.execute({ type: 'read_skill', name })).value).toMatchObject({
      text: '自定义导出约定',
    })
  })
})

describe.skipIf(process.platform !== 'win32')('项目内依赖的真实Windows Job与受限Shell', () => {
  it('内置技能在工作区权限下带图和公式导出，重复调用保留既有输出', async () => {
    const f = await fixture()
    const png = await sharp({
      create: { width: 8, height: 8, channels: 3, background: '#06f' },
    })
      .png()
      .toBuffer()
    const source = [
      '<!-- 源稿注释 -->',
      '# 数学文稿',
      '负细空格与后续变量 $\\sin\\!x$。',
      '二项式与括号幂后紧邻变量 $\\dbinom{n}{k} (pe^{it})^kq^{n-k}$，以及括号下标 $[x]_{i}j$。',
      '由此可得\n$$\n\\frac{1}{2}\n$$\n于是\n$$\n\\frac{1}{2}+\\frac{1}{2}=1\n$$',
      `![图](data:image/png;base64,${png.toString('base64')})`,
      '```{=typst}\n#不能执行的排版指令\n```',
    ].join('\n\n')
    await writeFile(join(f.workspace, '源稿.md'), source)
    const renderer = join(bundledSkillRoot, 'markdown-to-pdf', 'render.mjs')
    const execute = (input: string, output: string) =>
      f.execute({
        type: 'run_command',
        command: `& ${quote(process.execPath)} ${quote(renderer)} ${quote(input)} ${quote(output)}; exit $LASTEXITCODE`,
      })
    const result = await execute('源稿.md', '成果.pdf')
    const stderr = () => readFile(join(f.environment.stateDirectory, 'stderr'), 'utf8')
    expect(result.value, await stderr()).toMatchObject({ exitCode: 0, enforcement: 'partial' })
    const report = JSON.parse(await readFile(join(f.environment.stateDirectory, 'stdout'), 'utf8'))
    expect(report).toMatchObject({ pages: 1, formulas: 5, images: 1 })
    const originalPdf = await readFile(join(f.workspace, '成果.pdf'))
    expect(originalPdf.subarray(0, 5).toString()).toBe('%PDF-')
    expect((await execute('源稿.md', '成果.pdf')).value).toMatchObject({ exitCode: 1 })
    expect(await stderr()).toContain('输出已存在')
    expect(await readFile(join(f.workspace, '成果.pdf'))).toEqual(originalPdf)
    expect(await readFile(join(f.workspace, '源稿.md'), 'utf8')).toBe(source)
    await writeFile(join(f.workspace, '公式有误.md'), '$\\不存在的命令$')
    expect((await execute('公式有误.md', '不应生成.pdf')).value).toMatchObject({ exitCode: 1 })
    expect(await stderr()).toContain('Could not convert TeX math')
    await writeFile(join(f.workspace, '外部插图.md'), '![图片](https://example.invalid/image.png)')
    expect((await execute('外部插图.md', '不应生成.pdf')).value).toMatchObject({ exitCode: 1 })
    expect(await stderr()).toContain('Could not fetch resource')
    expect((await readdir(f.workspace)).sort()).toEqual([
      '公式有误.md',
      '外部插图.md',
      '成果.pdf',
      '源稿.md',
    ])
  }, 45_000)
  it.each(['workspace-write', 'full-access'] as const)(
    'PowerShell %s 中文日志保持 UTF-8，进度不混入错误流',
    async (fileAccess) => {
      const f = await fixture()
      f.environment.policy = { ...f.environment.policy, fileAccess }
      const result = await f.execute({
        type: 'run_command',
        command:
          "Write-Progress -Activity '模块初始化' -Status '正在准备'; Write-Output '中文与😀'; Write-Output $env:PYTHONIOENCODING; [Console]::Error.WriteLine('错误详情中文')",
      })
      expect(result.value).toMatchObject({ exitCode: 0 })
      const decode = new TextDecoder('utf-8', { fatal: true })
      expect(decode.decode(await readFile(join(f.environment.stateDirectory, 'stdout')))).toBe(
        '中文与😀\r\nutf-8\r\n',
      )
      expect(decode.decode(await readFile(join(f.environment.stateDirectory, 'stderr')))).toBe(
        '错误详情中文\r\n',
      )
    },
    30_000,
  )
  it('工作区可写、越界拒绝；Shell与文件工具使用同一授权', async () => {
    const f = await fixture()
    const program = `const fs=require('node:fs'); fs.writeFileSync('inside.txt','ok'); try {fs.writeFileSync(${JSON.stringify(join(f.root, 'outside.txt'))},'bad'); process.exit(7)} catch(e) {console.log(e.code)}`
    const result = await f.execute({ type: 'run_command', command: nodeCommand(program) })
    expect(
      result.value,
      await readFile(join(f.environment.stateDirectory, 'stderr'), 'utf8'),
    ).toMatchObject({ exitCode: 0, enforcement: 'partial' })
    expect(await readFile(join(f.workspace, 'inside.txt'), 'utf8')).toBe('ok')
    expect(await readFile(join(f.environment.stateDirectory, 'stdout'), 'utf8')).toMatch(
      /EACCES|EPERM/,
    )
    await expect(stat(join(f.root, 'outside.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  }, 30_000)
  it('免审批模式的命令工作目录越界时提供可修正的参数错误，且不启动命令', async () => {
    const f = await fixture()
    f.environment.policy.approval = 'never'
    const command =
      "Set-Content -LiteralPath marker.txt -Value '已运行' -Encoding UTF8 -ErrorAction Stop"
    await expect(f.execute({ type: 'run_command', command, cwd: f.root })).rejects.toThrow(
      '命令未启动，请省略cwd',
    )
    await expect(stat(join(f.root, 'marker.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(join(f.workspace, 'marker.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    const result = await f.execute({ type: 'run_command', command })
    expect(result.value).toMatchObject({ exitCode: 0, enforcement: 'partial' })
    expect((await readFile(join(f.workspace, 'marker.txt'), 'utf8')).trim()).toBe('已运行')
  }, 30_000)
  it('超过旧5MiB的输出直接落盘，命令正常完成而非超限被杀', async () => {
    const f = await fixture()
    const result = await f.execute({
      type: 'run_command',
      command: nodeCommand("process.stdout.write('x'.repeat(6*1024*1024))"),
    })
    expect(result.value).toMatchObject({ exitCode: 0 })
    expect((await stat(join(f.environment.stateDirectory, 'stdout'))).size).toBeGreaterThanOrEqual(
      6 * 1024 * 1024,
    )
  }, 30_000)
  it('根进程先退出时仍等待后代，停止确认后后代确实结束', async () => {
    const f = await fixture()
    f.environment.policy = { fileAccess: 'full-access', approval: 'never' }
    const pidFile = join(f.workspace, 'child.json')
    const child = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)},JSON.stringify({pid:process.pid}));setInterval(()=>{},1000)`
    const root = `const c=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(child)}],{stdio:'ignore',detached:true,windowsHide:true});c.unref()`
    const stop = new AbortController()
    let ended = false
    const pending = f
      .execute({ type: 'run_command', command: nodeCommand(root) }, stop.signal)
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      )
      .finally(() => {
        ended = true
      })
    let pid: number | undefined
    try {
      for (let i = 0; i < 150 && !pid; i++) {
        try {
          pid = JSON.parse(await readFile(pidFile, 'utf8')).pid
        } catch (cause) {
          if (!(
            cause instanceof SyntaxError ||
            (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')
          ))
            throw cause
        }
        await delay(50)
      }
      expect(
        pid,
        ended
          ? JSON.stringify(await pending) +
              (await readFile(join(f.environment.stateDirectory, 'stderr'), 'utf8'))
          : '后代未报告',
      ).toBeTypeOf('number')
      expect(ended).toBe(false)
      process.kill(pid!, 0)
      stop.abort(new Error('测试停止'))
      expect(await pending).toHaveProperty('error')
      expect(() => process.kill(pid!, 0)).toThrow()
    } finally {
      stop.abort(new Error('测试结束清理'))
      await pending
    }
  }, 30_000)
})
