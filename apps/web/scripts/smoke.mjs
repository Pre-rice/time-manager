/**
 * 端到端冒烟测试 —— **走真浏览器，断言"看得见的结果"**。
 *
 * ## 为什么必须有它（2026-09-17 写）
 *
 * 这一天的三个最要命的 bug，**单测和类型检查一条都没抓到**：
 *
 *   1. `api.ts` 的 base 多拼了一个 `/api` → **前端从来没连上过后端**
 *      （类型完全正确 —— 类型系统对"运行时拼出来的路径"天生无感）
 *   2. 密码错误提示反复闪（提交前把上一条错误抹掉了）
 *   3. **建一条全天日程，今天页出现两个一模一样的**
 *      （今天页把全天日程同时给了标签行和列表 —— 用户自己发现的）
 *
 * 第 3 个是**手动开浏览器**才找到的。这条脚本就是把那次手动流程固定下来。
 *
 * ## 怎么跑
 *
 * ```bash
 * pnpm --filter server dev      # :3000
 * pnpm --filter web dev         # :5173
 * pnpm --filter web smoke       # 本脚本
 * ```
 *
 * 由 `playwright-cli run-code --filename=…` 执行（见 `package.json` 的 `smoke`）。
 * **失败就抛错**，命令非零退出 —— 这样才能进 CI / 收工门槛。
 *
 * ## 它连的是**真后端**（`?source=http`）
 *
 * 每次跑会新建一个随机账号（`smoke<时间戳>`）和两条日程。
 * 这是**故意**的：假数据源不走 HTTP，那正是 bug 1 能藏那么久的原因。
 */
;async (page) => {
  const BASE = 'http://localhost:5173/?source=http'
  const stamp = Date.now().toString(36)
  const timedTitle = `冒烟定时${stamp}`
  const allDayTitle = `冒烟全天${stamp}`

  const log = (s) => console.log('  ' + s)
  const fail = (msg) => {
    throw new Error('❌ 冒烟失败：' + msg)
  }

  /** 页面上这段文字出现了几次（用可见文本，不用 DOM 结构 —— 结构会变，用户看到的东西不会） */
  const countText = (text) =>
    page.evaluate((t) => (document.body.innerText.match(new RegExp(t, 'g')) || []).length, text)

  const goTab = async (name) => {
    await page.getByRole('button', { name, exact: true }).click()
    await page.waitForTimeout(800)
  }

  /** 新建一条日程。`allDay` 为 true 时勾上「全天」。 */
  const createEvent = async (title, allDay) => {
    await page.getByRole('button', { name: '新建日程' }).click()
    await page.getByLabel('标题').waitFor({ timeout: 10000 })
    await page.getByLabel('标题').fill(title)

    // ⚠️ 填完先回读，确认值真的进去了 —— 这个项目踩过
    // 「PowerShell 吃掉引号导致 fill 静默失败、界面却显示保存成功」的假通过
    const typed = await page.getByLabel('标题').inputValue()
    if (typed !== title) fail(`标题没填进去：期望「${title}」，实际「${typed}」`)

    if (allDay) {
      /*
       * `force: true`：这个复选框是**自绘**的 —— 真正的 `<input>` 被一个
       * 覆盖在上面的 `<span aria-hidden>` 挡住，普通 `check()` 会等 30 秒然后超时
       * （报「<span …> intercepts pointer events」）。
       * 强制点击仍然打在 `<input>` 上，原生 checkbox 会照常触发 `change`，React 收得到。
       */
      await page.getByRole('checkbox', { name: '全天' }).check({ force: true })
      const checked = await page.getByRole('checkbox', { name: '全天' }).isChecked()
      if (!checked) fail('「全天」没勾上')
    }

    await page.getByRole('button', { name: '保存', exact: true }).click()
    // 「点确认立刻关弹窗」是 2026-09-17 的定案，所以这里不该等太久
    await page
      .getByRole('button', { name: '保存', exact: true })
      .waitFor({ state: 'detached', timeout: 5000 })
      .catch(() => fail('点了保存之后弹窗没有关闭（「立刻关」这条定案被破坏了）'))
    // 给写入一点时间（乐观更新已经上屏，但刷新会纠正）
    await page.waitForTimeout(1500)
  }

  // ── 0. 打开：未登录就先建一个账号 ─────────────────────────────────────
  log(`打开 ${BASE}`)
  await page.goto(BASE)
  await page.waitForTimeout(1500)

  if ((await page.getByRole('button', { name: '注册', exact: true }).count()) > 0) {
    const user = `smoke${stamp}`
    log(`未登录 → 注册 ${user}`)
    await page.getByRole('button', { name: '注册', exact: true }).click()
    await page.getByLabel('用户名').fill(user)
    await page.getByLabel('密码').fill('smoke-pass-1234')
    await page.getByRole('button', { name: '注册并登录' }).click()
  } else {
    log('已有会话')
  }

  // 进到应用才说明**真的连上了后端**（bug 1 就是死在这一步）
  await page.getByRole('button', { name: '今天', exact: true }).waitFor({ timeout: 20000 })
  log('✅ 已进入应用（说明前端连上了后端）')

  // ── 1. 定时日程：今天页与日历页各出现一次 ──────────────────────────────
  await goTab('今天')
  await createEvent(timedTitle, false)

  let n = await countText(timedTitle)
  if (n !== 1) fail(`定时日程在今天页出现了 ${n} 次，应该是 1 次`)
  log('✅ 定时日程：今天页 1 次')

  await goTab('日历')
  n = await countText(timedTitle)
  if (n !== 1) fail(`定时日程在日历页出现了 ${n} 次，应该是 1 次`)
  log('✅ 定时日程：日历页 1 次')

  // ── 2. 全天日程：两个页面都只能出现一次 ───────────────────────────────
  //    ⚠️ 这是 2026-09-17 那个 bug 的回归点：今天页原来把全天日程同时给了
  //    「全天标签行」和「下方列表」，于是同一条被画了两遍。
  await goTab('今天')
  await createEvent(allDayTitle, true)

  n = await countText(allDayTitle)
  if (n !== 1) fail(`全天日程在今天页出现了 ${n} 次，应该是 1 次（重复渲染的 bug 回来了）`)
  log('✅ 全天日程：今天页 1 次')

  await goTab('日历')
  n = await countText(allDayTitle)
  if (n !== 1) fail(`全天日程在日历页出现了 ${n} 次，应该是 1 次`)
  log('✅ 全天日程：日历页 1 次')

  // ── 3. 数据里也不许有重复 ─────────────────────────────────────────────
  const dbDup = await page.evaluate(async () => {
    const r = await fetch(
      '/api/v1/events?from=2020-01-01T00:00:00.000Z&to=2030-01-01T00:00:00.000Z',
      {
        credentials: 'include',
      },
    )
    if (!r.ok) return 'HTTP ' + r.status
    const j = await r.json()
    const list = j.instances || []
    const seen = {}
    let dup = 0
    for (const o of list) {
      const k = o.title + '@' + o.startAt
      if (seen[k]) dup++
      seen[k] = true
    }
    return dup
  })
  if (dbDup !== 0) fail(`服务端返回里有 ${dbDup} 组重复（同标题同时间）`)
  log('✅ 服务端没有重复记录')

  log('')
  log('🎉 冒烟测试全部通过')
}
