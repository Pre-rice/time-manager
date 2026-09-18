/**
 * `pnpm verify` —— **一条命令回答「现在好不好」**，并打印可以直接抄进文档的数字。
 *
 * ## 为什么要有它
 *
 * 2026-09-18 的整理里发现：`docs/PROGRESS.md` 手写着「651 个测试全绿」，
 * 而真实是 636 —— 因为**人抄数字必然会过期**。破法不是「记得改」，
 * 而是**让数字不用手抄**：跑这一条命令，把结果原样贴过去。
 *
 * ## 它跑什么、不跑什么
 *
 * - 跑：`typecheck` → `lint` → `test`（三样都跑完，**不因前一步失败而跳过后面** ——
 *   一次就知道全部问题，而不是修一个再跑一遍）
 * - 跑：**文档门禁**（行数上限 + 「状态只写一处」），见下方 `checkDocs()`
 * - **不跑**端到端冒烟（`pnpm --filter web smoke`）：那个要先起 server + web 两个服务，
 *   属于「跑起来之后」的验收，见 `docs/PROGRESS.md` 的「怎么跑起来」
 *
 * ## `--strict`：**有跳过就算失败**
 *
 * 服务端一大半用例带 `describe.skipIf(!hasDatabase)` —— 没有 `DATABASE_URL` 时它们
 * **不跑**，而「不跑」不能算通过（这正是 CI 上「大半没跑却显示绿」的成因）。
 * 所以 CI 用 `pnpm verify --strict`：跳过数 > 0 直接退出码 1。
 *
 * 退出码：任何一步非 0 就是 1（可以直接当 CI 用）。
 */
import { spawn } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'

/**
 * 文档门禁 —— 把「文档体系」的两条规矩从**纪律**变成**会失败的检查**。
 *
 * 起因（2026-09-18）：这一天里抓到两处真实的过期状态 —— `ARCHITECTURE.md` 写着
 * 「elearning 完全没做」（其实早已跑通）、`docs/PROGRESS.md` 写着「只差你点一次同步」
 * （其实你早点过了）。**同一个事实有两个家，必然有一个先过期。**
 *
 * ⚠️ 这里是**失败**而不是**警告**，是故意的：本项目刚吃过一次「打印一句『暂无 lint』
 * 而退出码 0」的亏 —— 警告没人读。
 *
 * 想绕过时不许偷偷改这里：要么改文档，要么**改阈值/词表 —— 那是设计决策，先问用户**。
 */
const DOC_LINE_LIMITS = new Map([
  ['AGENTS.md', 160],
  ['ARCHITECTURE.md', 210],
  ['docs/决策日志.md', 150],
  ['docs/PROGRESS.md', 180],
  ['docs/代码地图.md', 200],
  ['docs/界面工作流.md', 130],
])

/** 「做到哪了」只允许写在这两份里（一份是现状，一份是留档） */
const STATUS_EXEMPT_FILES = new Set(['docs/PROGRESS.md', 'docs/PROGRESS-archive.md'])

/** 一次性产物不参与维护，也就不必守这条 */
const STATUS_EXEMPT_DIRS = ['docs/drafts/']

const STATUS_WORDS = ['已实现', '已落地', '已跑通', '还没做', '未实现']

/** 行尾写 `状态豁免` 放过这一行；文件头 20 行内写 `文档门禁豁免` 放过整个文件（两者都要写理由） */
const LINE_EXEMPT = '状态豁免'
const FILE_EXEMPT = '文档门禁豁免'

function markdownFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const path = dir === '.' ? entry.name : `${dir}/${entry.name}`
    if (entry.isDirectory()) markdownFiles(path, out)
    else if (entry.name.endsWith('.md')) out.push(path)
  }
  return out
}

function checkDocs() {
  const problems = []
  // 行数按 DOC_LINE_LIMITS 的顺序读，便于原样打印（顺序 = 冷启动的阅读顺序）
  const sizes = [...DOC_LINE_LIMITS].map(([file, limit]) => ({
    file,
    limit,
    lines: readLines(file).length,
  }))
  for (const { file, limit, lines } of sizes) {
    if (lines > limit) {
      problems.push(
        `${file} 有 ${lines} 行，超过上限 ${limit} —— 要么砍，要么改上限（改上限是设计决策，得先问）`,
      )
    }
  }

  for (const file of markdownFiles('.')) {
    const lines = readLines(file)
    if (STATUS_EXEMPT_FILES.has(file)) continue
    if (STATUS_EXEMPT_DIRS.some((dir) => file.startsWith(dir))) continue
    if (lines.slice(0, 20).some((line) => line.includes(FILE_EXEMPT))) continue

    lines.forEach((line, index) => {
      if (line.includes(LINE_EXEMPT)) return
      const hit = STATUS_WORDS.find((word) => line.includes(word))
      if (hit === undefined) return
      problems.push(
        `${file}:${index + 1} 出现「${hit}」—— 状态只写 docs/PROGRESS.md，别处改成指路；` +
          `确需保留就在行尾写 <!-- 状态豁免：理由 -->`,
      )
    })
  }
  return { problems, sizes }
}

