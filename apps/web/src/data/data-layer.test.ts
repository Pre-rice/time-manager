import { describe, expect, it } from 'vitest'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 数据层的结构性检查。
 *
 * ## 为什么要有这个文件（一条坦诚的说明）
 *
 * `docs/drafts/客户端主干与鉴权设计.md` §2.2 说缓存策略应写在 `packages/shared` 里
 * 三端共用。P1-C 我把它**放在了 `apps/web/src/data/`** —— 原因与代价：
 *
 * | | |
 * |---|---|
 * | **原因** | `packages/shared/**` 的所有权属 P1-A（`fudan`/`recurrence`）与主对话（`contracts`/`time`），`docs/drafts/P1-执行计划.md` 明确写了「C 线只消费，不改」。P1-C 不能往那里写数据层。 |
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
    const source = readFileSync(join(dataDir, 'query', 'client.ts'), 'utf8')
    // 必须真用在校验比较上，而不是只 import
    expect(source).toMatch(/version\s*!==\s*CONTRACT_SCHEMA_VERSION/)
  })

  it('假数据源显式声明了自身的局限（界面据此提示，不许假装完整）', () => {
    const source = readFileSync(join(dataDir, 'mock', 'mockApiClient.ts'), 'utf8')
    expect(source).toMatch(/MOCK_LIMITATIONS/)
  })
})

/**
 * ## 为什么要有这组断言（一次真实的漏法）
 *
 * 页面在 `onSubmit` 里**逐字段列名**把表单值转给客户端。于是「加一个可选字段」变成
 * 一条**没有任何报错**的漏法：契约加了、服务端加了、表单也能填，
 * 但页面没转发 → **保存后字段凭空消失，还显示「保存成功」**。
 *
 * 这正是 `AGENTS.md` 禁止的「静默兜底」。加 `location` 时它真的发生了：
 * `TodayPage` / `CalendarPage` / `TasksPage` 一共 4 处漏了透传。
 *
 * 本仓库没有页面渲染测试环境（没有 RTL），所以退一步做**源码结构断言** ——
 * 与同文件另外几条做法一致。
 *
 * **它证明什么**：谁把这 4 处透传删掉，测试立刻变红。
 * **它不证明什么**：不证明运行时真的送到了 —— 那是 `queryClient.test.ts`
 * 里「写进去 → 读回来」那几条往返测试的活。两条一起才叫盖住。
 */
describe('页面不许静默丢弃表单字段', () => {
  const pagesDir = join(__dirname, '..', 'pages')

  /**
   * 取出源码里所有 `{...}` 的原文（按花括号配对）。
   *
   * 之所以扫**对象字面量**而不是只扫调用点：创建日程走的是
   * `client.createEvent(toCreateRequest(values))` —— 请求对象在**具名映射函数**里，
   * 只看调用点会漏掉它。第一版就是这么漏的，测试因此放过了漏得最狠的那一处。
   */
  function objectLiterals(source: string): string[] {
    const found: string[] = []
    for (let at = source.indexOf('{'); at !== -1; at = source.indexOf('{', at + 1)) {
      let depth = 0
      let i = at
      for (; i < source.length; i += 1) {
        if (source[i] === '{') depth += 1
        else if (source[i] === '}') {
          depth -= 1
          if (depth === 0) break
        }
      }
      found.push(source.slice(at, i + 1))
    }
    return found
  }

  it('所有逐字段转发的请求对象都带上了 location', () => {
    /** 扫整个 pages 目录，而不是写死文件名 —— 新加页面自动纳入 */
    const files = readdirSync(pagesDir).filter((name) => name.endsWith('.tsx'))
    expect(files.length).toBeGreaterThan(0)

    const offenders: string[] = []
    let checked = 0

    for (const file of files) {
      const source = readFileSync(join(pagesDir, file), 'utf8')
      for (const literal of objectLiterals(source)) {
        /**
         * 怎么认「逐字段转发整张表单」的请求对象：**从表单值读**（含 `values.`）
         * 且带**表单特有的字段** —— `isAllDay:`（日程表单）或 `description:`（待办表单）。
         *
         * 合理排除在外的三类：
         * - AI 提取那条读的是 `item.`（提取结果里目前根本没有地点，是 P3 的事）
         * - 待办页的「标为重点」只改一个布尔字段
         * - `{ ...prev, ...values }` 整体展开（它不可能漏字段）
         */
        const readsFormValues = literal.includes('values.')
        const isWholeForm = literal.includes('isAllDay:') || literal.includes('description:')
        if (!readsFormValues || !isWholeForm) continue

        checked += 1
        // 嵌套字面量会重复命中同一处漏法，所以按**文件**去重，报错信息才读得懂
        if (!literal.includes('location') && !offenders.includes(file)) offenders.push(file)
      }
    }

    /**
     * 这条**下界**的作用是防止本测试变成空断言 —— 嵌套的字面量会被重复计入，
     * 所以它不是精确计数，只保证「确实匹配到了东西」。
     * 本仓库被 `{}` 与 `{}` 互相赋值那种**永远通过的空断言**坑过一次，不重蹈。
     */
    expect(checked).toBeGreaterThanOrEqual(5)
    expect(offenders).toEqual([])
  })
})
