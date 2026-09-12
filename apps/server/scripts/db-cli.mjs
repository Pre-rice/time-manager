/**
 * 迁移命令的入口包装。
 *
 * 为什么需要这个文件，而不是直接在 package.json 里写 `drizzle-kit migrate`：
 *
 *   1. **要加载 `.env`** —— `drizzle.config.ts` 读 `process.env`，而 Node 不会
 *      自动加载 `.env`。Node 24 原生支持 `--env-file`，不必引入 dotenv。
 *   2. **要能透传参数** —— drizzle-kit 的 bin 是 CJS 脚本，不认 `--env-file`，
 *      所以必须由这个包装先加载环境、再调用它。
 *
 * 为什么不用 `import.meta.resolve` / `require.resolve`：
 *   drizzle-kit 的 `exports` 字段既不导出 `./bin.cjs` 也不导出 `./package.json`，
 *   包解析路径会被 ERR_PACKAGE_PATH_NOT_EXPORTED 拒绝（已实测）。
 *   所以改为**从本文件位置向上逐级查找** node_modules ——
 *   pnpm 会把 devDependency 链接到包自己的 node_modules 下。
 *
 * 用法：`node scripts/db-cli.mjs migrate` / `generate` / `check` / `studio`
 */
import { spawnSync } from 'node:child_process'
import { dirname, resolve, join } from 'node:path'
import { existsSync } from 'node:fs'

const here = dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const serverDir = resolve(here, '..')
const repoRoot = resolve(serverDir, '..', '..')

// ── 1. 加载 .env（Node 24 原生，不引入 dotenv）──────────────────────────────
const envFile = resolve(repoRoot, '.env')
if (!existsSync(envFile)) {
  console.error(`缺少 ${envFile}\n请先：Copy-Item .env.example .env，并填入连接串。`)
  process.exit(1)
}

// ── 2. 参数 ────────────────────────────────────────────────────────────────
const args = process.argv.slice(2)
if (args.length === 0) {
  console.error('用法：node scripts/db-cli.mjs <generate|migrate|check|studio|push>')
  process.exit(1)
}

// ── 3. 向上查找 drizzle-kit 的 bin ────────────────────────────────────────
function findDrizzleKitBin(startDir) {
  let dir = startDir
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, 'node_modules', 'drizzle-kit', 'bin.cjs')
    if (existsSync(candidate)) return candidate
    const parent = resolve(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  return null
}

const binPath = findDrizzleKitBin(serverDir)
if (binPath === null) {
  console.error(
    '找不到 drizzle-kit 的可执行入口。请确认已安装依赖：pnpm install',
  )
  process.exit(1)
}

// ── 4. 执行 ────────────────────────────────────────────────────────────────
const result = spawnSync(
  process.execPath,
  [`--env-file=${envFile}`, binPath, ...args],
  { stdio: 'inherit', cwd: serverDir },
)

process.exit(result.status ?? 1)