/** 行数按「最后一行有没有换行」都算同一件事处理（否则末尾那个换行会多算一行） */
function readLines(file) {
  return readFileSync(file, 'utf8')
    .replace(/\r?\n$/, '')
    .split(/\r?\n/)
}

const STEPS = [
  { name: 'typecheck', args: ['-r', 'typecheck'] },
  { name: 'lint', args: ['-r', 'lint'] },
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

/**
 * 从各包输出里读真实测试数（形如「apps/server test:  Tests  155 passed | 40 skipped」）。
 *
 * ⚠️ **跳过也要读出来**：服务端大部分用例带 `describe.skipIf(!hasDatabase)`，
 * 而 CI（`.github/workflows/clients.yml`）与 Vercel 都没有 DATABASE_URL ——
 * 那边跑出来的「全绿」其实是「大半没跑」。跳过数不显示的话，
 * 这条命令就会跟着一起骗人。
 */
function testCounts(output) {
  const counts = new Map()
  for (const line of output.split('\n')) {
    const match = /^(\S+) test:\s+Tests\s+(\d+) passed(?:\s*\|\s*(\d+) skipped)?/.exec(line)
    if (match?.[1] !== undefined && match[2] !== undefined) {
      counts.set(match[1], { passed: Number(match[2]), skipped: Number(match[3] ?? 0) })
    }
  }
  return counts
}

const STRICT = process.argv.includes('--strict')

const results = []
for (const step of STEPS) {
  process.stdout.write(`\n───── pnpm ${step.args.join(' ')} ─────\n`)
  const startedAt = Date.now()
  const result = await run(step.args)
  results.push({ ...step, ...result, seconds: (Date.now() - startedAt) / 1000 })
}

process.stdout.write('\n───── 文档门禁（行数上限 + 状态只写一处）─────\n')
const docsStartedAt = Date.now()
const { problems: docProblems, sizes: docSizes } = checkDocs()
for (const { file, limit, lines } of docSizes) {
  const mark = lines > limit ? '✗' : '·'
  console.log(`  ${mark} ${file.padEnd(24)} ${String(lines).padStart(4)} / ${limit}`)
}
const sum = (list, key) => list.reduce((total, item) => total + item[key], 0)
const readAlways = docSizes.slice(0, 3)
const withProgress = docSizes.slice(0, 4)
console.log(
  `    必读三份 ${sum(readAlways, 'lines')}（上限 ${sum(readAlways, 'limit')}）｜` +
    `加 PROGRESS ${sum(withProgress, 'lines')}（上限 ${sum(withProgress, 'limit')}）`,
)
for (const problem of docProblems) console.log(`  ✗ ${problem}`)
if (docProblems.length === 0) console.log('  ✓ 通过（行数在上限内；现行文档里没有状态词）')
results.push({
  name: 'docs',
  code: docProblems.length === 0 ? 0 : 1,
  output: '',
  seconds: (Date.now() - docsStartedAt) / 1000,
})

const tests = testCounts(results.find((r) => r.name === 'test')?.output ?? '')
const totalPassed = [...tests.values()].reduce((sum, t) => sum + t.passed, 0)
const totalSkipped = [...tests.values()].reduce((sum, t) => sum + t.skipped, 0)
const stamp = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' })

console.log('\n══════ pnpm verify ══════')
for (const result of results) {
  const mark = result.code === 0 ? '✅' : '❌'
  console.log(
    `${mark} ${result.name.padEnd(10)} exit ${result.code}   ${result.seconds.toFixed(1)}s`,
  )
}

if (tests.size > 0) {
  console.log('\n测试数（从各包输出里读出来的，不用手抄）：')
  for (const [pkg, t] of tests) {
    const skipped = t.skipped > 0 ? `   （跳过 ${t.skipped}）` : ''
    console.log(`  ${pkg.padEnd(18)} ${t.passed}${skipped}`)
  }
  console.log(`  ${'─'.repeat(19)}`)
  console.log(`  ${'合计'.padEnd(16)} ${totalPassed}`)
}

console.log(`\n时间：${stamp}（Asia/Shanghai）`)

const failed = results.filter((result) => result.code !== 0)
if (failed.length > 0) {
  console.log(`\n❌ 以下步骤失败：${failed.map((r) => r.name).join('、')}`)
  process.exit(1)
}

if (totalSkipped > 0) {
  // 有跳过就**不说「全绿」** —— 那正是 CI 上「大半没跑却显示通过」的成因
  console.log(
    `\n⚠️ 有 ${totalSkipped} 个用例被跳过（多半是缺 DATABASE_URL：集成测试要真实库）。` +
      `\n   这种情况下「通过」只代表跑过的那些通过了。`,
  )
  if (STRICT) {
    console.log(
      '\n❌ --strict：跳过数不为 0 即失败。' +
        '\n   想让它真跑起来：把测试库连接串放进环境变量 DATABASE_URL' +
        '（CI 上是仓库 secret `TEST_DATABASE_URL`，见 .github/workflows/clients.yml）。',
    )
    process.exit(1)
  }
  process.exit(0)
}

console.log('\n✅ 全绿')
