import { spawn } from 'node:child_process'
import { globSync, readFileSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

// 只检查开发入口和交接引用的文件。历史文档不参与当前设计校验。
function checkDocs() {
  const problems = []
  for (const file of [
    'AGENTS.md',
    'ARCHITECTURE.md',
    'docs/产品需求文档.md',
    'docs/PROGRESS.md',
    'docs/代码地图.md',
    'docs/界面工作流.md',
  ]) {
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
const hasLint = packages.some(({ scripts }) => scripts.lint && !scripts.lint.startsWith('echo '))
const STEPS = [
  { name: 'typecheck', args: ['-r', 'typecheck'] },
  ...(hasLint ? [{ name: 'lint', args: ['-r', 'lint'] }] : []),
  { name: 'test', args: ['-r', 'test'] },
]

function run(args) {
  return new Promise((resolve) => {
    const child = spawn('pnpm', args, {
      // Windows 上 pnpm 是 .cmd，不套 shell 会 ENOENT
      shell: process.platform === 'win32',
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
if (!hasLint) console.log('未配置 lint，不计入验证结果')

for (const { name, args } of STEPS) {
  console.log('\n───── pnpm ' + args.join(' ') + ' ─────')
  const { code, output } = await run(args)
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
  if (strict && skipped) problems.push('--strict 要求没有跳过的测试，请确认已配置独立测试库')
}

if (problems.length) {
  console.error(problems.join('\n'))
  process.exitCode = 1
}
