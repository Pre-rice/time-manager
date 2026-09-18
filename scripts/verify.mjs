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
 * - **不跑**端到端冒烟（`pnpm --filter web smoke`）：那个要先起 server + web 两个服务，
 *   属于「跑起来之后」的验收，见 `docs/PROGRESS.md` 的「怎么跑起来」
 *
 * 退出码：任何一步非 0 就是 1（可以直接当 CI 用）。
 */
import { spawn } from 'node:child_process'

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

/** 从各包输出里读真实测试数（形如「apps/server test:  Tests  155 passed」） */
function testCounts(output) {
  const counts = new Map()
  for (const line of output.split('\n')) {
    const match = /^(\S+) test:\s+Tests\s+(\d+) passed/.exec(line)
    if (match?.[1] !== undefined && match[2] !== undefined) {
      counts.set(match[1], Number(match[2]))
    }
  }
  return counts
}

const results = []
for (const step of STEPS) {
  process.stdout.write(`\n───── pnpm ${step.args.join(' ')} ─────\n`)
  const startedAt = Date.now()
  const result = await run(step.args)
  results.push({ ...step, ...result, seconds: (Date.now() - startedAt) / 1000 })
}

const tests = testCounts(results.find((r) => r.name === 'test')?.output ?? '')
const total = [...tests.values()].reduce((sum, n) => sum + n, 0)
const stamp = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' })

console.log('\n══════ pnpm verify ══════')
for (const result of results) {
  const mark = result.code === 0 ? '✅' : '❌'
  console.log(`${mark} ${result.name.padEnd(10)} exit ${result.code}   ${result.seconds.toFixed(1)}s`)
}

if (tests.size > 0) {
  console.log('\n测试数（从各包输出里读出来的，不用手抄）：')
  for (const [pkg, count] of tests) console.log(`  ${pkg.padEnd(18)} ${count}`)
  console.log(`  ${'─'.repeat(19)}`)
  console.log(`  ${'合计'.padEnd(16)} ${total}`)
}

console.log(`\n时间：${stamp}（Asia/Shanghai）`)

const failed = results.filter((result) => result.code !== 0)
if (failed.length > 0) {
  console.log(`\n❌ 以下步骤失败：${failed.map((r) => r.name).join('、')}`)
  process.exit(1)
}
console.log('\n✅ 全绿')
