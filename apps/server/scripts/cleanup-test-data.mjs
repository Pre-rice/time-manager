/**
 * 清理**脚本自己造出来的**测试/种子账号 —— 一次性的，用完即删。
 *
 * ## 为什么有它
 *
 * 2026-09-17 我（AI）自作主张往开发库里种了一批假日程（想让界面「看起来有东西」）。
 * **那是错的** —— 用户要的是**真数据全通**，不是看着热闹。种子脚本已经删掉，
 * 但它写进库里的行还在；这个脚本负责擦干净。
 *
 * 顺带清掉历次探测/测试留下的账号（`probe*` / `pwprobe*` / `smoke*` /
 * `e2euser*` / `cred-tester` / `seed*`）—— 都是脚本自己造的，不是用户的数据。
 * ⚠️ **`demo` 也在清理范围内**（那正是种子账号）。
 *
 * ⚠️ **只匹配下面这些前缀**，用户自己的账号一个都不碰。
 * 用**硬删除**：测试垃圾没有留档价值，软删只会让库里堆更多看不见的行。
 *
 * 用法（与 `db:verify` 同一套）：
 * ```bash
 * node --env-file=../../.env apps/server/scripts/cleanup-test-data.mjs          # 预演
 * node --env-file=../../.env apps/server/scripts/cleanup-test-data.mjs --apply  # 真删
 * ```
 */
import { neon } from '@neondatabase/serverless'

const APPLY = process.argv.includes('--apply')
const PREFIXES = [
  'demo',
  'seed',
  'probe',
  'pwprobe',
  'smoke',
  'e2euser',
  'cred-tester',
  'devcheck',
  'tmp',
]

const sql = neon(process.env.DATABASE_URL)

const like = PREFIXES.map((p) => `username LIKE '${p}%'`).join(' OR ')
const targets = await sql.query(`SELECT id, username FROM users WHERE ${like} ORDER BY username`)

if (targets.length === 0) {
  console.log('没有匹配的测试账号，什么都不用删。')
  process.exit(0)
}

console.log(`匹配到 ${targets.length} 个账号：`)
for (const t of targets) console.log(`  ${t.username}`)

if (!APPLY) {
  console.log('\n（这是预演。加 --apply 才会真删。）')
  process.exit(0)
}

const ids = targets.map((t) => `'${t.id}'`).join(', ')
const where = `user_id IN (${ids})`

// ⚠️ `ingest_failures` **没有 `user_id`**（它挂在 `job_run_id` 上），
// 所以要先经 `job_runs` 绕一下 —— 其余业务表都有 `user_id`，直接删。
await sql.query(
  `DELETE FROM ingest_failures WHERE job_run_id IN (SELECT id FROM job_runs WHERE ${where})`,
)

for (const table of ['job_runs', 'credentials', 'calendar_markers', 'goals', 'tasks', 'sessions']) {
  await sql.query(`DELETE FROM ${table} WHERE ${where}`)
}

for (let i = 0; i < 20; i++) {
  const removed = await sql.query(`DELETE FROM events WHERE ${where} RETURNING id`)
  if (removed.length === 0) break
}

await sql.query(`DELETE FROM users WHERE id IN (${ids})`)

const left = await sql.query(`SELECT count(*)::int AS n FROM users WHERE ${like}`)
console.log(`\n✅ 已删除 ${targets.length} 个账号及其全部数据。剩下匹配的：${left[0].n}`)
