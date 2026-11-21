import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/app.js'
import { EventsService } from '../src/services/events.js'
import {
  createTestActor,
  deleteTestActor,
  hasDatabase,
  makeTestDeps,
  SKIP_REASON,
  testDb,
  type TestActor,
} from './helpers.js'

/**
 * 日程 API 集成测试 —— **连真实数据库**。
 *
 * 覆盖 P1-B 验收标准里属于日程的那几条：
 *   ① CRUD
 *   ② 准备时段的双向存在性（含非法写入被 400 拒，而不是 500 / 数据库约束报错）
 *   ③ **区间查询的跨窗口边界** —— 一个从窗口前一天开始、延续进窗口的日程必须查得到
 *   ④ **重复日程第 2 次以后的发生必须查得到**（旧项目的原病）
 *   ⑤ 租户隔离 —— 查不到别人的数据
 *   ⑥ 乐观更新的 409 冲突检测
 *   ⑦ 软删除后查不到，重复删除 → 404
 *   ⑧ 全天日程边界校验
 *
 * ⚠️ ④ 依赖 A 线（`packages/shared/src/recurrence`）的 `expandOccurrences` 实现。
 * 它若仍是桩，那条用例会失败 —— **这是刻意的**：宁可红着暴露依赖未就绪，
 * 也不把它改成恒真或跳过，那会让「重复日程查不到」这个原病悄悄复发。
 */
const app = createApp(makeTestDeps())

/** 一个便于阅读的固定窗口：2026-03-02(一) 00:00Z 起 30 天 */
const WINDOW_FROM = '2026-03-02T00:00:00.000Z'
const WINDOW_TO = '2026-04-01T00:00:00.000Z'

/** 区间查询返回的「一次发生」——只声明本文件用到的键 */
interface OccurrenceShape {
  id: string
  sourceEventId: string
  recurrenceAt: string
  exceptionId: string | null
  title: string
  startAt: string
  durationMin: number
  type: string
  rrule: string | null
  parentEventId: string | null
  /**
   * 准备时段「为哪一次准备」的锚点；不是准备时段时恒为 null。
   *
   * ⚠️ 它**必须在「发生」对象上**（契约 2026-09-14 加的必填键）：准备时段是
   * 作为普通 item 混在区间查询结果里回来的，客户端手上只有一串 `EventOccurrence`，
   * 没有这个键就分不清哪条准备属于哪一次发生，「这一次的准备时段」那个界面做不出来。
   */
  forOccurrenceAt: string | null
  /**
   * 「这一次被取消了」。契约 schemaVersion 5 起**照样返回**，由视图层滤掉 ——
   * 好让「恢复这一次」做得出来（在这之前它被服务端直接丢掉，客户端不知道它存在）。
   */
  cancelled: boolean
}

