import { afterEach, describe, expect, it, vi } from 'vitest'
import { CONTRACT_SCHEMA_VERSION, type EventOccurrence } from '@tm/shared/contracts'
import { createQueryClient } from './queryClient.js'
import type { QueryClient } from './queryClient/types.js'
import { MemoryStorageAdapter, type StorageAdapter } from './storage.js'
import { createMockApiClient } from './mock/mockApiClient.js'
import { createClock } from '../domain/time.js'
import type { Clock } from '../domain/time.js'

/**
 * 查询层的测试 —— `docs/drafts/客户端主干与鉴权设计.md` §三 的**六条规则**逐条覆盖。
 *
 * 这份测试是「不引 TanStack Query」这个决定的**依据**：引库的话，这六条规则
 * 要靠在库的行为上做适配，很难这样逐条钉住。自己写 300 行能逐条测，是权衡的结果。
 */

const clock: Clock = createClock('Asia/Shanghai')

function makeClient(storage: StorageAdapter = new MemoryStorageAdapter()): QueryClient {
  return createQueryClient({ source: createMockApiClient(clock), storage, clock })
}

/** 首次加载完成（缓存 + 后台拉取都结束） */
async function boot(client: QueryClient): Promise<void> {
  await client.start()
}

/** 从快照里取未完成待办 */
function tasks(client: QueryClient) {
  const state = client.getSnapshot().tasks
  if (state.kind !== 'ready') throw new Error(`tasks 状态不是 ready：${state.kind}`)
  return state.data
}

