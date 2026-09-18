import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * web 端的分层边界（`docs/代码地图.md` §二）。
 *
 * `components/` 与 `pages/` 只许从 `data/query/types.js` 拿数据层的东西 ——
 * 那是查询层**对外形状**的唯一出口。直接 import 数据层内部（工厂、缓存、HTTP 客户端、
 * 假数据源）会让界面依赖实现细节：改一次内部结构就要动一堆页面。
 *
 * 界面要新东西时，正确做法是**往 `query/types.ts` 里加**，而不是从内部挖。
 * `app/runtime.tsx` 是组装点（composition root），它当然可以 import 全部 —— 那是有意的。
 */

const srcDir = __dirname

/** 界面唯一允许的数据层入口 */
const ALLOWED = '../data/query/types.js'

function filesIn(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) filesIn(path, out)
    else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.test.tsx')) out.push(path)
  }
  return out
}

describe('web 端的分层边界', () => {
  it('components/ 与 pages/ 只从 data/query/types.js 取数据层的东西', () => {
    const offenders: string[] = []
    for (const file of [
      ...filesIn(join(srcDir, 'components')),
      ...filesIn(join(srcDir, 'pages')),
    ]) {
      const text = readFileSync(file, 'utf8')
      for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*)'([^']+)'/g)) {
        const specifier = match[1] ?? ''
        if (!specifier.includes('/data/')) continue
        if (specifier !== ALLOWED) offenders.push(`${relative(srcDir, file)} → ${specifier}`)
      }
    }
    expect(offenders).toEqual([])
  })
})
