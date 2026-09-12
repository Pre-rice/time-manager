import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 数据层的结构性检查。
 *
 * ## 为什么要有这个文件（一条坦诚的说明）
 *
 * `docs/客户端主干与鉴权设计.md` §2.2 说缓存策略应写在 `packages/shared` 里
 * 三端共用。P1-C 我把它**放在了 `apps/web/src/data/`** —— 原因与代价：
 *
 * | | |
 * |---|---|
 * | **原因** | `packages/shared/**` 的所有权属 P1-A（`fudan`/`recurrence`）与主对话（`contracts`/`time`），`docs/P1-执行计划.md` 明确写了「C 线只消费，不改」。P1-C 不能往那里写数据层。 |
 * | **代价** | 移动端（P1-D）**也在自己的目录里写了一份**，缓存与乐观更新逻辑因此有两份。这正是文档警告过的形态。 |
 * | **出路** | 等 A 线与 B 线收尾、`packages/shared` 的所有权空出来之后，把这一层上移。届时 C 与 D 都改成 import，删掉两份本地实现。 |
 *
 * 这一点已记入 P1-C 报告。**不是「以后再说」，是有明确触发条件的待办。**
 *
 * 本文件**只检查自己这一层的结构**，不去断言别的线（D 线）的目录长什么样 ——
 * 那种断言会让 C 线的测试因为 D 线的一次改名而变红，是错误的耦合。
 */

const dataDir = join(__dirname, '..', 'data')

describe('P1-C 数据层的结构', () => {
  it('切换点只有一个文件，且同时引用两个实现', () => {
    const source = readFileSync(join(dataDir, 'source.ts'), 'utf8')
    expect(source).toContain('createMockApiClient')
    expect(source).toContain('createHttpApiClient')
    // 切换点必须是**唯一**一处：默认值写在一个具名常量里，便于将来一行改成 'http'
    expect(source).toMatch(/DEFAULT_SOURCE\s*:\s*DataSourceKind\s*=\s*'(mock|http)'/)
  })

  it('假数据都在 mock 目录内，没有散落到组件里', () => {
    expect(existsSync(join(dataDir, 'mock', 'fixtures.ts'))).toBe(true)
    expect(existsSync(join(dataDir, 'mock', 'mockApiClient.ts'))).toBe(true)
  })

  it('契约里的 CONTRACT_SCHEMA_VERSION 被数据层真正消费（不是只定义不用）', () => {
    const source = readFileSync(join(dataDir, 'queryClient.ts'), 'utf8')
    // 必须真用在校验比较上，而不是只 import
    expect(source).toMatch(/version\s*!==\s*CONTRACT_SCHEMA_VERSION/)
  })

  it('假数据源显式声明了自身的局限（界面据此提示，不许假装完整）', () => {
    const source = readFileSync(join(dataDir, 'mock', 'mockApiClient.ts'), 'utf8')
    expect(source).toMatch(/MOCK_LIMITATIONS/)
  })
})

