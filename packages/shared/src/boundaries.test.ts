import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * `packages/shared` 的**硬边界**。
 *
 * 这个包会被 web 与 RN **打进客户端 bundle**（见 `docs/代码地图.md` §二）。
 * 这两条边界原来只写在 `tsconfig.json` 的注释和 `index.ts` 的注释里 ——
 * **注释不会失败，测试会**。2026-09-18 学到的一条：凡是注释里写下「会怎样」的行为，
 * 都该有一条会失败的测试，否则注释与代码会各自漂移，而且没人对账。
 */

const srcDir = __dirname

/** Node 专有 API —— 进了客户端 bundle 就是运行时炸，而且常常只在真机上炸 */
const NODE_BUILTINS = new Set([
  'fs',
  'path',
  'crypto',
  'os',
  'child_process',
  'net',
  'http',
  'https',
  'stream',
  'zlib',
  'worker_threads',
])

/** 取出一个文件里所有 `from '...'` 与 `import('...')` 的模块名 */
function specifiersOf(text: string): string[] {
  return [...text.matchAll(/(?:from\s+|import\s*\(\s*)'([^']+)'/g)].map((match) => match[1] ?? '')
}

/** 源码文件（测试文件不算 —— 它们跑在 Node 里，本来就能用 Node API） */
function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) sourceFiles(path, out)
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) out.push(path)
  }
  return out
}

describe('packages/shared 的硬边界', () => {
  it('源码不许 import Node 专有 API', () => {
    const offenders: string[] = []
    for (const file of sourceFiles(srcDir)) {
      for (const specifier of specifiersOf(readFileSync(file, 'utf8'))) {
        if (specifier.startsWith('node:') || NODE_BUILTINS.has(specifier)) {
          offenders.push(`${relative(srcDir, file)} → ${specifier}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it('对客户端安全的入口不许 re-export 联网 / 凭据模块', () => {
    // 服务端要抓取时走子路径（`@tm/shared/fudan/fetch`），那是有意的：
    // 一旦被 index 带出来，客户端 bundle 里就会多出「带凭据走网络」的那条链路。
    const entrypoints = ['index.ts', 'fudan/index.ts', 'elearning/index.ts', 'data/index.ts']
    const offenders: string[] = []
    for (const entry of entrypoints) {
      for (const specifier of specifiersOf(readFileSync(join(srcDir, entry), 'utf8'))) {
        if (/(^|\/)(fetch|auth)\.js$/.test(specifier)) offenders.push(`${entry} → ${specifier}`)
      }
    }
    expect(offenders).toEqual([])
  })
})