describe.skipIf(!hasDatabase)('日程 API（真实数据库）', () => {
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
  /**
   * 删除：版本基线走**请求体**（不是查询串）。
   * 契约原文与实测原因见 `packages/shared/src/contracts/index.ts` 的 `deleteRequestSchema`。
   */
  async function del(path: string, body: unknown, headers = actor.headers) {
    return app.request(path, { method: 'DELETE', headers, body: JSON.stringify(body) })
  }
  /** 区间查询 → 发生数组（默认窗口是整个 3 月） */
  async function listWindow(from = WINDOW_FROM, to = WINDOW_TO): Promise<OccurrenceShape[]> {
    const res = await get(`/api/v1/events?from=${from}&to=${to}`)
    expect(res.status, `区间查询应 200，实际 ${res.status}`).toBe(200)
    return ((await res.json()) as { instances: OccurrenceShape[] }).instances
  }
  /** 读单条（`EventRow`）—— 断言 `forOccurrenceAt` / `seriesId` 这类**只在行上**的键用它 */
  async function getRow(id: string): Promise<Record<string, unknown>> {
    const res = await get(`/api/v1/events/${id}`)
    expect(res.status, `读单条应 200，实际 ${res.status}`).toBe(200)
    return ((await res.json()) as { event: Record<string, unknown> }).event
  }
  /** 建一条每周重复的日程，返回 id / 基线 / 首次发生时刻 */
  async function makeWeeklySeries(
    title: string,
    options: { startAt: string; byDay: string; count: number; durationMin?: number },
    headers = actor.headers,
  ): Promise<{ id: string; updatedAt: string; rrule: string }> {
    const rrule = `RRULE:FREQ=WEEKLY;BYDAY=${options.byDay};COUNT=${options.count}`
    const created = await post(
      '/api/v1/events',
      {
        title,
        startAt: options.startAt,
        durationMin: options.durationMin ?? 95,
        rrule,
      },
      headers,
    )
    expect(created.status, `建系列应 200，实际 ${created.status}`).toBe(200)
    const event = ((await created.json()) as { event: Record<string, unknown> }).event
    return { id: event['id'] as string, updatedAt: event['updatedAt'] as string, rrule }
  }

  // ── ① CRUD ────────────────────────────────────────────────────────────────
  it('① 新建 → 读回 → 修改 → 软删除', async () => {
    const created = await post('/api/v1/events', {
      title: '集成测试·普通日程',
      startAt: '2026-03-05T01:00:00.000Z',
      durationMin: 90,
    })
    expect(created.status).toBe(200)
    const createdBody = (await created.json()) as { event: Record<string, unknown> }
    const eventId = createdBody.event['id'] as string
    expect(typeof eventId).toBe('string')
    expect(createdBody.event['title']).toBe('集成测试·普通日程')
    expect(createdBody.event['durationMin']).toBe(90)
    expect(createdBody.event['source']).toBe('manual')
    expect(createdBody.event['tzid']).toBe('Asia/Shanghai')
    // 结束时刻**不是字段** —— 契约里就不该出现 endAt
    expect(createdBody.event).not.toHaveProperty('endAt')

    // 用返回的 updatedAt 作基线修改标题
    const baseline = createdBody.event['updatedAt'] as string
    const updated = await patch(`/api/v1/events/${eventId}`, {
      title: '集成测试·改过标题',
      clientUpdatedAt: baseline,
    })
    expect(updated.status).toBe(200)
    const updatedBody = (await updated.json()) as { event: Record<string, unknown> }
    expect(updatedBody.event['title']).toBe('集成测试·改过标题')
    // updated_at 由数据库触发器维护，改过之后必须变新
    expect(new Date(updatedBody.event['updatedAt'] as string).getTime()).toBeGreaterThan(
      new Date(baseline).getTime(),
    )

    // 软删除
    const deleted = await del(`/api/v1/events/${eventId}`, {
      clientUpdatedAt: updatedBody.event['updatedAt'],
    })
    expect(deleted.status).toBe(200)

    // 删掉之后单条也查不到（区间查询里也不该出现）
    const after = await get(`/api/v1/events?from=${WINDOW_FROM}&to=${WINDOW_TO}`)
    const afterBody = (await after.json()) as { instances: { sourceEventId: string }[] }
    expect(afterBody.instances.some((i) => i.sourceEventId === eventId)).toBe(false)
  })

  /**
   * **地点**（用户要求「日程和待办都要再添加一个地点属性，可选填」）。
   *
   * 这条同时钉住 PATCH 语义里最容易错的那一半：
   * **传 `null` 是「清空」，不是「不改」** —— 两者混了的话，
   * 用户永远删不掉一个填错的地点。
   */
  it('地点：创建时写入 → 读回一致 → 传 null 被清空 → 不传则不改', async () => {
    const created = await post('/api/v1/events', {
      title: '集成测试·带地点',
      startAt: '2026-03-08T01:00:00.000Z',
      durationMin: 45,
      location: '六教 201',
    })
    expect(created.status).toBe(200)
    const first = (await created.json()) as { event: Record<string, unknown> }
    const id = first.event['id'] as string
    expect(first.event['location']).toBe('六教 201')

    // 单条读回也要带上 —— 映射漏了这个字段就会在这里露出来
    const reread = await get(`/api/v1/events/${id}`)
    expect(reread.status).toBe(200)
    const rereadBody = (await reread.json()) as { event: Record<string, unknown> }
    expect(rereadBody.event['location']).toBe('六教 201')

    // 区间查询里的「一次发生」同样要带
    const listed = await get(`/api/v1/events?from=${WINDOW_FROM}&to=${WINDOW_TO}`)
    const listedBody = (await listed.json()) as {
      instances: { sourceEventId: string; location: string | null }[]
    }
    expect(listedBody.instances.find((i) => i.sourceEventId === id)?.location).toBe('六教 201')

    // 改成另一个地点
    const renamed = await patch(`/api/v1/events/${id}`, {
      location: '六教 305',
      clientUpdatedAt: rereadBody.event['updatedAt'],
    })
    expect(renamed.status).toBe(200)
    const renamedBody = (await renamed.json()) as { event: Record<string, unknown> }
    expect(renamedBody.event['location']).toBe('六教 305')

    // **传 null = 清空**（不是「不改」）
    const cleared = await patch(`/api/v1/events/${id}`, {
      location: null,
      clientUpdatedAt: renamedBody.event['updatedAt'],
    })
    expect(cleared.status).toBe(200)
    const clearedBody = (await cleared.json()) as { event: Record<string, unknown> }
    expect(clearedBody.event['location']).toBeNull()

    // **不传 = 不改** —— 只改标题，地点必须还是 null 而不是被清成别的
    await patch(`/api/v1/events/${id}`, {
      location: '三教 108',
      clientUpdatedAt: clearedBody.event['updatedAt'],
    })
    const again = await get(`/api/v1/events/${id}`)
    const againBody = (await again.json()) as { event: Record<string, unknown> }
    const onlyTitle = await patch(`/api/v1/events/${id}`, {
      title: '集成测试·只改标题',
      clientUpdatedAt: againBody.event['updatedAt'],
    })
    const onlyTitleBody = (await onlyTitle.json()) as { event: Record<string, unknown> }
    expect(onlyTitleBody.event['title']).toBe('集成测试·只改标题')
    expect(onlyTitleBody.event['location']).toBe('三教 108')
  })

  it('地点：**可以不填**（不传时为 null，不是空字符串）', async () => {
    const created = await post('/api/v1/events', {
      title: '集成测试·没地点',
      startAt: '2026-03-09T01:00:00.000Z',
      durationMin: 30,
    })
    const body = (await created.json()) as { event: Record<string, unknown> }
    // 用 null 而不是 '' —— 空字符串会在界面上被当成「有值」而显示一行空的「地点」
    expect(body.event['location']).toBeNull()
  })

  it('⑦ 重复删除同一条 → 404（不是 200、不是 409）', async () => {
    const created = await post('/api/v1/events', {
      title: '集成测试·删两次',
      startAt: '2026-03-06T01:00:00.000Z',
      durationMin: 30,
    })
    const body = (await created.json()) as { event: Record<string, unknown> }
    const id = body.event['id'] as string
    const baseline = body.event['updatedAt'] as string

    const first = await del(`/api/v1/events/${id}`, { clientUpdatedAt: baseline })
    expect(first.status).toBe(200)

    const second = await del(`/api/v1/events/${id}`, { clientUpdatedAt: baseline })
    expect(second.status).toBe(404)
    const secondBody = (await second.json()) as { error: { code: string } }
    expect(secondBody.error.code).toBe('not_found')
  })

  // ── ⑥ 409 冲突 ────────────────────────────────────────────────────────────
  it('⑥ 用过期基线修改 → 409 conflict，且 details 里给出服务端现值', async () => {
    const created = await post('/api/v1/events', {
      title: '集成测试·冲突',
      startAt: '2026-03-07T01:00:00.000Z',
      durationMin: 60,
    })
    const body = (await created.json()) as { event: Record<string, unknown> }
    const id = body.event['id'] as string
    const staleBaseline = body.event['updatedAt'] as string

    // 先让别人改一次，制造「服务端版本变新」
    const other = await patch(`/api/v1/events/${id}`, {
      title: '集成测试·别人改的',
      clientUpdatedAt: staleBaseline,
    })
    expect(other.status).toBe(200)

    // 再用**旧基线**提交 → 必须 409，不能静默覆盖
    const conflicted = await patch(`/api/v1/events/${id}`, {
      title: '集成测试·我的改动',
      clientUpdatedAt: staleBaseline,
    })
    expect(conflicted.status).toBe(409)
    const conflictBody = (await conflicted.json()) as {
      error: {
        code: string
        details: { clientUpdatedAt: string; serverUpdatedAt: string; current: { title: string } }
      }
    }
    expect(conflictBody.error.code).toBe('conflict')
    expect(conflictBody.error.details.clientUpdatedAt).toBe(staleBaseline)
    // details 必须带服务端现值，否则用户无法判断该保留哪个版本
    expect(conflictBody.error.details.current.title).toBe('集成测试·别人改的')

    // 服务端内容没被我的失败提交改掉
    const still = await get(`/api/v1/events?from=${WINDOW_FROM}&to=${WINDOW_TO}`)
    const stillBody = (await still.json()) as { instances: { title: string }[] }
    expect(stillBody.instances.some((i) => i.title === '集成测试·我的改动')).toBe(false)
  })

  // ── ② 准备时段 ────────────────────────────────────────────────────────────
  it('② 准备时段：没有父 → 400（不是 500、不是数据库约束报错）', async () => {
    const res = await post('/api/v1/events', {
      title: '集成测试·孤立准备',
      type: 'preparation',
      startAt: '2026-03-08T01:00:00.000Z',
      durationMin: 60,
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: { code: string; message: string } }
    expect(body.error.code).toBe('validation_failed')
    // 必须是**我们自己的**校验拦下的，不是 Postgres 约束
    expect(body.error.message).toContain('准备时段必须指定父')
    expect(body.error.message).not.toContain('ck_events_parent_required')
  })

  it('② 普通日程挂父 → 400（双向存在性的另一半）', async () => {
    const parent = await post('/api/v1/events', {
      title: '集成测试·普通父',
      startAt: '2026-03-09T01:00:00.000Z',
      durationMin: 60,
    })
    const parentBody = (await parent.json()) as { event: Record<string, unknown> }
    const parentId = parentBody.event['id'] as string

    const res = await post('/api/v1/events', {
      title: '集成测试·普通却挂父',
      startAt: '2026-03-09T05:00:00.000Z',
      durationMin: 60,
      parentEventId: parentId,
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: { message: string } }
    expect(body.error.message).toContain('只有准备时段能挂父引用')
  })

  it('② 合法的准备时段可以写入，并能在区间查询里查到', async () => {
    const parent = await post('/api/v1/events', {
      title: '集成测试·考试（父）',
      type: 'exam',
      startAt: '2026-03-12T02:00:00.000Z',
      durationMin: 120,
    })
    const parentBody = (await parent.json()) as { event: Record<string, unknown> }
    const parentId = parentBody.event['id'] as string

    const prep = await post('/api/v1/events', {
      title: '集成测试·考前复习',
      type: 'preparation',
      startAt: '2026-03-11T10:00:00.000Z',
      durationMin: 180,
      parentEventId: parentId,
    })
    expect(prep.status).toBe(200)
    const prepBody = (await prep.json()) as { event: Record<string, unknown> }
    expect(prepBody.event['parentEventId']).toBe(parentId)

    const list = await get(`/api/v1/events?from=${WINDOW_FROM}&to=${WINDOW_TO}`)
    const listBody = (await list.json()) as { instances: { title: string; type: string }[] }
    const found = listBody.instances.find((i) => i.title === '集成测试·考前复习')
    expect(found?.type).toBe('preparation')
  })

  /**
   * ⚠️ **这条在 2026-09-14 反过来了**（原来是「准备时段带重复规则 → 400」）。
   *
   * 用户定案「准备日程可以自己重复」：旧项目硬写 `rrule = None`，
   * 导致重复日程的准备只落一次；数据库侧那条
   * `ck_events_preparation_no_rrule` 也已经拆掉（迁移 0006）。
   *
   * 现在的规则是**三选一**（见 `assertPrepAnchorRules`）：
   * 父不重复 → 准备可重复可不重复；父重复 → 准备必须带锚点、且自己不带规则。
   */
  it('② 准备时段带重复规则 → **通过**（准备可以自己重复，旧那条限制已拆掉）', async () => {
    const parent = await post('/api/v1/events', {
      title: '集成测试·父2',
      startAt: '2026-03-13T01:00:00.000Z',
      durationMin: 60,
    })
    const parentId = ((await parent.json()) as { event: { id: string } }).event.id

    const res = await post('/api/v1/events', {
      title: '集成测试·准备带重复',
      type: 'preparation',
      startAt: '2026-03-12T01:00:00.000Z',
      durationMin: 60,
      parentEventId: parentId,
      rrule: 'RRULE:FREQ=WEEKLY;COUNT=4',
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { event: Record<string, unknown> }
    expect(body.event['rrule']).toBe('RRULE:FREQ=WEEKLY;COUNT=4')
    // 父不重复 → 锚点必须为空（三条规则里的第二条）
    expect(body.event['forOccurrenceAt']).toBeNull()

    // 而且它真的展开成了 4 次（不是「存下来了但没生效」）
    const list = await get(
      '/api/v1/events?from=2026-03-12T00:00:00.000Z&to=2026-04-12T00:00:00.000Z',
    )
    const instances = ((await list.json()) as { instances: { sourceEventId: string }[] }).instances
    expect(instances.filter((i) => i.sourceEventId === body.event['id']).length).toBe(4)
  })

  it('② 准备时段的父不存在 / 属于别人 → 404，不泄露资源是否存在', async () => {
    const ghost = await post('/api/v1/events', {
      title: '集成测试·父不存在',
      type: 'preparation',
      startAt: '2026-03-14T01:00:00.000Z',
      durationMin: 60,
      parentEventId: '11111111-1111-4111-8111-111111111111',
    })
    expect(ghost.status).toBe(404)

    // 别人的日程不能当我的父
    const stranger = await createTestActor(testDb)
    try {
      const theirs = await post(
        '/api/v1/events',
        {
          title: '集成测试·别人的日程',
          startAt: '2026-03-15T01:00:00.000Z',
          durationMin: 60,
        },
        stranger.headers,
      )
      const theirsId = ((await theirs.json()) as { event: { id: string } }).event.id

      const res = await post('/api/v1/events', {
        title: '集成测试·挂到别人身上',
        type: 'preparation',
        startAt: '2026-03-14T05:00:00.000Z',
        durationMin: 60,
        parentEventId: theirsId,
      })
      expect(res.status).toBe(404)
    } finally {
      await deleteTestActor(stranger, testDb)
    }
  })

  // ── ⑧ 全天日程边界 ────────────────────────────────────────────────────────
  it('⑧ 全天日程的边界必须落在业务日 00:00（UTC 前一天 16:00），否则 400', async () => {
    // 正确的：北京时间 2026-03-20 00:00 = UTC 2026-03-19T16:00Z
    const ok = await post('/api/v1/events', {
      title: '集成测试·全天（正确）',
      isAllDay: true,
      startAt: '2026-03-19T16:00:00.000Z',
      durationMin: 1440,
    })
    expect(ok.status).toBe(200)

    // 错的：UTC 当天 00:00 —— 在北京是早上 8 点，不是「全天」的起点
    const bad = await post('/api/v1/events', {
      title: '集成测试·全天（错位）',
      isAllDay: true,
      startAt: '2026-03-20T00:00:00.000Z',
      durationMin: 1440,
    })
    expect(bad.status).toBe(400)
    expect(((await bad.json()) as { error: { message: string } }).error.message).toContain(
      '全天日程的开始时刻必须落在业务时区',
    )

    // 全天但时长不是 1440 → 400
    const badDuration = await post('/api/v1/events', {
      title: '集成测试·全天（时长不对）',
      isAllDay: true,
      startAt: '2026-03-19T16:00:00.000Z',
      durationMin: 720,
    })
    expect(badDuration.status).toBe(400)
  })

  it('⑧b 非全天日程不适用全天边界规则（不能把规则套错）', async () => {
    const res = await post('/api/v1/events', {
      title: '集成测试·普通日程不必对齐 00:00',
      startAt: '2026-03-20T03:17:00.000Z',
      durationMin: 45,
    })
    expect(res.status).toBe(200)
  })

  // ── 时间成对 ──────────────────────────────────────────────────────────────
  it('有时间没有时长 → 400；有时长没有时间 → 400', async () => {
    const noDuration = await post('/api/v1/events', {
      title: '集成测试·缺时长',
      startAt: '2026-03-21T01:00:00.000Z',
    })
    expect(noDuration.status).toBe(400)
    expect(((await noDuration.json()) as { error: { message: string } }).error.message).toContain(
      '必须成对出现',
    )

    const noStart = await post('/api/v1/events', {
      title: '集成测试·缺开始',
      durationMin: 60,
    })
    expect(noStart.status).toBe(400)

    const zeroDuration = await post('/api/v1/events', {
      title: '集成测试·时长为 0',
      startAt: '2026-03-21T02:00:00.000Z',
      durationMin: 0,
    })
    expect(zeroDuration.status).toBe(400)
  })

  // ── ③ 跨窗口边界 ──────────────────────────────────────────────────────────
  it('③ 从窗口**前一天**开始、延续进窗口的日程必须查得到（「与窗口相交」而非「起点在窗口内」）', async () => {
    // 窗口起点 2026-03-02T00:00Z；这条从 03-01T22:00Z 开始，持续 6 小时 → 跨过窗口起点
    const created = await post('/api/v1/events', {
      title: '集成测试·跨窗口起点',
      startAt: '2026-03-01T22:00:00.000Z',
      durationMin: 360,
    })
    expect(created.status).toBe(200)
    const id = ((await created.json()) as { event: { id: string } }).event.id

    const list = await get(`/api/v1/events?from=${WINDOW_FROM}&to=${WINDOW_TO}`)
    const body = (await list.json()) as { instances: { sourceEventId: string }[] }
    expect(
      body.instances.some((i) => i.sourceEventId === id),
      '跨窗口起点的长日程被漏掉了 —— 这正是「只比 start_at」的错法',
    ).toBe(true)
  })

  it('③ 在窗口**结束正好那一刻**开始的日程不属于本窗口（半开区间）', async () => {
    const created = await post('/api/v1/events', {
      title: '集成测试·正好在窗口终点',
      startAt: WINDOW_TO,
      durationMin: 60,
    })
    expect(created.status).toBe(200)
    const id = ((await created.json()) as { event: { id: string } }).event.id

    const list = await get(`/api/v1/events?from=${WINDOW_FROM}&to=${WINDOW_TO}`)
    const body = (await list.json()) as { instances: { sourceEventId: string }[] }
    expect(body.instances.some((i) => i.sourceEventId === id)).toBe(false)
  })

  it('③ 窗口非法（to <= from）→ 400，而不是静默返回空数组', async () => {
    const res = await get(`/api/v1/events?from=${WINDOW_TO}&to=${WINDOW_FROM}`)
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe('validation_failed')

    const same = await get(`/api/v1/events?from=${WINDOW_FROM}&to=${WINDOW_FROM}`)
    expect(same.status).toBe(400)
  })

  it('③ 缺 from / to → 400 且逐条列出问题', async () => {
    const res = await get('/api/v1/events?from=2026-03-02T00:00:00.000Z')
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: { code: string; details: unknown[] } }
    expect(body.error.code).toBe('validation_failed')
    expect(body.error.details.length).toBeGreaterThanOrEqual(1)
  })

  // ── ④ 重复展开 ────────────────────────────────────────────────────────────
  it('④ 重复日程第 2 次以后的发生必须查得到（旧项目原病：RRULE 服务端零展开）', async () => {
    // 2026-03-02 是周一；每周一 09:00（北京）= 01:00Z，共 4 次
    const created = await post('/api/v1/events', {
      title: '集成测试·每周一',
      startAt: '2026-03-02T01:00:00.000Z',
      durationMin: 95,
      rrule: 'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=4',
    })
    expect(created.status).toBe(200)
    const id = ((await created.json()) as { event: { id: string } }).event.id

    // 只查第 3 周那一周：旧项目在这里会返回 0 条
    const thirdWeek = await get(
      '/api/v1/events?from=2026-03-16T00:00:00.000Z&to=2026-03-23T00:00:00.000Z',
    )
    expect(thirdWeek.status).toBe(200)
    const body = (await thirdWeek.json()) as {
      instances: { sourceEventId: string; startAt: string; durationMin: number; id: string }[]
    }
    const mine = body.instances.filter((i) => i.sourceEventId === id)
    expect(mine.length, '第 3 周查不到这次发生 —— 服务端没有展开 RRULE（旧项目就是这样）').toBe(1)
    expect(mine[0]?.startAt).toBe('2026-03-16T01:00:00.000Z')
    // 每次发生的 id 由源 id + 时刻共同决定，服务端与客户端用同一份实现
    expect(mine[0]?.id).toBe(`${id}@2026-03-16T01:00:00.000Z`)
  })

  it('④b 整个 30 天窗口内，4 次发生一次不少', async () => {
    const created = await post('/api/v1/events', {
      title: '集成测试·每周二四次',
      startAt: '2026-03-03T01:00:00.000Z', // 周二
      durationMin: 95,
      rrule: 'RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=4',
    })
    const id = ((await created.json()) as { event: { id: string } }).event.id

    const list = await get(`/api/v1/events?from=${WINDOW_FROM}&to=${WINDOW_TO}`)
    const body = (await list.json()) as { instances: { sourceEventId: string }[] }
    const mine = body.instances.filter((i) => i.sourceEventId === id)
    expect(mine.length, '发生了 4 次，实际查到的不一样').toBe(4)
  })

  // ── 单次修改（例外行）──────────────────────────────────────────────────────
  //
  // 「只改这一次」= 建一条**例外行**：一条普通的 events 行，用 seriesId（指向源记录）
  // + recurrenceId（锚点 = 被替换那一次的**原始**时刻）钉在系列里的某一次上。
  // 下列用例覆盖：改时间、取消、撤销、锚点校验、版本基线、去重、跨窗口。
  it('例外行·改一次：那一次时刻变了而 occurrenceId 不变，其余次不受影响', async () => {
    const series = await makeWeeklySeries('集成测试·例外·改时间', {
      startAt: '2026-03-02T01:00:00.000Z', // 周一 09:00 北京
      byDay: 'MO',
      count: 4,
    })

    // 改之前：第 3 次（03-16）是规则直接生成的
    const before = (await listWindow()).filter((i) => i.sourceEventId === series.id)
    expect(before.length).toBe(4)
    const target = before.find((i) => i.recurrenceAt === '2026-03-16T01:00:00.000Z')
    expect(target?.exceptionId).toBeNull()
    expect(target?.id).toBe(`${series.id}@2026-03-16T01:00:00.000Z`)

    // 只改这一次：挪到 03-17 18:00 北京（= 10:00Z），并改标题
    const patched = await post(`/api/v1/events/${series.id}/occurrence`, {
      recurrenceAt: '2026-03-16T01:00:00.000Z',
      clientUpdatedAt: series.updatedAt,
      startAt: '2026-03-17T10:00:00.000Z',
      title: '集成测试·例外·这一次改了',
    })
    expect(patched.status, `改这一次应 200，实际 ${patched.status}`).toBe(200)
    const exception = ((await patched.json()) as { event: Record<string, unknown> }).event
    expect(exception['seriesId']).toBe(series.id)
    expect(exception['recurrenceId']).toBe('2026-03-16T01:00:00.000Z')
    // type 继承源记录（例外行不许改类型）
    expect(exception['type']).toBe('event')
    // 例外行自己不带规则（ck_events_occurrence_rrule）
    expect(exception['rrule']).toBeNull()

    const after = (await listWindow()).filter((i) => i.sourceEventId === series.id)
    // 还是 4 次 —— 不是 5 次（例外行不能作为独立日程再出现一遍）
    expect(after.length, '合并之后仍然应当是 4 次发生').toBe(4)

    const moved = after.find((i) => i.exceptionId !== null)
    expect(moved?.startAt).toBe('2026-03-17T10:00:00.000Z')
    expect(moved?.title).toBe('集成测试·例外·这一次改了')
    // ⚠️ 这条是本功能的核心：id 用的是**原始**时刻，挪走之后不变
    expect(moved?.id).toBe(`${series.id}@2026-03-16T01:00:00.000Z`)
    expect(moved?.recurrenceAt).toBe('2026-03-16T01:00:00.000Z')
    expect(moved?.exceptionId).toBe(exception['id'])
    // rrule 取**系列**的值（例外行自己是 null）—— 否则客户端看不出它属于一条重复系列
    expect(moved?.rrule).toBe(series.rrule)

    // 其余三次一个没动
    expect(
      after
        .filter((i) => i.exceptionId === null)
        .map((i) => i.startAt)
        .sort(),
    ).toEqual(['2026-03-02T01:00:00.000Z', '2026-03-09T01:00:00.000Z', '2026-03-23T01:00:00.000Z'])

    // 源记录的版本没有被动过（改一次不该让整条系列的版本变新 —— 否则客户端全量冲突）
    const source = await getRow(series.id)
    expect(source['updatedAt']).toBe(series.updatedAt)
  })

  it('例外行·取消一次：展开少一次，规则一行没动；撤销之后那一次回来', async () => {
    const series = await makeWeeklySeries('集成测试·例外·取消', {
      startAt: '2026-03-03T01:00:00.000Z', // 周二
      byDay: 'TU',
      count: 3,
    })

    const cancelled = await post(`/api/v1/events/${series.id}/occurrence`, {
      recurrenceAt: '2026-03-10T01:00:00.000Z',
      clientUpdatedAt: series.updatedAt,
      cancelled: true,
    })
    expect(cancelled.status, `取消这一次应 200，实际 ${cancelled.status}`).toBe(200)

    // 规则本身一行没动（「这一次不上了」与「删掉整条系列」是两件事）
    const source = await getRow(series.id)
    expect(source['rrule']).toBe(series.rrule)
    expect(source['userModified']).toBe(false)

    const after = (await listWindow()).filter((i) => i.sourceEventId === series.id)
    /*
     * ⚠️ **2026-09-17 起口径变了：取消的那一次照样返回，带 `cancelled: true`。**
     *
     * 为什么改：以前它被服务端直接丢掉，客户端**根本不知道它存在** ——
     * 界面上做不出「恢复这一次」，用户按了「这一次不上了」就**再也回不来**。
     * 现在由**视图层**滤掉（契约 `eventOccurrenceSchema.cancelled` 的注释里写明了这一分工）。
     *
     * 这两条断言原来写的是「只剩 2 次 / 它不在列表里」。**改成相反方向** ——
     * 这样「取消态必须能被客户端看见」才有东西钉着。
     */
    expect(after.length, '取消之后三次**都在**（被取消的那次带标记返回）').toBe(3)
    const cancelledOne = after.find((i) => i.recurrenceAt === '2026-03-10T01:00:00.000Z')
    expect(cancelledOne).toBeDefined()
    expect(cancelledOne?.cancelled).toBe(true)
    // 另外两次没被牵连
    expect(after.filter((i) => i.cancelled).length).toBe(1)

    // 撤销单次修改 → 那一次回归系列
    const undone = await del(`/api/v1/events/${series.id}/occurrence`, {
      recurrenceAt: '2026-03-10T01:00:00.000Z',
      clientUpdatedAt: series.updatedAt,
    })
    expect(undone.status, `撤销应 200，实际 ${undone.status}`).toBe(200)

    const back = (await listWindow()).filter((i) => i.sourceEventId === series.id)
    expect(back.length, '撤销之后三次都该回来').toBe(3)
    expect(back.every((i) => i.exceptionId === null)).toBe(true)
  })

  it('例外行·锚点对不上任何一次发生 → 400（不猜一个最接近的时刻），且库里不留半条数据', async () => {
    const series = await makeWeeklySeries('集成测试·例外·坏锚点', {
      startAt: '2026-03-04T01:00:00.000Z', // 周三
      byDay: 'WE',
      count: 3,
    })

    const bad = await post(`/api/v1/events/${series.id}/occurrence`, {
      recurrenceAt: '2026-03-05T01:00:00.000Z', // 周四 —— 不是这条系列的一次发生
      clientUpdatedAt: series.updatedAt,
      title: '不该生效',
    })
    expect(bad.status).toBe(400)
    const body = (await bad.json()) as { error: { code: string; message: string } }
    expect(body.error.code).toBe('validation_failed')
    expect(body.error.message).toContain('不是这条重复日程的一次发生')

    // 没有留下任何东西：还是 3 次、标题也没变、没有例外行
    const after = (await listWindow()).filter((i) => i.sourceEventId === series.id)
    expect(after.length).toBe(3)
    expect(after.every((i) => i.exceptionId === null)).toBe(true)
    expect(after.some((i) => i.title === '不该生效')).toBe(false)
  })

  it('例外行·源记录不是重复日程 → 400；撤销一个不存在的单次修改 → 404', async () => {
    const plain = await post('/api/v1/events', {
      title: '集成测试·例外·不重复的源',
      startAt: '2026-03-05T01:00:00.000Z',
      durationMin: 60,
    })
    const plainEvent = ((await plain.json()) as { event: Record<string, unknown> }).event

    const res = await post(`/api/v1/events/${plainEvent['id'] as string}/occurrence`, {
      recurrenceAt: '2026-03-05T01:00:00.000Z',
      clientUpdatedAt: plainEvent['updatedAt'],
      title: '改这一次',
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain(
      '没有重复规则',
    )

    // 撤销一个**从来没有过**的单次修改 → 404（不假装成功）
    const series = await makeWeeklySeries('集成测试·例外·没改过就撤销', {
      startAt: '2026-03-06T01:00:00.000Z', // 周五
      byDay: 'FR',
      count: 2,
    })
    const notFound = await del(`/api/v1/events/${series.id}/occurrence`, {
      recurrenceAt: '2026-03-06T01:00:00.000Z',
      clientUpdatedAt: series.updatedAt,
    })
    expect(notFound.status).toBe(404)
  })

  it('例外行·版本基线过期 → 409；别人的系列 → 404（不泄露资源是否存在）', async () => {
    const series = await makeWeeklySeries('集成测试·例外·冲突', {
      startAt: '2026-03-07T01:00:00.000Z',
      byDay: 'SA',
      count: 2,
    })

    // 先在别处改一次源记录 → 服务端版本变新
    const other = await patch(`/api/v1/events/${series.id}`, {
      title: '集成测试·例外·别人改的',
      clientUpdatedAt: series.updatedAt,
    })
    expect(other.status).toBe(200)

    // 再用**旧基线**改这一次 → 409
    const conflicted = await post(`/api/v1/events/${series.id}/occurrence`, {
      recurrenceAt: '2026-03-07T01:00:00.000Z',
      clientUpdatedAt: series.updatedAt,
      title: '集成测试·例外·我的改动',
    })
    expect(conflicted.status).toBe(409)
    const conflictBody = (await conflicted.json()) as {
      error: { code: string; details: { current: { title: string } } }
    }
    expect(conflictBody.error.code).toBe('conflict')
    expect(conflictBody.error.details.current.title).toBe('集成测试·例外·别人改的')

    // 别人的系列：404
    const stranger = await createTestActor(testDb)
    try {
      const theirs = await makeWeeklySeries(
        '集成测试·例外·别人的系列',
        { startAt: '2026-03-07T05:00:00.000Z', byDay: 'SA', count: 2 },
        stranger.headers,
      )
      const res = await post(`/api/v1/events/${theirs.id}/occurrence`, {
        recurrenceAt: '2026-03-07T05:00:00.000Z',
        clientUpdatedAt: theirs.updatedAt,
        title: '偷改别人的这一次',
      })
      expect(res.status).toBe(404)
    } finally {
      await deleteTestActor(stranger, testDb)
    }
  })

  it('例外行·同一次改两次：只有一条例外行（upsert，不是插两条）', async () => {
    const series = await makeWeeklySeries('集成测试·例外·改两次', {
      startAt: '2026-03-02T03:00:00.000Z',
      byDay: 'MO',
      count: 3,
    })

    const first = await post(`/api/v1/events/${series.id}/occurrence`, {
      recurrenceAt: '2026-03-09T03:00:00.000Z',
      clientUpdatedAt: series.updatedAt,
      title: '第一次改',
    })
    expect(first.status).toBe(200)
    const firstId = ((await first.json()) as { event: { id: string } }).event.id

    const second = await post(`/api/v1/events/${series.id}/occurrence`, {
      recurrenceAt: '2026-03-09T03:00:00.000Z',
      clientUpdatedAt: series.updatedAt,
      title: '第二次改',
    })
    expect(second.status).toBe(200)
    const secondId = ((await second.json()) as { event: { id: string } }).event.id
    // 同一条被改，不是又建了一条 —— 两条例外行挂同一次会让整个日历 400
    expect(secondId).toBe(firstId)

    const mine = (await listWindow()).filter((i) => i.sourceEventId === series.id)
    expect(mine.length, '同一次只该有一条例外行，发生数仍是 3').toBe(3)
    expect(mine.filter((i) => i.exceptionId !== null).length).toBe(1)
    expect(mine.find((i) => i.recurrenceAt === '2026-03-09T03:00:00.000Z')?.title).toBe('第二次改')
  })

  it('例外行·把一次挪到另一个窗口：本窗口少一次，另一个窗口按新时刻出现，且从不出现两遍', async () => {
    const series = await makeWeeklySeries('集成测试·例外·跨窗口', {
      startAt: '2026-03-02T05:00:00.000Z',
      byDay: 'MO',
      count: 4, // 03-02 / 03-09 / 03-16 / 03-23
    })

    const patched = await post(`/api/v1/events/${series.id}/occurrence`, {
      recurrenceAt: '2026-03-16T05:00:00.000Z',
      clientUpdatedAt: series.updatedAt,
      startAt: '2026-04-06T05:00:00.000Z', // 挪到 4 月
    })
    expect(patched.status).toBe(200)
    const exceptionId = ((await patched.json()) as { event: { id: string } }).event.id

    // 3 月：剩下 3 次，被挪走的那一次不在 3 月出现
    const march = (await listWindow()).filter((i) => i.sourceEventId === series.id)
    expect(march.length, '被挪到 4 月的那一次不该留在 3 月').toBe(3)
    expect(march.some((i) => i.recurrenceAt === '2026-03-16T05:00:00.000Z')).toBe(false)

    // 4 月：按新时刻出现一次（靠例外行自己的时刻），且只有一次
    const april = await listWindow('2026-04-01T00:00:00.000Z', '2026-05-01T00:00:00.000Z')
    const inApril = april.filter(
      (i) => i.sourceEventId === series.id || i.sourceEventId === exceptionId,
    )
    expect(inApril.length, '4 月里应当不多不少出现一次').toBe(1)
    expect(inApril[0]?.startAt).toBe('2026-04-06T05:00:00.000Z')
  })

  it.each([
    {
      clock: '10:00',
      startAt: '2026-03-02T02:00:00.000Z',
      recurrenceAt: '2026-03-09T02:00:00.000Z',
    },
    {
      clock: '01:00（跨 UTC 日期）',
      startAt: '2026-03-01T17:00:00.000Z',
      recurrenceAt: '2026-03-08T17:00:00.000Z',
    },
  ])('系列改钟点为 $clock：单独改成 11:00 的那次保留，继续编辑及撤销仍有效', async (next) => {
    const series = await makeWeeklySeries('集成测试·系列改钟点', {
      startAt: '2026-03-02T01:00:00.000Z',
      byDay: 'MO',
      count: 4,
      durationMin: 60,
    })
    const modified = await post(`/api/v1/events/${series.id}/occurrence`, {
      recurrenceAt: '2026-03-09T01:00:00.000Z',
      clientUpdatedAt: series.updatedAt,
      startAt: '2026-03-09T03:00:00.000Z',
      durationMin: 45,
      title: '单独调整的那次',
      location: '保留地点',
    })
    expect(modified.status).toBe(200)
    const exception = ((await modified.json()) as { event: { id: string } }).event

    const changed = await patch(`/api/v1/events/${series.id}`, {
      startAt: next.startAt,
      // 与原规则同义，但书写顺序不同，不能只凭字符串相等判断。
      rrule: 'RRULE:COUNT=4;BYDAY=MO;FREQ=WEEKLY',
      clientUpdatedAt: series.updatedAt,
    })
    expect(changed.status).toBe(200)
    const updated = ((await changed.json()) as { event: { updatedAt: string } }).event
    const instances = (await listWindow('2026-03-01T00:00:00.000Z', WINDOW_TO)).filter(
      (i) => i.sourceEventId === series.id,
    )
    expect(instances).toHaveLength(4)
    expect(instances.find((i) => i.exceptionId === exception.id)).toMatchObject({
      startAt: '2026-03-09T03:00:00.000Z',
      recurrenceAt: next.recurrenceAt,
      durationMin: 45,
      title: '单独调整的那次',
    })
    expect(instances.find((i) => i.exceptionId === null)?.startAt).toBe(next.startAt)
    expect(await getRow(exception.id)).toMatchObject({
      recurrenceId: next.recurrenceAt,
      startAt: '2026-03-09T03:00:00.000Z',
      location: '保留地点',
    })

    const editedAgain = await post(`/api/v1/events/${series.id}/occurrence`, {
      recurrenceAt: next.recurrenceAt,
      clientUpdatedAt: updated.updatedAt,
      title: '仍是同一次调整',
    })
    expect(editedAgain.status).toBe(200)
    expect(((await editedAgain.json()) as { event: { id: string } }).event.id).toBe(exception.id)

    const changedAgain = await patch(`/api/v1/events/${series.id}`, {
      startAt: '2026-03-02T04:00:00.000Z',
      clientUpdatedAt: updated.updatedAt,
    })
    expect(changedAgain.status).toBe(200)
    const updatedAgain = ((await changedAgain.json()) as { event: { updatedAt: string } }).event
    expect(await getRow(exception.id)).toMatchObject({
      recurrenceId: '2026-03-09T04:00:00.000Z',
      startAt: '2026-03-09T03:00:00.000Z',
      title: '仍是同一次调整',
    })
    const restored = await del(`/api/v1/events/${series.id}/occurrence`, {
      recurrenceAt: '2026-03-09T04:00:00.000Z',
      clientUpdatedAt: updatedAgain.updatedAt,
    })
    expect(restored.status).toBe(200)
    const restoredInstances = (await listWindow()).filter((i) => i.sourceEventId === series.id)
    expect(restoredInstances).toHaveLength(4)
    expect(
      restoredInstances.find((i) => i.recurrenceAt === '2026-03-09T04:00:00.000Z'),
    ).toMatchObject({ startAt: '2026-03-09T04:00:00.000Z', exceptionId: null })
  })

  it('系列改钟点：取消状态及专属准备保留，恢复取消回到新时间', async () => {
    const series = await makeWeeklySeries('集成测试·系列改钟点·取消与准备', {
      startAt: '2026-03-02T01:00:00.000Z',
      byDay: 'MO',
      count: 4,
    })
    const cancelled = await post(`/api/v1/events/${series.id}/occurrence`, {
      recurrenceAt: '2026-03-09T01:00:00.000Z',
      clientUpdatedAt: series.updatedAt,
      cancelled: true,
    })
    expect(cancelled.status).toBe(200)
    const preparation = await post('/api/v1/events', {
      type: 'preparation',
      title: '这一次的准备',
      startAt: '2026-03-16T00:00:00.000Z',
      durationMin: 30,
      parentEventId: series.id,
      forOccurrenceAt: '2026-03-16T01:00:00.000Z',
    })
    expect(preparation.status).toBe(200)
    const prep = ((await preparation.json()) as { event: { id: string } }).event
    const changed = await patch(`/api/v1/events/${series.id}`, {
      startAt: '2026-03-02T02:00:00.000Z',
      clientUpdatedAt: series.updatedAt,
    })
    expect(changed.status).toBe(200)
    const updated = ((await changed.json()) as { event: { updatedAt: string } }).event
    const instances = (await listWindow()).filter((i) => i.sourceEventId === series.id)
    expect(instances).toHaveLength(4)
    expect(instances.find((i) => i.recurrenceAt === '2026-03-09T02:00:00.000Z')).toMatchObject({
      cancelled: true,
    })
    expect(await getRow(prep.id)).toMatchObject({
      forOccurrenceAt: '2026-03-16T02:00:00.000Z',
      startAt: '2026-03-16T00:00:00.000Z',
      durationMin: 30,
    })
    const restored = await del(`/api/v1/events/${series.id}/occurrence`, {
      recurrenceAt: '2026-03-09T02:00:00.000Z',
      clientUpdatedAt: updated.updatedAt,
    })
    expect(restored.status).toBe(200)
    expect(
      (await listWindow()).find(
        (i) => i.sourceEventId === series.id && i.recurrenceAt === '2026-03-09T02:00:00.000Z',
      ),
    ).toMatchObject({ startAt: '2026-03-09T02:00:00.000Z', cancelled: false })
  })

  it('失配的例外行：系列规则改过之后必须**报出来**（不是静默消失），且不摆到日历上', async () => {
    const service = new EventsService(makeTestDeps())
    const series = await makeWeeklySeries('集成测试·例外·失配', {
      startAt: '2026-03-02T07:00:00.000Z',
      byDay: 'MO',
      count: 3,
    })

    const patched = await post(`/api/v1/events/${series.id}/occurrence`, {
      recurrenceAt: '2026-03-16T07:00:00.000Z',
      clientUpdatedAt: series.updatedAt,
      title: '集成测试·例外·失配的那一次',
    })
    expect(patched.status).toBe(200)
    const exceptionId = ((await patched.json()) as { event: { id: string } }).event.id

    // 把系列的规则从「每周一」改成「每周二」→ 03-16（周一）不再被枚举出来
    const changed = await patch(`/api/v1/events/${series.id}`, {
      rrule: 'RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=3',
      clientUpdatedAt: series.updatedAt,
    })
    expect(changed.status).toBe(200)

    const result = await service.listInstancesDetailed(actor.userId, {
      from: new Date(WINDOW_FROM),
      to: new Date(WINDOW_TO),
    })
    expect(
      result.staleExceptionIds,
      '锚点不再被枚举出来的例外行必须报出来 —— 它还在库里，但用户已经看不到它了',
    ).toContain(exceptionId)

    // 而且它**不摆到日历上**：规则说那个时点没有发生了
    expect(result.instances.some((i) => i.exceptionId === exceptionId)).toBe(false)
    expect(result.instances.some((i) => i.id === exceptionId)).toBe(false)

    // 另一个窗口里（锚点根本不在其中）**不许**报 —— 否则每翻一页都是假警报
    const elsewhere = await service.listInstancesDetailed(actor.userId, {
      from: new Date('2027-01-01T00:00:00.000Z'),
      to: new Date('2027-02-01T00:00:00.000Z'),
    })
    expect(elsewhere.staleExceptionIds).toEqual([])
  })

  // ── 改 type（2026-09-14 定案：type 变成普通可改字段）────────────────────────
  it('改 type：允许改（event → class），但改成 preparation 前必须先清掉它下面的东西', async () => {
    const created = await post('/api/v1/events', {
      title: '集成测试·改类型',
      startAt: '2026-03-06T03:00:00.000Z',
      durationMin: 60,
    })
    const event = ((await created.json()) as { event: Record<string, unknown> }).event
    const id = event['id'] as string

    // ① 普通改类型：通过
    const toClass = await patch(`/api/v1/events/${id}`, {
      type: 'class',
      clientUpdatedAt: event['updatedAt'],
    })
    expect(toClass.status, `改类型应 200，实际 ${toClass.status}`).toBe(200)
    expect(((await toClass.json()) as { event: { type: string } }).event.type).toBe('class')

    // ② 下面挂一条准备时段之后再改成 preparation → 400，并说清要几步
    const baseline = (await getRow(id))['updatedAt']
    const prep = await post('/api/v1/events', {
      title: '集成测试·改类型·挂着的准备',
      type: 'preparation',
      startAt: '2026-03-06T01:00:00.000Z',
      durationMin: 30,
      parentEventId: id,
    })
    expect(prep.status).toBe(200)
    const prepId = ((await prep.json()) as { event: { id: string } }).event.id

    const refused = await patch(`/api/v1/events/${id}`, {
      type: 'preparation',
      clientUpdatedAt: baseline,
    })
    expect(refused.status).toBe(400)
    const message = ((await refused.json()) as { error: { message: string } }).error.message
    expect(message).toContain('还有 1 条准备时段')
    expect(message).toContain('先把它们删掉')

    // **绝不能级联删用户的日程**：那条准备时段还在
    expect((await get(`/api/v1/events/${prepId}`)).status).toBe(200)
    expect((await getRow(id))['type']).toBe('class')
  })

  it('改 type：还有例外行的系列改成 preparation → 400（那些单次修改会失效）', async () => {
    const series = await makeWeeklySeries('集成测试·改类型·例外', {
      startAt: '2026-03-02T09:00:00.000Z',
      byDay: 'MO',
      count: 2,
    })
    const patched = await post(`/api/v1/events/${series.id}/occurrence`, {
      recurrenceAt: '2026-03-09T09:00:00.000Z',
      clientUpdatedAt: series.updatedAt,
      title: '集成测试·改类型·这一次改过',
    })
    expect(patched.status).toBe(200)

    const refused = await patch(`/api/v1/events/${series.id}`, {
      type: 'preparation',
      clientUpdatedAt: series.updatedAt,
    })
    expect(refused.status).toBe(400)
    const message = ((await refused.json()) as { error: { message: string } }).error.message
    expect(message).toContain('1 处单独修改')
  })

  it('改 type：准备时段改成别的类型 → 400（不是 preparation 就不许有父）', async () => {
    const parent = await post('/api/v1/events', {
      title: '集成测试·改类型·父',
      startAt: '2026-03-14T02:00:00.000Z',
      durationMin: 60,
    })
    const parentId = ((await parent.json()) as { event: { id: string } }).event.id

    const prep = await post('/api/v1/events', {
      title: '集成测试·改类型·准备',
      type: 'preparation',
      startAt: '2026-03-13T10:00:00.000Z',
      durationMin: 60,
      parentEventId: parentId,
    })
    const prepEvent = ((await prep.json()) as { event: Record<string, unknown> }).event

    const refused = await patch(`/api/v1/events/${prepEvent['id'] as string}`, {
      type: 'event',
      clientUpdatedAt: prepEvent['updatedAt'],
    })
    expect(refused.status).toBe(400)
    expect(((await refused.json()) as { error: { message: string } }).error.message).toContain(
      '只有准备时段能挂父引用',
    )
  })

  it('清掉系列的重复规则时还有例外行 → 400（否则那些例外会变成看不见的行）', async () => {
    const series = await makeWeeklySeries('集成测试·清规则', {
      startAt: '2026-03-02T11:00:00.000Z',
      byDay: 'MO',
      count: 2,
    })
    const patched = await post(`/api/v1/events/${series.id}/occurrence`, {
      recurrenceAt: '2026-03-09T11:00:00.000Z',
      clientUpdatedAt: series.updatedAt,
      cancelled: true,
    })
    expect(patched.status).toBe(200)

    const refused = await patch(`/api/v1/events/${series.id}`, {
      rrule: null,
      clientUpdatedAt: series.updatedAt,
    })
    expect(refused.status).toBe(400)
    expect(((await refused.json()) as { error: { message: string } }).error.message).toContain(
      '清掉重复规则会让它们失效',
    )
  })

  // ── 准备时段的锚点（**二分**：每次都要 / 只为某一次）──────────────────────
  //
  // ⚠️ 规则在 2026-09-14 修订过一次。曾经写成「父是重复日程 → 锚点**必填**」，
  // 那是错的：它让「父重复 + 准备自己带 rrule」（＝**每次都要准备**，
  // 用户这一轮明确要的东西）变得不可达 —— 因为锚点与自己的 rrule 还被
  // `ck_events_prep_anchor` 判为互斥。正解是二分：**至少给一个**。
  it('准备锚点：父重复时必须二选一（锚点 或 自己的 rrule）；父不重复/父是待办时锚点必须为空', async () => {
    const recurringParent = await makeWeeklySeries('集成测试·锚点·重复的父', {
      startAt: '2026-03-02T13:00:00.000Z',
      byDay: 'MO',
      count: 2,
    })

    // ① 父是重复日程，锚点与自己的 rrule **两个都不给** → 400，且把两条出路说清楚
    const missing = await post('/api/v1/events', {
      title: '集成测试·锚点·两个都不给',
      type: 'preparation',
      startAt: '2026-03-01T10:00:00.000Z',
      durationMin: 60,
      parentEventId: recurringParent.id,
    })
    expect(missing.status).toBe(400)
    const message = ((await missing.json()) as { error: { message: string } }).error.message
    expect(message).toContain('要么指定「为哪一次准备」')
    expect(message).toContain('要么给准备自己写一条重复规则')
    // 说清「为什么」：不给的话它会出现在每一次发生的详情里，而它是绝对时刻
    expect(message).toContain('每一次发生')

    // ② 第一条出路：带锚点 → 通过（只为某一次准备），并且行上真的带着它
    const anchored = await post('/api/v1/events', {
      title: '集成测试·锚点·只给这一次',
      type: 'preparation',
      // ⚠️ 准备自己的时刻必须落在**查询窗口内**，否则下面那条「发生对象带着锚点」
      // 的断言会取不到它（区间查询只返回与窗口相交的记录）——
      // 3/2 10:00 北京，正好在父那一次（3/2 21:00 北京）之前
      startAt: '2026-03-02T02:00:00.000Z',
      durationMin: 60,
      parentEventId: recurringParent.id,
      forOccurrenceAt: '2026-03-02T13:00:00.000Z',
    })
    expect(anchored.status, `带锚点的准备应 200，实际 ${anchored.status}`).toBe(200)
    const anchoredEvent = ((await anchored.json()) as { event: Record<string, unknown> }).event
    expect(anchoredEvent['forOccurrenceAt']).toBe('2026-03-02T13:00:00.000Z')

    // ②b 这个锚点还必须出现在**发生对象**上 —— 否则客户端分不清哪条准备属于哪一次
    const items = await listWindow()
    const prepItem = items.find((i) => i.sourceEventId === anchoredEvent['id'])
    expect(prepItem?.forOccurrenceAt, '带锚点的准备，其发生对象必须带上锚点').toBe(
      '2026-03-02T13:00:00.000Z',
    )

    // ③ 父不重复却给锚点 → 400
    const plainParent = await post('/api/v1/events', {
      title: '集成测试·锚点·不重复的父',
      startAt: '2026-03-18T02:00:00.000Z',
      durationMin: 60,
    })
    const plainParentId = ((await plainParent.json()) as { event: { id: string } }).event.id
    const useless = await post('/api/v1/events', {
      title: '集成测试·锚点·父不重复',
      type: 'preparation',
      startAt: '2026-03-17T10:00:00.000Z',
      durationMin: 60,
      parentEventId: plainParentId,
      forOccurrenceAt: '2026-03-18T02:00:00.000Z',
    })
    expect(useless.status).toBe(400)
    expect(((await useless.json()) as { error: { message: string } }).error.message).toContain(
      '父日程不重复',
    )

    // ③b 非准备时段的**发生对象**上，这个键恒为 null（不能把别的记录也带上锚点）
    const plainItems = await listWindow()
    expect(plainItems.find((i) => i.sourceEventId === plainParentId)?.forOccurrenceAt).toBeNull()

    // ④ 父是待办：带锚点 → 400；不带锚点 → 通过
    const task = await post('/api/v1/tasks', { title: '集成测试·锚点·待办' })
    const taskId = ((await task.json()) as { task: { id: string } }).task.id
    const taskAnchored = await post('/api/v1/events', {
      title: '集成测试·锚点·待办却带锚点',
      type: 'preparation',
      startAt: '2026-03-17T12:00:00.000Z',
      durationMin: 60,
      parentTaskId: taskId,
      forOccurrenceAt: '2026-03-18T02:00:00.000Z',
    })
    expect(taskAnchored.status).toBe(400)
    expect(((await taskAnchored.json()) as { error: { message: string } }).error.message).toContain(
      '待办没有「发生」',
    )

    const taskPrep = await post('/api/v1/events', {
      title: '集成测试·锚点·给待办准备',
      type: 'preparation',
      startAt: '2026-03-17T12:00:00.000Z',
      durationMin: 60,
      parentTaskId: taskId,
    })
    expect(taskPrep.status).toBe(200)
  })

  /**
   * **B5「父重复 + 准备带 rrule = 每次都要准备」**（`docs/视图与交互设计.md` §9.11）。
   *
   * 这是用户这一轮明确要的东西：旧项目硬写 `rrule = None`，导致重复日程的准备
   * 只落一次（真坑）。它必须**不带锚点**也能建 —— 锚点表示「只为某一次」（B4），
   * 两者是准备时段的两种用法，不能互相顶掉。
   *
   * 这条用例同时钉住那个曾经的错误规则（「父重复 → 锚点必填」）：那种写法会让
   * 这条分支不可达，功能等于没做。
   */
  it('准备锚点·B5：父重复 + 准备自己带 rrule（不带锚点）→ 通过，且「每次都要准备」', async () => {
    const parent = await makeWeeklySeries('集成测试·锚点·B5父', {
      startAt: '2026-03-02T04:00:00.000Z', // 周一 12:00 北京
      byDay: 'MO',
      count: 3,
    })

    const prep = await post('/api/v1/events', {
      title: '集成测试·锚点·B5每次都要',
      type: 'preparation',
      startAt: '2026-03-08T04:00:00.000Z', // 周日 12:00 北京
      durationMin: 45,
      parentEventId: parent.id,
      rrule: 'RRULE:FREQ=WEEKLY;BYDAY=SU;COUNT=3',
    })
    expect(
      prep.status,
      `B5（父重复 + 准备自己带 rrule、不带锚点）应 200，实际 ${prep.status}`,
    ).toBe(200)
    const prepEvent = ((await prep.json()) as { event: Record<string, unknown> }).event
    expect(prepEvent['rrule']).toBe('RRULE:FREQ=WEEKLY;BYDAY=SU;COUNT=3')
    // 不带锚点：它是「每次都要准备」，不是「只为某一次」
    expect(prepEvent['forOccurrenceAt']).toBeNull()

    const items = await listWindow()
    // 父的每一次发生都还在
    const parentItems = items.filter((i) => i.sourceEventId === parent.id)
    expect(parentItems.length, '父的 3 次发生一次不少').toBe(3)

    // 准备按**自己的**规则展开成 3 次（这就是旧项目做不到的那件事）
    const prepItems = items.filter((i) => i.sourceEventId === prepEvent['id'])
    expect(prepItems.length, '准备自己的规则应当展开成 3 次，而不是只落一次').toBe(3)
    expect(prepItems.every((i) => i.type === 'preparation')).toBe(true)
    // 每一次准备都挂在同一个父下面，且锚点为 null ——
    // 客户端据此把它挂到父的**每一次**发生上（B5 的界面规则）
    expect(prepItems.every((i) => i.parentEventId === parent.id)).toBe(true)
    expect(prepItems.every((i) => i.forOccurrenceAt === null)).toBe(true)
  })

  it('准备锚点：自己的 rrule 与锚点互斥（不能既每次都要、又只为某一次）', async () => {
    const parent = await makeWeeklySeries('集成测试·锚点·父2', {
      startAt: '2026-03-02T15:00:00.000Z',
      byDay: 'MO',
      count: 2,
    })

    const both = await post('/api/v1/events', {
      title: '集成测试·锚点·两者都给',
      type: 'preparation',
      startAt: '2026-03-01T12:00:00.000Z',
      durationMin: 60,
      parentEventId: parent.id,
      rrule: 'RRULE:FREQ=WEEKLY;COUNT=2',
      forOccurrenceAt: '2026-03-02T15:00:00.000Z',
    })
    expect(both.status).toBe(400)
    expect(((await both.json()) as { error: { message: string } }).error.message).toContain(
      '不能同时给',
    )
  })

  it('准备时段不能再挂准备时段 → 400（级联只有一层，否则会留下孤儿）', async () => {
    const parent = await post('/api/v1/events', {
      title: '集成测试·嵌套准备·父',
      startAt: '2026-03-19T02:00:00.000Z',
      durationMin: 60,
    })
    const parentId = ((await parent.json()) as { event: { id: string } }).event.id
    const prep = await post('/api/v1/events', {
      title: '集成测试·嵌套准备·准备',
      type: 'preparation',
      startAt: '2026-03-18T10:00:00.000Z',
      durationMin: 60,
      parentEventId: parentId,
    })
    const prepId = ((await prep.json()) as { event: { id: string } }).event.id

    const nested = await post('/api/v1/events', {
      title: '集成测试·嵌套准备·准备的准备',
      type: 'preparation',
      startAt: '2026-03-18T08:00:00.000Z',
      durationMin: 30,
      parentEventId: prepId,
    })
    expect(nested.status).toBe(400)
    expect(((await nested.json()) as { error: { message: string } }).error.message).toContain(
      '不能再挂在准备时段下',
    )
  })

  // ── 软删除的级联 ───────────────────────────────────────────────────────────
  it('软删级联：删掉系列之后，它的例外行与准备时段都不再出现（也不留在「活着」的状态里）', async () => {
    // 14:00Z = 北京 22:00（同一天）—— 日期与 BYDAY 必须对得上，
    // 否则规则一次都枚举不出来（`recurrenceAt` 校验会诚实地 400）
    const series = await makeWeeklySeries('集成测试·级联', {
      startAt: '2026-03-02T14:00:00.000Z',
      byDay: 'MO',
      count: 3,
    })

    // 一条例外行 + 一条准备时段（父是重复日程 → 必须给锚点）
    const patched = await post(`/api/v1/events/${series.id}/occurrence`, {
      recurrenceAt: '2026-03-09T14:00:00.000Z',
      clientUpdatedAt: series.updatedAt,
      title: '集成测试·级联·例外行',
    })
    expect(patched.status).toBe(200)
    const exceptionId = ((await patched.json()) as { event: { id: string } }).event.id

    const prep = await post('/api/v1/events', {
      title: '集成测试·级联·准备时段',
      type: 'preparation',
      startAt: '2026-03-01T10:00:00.000Z',
      durationMin: 60,
      parentEventId: series.id,
      forOccurrenceAt: '2026-03-02T14:00:00.000Z',
    })
    expect(prep.status).toBe(200)
    const prepId = ((await prep.json()) as { event: { id: string } }).event.id

    // 删掉系列（基线仍是创建时那个 —— 改这一次、加准备都不该动源记录的版本）
    const deleted = await del(`/api/v1/events/${series.id}`, {
      clientUpdatedAt: series.updatedAt,
    })
    expect(deleted.status, `删系列应 200，实际 ${deleted.status}`).toBe(200)

    const after = await listWindow()
    expect(
      after.some((i) => i.sourceEventId === series.id),
      '系列本身不该再出现',
    ).toBe(false)
    expect(
      after.some((i) => i.sourceEventId === exceptionId),
      '例外行不该再出现',
    ).toBe(false)
    expect(
      after.some((i) => i.sourceEventId === prepId),
      '准备时段不该再出现',
    ).toBe(false)

    // 而且是**软删**：单条读也读不到了（软删的记录一律 404），但没被真删掉
    expect((await get(`/api/v1/events/${exceptionId}`)).status).toBe(404)
    expect((await get(`/api/v1/events/${prepId}`)).status).toBe(404)
  })

  it('软删级联：版本基线过期时**一个子行都不能删**（用户会看到「没保存」，孩子不能先没了）', async () => {
    const series = await makeWeeklySeries('集成测试·级联·冲突', {
      startAt: '2026-03-02T10:00:00.000Z',
      byDay: 'MO',
      count: 2,
    })
    const prep = await post('/api/v1/events', {
      title: '集成测试·级联·冲突·准备',
      type: 'preparation',
      startAt: '2026-03-01T14:00:00.000Z',
      durationMin: 30,
      parentEventId: series.id,
      forOccurrenceAt: '2026-03-02T10:00:00.000Z',
    })
    const prepId = ((await prep.json()) as { event: { id: string } }).event.id

    // 先把源记录改一次 → 库里版本比基线新
    const bumped = await patch(`/api/v1/events/${series.id}`, {
      title: '集成测试·级联·冲突·改过',
      clientUpdatedAt: series.updatedAt,
    })
    expect(bumped.status).toBe(200)

    // 再用旧基线删 → 409，而且准备时段**必须还在**
    const conflicted = await del(`/api/v1/events/${series.id}`, {
      clientUpdatedAt: series.updatedAt,
    })
    expect(conflicted.status).toBe(409)
    expect((await get(`/api/v1/events/${prepId}`)).status).toBe(200)
  })

  // ── ⑤ 租户隔离 ────────────────────────────────────────────────────────────
  it('⑤ 租户隔离：查不到别人的日程，也改不动别人的记录', async () => {
    const stranger = await createTestActor(testDb)
    try {
      const theirs = await post(
        '/api/v1/events',
        { title: '集成测试·别人的秘密日程', startAt: '2026-03-25T01:00:00.000Z', durationMin: 60 },
        stranger.headers,
      )
      const theirId = ((await theirs.json()) as { event: { id: string } }).event.id

      // 我的区间查询里不该出现它
      const mine = await get(`/api/v1/events?from=${WINDOW_FROM}&to=${WINDOW_TO}`)
      const mineBody = (await mine.json()) as { instances: { title: string }[] }
      expect(mineBody.instances.some((i) => i.title === '集成测试·别人的秘密日程')).toBe(false)

      // 我改不动它
      const patchTheirs = await patch(`/api/v1/events/${theirId}`, {
        title: '偷改',
        clientUpdatedAt: '2026-01-01T00:00:00.000Z',
      })
      expect(patchTheirs.status).toBe(404)

      // 我也删不掉它
      const delTheirs = await del(`/api/v1/events/${theirId}`, {
        clientUpdatedAt: '2026-01-01T00:00:00.000Z',
      })
      expect(delTheirs.status).toBe(404)
    } finally {
      await deleteTestActor(stranger, testDb)
    }
  })

  // ── 鉴权 ──────────────────────────────────────────────────────────────────
  it('无会话时全部端点 401（不能有漏挂 requireAuth 的路由）', async () => {
    const paths: [string, string][] = [
      ['GET', `/api/v1/events?from=${WINDOW_FROM}&to=${WINDOW_TO}`],
      ['POST', '/api/v1/events'],
      ['PATCH', '/api/v1/events/11111111-1111-4111-8111-111111111111'],
      ['DELETE', '/api/v1/events/11111111-1111-4111-8111-111111111111'],
      // 单次修改（例外行）的两个端点也必须在鉴权中间件后面
      ['POST', '/api/v1/events/11111111-1111-4111-8111-111111111111/occurrence'],
      ['DELETE', '/api/v1/events/11111111-1111-4111-8111-111111111111/occurrence'],
      ['GET', '/api/v1/tasks'],
      ['POST', '/api/v1/tasks'],
      ['GET', '/api/v1/goals'],
      ['GET', '/api/v1/calendar-markers'],
      ['GET', '/api/v1/sync/status'],
      ['POST', '/api/v1/sync/fudan'],
      ['POST', '/api/v1/ai/extract'],
      ['GET', '/api/v1/pending-items'],
    ]

    for (const [method, path] of paths) {
      const res = await app.request(path, {
        method,
        headers: { 'content-type': 'application/json' },
        ...(method === 'POST' || method === 'PATCH' ? { body: '{}' } : {}),
      })
      expect(res.status, `${method} ${path} 应该 401，实际 ${res.status}`).toBe(401)
    }
  })
})

// 没有连接串时，把跳过原因**打印出来**，不让它静默变成「通过」
if (!hasDatabase) {
  describe('集成测试未执行', () => {
    it.skip(SKIP_REASON, () => {})
  })
}