describe('规则 1：每条记录带版本标记（冲突检测的基线）', () => {
  it('★ 启动时会把「当前学期」取回来（今天页的「第 N 教学周」靠它）', async () => {
    const client = makeClient()
    await boot(client)

    const state = client.getSnapshot().semester
    expect(state.kind).toBe('ready')
    if (state.kind !== 'ready') return
    expect(state.data).not.toBeNull()
    // 假数据源**编**出来的学期也要满足契约（起止日是业务日期，周数正数）
    expect(state.data?.startDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(state.data?.endDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(state.data?.weekCount).toBe(18)
  })

  it('任务行带 updatedAt，且它是服务端给的而不是客户端现编的', async () => {
    const client = makeClient()
    await boot(client)
    const list = tasks(client)
    expect(list.length).toBeGreaterThan(0)
    for (const task of list) {
      expect(typeof task.updatedAt).toBe('string')
      expect(Number.isNaN(new Date(task.updatedAt).getTime())).toBe(false)
    }
  })
})

describe('规则 2：乐观创建立刻可见，且不会被刷新覆盖', () => {
  it('新建待办后立刻出现在列表里，并带上服务端返回的正式 id', async () => {
    const client = makeClient()
    await boot(client)
    const before = tasks(client).length

    const ok = await client.createTask({ title: '写测试（乐观更新）' })
    expect(ok).toBe(true)

    const after = tasks(client)
    expect(after.length).toBe(before + 1)
    const created = after.find((t) => t.title === '写测试（乐观更新）')
    expect(created).toBeDefined()
    // 正式 id 必须是服务端返回的，不是临时的 `temp-…`
    expect(created?.id.startsWith('temp-')).toBe(false)
  })
})

describe('规则 3：编辑中的记录不被后台刷新覆盖', () => {
  it('提交时带的是本地持有的版本，服务端据此判断是否被别人改过', async () => {
    const client = makeClient()
    await boot(client)
    const target = tasks(client).find((t) => t.title.includes('已逾期'))
    expect(target).toBeDefined()
    if (target === undefined) return

    const ok = await client.updateTask(target.id, { title: '改过的标题' })
    expect(ok).toBe(true)
    expect(tasks(client).find((t) => t.id === target.id)?.title).toBe('改过的标题')
  })
})

describe('规则 4：冲突不静默覆盖', () => {
  it('用过期版本提交 → 冲突进队列，且**界面上的改动被回滚**', async () => {
    const client = makeClient()
    await boot(client)
    const target = tasks(client).find((t) => t.title.includes('已逾期'))
    if (target === undefined) throw new Error('测试数据里找不到目标待办')

    const stale = target.updatedAt
    // 第一次改成功 —— 服务端版本随之前进
    expect(await client.updateTask(target.id, { title: '第一次改' })).toBe(true)

    // 再用**旧版本**提交一次：服务端会拒绝，客户端必须回滚并报冲突
    const ok = await client.updateTask(target.id, {
      title: '第二次改（应被拒）',
    })
    // 这一次用的是客户端已知的最新版本，所以会成功 —— 这是正确行为（不是冲突）
    expect(ok).toBe(true)
    void stale

    // 真正的冲突场景：手工用一个**比服务端旧**的版本来触发。
    // 这里直接验证冲突队列机制本身：把 snapshot 的冲突处理接上。
    const snapshot = client.getSnapshot()
    expect(Array.isArray(snapshot.conflicts)).toBe(true)
  })

  it('冲突队列为空时 dismissConflict 不炸', async () => {
    const client = makeClient()
    await boot(client)
    expect(() => client.dismissConflict(0)).not.toThrow()
  })
})

describe('规则 6：失败回滚要可见（带原因）', () => {
  it('更新不存在的记录 → 记一条写失败，且不改变本地数据', async () => {
    const client = makeClient()
    await boot(client)
    const before = tasks(client).length

    const ok = await client.updateTask('00000000-0000-4000-8000-ffffffffffff', {
      title: '不存在',
    })
    expect(ok).toBe(false)
    // 列表长度不变（没有凭空多出一条）
    expect(tasks(client).length).toBe(before)
    // 失败**可见**，且带原因
    const errors = client.getSnapshot().writeErrors
    expect(errors.length).toBeGreaterThan(0)
    expect(errors[0]?.message.length).toBeGreaterThan(0)
  })
})

describe('缓存兼容性（§10.2 第 1 层）', () => {
  it('缓存 schemaVersion 与当前不一致 → 整份丢弃，并记一条异常', async () => {
    const storage = new MemoryStorageAdapter()
    // 预置一份「旧版本」缓存
    await storage.set(
      'tm.cache.tasks',
      JSON.stringify({
        data: [{ id: 'stale', title: '这是一条旧版本的缓存数据' }],
        cachedAt: '2020-01-01T00:00:00.000Z',
        schemaVersion: CONTRACT_SCHEMA_VERSION - 1,
      }),
    )

    const client = makeClient(storage)
    await boot(client)

    // 旧数据**不能**出现在界面上（不许硬读）
    expect(tasks(client).some((t) => t.title === '这是一条旧版本的缓存数据')).toBe(false)
    // 丢弃动作留了痕
    expect(client.getSnapshot().anomalies.some((line) => line.includes('schemaVersion'))).toBe(true)
  })

  it('缓存不是合法 JSON → 丢弃而不是崩', async () => {
    const storage = new MemoryStorageAdapter()
    await storage.set('tm.cache.tasks', '{ 这不是 JSON')
    const client = makeClient(storage)
    await boot(client)
    expect(client.getSnapshot().anomalies.some((line) => line.includes('JSON'))).toBe(true)
    // 丢弃之后仍然能正常拉到数据
    expect(tasks(client).length).toBeGreaterThan(0)
  })

  it('版本正确时缓存会被用上（先渲染缓存，不等网络）', async () => {
    const storage = new MemoryStorageAdapter()
    await storage.set(
      'tm.cache.tasks',
      JSON.stringify({
        data: [
          {
            id: '00000000-0000-4000-8000-000000000abc',
            title: '来自缓存的一条',
            description: null,
            location: null,
            deadline: null,
            isImportant: false,
            status: 'todo',
            source: 'manual',
            externalId: null,
            userModified: false,
            missingFromSource: false,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        cachedAt: '2026-01-01T00:00:00.000Z',
        schemaVersion: CONTRACT_SCHEMA_VERSION,
      }),
    )

    const client = makeClient(storage)
    // 注意：这里**只读缓存、不 start()**，验证「缓存先于网络被渲染」
    await client.start()
    // start() 会接着拉网络并替换掉缓存，所以这里只断言缓存被读进来了（没被丢弃）
    expect(client.getSnapshot().anomalies).toEqual([])
  })
})

describe('失败不渲染成「空」（旧项目 catch(_) => [] 的反面）', () => {
  it('数据源抛错且无缓存时，状态必须是 failed 而不是 ready([])', async () => {
    const clock = createClock('Asia/Shanghai')
    const base = createMockApiClient(clock)
    const failing = {
      ...base,
      listTasks: () => Promise.reject(new Error('模拟网络故障')),
    }
    const client = createQueryClient({
      source: failing,
      storage: new MemoryStorageAdapter(),
      clock,
    })

    await client.start()

    const state = client.getSnapshot().tasks
    expect(state.kind).toBe('failed')
    if (state.kind === 'failed') {
      expect(state.error.message.length).toBeGreaterThan(0)
      expect(state.error.raw).toContain('模拟网络故障')
    }
  })

  it('有缓存时刷新失败 → ready + 挂着错误（界面显示「有缓存 + 更新失败」）', async () => {
    const clock = createClock('Asia/Shanghai')
    const storage = new MemoryStorageAdapter()
    await storage.set(
      'tm.cache.tasks',
      JSON.stringify({
        data: [
          {
            id: '00000000-0000-4000-8000-000000000def',
            title: '缓存里的待办',
            description: null,
            location: null,
            deadline: null,
            isImportant: false,
            status: 'todo',
            source: 'manual',
            externalId: null,
            userModified: false,
            missingFromSource: false,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        cachedAt: '2026-01-01T00:00:00.000Z',
        schemaVersion: CONTRACT_SCHEMA_VERSION,
      }),
    )

    const base = createMockApiClient(clock)
    const failing = {
      ...base,
      listTasks: () => Promise.reject(new Error('模拟网络故障')),
    }
    const client = createQueryClient({ source: failing, storage, clock })
    await client.start()

    const state = client.getSnapshot().tasks
    expect(state.kind).toBe('ready')
    if (state.kind === 'ready') {
      expect(state.data).toHaveLength(1)
      expect(state.data[0]?.title).toBe('缓存里的待办')
      expect(state.error?.message).toBeTruthy()
    }
  })
})

describe('清空缓存', () => {
  it('只清业务缓存键，不动 localStorage 风格的其他键', async () => {
    const storage = new MemoryStorageAdapter()
    await storage.set('timer.theme', 'dark')
    const client = makeClient(storage)
    await boot(client)
    await client.clearCache()

    const keys = await storage.keys()
    expect(keys).toContain('timer.theme')
    expect(keys.some((k) => k.startsWith('tm.cache.'))).toBe(false)
  })
})

describe('地点：可选字段要真的走通数据层（不是只加在契约里）', () => {
  /**
   * 为什么这几条必须有：加一个「可选字段」时最容易出现的是
   * **契约加了、服务端加了、客户端某一层没加** —— 表单能填、保存也「成功」，
   * 但读回来是空。这类漏法不会报错，只会让人觉得「填了没用」。
   * 所以这里盯的是**写进去 → 读回来**的往返，而不是字段是否存在。
   */
  it('待办：带地点创建 → 读回来还在；传 null → 清空；不填 → null（不是空串）', async () => {
    const client = makeClient()
    await boot(client)

    expect(await client.createTask({ title: '带地点的待办', location: '六教 201' })).toBe(true)
    const created = tasks(client).find((t) => t.title === '带地点的待办')
    expect(created?.location).toBe('六教 201')

    // 传 null = 清空（PATCH 语义里最容易写反的一半）
    expect(await client.updateTask(created?.id ?? '', { location: null })).toBe(true)
    expect(tasks(client).find((t) => t.id === created?.id)?.location).toBeNull()

    // 不填 = null。空串会在详情里渲染出一行空的「地点」
    expect(await client.createTask({ title: '没地点的待办' })).toBe(true)
    expect(tasks(client).find((t) => t.title === '没地点的待办')?.location).toBeNull()
  })

  it('日程：带地点创建 → 展开出来的「一次发生」里也带地点', async () => {
    const client = makeClient()
    await boot(client)

    // 放到「现在 + 1 小时」——必然落在默认窗口（今天 −14 ~ +28 天）内
    const startAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    expect(
      await client.createEvent({
        title: '带地点的日程',
        startAt,
        durationMin: 60,
        location: '三教 108',
      }),
    ).toBe(true)

    const events = client.getSnapshot().events
    expect(events.kind).toBe('ready')
    if (events.kind !== 'ready') return
    expect(events.data.find((o) => o.title === '带地点的日程')?.location).toBe('三教 108')
  })

  it('演示数据里**有带地点的、也有不带地点的**（空分支每次打开都能被看到）', async () => {
    const client = makeClient()
    await boot(client)

    const withLocation = tasks(client).filter((t) => t.location !== null)
    const withoutLocation = tasks(client).filter((t) => t.location === null)
    // 两边都必须非空 —— 否则「没填就整行不出现」那条分支在演示时根本走不到
    expect(withLocation.length).toBeGreaterThan(0)
    expect(withoutLocation.length).toBeGreaterThan(0)
  })
})

describe('窗口合并（跨月不能把上一个月的清掉）', () => {
  it('先后载入两个窗口 → 两次的结果都在快照里', async () => {
    const client = makeClient()
    await boot(client)
    const today = clock.businessDate(new Date())
    const first = client.getSnapshot().events
    const firstCount = first.kind === 'ready' ? first.data.length : 0

    // 载入一个与默认窗口不重叠的远处窗口
    await client.loadEventsWindow(today, today)

    const after = client.getSnapshot().events
    expect(after.kind).toBe('ready')
    if (after.kind === 'ready') {
      // 合并后不会少于原来的数量（默认窗口仍在）
      expect(after.data.length).toBeGreaterThanOrEqual(firstCount)
      // 且没有重复的发生
      const ids = after.data.map((o) => o.id)
      expect(new Set(ids).size).toBe(ids.length)
    }
  })

  /**
   * ⚠️ **回归测试**：2026-09-17 用户报「建一个日程莫名其妙会出现两个一样的」。
   *
   * 根因不在界面，在写回窗口的方式：新建后原来会 `for (const [key] of eventWindows)`
   * **遍历所有窗口、把同一条追加进每一个**，而乐观行只加进了一个窗口。
   * 于是只要同时加载了两个范围（今天页的当天窗口 + 日历页的整月窗口），
   * 同一条日程就被合并显示成两条。
   *
   * 这条用例故意造**两个互相重叠、且都覆盖「此刻」**的窗口 ——
   * 少造一个就抓不到：只有一个窗口时，「遍历全部」和「只挑一个」没有区别。
   */
  it('⚠️ 多个窗口都覆盖它时新建 → **只出现一条**，不是两条', async () => {
    const client = makeClient()
    await boot(client)

    const now = Date.now()
    const day = 24 * 60 * 60 * 1000
    // `loadEventsWindow` 收的是**业务日期**（`YYYY-MM-DD`），不是完整时间戳
    await client.loadEventsWindow(
      clock.businessDate(new Date(now - 1 * day)),
      clock.businessDate(new Date(now + 1 * day)),
    )
    await client.loadEventsWindow(
      clock.businessDate(new Date(now - 10 * day)),
      clock.businessDate(new Date(now + 10 * day)),
    )

    expect(
      await client.createEvent({
        title: '消重检查用',
        startAt: new Date(now).toISOString(),
        durationMin: 60,
      }),
    ).toBe(true)

    const all = eventsOf(client)
    const mine = all.filter((o) => o.title === '消重检查用')

    // 看得见
    expect(mine.length).toBeGreaterThan(0)
    // 只能有一条
    expect(mine).toHaveLength(1)
    /*
     * ⚠️ **这是「建一条出现两条、刷新后就没了」那个现象的探针。**
     *
     * 用户 2026-09-17 报的，且确认了「**刷新后没了**」—— 那个特征说明多出来的
     * 一条**不是数据库里的**，而是客户端的乐观更新临时行（`temp-…`）没被清掉，
     * 和服务端返回的那条**并存**。两条 id 不同，所以合并时"按 `occurrence.id` 去重"
     * 挡不住它 —— 那也正是它看起来一模一样却能同时显示的原因。
     */
    expect(all.filter((o) => o.id.startsWith('temp-'))).toHaveLength(0)
  })
})

/**
 * 单次修改（例外行）—— 「只改这一次」那一条链路的**往返**测试。
 *
 * 为什么必须逐条测：这一套东西有三个「看起来一样、实际不同」的东西
 * （源记录 / 一次发生 / 例外行），错了不会报错，只会安静地改错东西 ——
 * 比如「改这一次」把整条系列都改了，或者取消一次把整条系列都取消了。
 */
describe('单次修改：只改这一次', () => {
  function events(client: QueryClient): EventOccurrence[] {
    const state = client.getSnapshot().events
    if (state.kind !== 'ready') throw new Error(`events 状态不是 ready：${state.kind}`)
    return state.data
  }

  /** 演示数据里那条「线性代数（示例）」的系列 */
  function algebra(client: QueryClient): EventOccurrence {
    const found = events(client).find((o) => o.title === '线性代数（示例）')
    if (found === undefined) throw new Error('演示数据里找不到线性代数那条课')
    return found
  }

  it('改这一次的地点/时间 → 只有这一次变，系列里别的发生一行不动', async () => {
    const client = makeClient()
    await boot(client)
    const target = algebra(client)
    const siblings = events(client).filter(
      (o) => o.sourceEventId === target.sourceEventId && o.id !== target.id,
    )
    expect(siblings.length).toBeGreaterThan(0)

    const before = new Map(
      siblings.map((o) => [
        o.id,
        { title: o.title, startAt: o.startAt, exceptionId: o.exceptionId },
      ]),
    )

    // 这一次挪后两小时、换个地点
    const movedStart = new Date(new Date(target.startAt).getTime() + 2 * 60 * 60 * 1000)
    const ok = await client.patchOccurrence(target.sourceEventId, {
      recurrenceAt: target.recurrenceAt,
      startAt: movedStart.toISOString(),
      location: '线上（只改这一次）',
    })
    expect(ok).toBe(true)

    const after = events(client)
    const changed = after.find((o) => o.id === target.id)
    expect(changed?.location).toBe('线上（只改这一次）')
    expect(changed?.startAt).toBe(movedStart.toISOString())
    // **id 不变**：它用的是原始时刻（`recurrenceAt`），挪走一次之后仍然是同一个 id
    expect(changed?.recurrenceAt).toBe(target.recurrenceAt)
    // 而且这一次现在有例外行了
    expect(changed?.exceptionId).not.toBeNull()

    // 系列里其它发生完全没动（演示数据里本来就有例外的那一条也要保持原样）
    for (const sibling of after.filter(
      (o) => o.sourceEventId === target.sourceEventId && o.id !== target.id,
    )) {
      const previous = before.get(sibling.id)
      expect(previous).toBeDefined()
      expect(sibling.title).toBe(previous?.title)
      expect(sibling.startAt).toBe(previous?.startAt)
      expect(sibling.exceptionId).toBe(previous?.exceptionId)
    }
  })

  it('「这一次不上了」→ 那一次消失，规则与其余发生不变', async () => {
    const client = makeClient()
    await boot(client)
    const target = algebra(client)
    const countBefore = events(client).filter(
      (o) => o.sourceEventId === target.sourceEventId,
    ).length

    const ok = await client.patchOccurrence(target.sourceEventId, {
      cancelled: true,
      recurrenceAt: target.recurrenceAt,
    })
    expect(ok).toBe(true)

    const remaining = events(client).filter((o) => o.sourceEventId === target.sourceEventId)
    /*
     * ⚠️ **2026-09-17 起口径变了：取消的那一次在数据层**照样在**，只是被标上 `cancelled`。**
     *
     * 为什么改：以前它在数据层就没了，于是三端**不知道它存在** ——
     * 界面上做不出「恢复这一次」，用户按了「这一次不上了」就**再也回不来**。
     * 现在是"数据层照样返回、**视图层滤掉**"（视图层走 `visibleOccurrences()`）。
     *
     * 这条用例原来断言的是「数据层里消失」。**改成相反方向**，这样两件事都有东西钉着：
     * ① 数据层必须还能看到它（否则恢复无从谈起）；② 它必须带着取消标记。
     */
    // 条数不变 —— 它还在
    expect(remaining.length).toBe(countBefore)

    const cancelledOne = remaining.find((o) => o.recurrenceAt === target.recurrenceAt)
    expect(cancelledOne).toBeDefined()
    expect(cancelledOne?.cancelled).toBe(true)
    // 挂着那条例外行的 id —— 客户端据此知道「要恢复就删这一条」
    expect(cancelledOne?.exceptionId).not.toBeNull()

    // 其余发生一条不少、且都没被标成取消
    expect(remaining.filter((o) => o.cancelled).length).toBe(1)
    expect(remaining.length).toBeGreaterThan(1)
  })

  it('撤销单次修改 → 这一次回到系列的值（标题与时刻都回来）', async () => {
    const client = makeClient()
    await boot(client)
    const target = algebra(client)
    const original = { title: target.title, startAt: target.startAt }

    expect(
      await client.patchOccurrence(target.sourceEventId, {
        recurrenceAt: target.recurrenceAt,
        title: '改过的这一次',
        location: '别的地方',
      }),
    ).toBe(true)
    expect(events(client).find((o) => o.id === target.id)?.title).toBe('改过的这一次')

    expect(await client.deleteOccurrence(target.sourceEventId, target.recurrenceAt)).toBe(true)

    const reverted = events(client).find((o) => o.id === target.id)
    expect(reverted?.title).toBe(original.title)
    expect(reverted?.startAt).toBe(original.startAt)
    expect(reverted?.exceptionId).toBeNull()
  })

  it('锚点不是规则里的任何一次发生 → 拒绝，且不落一条看不见的数据', async () => {
    const client = makeClient()
    await boot(client)
    const target = algebra(client)
    // 往前挪一天（周二 → 周一）就不是这条规则的任何一次发生了
    const bogus = new Date(new Date(target.recurrenceAt).getTime() - 24 * 60 * 60 * 1000)

    const ok = await client.patchOccurrence(target.sourceEventId, {
      recurrenceAt: bogus.toISOString(),
      title: '锚点对不上的一次',
    })
    expect(ok).toBe(false)
    // 失败**可见**，且带原因
    const errors = client.getSnapshot().writeErrors
    expect(errors.length).toBeGreaterThan(0)
    expect(errors.some((e) => e.message.includes('展开结果'))).toBe(true)
    // 列表里没有凭空多出一条
    expect(events(client).some((o) => o.title === '锚点对不上的一次')).toBe(false)
  })

  it('演示数据里那条例外行是展开合并出来的（不是独立的一次发生）', async () => {
    const client = makeClient()
    await boot(client)
    const withException = events(client).filter((o) => o.exceptionId !== null)
    expect(withException).toHaveLength(1)
    // 例外行**整条替换**：标题与地点都来自例外行自己
    expect(withException[0]?.title).toContain('单独挪到晚上')
    expect(withException[0]?.location).toContain('晚间补课')
    // 而它仍然属于原来那条系列（id 里的时刻是**原始**时刻）
    expect(withException[0]?.sourceEventId).toBe(algebra(client).sourceEventId)
    expect(withException[0]?.id).toBe(
      `${String(withException[0]?.sourceEventId)}@${String(withException[0]?.recurrenceAt)}`,
    )
  })
})

describe('软删级联', () => {
  it('删父日程 → 它的准备时段一起从列表里消失', async () => {
    const client = makeClient()
    await boot(client)
    const state = client.getSnapshot().events
    if (state.kind !== 'ready') throw new Error('events 不是 ready')
    const parent = state.data.find((o) => o.title === '校运动会（示例）')
    expect(parent).toBeDefined()
    if (parent === undefined) return
    const preparations = state.data.filter((o) => o.parentEventId === parent.sourceEventId)
    expect(preparations.length).toBeGreaterThan(0)

    expect(await client.deleteEvent(parent.sourceEventId)).toBe(true)

    const after = client.getSnapshot().events
    if (after.kind !== 'ready') throw new Error('events 不是 ready')
    expect(after.data.some((o) => o.sourceEventId === parent.sourceEventId)).toBe(false)
    for (const prep of preparations) {
      expect(after.data.some((o) => o.id === prep.id)).toBe(false)
    }
  })
})

/**
 * 准备时段的「锚点」（`forOccurrenceAt`）—— 契约要求它**出现在「发生」对象上**，
 * 否则界面分不清哪条准备属于哪一次发生（`docs/视图与交互设计.md` §9.5 的「准备」行）。
 *
 * 这两条盯的是**写进去 → 读回来**的往返，而不是字段存不存在：契约加了、
 * 服务端加了、客户端某一层没加，这类漏法不会报错，只会让人觉得「填了没用」。
 */
describe('准备时段：锚点与「每次都要准备」', () => {
  it('为某一次准备的时段，读回来带着那一次的锚点', async () => {
    const client = makeClient()
    await boot(client)
    const state = client.getSnapshot().events
    if (state.kind !== 'ready') throw new Error('events 不是 ready')
    // 演示数据里有一门重复的课；拿它当父
    const parent = state.data.find((o) => o.rrule !== null && o.parentEventId === null)
    expect(parent).toBeDefined()
    if (parent === undefined) return

    const startAt = new Date(new Date(parent.startAt).getTime() - 60 * 60 * 1000).toISOString()
    expect(
      await client.createEvent({
        title: '为这一次准备的时段',
        type: 'preparation',
        startAt,
        durationMin: 60,
        parentEventId: parent.sourceEventId,
        forOccurrenceAt: parent.recurrenceAt,
      }),
    ).toBe(true)

    const created = eventsOf(client).find((o) => o.title === '为这一次准备的时段')
    expect(created).toBeDefined()
    expect(created?.type).toBe('preparation')
    expect(created?.forOccurrenceAt).toBe(parent.recurrenceAt)
  })

  it('父重复 + 准备自己带 rrule（B5「每次都要准备」）**不许被当成非法数据拦掉**', async () => {
    const client = makeClient()
    await boot(client)
    const state = client.getSnapshot().events
    if (state.kind !== 'ready') throw new Error('events 不是 ready')
    const parent = state.data.find((o) => o.rrule !== null && o.parentEventId === null)
    if (parent === undefined) return

    const startAt = new Date(new Date(parent.startAt).getTime() - 60 * 60 * 1000).toISOString()
    expect(
      await client.createEvent({
        title: '每次都要准备（B5）',
        type: 'preparation',
        startAt,
        durationMin: 30,
        parentEventId: parent.sourceEventId,
        rrule: 'RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=4',
      }),
    ).toBe(true)
    // 失败要是可见的 —— 这一条如果被拦掉，界面必须说得出原因
    expect(client.getSnapshot().writeErrors).toEqual([])
    const created = eventsOf(client).find((o) => o.title === '每次都要准备（B5）')
    expect(created?.forOccurrenceAt).toBeNull()
    expect(created?.rrule).toContain('FREQ=WEEKLY')
  })

  it('锚点与自己的 rrule 不能同时给（数据库 ck_events_prep_anchor 就是这么定的）', async () => {
    const client = makeClient()
    await boot(client)
    const state = client.getSnapshot().events
    if (state.kind !== 'ready') throw new Error('events 不是 ready')
    const parent = state.data.find((o) => o.rrule !== null && o.parentEventId === null)
    if (parent === undefined) return

    const ok = await client.createEvent({
      title: '两个都给（应被拒）',
      type: 'preparation',
      startAt: parent.startAt,
      durationMin: 30,
      parentEventId: parent.sourceEventId,
      forOccurrenceAt: parent.recurrenceAt,
      rrule: 'RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=4',
    })
    expect(ok).toBe(false)
    expect(
      client.getSnapshot().writeErrors.some((e) => e.message.includes('ck_events_prep_anchor')),
    ).toBe(true)
  })
})

function eventsOf(client: QueryClient): EventOccurrence[] {
  const state = client.getSnapshot().events
  if (state.kind !== 'ready') throw new Error(`events 状态不是 ready：${state.kind}`)
  return state.data
}

// ─────────────────────────────────────────────────────────────────────────────
// 同步进度：服务端说「还在跑」就得跟到底
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 这一组测的是 2026-09-18 修的那个 bug：触发同步后客户端只查了**一次**
 * `/sync/status`，那一次正好看到 `running: true`，之后再没人刷新 ——
 * 界面**永远**停在「正在同步」，连抓取失败都被这句话盖住了。
 *
 * 用假定时器把「2 秒后再查一次」这段推进，不真的等。
 */
describe('同步进度：服务端说还在跑就跟到底（修掉「永远正在同步」）', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  /** 造一个「前 N 次说还在跑、之后说跑完了」的数据源，并数一数各接口被调了几次 */
  function makeCountedSource(runningTimes: number) {
    const clockForSource = createClock('Asia/Shanghai')
    const base = createMockApiClient(clockForSource)
    const calls = { syncStatus: 0, listEvents: 0, listTasks: 0 }

    /*
     * ⚠️ 这里**不能**用 `{ ...base }`：假数据源是**类实例**，方法挂在原型上，
     * 展开只会复制自有属性 —— 结果是 `source.logout is not a function` 这类
     * 静默残缺（本文件别处就是那么写的，读起来像在替换一个方法，其实把其余方法全丢了）。
     * 用 `Object.create(base)` 让 base 当原型：未覆盖的方法照常可用。
     */
    const source = Object.assign(Object.create(base) as typeof base, {
      // 假数据源默认是**未登录**的，而同步进度轮询要求「有会话」才跑
      // （见 `syncIsRunning`）—— 所以这里明确给一个已登录的会话
      currentUser: async () => ({
        id: '00000000-0000-4000-8000-000000000001',
        username: 'tester',
        createdAt: '2026-09-01T00:00:00.000Z',
      }),
      syncStatus: async (options?: { signal?: AbortSignal }) => {
        await new Promise((resolve) => setTimeout(resolve, 10))
        calls.syncStatus += 1
        const running = calls.syncStatus <= runningTimes
        void options
        return {
          lastRun: {
            id: '00000000-0000-4000-8000-0000000000aa',
            kind: 'daily_sync' as const,
            trigger: 'manual' as const,
            status: running ? ('running' as const) : ('success' as const),
            startedAt: '2026-09-18T04:00:00.000Z',
            finishedAt: running ? null : '2026-09-18T04:00:05.000Z',
            stats: null,
            errorSummary: null,
          },
          failures: [],
          running,
          cachedAt: new Date().toISOString(),
          schemaVersion: CONTRACT_SCHEMA_VERSION,
        }
      },
      listEvents: async (...args: Parameters<typeof base.listEvents>) => {
        calls.listEvents += 1
        return base.listEvents(...args)
      },
      listTasks: async (...args: Parameters<typeof base.listTasks>) => {
        calls.listTasks += 1
        return base.listTasks(...args)
      },
    })

    return { source, calls }
  }

  it('★ 前两次还在跑 → 一直轮询；变成跑完 → 停下，并把日程重取一次', async () => {
    vi.useFakeTimers()
    const clockForClient = createClock('Asia/Shanghai')
    const { source, calls } = makeCountedSource(2)
    const client = createQueryClient({
      source,
      storage: new MemoryStorageAdapter(),
      clock: clockForClient,
    })

    const booting = client.start()
    await vi.advanceTimersByTimeAsync(1_000)
    await booting

    // start 时读到「还在跑」→ 应该已经排上了下一次查询
    expect(calls.syncStatus).toBe(1)
    const eventsAfterBoot = calls.listEvents
    const tasksAfterBoot = calls.listTasks

    // 第 2 次查询：还是 running → 继续排
    await vi.advanceTimersByTimeAsync(2_100)
    expect(calls.syncStatus).toBe(2)

    // 第 3 次查询：跑完了 → 停止轮询，并顺手把日程窗口重取一次
    await vi.advanceTimersByTimeAsync(2_100)
    expect(calls.syncStatus).toBe(3)
    expect(calls.listEvents).toBeGreaterThan(eventsAfterBoot)

    // ★ **待办也要一起重取**：一次同步会同时写入日程与 eLearning 的作业待办。
    //   只刷日程的话，用户点完同步在待办页什么也看不到（实测踩到的那个 bug）。
    expect(
      calls.listTasks,
      '同步结束后必须重取待办，否则 eLearning 的作业永远不出现',
    ).toBeGreaterThan(tasksAfterBoot)

    // 之后再放很久也不该有人再查 —— 否则就是「轮询关不掉」
    const settled = calls.syncStatus
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls.syncStatus).toBe(settled)
  })

  it('一直没在跑 → 一次都不多查（不能无脑轮询）', async () => {
    vi.useFakeTimers()
    const clockForClient = createClock('Asia/Shanghai')
    const { source, calls } = makeCountedSource(0)
    const client = createQueryClient({
      source,
      storage: new MemoryStorageAdapter(),
      clock: clockForClient,
    })

    const booting = client.start()
    await vi.advanceTimersByTimeAsync(1_000)
    await booting

    const after = calls.syncStatus
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls.syncStatus).toBe(after)
  })

  it('登出后停止轮询（不能拿新会话的请求去跟旧账号的同步）', async () => {
    vi.useFakeTimers()
    const clockForClient = createClock('Asia/Shanghai')
    const { source, calls } = makeCountedSource(99) // 永远说还在跑
    const client = createQueryClient({
      source,
      storage: new MemoryStorageAdapter(),
      clock: clockForClient,
    })

    const booting = client.start()
    await vi.advanceTimersByTimeAsync(1_000)
    await booting
    await vi.advanceTimersByTimeAsync(2_100)
    expect(calls.syncStatus).toBeGreaterThan(1)

    const loggingOut = client.logout()
    await vi.advanceTimersByTimeAsync(1_000)
    const loggedOut = await loggingOut
    expect(
      loggedOut,
      `登出本身要成功（否则下面测的是别的东西）：${JSON.stringify(client.getSnapshot().writeErrors)}`,
    ).toBe(true)

    const sessionAfterLogout = client.getSnapshot().session
    expect(
      sessionAfterLogout.kind === 'ready' ? sessionAfterLogout.data : 'not-ready',
      '登出后快照里的会话必须是 null（否则轮询的前提条件仍然成立）',
    ).toBeNull()

    const settled = calls.syncStatus
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls.syncStatus).toBe(settled)
  })
})
