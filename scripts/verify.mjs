import { spawn } from 'node:child_process'
import { globSync, readFileSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

// 覆盖仓库入口和整个文档目录，新增专题无需另行维护文件清单。
function checkDocs() {
  const problems = []
  for (const file of ['README.md', 'AGENTS.md', 'ARCHITECTURE.md', ...globSync('docs/**/*.md')]) {
    const source = readFileSync(file, 'utf8')
    if (!source.trim()) problems.push(`${file} 为空`)
    for (const [, href] of source.matchAll(/\]\(([^#\s)]+\.md)(?:#[^)]*)?\)/g)) {
      if (/^\w+:/.test(href)) continue
      const target = resolve(dirname(file), href)
      if (!statSync(target, { throwIfNoEntry: false })?.isFile()) {
        problems.push(`${file} 引用的 ${href} 不存在`)
      }
    }
  }
  return problems
}

const packages = globSync(['apps/*/package.json', 'packages/*/package.json']).map((file) => ({
  path: dirname(file).replaceAll('\\', '/'),
  scripts: JSON.parse(readFileSync(file, 'utf8')).scripts ?? {},
}))
const STEPS = ['typecheck', 'test']

function run(command) {
  return new Promise((resolve) => {
    // Windows 的 pnpm 入口可能是 .cmd。命令仅取自上面的固定步骤。
    const child = spawn(command, {
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let output = ''
    const collect = (chunk) => {
      const text = chunk.toString()
      output += text
      // 照原样透传：失败时人要看得到真正的报错，而不是一句「失败了」
      process.stdout.write(text)
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.on('close', (code) => resolve({ code: code ?? 1, output }))
  })
}

const strict = process.argv.includes('--strict')
const problems = checkDocs()
console.log(problems.length ? '文档入口存在问题' : '文档入口和本地文档链接检查通过')

if (!process.env.TEST_DATABASE_URL?.trim()) {
  console.warn(
    '未指定 TEST_DATABASE_URL，将跳过数据库集成测试。完整检查请运行 pnpm verify:isolated。',
  )
}
for (const name of STEPS) {
  const command = 'pnpm -r --reporter=append-only ' + name
  console.log('\n───── ' + command + ' ─────')
  const { code, output } = await run(command)
  if (code !== 0) problems.push(name + ' 退出码 ' + code)
  if (name !== 'test') continue

  // 即使 Vitest 跳过了整套测试，命令也可能成功。没有可识别的统计时不能宣称通过。
  const pending = new Set(
    packages.filter((p) => p.scripts.test?.startsWith('vitest ')).map((p) => p.path),
  )
  let passed = 0
  let skipped = 0
  for (const line of stripVTControlCharacters(output).split('\n')) {
    const match = /^(\S+) test:\s+Tests\s+(.+)/.exec(line)
    if (!match) continue
    const [, pkg, counts] = match
    const successful = Number(/(\d+) passed/.exec(counts)?.[1] ?? 0)
    if (successful > 0) pending.delete(pkg.replaceAll('\\', '/'))
    passed += successful
    skipped += Number(/(\d+) skipped/.exec(counts)?.[1] ?? 0)
  }
  console.log('\n测试通过 ' + passed + '，跳过 ' + skipped)
  if (!passed || pending.size) problems.push('未读取到通过的测试统计 ' + [...pending].join('、'))
  if (strict && skipped) problems.push('--strict 要求无跳过，请核对 TEST_DATABASE_URL 与运行平台')
}

if (problems.length) {
  console.error(problems.join('\n'))
  process.exitCode = 1
}
