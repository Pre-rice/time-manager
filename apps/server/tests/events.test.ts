import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/app.js'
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
    return app.request(path, { method: 'PATCH', headers: actor.headers, body: JSON.stringify(body) })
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
    expect(
      new Date(updatedBody.event['updatedAt'] as string).getTime(),
    ).toBeGreaterThan(new Date(baseline).getTime())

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
      error: { code: string; details: { clientUpdatedAt: string; serverUpdatedAt: string; current: { title: string } } }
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

  it('② 准备时段带重复规则 → 400', async () => {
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
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain(
      '准备时段不能带重复规则',
    )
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
      const theirs = await post('/api/v1/events', {
        title: '集成测试·别人的日程',
        startAt: '2026-03-15T01:00:00.000Z',
        durationMin: 60,
      }, stranger.headers)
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
    expect(
      ((await noDuration.json()) as { error: { message: string } }).error.message,
    ).toContain('必须成对出现')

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
    expect(
      mine.length,
      '第 3 周查不到这次发生 —— 服务端没有展开 RRULE（旧项目就是这样）',
    ).toBe(1)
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
