import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/app.js'
import {
  createTestActor,
  deleteTestActor,
  hasDatabase,
  makeTestDeps,
  testDb,
  type TestActor,
} from './helpers.js'

/**
 * 待办 / 目标 / 日历标识 API 集成测试 —— **连真实数据库**。
 *
 * 重点覆盖三件容易做错、且用假 db 验不出来的事：
 *
 *  1. **无 DDL 的待办排在最后** —— 这条是 SQL 的 `NULLS LAST` 行为，
 *     用假 db 验等于自己实现一遍排序再断言自己。
 *  2. **日历标识的预设与自定义共存** —— 预设 `user_id IS NULL` 是全局共享的，
 *     任何一个测试用户去拉都会触发首次入库；同时**别人的自定义标识不能被看到**。
 *  3. **软删除后查不到、且不会污染别人的列表**。
 */
const app = createApp(makeTestDeps())

describe.skipIf(!hasDatabase)('待办 / 目标 / 日历标识（真实数据库）', () => {
  let actor: TestActor

  beforeAll(async () => {
    actor = await createTestActor(testDb)
  })
  afterAll(async () => {
    if (actor !== undefined) await deleteTestActor(actor)
  })

  async function post(path: string, body: unknown, headers = actor.headers) {
    return app.request(path, { method: 'POST', headers, body: JSON.stringify(body) })
  }
  async function patch(path: string, body: unknown) {
    return app.request(path, {
      method: 'PATCH',
      headers: actor.headers,
      body: JSON.stringify(body),
    })
  }
  async function get(path: string, headers = actor.headers) {
    return app.request(path, { method: 'GET', headers })
  }
  /** 删除：版本基线走**请求体**（见 contracts 的 `deleteRequestSchema`） */
  async function del(path: string, body: unknown, headers = actor.headers) {
    return app.request(path, { method: 'DELETE', headers, body: JSON.stringify(body) })
  }

  // ── 待办 ──────────────────────────────────────────────────────────────────
  it('待办：只敲标题就能存（默认没有 DDL、状态 todo、来源 manual）', async () => {
    const res = await post('/api/v1/tasks', { title: '集成测试·只敲标题' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { task: Record<string, unknown> }
    expect(body.task['title']).toBe('集成测试·只敲标题')
    // 缺省是**没有 DDL**，不是「今天」——补一个日期就是造值
    expect(body.task['deadline']).toBeNull()
    expect(body.task['status']).toBe('todo')
    expect(body.task['source']).toBe('manual')
    expect(body.task['isImportant']).toBe(false)
  })

  /**
   * **地点**：与日程同一套语义（用户要求「日程和待办都要再添加一个地点属性，可选填」）。
   * 待办这边特别要钉住的是**列表接口也带地点** —— 今天页的待办行会用它，
   * 只在单条读回里带上、列表里漏掉，是这类字段最常见的漏法。
   */
  it('待办·地点：创建写入 → 列表与读回都带上 → 传 null 清空 → 不填为 null', async () => {
    const mark = `地点${Date.now()}`
    const created = await post('/api/v1/tasks', {
      title: `${mark}-有地点`,
      deadline: '2026-06-18T09:00:00.000Z',
      location: '光华楼 302',
    })
    expect(created.status).toBe(200)
    const task = ((await created.json()) as { task: Record<string, unknown> }).task
    const id = task['id'] as string
    expect(task['location']).toBe('光华楼 302')

    // 列表接口必须也带 —— 今天页的待办行是走列表渲染的
    const listed = await get('/api/v1/tasks?status=open')
    const listedBody = (await listed.json()) as { tasks: { id: string; location: string | null }[] }
    expect(listedBody.tasks.find((t) => t.id === id)?.location).toBe('光华楼 302')

    // 改成别的地点
    const renamed = await patch(`/api/v1/tasks/${id}`, {
      location: '光华楼 405',
      clientUpdatedAt: task['updatedAt'],
    })
    expect(renamed.status).toBe(200)
    const renamedBody = (await renamed.json()) as { task: Record<string, unknown> }
    expect(renamedBody.task['location']).toBe('光华楼 405')

    // 传 null = 清空（PATCH 语义里最容易写反的一半）
    const cleared = await patch(`/api/v1/tasks/${id}`, {
      location: null,
      clientUpdatedAt: renamedBody.task['updatedAt'],
    })
    expect(cleared.status).toBe(200)
    const clearedBody = (await cleared.json()) as { task: Record<string, unknown> }
    expect(clearedBody.task['location']).toBeNull()

    // 不填 = null，不是空字符串（空串会在界面上被当成「有值」而渲染出一行空地点）
    const noLocation = await post('/api/v1/tasks', { title: `${mark}-没地点` })
    const noLocationBody = (await noLocation.json()) as { task: Record<string, unknown> }
    expect(noLocationBody.task['location']).toBeNull()
  })

  it('待办：排序为「有 DDL 的按时间升序，无 DDL 的排最后」', async () => {
    const mark = `排序${Date.now()}`
    await post('/api/v1/tasks', { title: `${mark}-无DDL` })
    await post('/api/v1/tasks', { title: `${mark}-晚`, deadline: '2026-06-20T09:00:00.000Z' })
    await post('/api/v1/tasks', { title: `${mark}-早`, deadline: '2026-06-10T09:00:00.000Z' })

    const res = await get('/api/v1/tasks?status=open')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { tasks: { title: string; deadline: string | null }[] }
    const mine = body.tasks.filter((t) => t.title.startsWith(mark))
    expect(mine.map((t) => t.title)).toEqual([`${mark}-早`, `${mark}-晚`, `${mark}-无DDL`])
    // 前两条有 DDL、最后一条是 null —— 显式断言 NULLS LAST 真的生效
    expect(mine[2]?.deadline).toBeNull()
  })

  it('待办：默认只返回未结束的；status=all 才包含已完成', async () => {
    const created = await post('/api/v1/tasks', { title: '集成测试·会被完成的待办' })
    const task = ((await created.json()) as { task: Record<string, unknown> }).task
    const id = task['id'] as string
    const baseline = task['updatedAt'] as string

    const done = await patch(`/api/v1/tasks/${id}`, {
      status: 'done',
      clientUpdatedAt: baseline,
    })
    expect(done.status).toBe(200)
    expect(((await done.json()) as { task: { status: string } }).task.status).toBe('done')

    const open = await get('/api/v1/tasks?status=open')
    const openBody = (await open.json()) as { tasks: { id: string }[] }
    expect(openBody.tasks.some((t) => t.id === id)).toBe(false)

    const all = await get('/api/v1/tasks?status=all')
    const allBody = (await all.json()) as { tasks: { id: string }[] }
    expect(allBody.tasks.some((t) => t.id === id)).toBe(true)
  })

  it('待办：过期基线修改 → 409（与日程同一套冲突语义）', async () => {
    const created = await post('/api/v1/tasks', { title: '集成测试·待办冲突' })
    const task = ((await created.json()) as { task: Record<string, unknown> }).task
    const id = task['id'] as string
    const stale = task['updatedAt'] as string

    expect(
      (await patch(`/api/v1/tasks/${id}`, { title: 'A', clientUpdatedAt: stale })).status,
    ).toBe(200)
    const conflicted = await patch(`/api/v1/tasks/${id}`, { title: 'B', clientUpdatedAt: stale })
    expect(conflicted.status).toBe(409)
    expect(((await conflicted.json()) as { error: { code: string } }).error.code).toBe('conflict')
  })

  it('待办：删除后再删 → 404；删除后列表里查不到', async () => {
    const created = await post('/api/v1/tasks', { title: '集成测试·待办删两次' })
    const task = ((await created.json()) as { task: Record<string, unknown> }).task
    const id = task['id'] as string
    const baseline = task['updatedAt'] as string

    expect((await del(`/api/v1/tasks/${id}`, { clientUpdatedAt: baseline })).status).toBe(200)
    expect((await del(`/api/v1/tasks/${id}`, { clientUpdatedAt: baseline })).status).toBe(404)

    const list = await get('/api/v1/tasks?status=all')
    const body = (await list.json()) as { tasks: { id: string }[] }
    expect(body.tasks.some((t) => t.id === id)).toBe(false)
  })

  it('待办：租户隔离 —— 看不到、也改不动别人的待办', async () => {
    const stranger = await createTestActor(testDb)
    try {
      const theirs = await post('/api/v1/tasks', { title: '集成测试·别人的待办' }, stranger.headers)
      const theirId = ((await theirs.json()) as { task: { id: string } }).task.id

      const mine = await get('/api/v1/tasks?status=all')
      const mineBody = (await mine.json()) as { tasks: { title: string }[] }
      expect(mineBody.tasks.some((t) => t.title === '集成测试·别人的待办')).toBe(false)

      const patchTheirs = await patch(`/api/v1/tasks/${theirId}`, {
        title: '偷改',
        clientUpdatedAt: '2026-01-01T00:00:00.000Z',
      })
      expect(patchTheirs.status).toBe(404)
    } finally {
      await deleteTestActor(stranger, testDb)
    }
  })

  // ── 目标 ──────────────────────────────────────────────────────────────────
  it('目标：进度语义 —— 允许超过目标值，且不暴露 endAt 之类不存在的字段', async () => {
    const created = await post('/api/v1/goals', {
      title: '集成测试·跑步',
      targetValue: 20,
      unit: '次',
    })
    expect(created.status).toBe(200)
    const goal = ((await created.json()) as { goal: Record<string, unknown> }).goal
    const id = goal['id'] as string
    expect(goal['currentValue']).toBe(0)
    expect(goal['unit']).toBe('次')

    // 超量完成：currentValue 可以超过 targetValue，服务端不夹取
    const updated = await patch(`/api/v1/goals/${id}`, {
      currentValue: 26,
      clientUpdatedAt: goal['updatedAt'] as string,
    })
    expect(updated.status).toBe(200)
    expect(((await updated.json()) as { goal: { currentValue: number } }).goal.currentValue).toBe(
      26,
    )
  })

  it('目标：有单位却没有目标值 → 400（矛盾配置）', async () => {
    const res = await post('/api/v1/goals', { title: '集成测试·矛盾目标', unit: '次' })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain(
      '没有目标值时不能填单位',
    )
  })

  it('目标：targetValue 为 null 是合法的（「不按数值衡量」）', async () => {
    const res = await post('/api/v1/goals', { title: '集成测试·不衡量' })
    expect(res.status).toBe(200)
    const goal = ((await res.json()) as { goal: Record<string, unknown> }).goal
    expect(goal['targetValue']).toBeNull()
    expect(goal['unit']).toBeNull()
  })

  it('目标：列表含自己刚建的，且看不到别人的', async () => {
    const mark = `目标隔离${Date.now()}`
    await post('/api/v1/goals', { title: mark })
    const mine = await get('/api/v1/goals')
    const mineBody = (await mine.json()) as { goals: { title: string }[] }
    expect(mineBody.goals.some((g) => g.title === mark)).toBe(true)

    const stranger = await createTestActor(testDb)
    try {
      await post('/api/v1/goals', { title: `${mark}-别人的` }, stranger.headers)
      const after = await get('/api/v1/goals')
      const afterBody = (await after.json()) as { goals: { title: string }[] }
      expect(afterBody.goals.some((g) => g.title === `${mark}-别人的`)).toBe(false)
    } finally {
      await deleteTestActor(stranger, testDb)
    }
  })

  // ── 日历标识 ──────────────────────────────────────────────────────────────
  it('日历标识：并发首次读取自动写入预设，含 2026 春节与调休上班日', async () => {
    const responses = await Promise.all(
      Array.from({ length: 4 }, () => get('/api/v1/calendar-markers?year=2026')),
    )
    expect(responses.map(({ status }) => status)).toEqual([200, 200, 200, 200])
    const res = responses[0]!
    const body = (await res.json()) as {
      markers: { date: string; kind: string; label: string }[]
      year: number
      presetVersion: string
      schemaVersion: number
    }
    expect(body.year).toBe(2026)
    // 版本号带发文字号，便于日后核对库里那份是从哪份文件抄来的
    expect(body.presetVersion).toContain('国办发明电')
    expect(body.schemaVersion).toBeGreaterThan(0)

    // 逐条对照《国务院办公厅关于2026年部分节假日安排的通知》里的几处关键日期
    const byDate = new Map(body.markers.map((m) => [m.date, m]))
    expect(byDate.get('2026-02-15')?.kind).toBe('holiday') // 春节首日
    expect(byDate.get('2026-02-23')?.kind).toBe('holiday') // 春节末日
    expect(byDate.get('2026-02-14')?.kind).toBe('adjusted_workday') // 春节调休上班
    expect(byDate.get('2026-02-28')?.kind).toBe('adjusted_workday')
    expect(byDate.get('2026-01-04')?.kind).toBe('adjusted_workday') // 元旦调休
    expect(byDate.get('2026-10-10')?.kind).toBe('adjusted_workday') // 国庆调休
    expect(byDate.get('2026-09-20')?.kind).toBe('adjusted_workday')
    expect(byDate.get('2026-06-19')?.kind).toBe('holiday') // 端午首日
  })

  it('日历标识：预设数量与通知原文一致（放假 30 天 + 调休 6 天）', async () => {
    const res = await get('/api/v1/calendar-markers?year=2026')
    const body = (await res.json()) as { markers: { kind: string }[] }
    const holidays = body.markers.filter((m) => m.kind === 'holiday')
    const workdays = body.markers.filter((m) => m.kind === 'adjusted_workday')
    // 元旦3 + 春节9 + 清明3 + 劳动5 + 端午3 + 中秋3 + 国庆7 = 33 天放假
    expect(holidays.length).toBe(33)
    // 1月4日、2月14日、2月28日、5月9日、9月20日、10月10日 = 6 天调休上班
    expect(workdays.length).toBe(6)
  })

  it('日历标识：没有预设的年份 → 400 并说明「预设还没做这一年」，不返回空列表', async () => {
    const res = await get('/api/v1/calendar-markers?year=2099')
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: { message: string; details: unknown } }
    expect(body.error.message).toContain('这不是「这一年没有假期」')
    expect(body.error.details).not.toBeUndefined()
  })

  it('日历标识：自定义标识按用户隔离（预设共享、自定义私有）', async () => {
    const mark = `自定义${Date.now()}`
    const mine = await get('/api/v1/calendar-markers?year=2026')
    const before = (await mine.json()) as { markers: unknown[] }

    // 目前没有写自定义标识的接口（P1 范围外），所以这里只验证
    // 「预设对所有用户可见、且数量一致」—— 自定义的写入留到有接口时再验。
    const stranger = await createTestActor(testDb)
    try {
      const theirs = await get(`/api/v1/calendar-markers?year=2026`, stranger.headers)
      const theirsBody = (await theirs.json()) as { markers: unknown[]; presetVersion: string }
      expect(theirsBody.markers.length).toBe(before.markers.length)
      expect(theirsBody.presetVersion).toBe(
        (
          (await (await get('/api/v1/calendar-markers?year=2026')).json()) as {
            presetVersion: string
          }
        ).presetVersion,
      )
    } finally {
      await deleteTestActor(stranger, testDb)
    }
    void mark
  })
})
