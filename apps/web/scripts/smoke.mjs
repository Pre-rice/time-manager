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
 *
 * ## ⚠️ 文件的第一条语句**必须直接是那个箭头函数**（2026-09-18）
 *
 * 它原来前面多了一个**孤立的 `;`**。`playwright-cli` 新版本会把整个文件包进一对括号
 * 里再求值，于是 `(;async (page) => …)` 直接报 `SyntaxError: Unexpected token ';'`
 * —— 这个「收工门槛」**在新版 CLI 下一直跑不起来**，而它报的是一句语法错误，
 * 看起来像脚本坏了，不像「门禁没跑」。
 * 现在删掉了那个分号，并**把本文件加进了 `.prettierignore`** —— 因为 prettier 的
 * no-semi 模式会给这种表达式补回一个前导分号（试过 `// prettier-ignore`、
 * `async page =>`、逗号表达式包一层 —— **三种都会被补**）。
 * **别再往前面加任何语句，也别把这个文件移出忽略名单。**
 */
async (page) => {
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

  /**
   * 新建一条**每天重复**的日程（默认共 16 次）。
   *
   * 「重复」那一行是自绘菜单（一个按钮 + role=menu 的浮层），不是原生 `<select>`，
   * 所以要点两下 —— 这里如实照做，不去 `evaluate` 里改 state（那就绕过了要测的东西）。
   */
  const createDailyEvent = async (title) => {
    await page.getByRole('button', { name: '新建日程' }).click()
    await page.getByLabel('标题').waitFor({ timeout: 10000 })
    await page.getByLabel('标题').fill(title)
    const typed = await page.getByLabel('标题').inputValue()
    if (typed !== title) fail(`标题没填进去：期望「${title}」，实际「${typed}」`)
    await page.getByLabel('重复频率').click()
    await page.getByRole('menuitem', { name: '每天', exact: true }).click()
    await page.getByRole('button', { name: '保存', exact: true }).click()
    await page
      .getByRole('button', { name: '保存', exact: true })
      .waitFor({ state: 'detached', timeout: 5000 })
      .catch(() => fail('点了保存之后弹窗没有关闭'))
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

  // ── 4. 「这一次不上了」→ 在编辑弹窗里看得见 → 恢复 ──────────────────────
  //    这一段盯的是 2026-09-18 补的那一行。背景：数据层早就做到了
  //    「取消掉的那一次**照样返回**」，可界面上一直没有任何地方能看到它 ——
  //    于是「撤销单次修改」那个按钮永远点不到，用户按了「这一次不上了」就再也回不来。
  //    用户从三个方案里选了**乙**：在系列编辑弹窗里列出被取消的那几次。
  const repeatTitle = `冒烟重复${stamp}`
  const dayPanel = page.getByTestId('day-panel')

  /** 选日历上「今天 + offset 天」那一格 */
  const pickDay = async (offset) => {
    const day = new Date()
    day.setDate(day.getDate() + offset)
    const iso = [
      day.getFullYear(),
      String(day.getMonth() + 1).padStart(2, '0'),
      String(day.getDate()).padStart(2, '0'),
    ].join('-')
    /* 按 `data-date` 找格子，**不按日号文本** —— 日号旁边可能有「休 / 班」角标，
       那样 `name: '20'` 就匹配不上了（实测踩到过）。 */
    const cell = page.locator(`button[data-date="${iso}"]`).first()
    const found = await cell
      .waitFor({ timeout: 10000 })
      .then(() => true)
      .catch(() => false)
    if (!found) {
      const cells = await page.locator('button[data-date]').allTextContents()
      fail(`日历上找不到 ${iso} 那一格。当前格子：${cells.slice(0, 14).join(' / ')}`)
    }
    await cell.click()
    await page.waitForTimeout(700)
  }

  /** 在当天详情里展开那条日程 → 点「编辑」→ 返回弹窗 */
  const openSeriesFromDayPanel = async () => {
    /*
     * 点**列表里的那一行**（`li` 里面），不要去点时间轴上的小条。
     *
     * ⚠️ 时间轴上同一时刻的条会**互相盖住**：这个开发库上叠了好几轮冒烟留下的日程
     * （都在 09:00–10:00），于是 `getByRole('button', { name: 标题 })` 里 `.first()`
     * 命中的那条会被另一条压住 —— 报「intercepts pointer events」，看着像样式坏了。
     */
    await dayPanel.locator('li').getByRole('button', { name: repeatTitle }).first().click()
    await page.waitForTimeout(400)
    /*
     * 「编辑」只取**展开着的那一条**（`li[data-open="true"]`）。
     *
     * ⚠️ 不能直接 `getByRole('button', { name: '编辑' })`：**收起的条目里也有这个按钮**
     * （它只是被 `.reveal` 裁掉了高度、标了 `inert`，而当前 Playwright 版本的无障碍树
     * 并没有把 inert 子树排除掉）。`.first()` 会点到收起的那一条上，点击位置被展开行的
     * 标题盖住 —— 报的是「subtree intercepts pointer events」，看着像样式坏了，
     * 其实是选错了元素。实测踩到过。
     */
    await dayPanel
      .locator('li[data-open="true"]')
      .getByRole('button', { name: '编辑', exact: true })
      .click()
    const dialog = page.locator('[role=dialog]')
    await dialog.waitFor({ timeout: 10000 })
    return dialog
  }

  await goTab('今天')
  await createDailyEvent(repeatTitle)
  if ((await countText(repeatTitle)) !== 1) fail('新建的每天重复日程没有出现在今天页')
  log('✅ 每天重复的日程建出来了')

  await goTab('日历')
  await pickDay(1)
  if ((await countText(repeatTitle)) !== 1) fail('明天那一格应该能看到这条日程')

  let dialog = await openSeriesFromDayPanel()
  await dialog.getByRole('button', { name: '删除这一次', exact: true }).click()
  await page.waitForTimeout(2500)
  if ((await countText(repeatTitle)) !== 0) {
    fail('「这一次不上了」之后，那一天不该还显示它')
  }
  log('✅ 这一次不上了：它从日历上消失了')

  await pickDay(2)
  dialog = await openSeriesFromDayPanel()
  if ((await dialog.getByText('已取消', { exact: true }).count()) === 0) {
    fail('编辑弹窗里没有「已取消」那一行 —— 被取消的那一次看不见，就没有办法恢复')
  }
  await dialog.getByRole('button', { name: /^1 条/ }).click()
  await page.waitForTimeout(400)
  await dialog.getByRole('button', { name: '恢复', exact: true }).click()
  await page.waitForTimeout(2500)
  if ((await dialog.getByText('已取消', { exact: true }).count()) !== 0) {
    fail('点了「恢复」之后，「已取消」那一行还在')
  }
  log('✅ 弹窗里看得见被取消的那一次，恢复之后它消失了')

  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await page.waitForTimeout(600)
  await pickDay(1)
  if ((await countText(repeatTitle)) !== 1) fail('恢复之后，那一天应该又能看到它了')
  log('✅ 恢复之后它回到了日历上')

  log('')
  log('🎉 冒烟测试全部通过')
}
