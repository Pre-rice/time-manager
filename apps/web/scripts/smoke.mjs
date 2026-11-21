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
 * 必须使用未登录的独立浏览器会话；每轮注册随机账号（`smoke<时间戳>`）。
 * 只操作本轮数据，输出精确账号信息供定点清理，不复用已有账号。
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
async (page, baseURL = 'http://localhost:5173') => {
  const ORIGIN = await page.evaluate((url) => new URL(url).origin, baseURL)
  const BASE = `${ORIGIN}/?source=http`
  const stamp = Date.now().toString(36)
  const timedTitle = `冒烟定时${stamp}`
  const allDayTitle = `冒烟全天${stamp}`
  const username = `smoke${stamp}`
  const password = 'smoke-pass-1234'

  const checks = []
  const log = (s) => checks.push(s)
  const fail = (msg) => {
    throw new Error(`❌ 冒烟失败（${username}）：${msg}`)
  }

  /** 等真实写入响应；界面立即关闭仍须单独断言，不能靠延时猜成功。 */
  const write = async (method, path, action) => {
    const response = page.waitForResponse((res) =>
      res.request().method() === method && res.url().split('?')[0] === `${ORIGIN}${path}`,
      { timeout: 30000 },
    )
    await action()
    const res = await response
    if (!res.ok()) fail(`${method} ${path} → ${res.status()}：${await res.text()}`)
    return res.json()
  }
  const read = async (path) => {
    const res = await page.request.get(`${ORIGIN}${path}`)
    if (!res.ok()) fail(`GET ${path} → ${res.status()}：${await res.text()}`)
    return res.json()
  }

  /** 在指定区域里检查可见文字，月历摘要与当天详情不能混着计数。 */
  const countText = (text, scope = page.locator('body')) =>
    scope.evaluate((el, t) => el.innerText.split(t).length - 1, text)

  const goTab = async (name) => {
    await page.getByRole('button', { name, exact: true }).click()
    await page.waitForTimeout(800)
  }

  const dayPanel = page.locator('[data-split-detail] [role="region"], dialog[open]')
  /** 在月格的日期区打开当天，避开覆盖在中央的事项摘要按钮。 */
  const pickDay = async (offset) => {
    // 桌面保留右栏并直接切换左侧日期；窄屏先关闭模态详情。
    if (await page.locator('dialog[open]').count()) await page.keyboard.press('Escape')
    const today = new Date()
    const day = new Date(today)
    day.setDate(day.getDate() + offset)
    const iso = [day.getFullYear(), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0')].join('-')
    await page.getByRole('button', { name: '回到今天', exact: true }).click()
    const delta = (day.getFullYear() - today.getFullYear()) * 12 + day.getMonth() - today.getMonth()
    for (let i = 0; i < Math.abs(delta); i++) {
      await page.getByRole('button', { name: delta > 0 ? '下个月' : '上个月', exact: true }).click()
    }
    // role 查询排除正在离场且 aria-hidden／inert 的月份。
    const cell = page.getByRole('button', { name: new RegExp(`^${iso}，`) })
    await cell.waitFor({ timeout: 10000 })
    await cell.click({ position: { x: 12, y: 12 } })
    await dayPanel.waitFor({ timeout: 10000 })
    await dayPanel.getByRole('heading', { name: new RegExp(`^${iso} `) }).waitFor({ timeout: 10000 })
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

    const saved = write('POST', '/api/v1/events', () =>
      page.getByRole('button', { name: '保存', exact: true }).click(),
    )
    // 「点确认立刻关弹窗」是 2026-09-17 的定案，所以这里不该等太久
    await page
      .getByRole('button', { name: '保存', exact: true })
      .waitFor({ state: 'detached', timeout: 5000 })
      .catch(() => fail('点了保存之后弹窗没有关闭（「立刻关」这条定案被破坏了）'))
    return (await saved).event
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
    const saved = write('POST', '/api/v1/events', () =>
      page.getByRole('button', { name: '保存', exact: true }).click(),
    )
    await page
      .getByRole('button', { name: '保存', exact: true })
      .waitFor({ state: 'detached', timeout: 5000 })
      .catch(() => fail('点了保存之后弹窗没有关闭'))
    return (await saved).event
  }

  // ── 0. 独立账号注册，拒绝复用任何已有会话 ─────────────────────────────
  log(`打开 ${BASE}`)
  page.setDefaultTimeout(15000)
  await page.setViewportSize({ width: 1440, height: 960 })
  await page.goto(BASE)
  await page.waitForTimeout(1500)

  const before = await page.request.get(`${ORIGIN}/api/v1/auth/me`)
  if (before.status() === 200) fail('当前浏览器已有登录会话，请新建独立会话再跑，禁止污染已有账号')
  if (before.status() !== 401) fail(`检查会话 → ${before.status()}：${await before.text()}`)
  await page.getByRole('button', { name: '注册', exact: true }).waitFor({ timeout: 10000 })
  log(`注册独立账号 ${username}`)
  await page.getByRole('button', { name: '注册', exact: true }).click()
  await page.getByLabel('用户名').fill(username)
  await page.getByLabel('密码').fill(password)
  const registered = await write('POST', '/api/v1/auth/register', () =>
    page.getByRole('button', { name: '注册并登录' }).click(),
  )
  log(`测试账号 ${JSON.stringify(registered.user)}（收尾仅按此账号精确清理）`)

  // 进到应用才说明**真的连上了后端**（bug 1 就是死在这一步）
  await page.getByRole('button', { name: '今天', exact: true }).waitFor({ timeout: 20000 })
  log('✅ 已进入应用（说明前端连上了后端）')

  // ── 1. 定时日程：今天页与日历页各出现一次 ──────────────────────────────
  await goTab('今天')
  const timedEvent = await createEvent(timedTitle, false)

  let n = await countText(timedTitle)
  if (n !== 1) fail(`定时日程在今天页出现了 ${n} 次，应该是 1 次`)
  log('✅ 定时日程：今天页 1 次')

  await goTab('日历')
  await pickDay(0)
  n = await countText(timedTitle, dayPanel)
  if (n !== 1) fail(`定时日程在日历页出现了 ${n} 次，应该是 1 次`)
  log('✅ 定时日程：当天安排 1 次')
  await page.keyboard.press('Escape')

  // ── 2. 全天日程：两个页面都只能出现一次 ───────────────────────────────
  //    ⚠️ 这是 2026-09-17 那个 bug 的回归点：今天页原来把全天日程同时给了
  //    「全天标签行」和「下方列表」，于是同一条被画了两遍。
  await goTab('今天')
  const allDayEvent = await createEvent(allDayTitle, true)

  n = await countText(allDayTitle)
  if (n !== 1) fail(`全天日程在今天页出现了 ${n} 次，应该是 1 次（重复渲染的 bug 回来了）`)
  log('✅ 全天日程：今天页 1 次')

  await goTab('日历')
  await pickDay(0)
  n = await countText(allDayTitle, dayPanel)
  if (n !== 1) fail(`全天日程在日历页出现了 ${n} 次，应该是 1 次`)
  log('✅ 全天日程：当天安排 1 次')
  await page.keyboard.press('Escape')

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
    if (!Array.isArray(j.instances)) throw new Error('日程接口没有返回 instances 数组')
    const list = j.instances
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
  /** 当天列表 → 右侧事项详情 → 同位编辑；桌面只有一个详情 region。 */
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
    await dayPanel.getByRole('button', { name: '编辑', exact: true }).click()
    await dayPanel.getByLabel('标题').waitFor({ timeout: 10000 })
    return dayPanel
  }

  await goTab('今天')
  const repeatEvent = await createDailyEvent(repeatTitle)
  if ((await countText(repeatTitle)) !== 1) fail('新建的每天重复日程没有出现在今天页')
  log('✅ 每天重复的日程建出来了')

  await goTab('日历')
  await pickDay(1)
  if ((await countText(repeatTitle, dayPanel)) !== 1) fail('明天的当天安排应该能看到这条日程')

  let dialog = await openSeriesFromDayPanel()
  await write('POST', `/api/v1/events/${repeatEvent.id}/occurrence`, () =>
    dialog.getByRole('button', { name: '删除这一次', exact: true }).click(),
  )
  await pickDay(1)
  await dayPanel.locator('li').getByRole('button', { name: repeatTitle })
    .waitFor({ state: 'detached', timeout: 10000 })
  if ((await countText(repeatTitle, dayPanel)) !== 0) {
    fail('「这一次不上了」之后，那一天不该还显示它')
  }
  log('✅ 这一次不上了：它从日历上消失了')

  await pickDay(2)
  dialog = await openSeriesFromDayPanel()
  await dialog.getByText('已取消', { exact: true }).waitFor()
  if ((await dialog.getByText('已取消', { exact: true }).count()) === 0) {
    fail('编辑弹窗里没有「已取消」那一行 —— 被取消的那一次看不见，就没有办法恢复')
  }
  await dialog.getByRole('button', { name: /^1 条/ }).click()
  await page.waitForTimeout(400)
  await write('DELETE', `/api/v1/events/${repeatEvent.id}/occurrence`, () =>
    dialog.getByRole('button', { name: '恢复', exact: true }).click(),
  )
  await dialog.getByText('已取消', { exact: true }).waitFor({ state: 'detached' })
  if ((await dialog.getByText('已取消', { exact: true }).count()) !== 0) {
    fail('点了「恢复」之后，「已取消」那一行还在')
  }
  log('✅ 弹窗里看得见被取消的那一次，恢复之后它消失了')

  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await page.waitForTimeout(600)
  await pickDay(1)
  await dayPanel.locator('li').getByRole('button', { name: repeatTitle }).waitFor()
  if ((await countText(repeatTitle, dayPanel)) !== 1) fail('恢复之后，那一天应该又能看到它了')
  log('✅ 恢复之后它回到了日历上')

  // ── 5. 待办：新建 → 同位编辑 → 完成留行 → 历史区恢复 → 删除 ────────────
  await page.keyboard.press('Escape')
  await goTab('待办')
  const taskTitle = `冒烟待办${stamp}`
  const editedTaskTitle = `${taskTitle}已编辑`
  const taskPanel = page.getByRole('dialog')
  const taskRow = (title) => page.locator('main li').filter({
    has: page.getByRole('button', { name: title, exact: true }),
  })
  const openTask = async (title) => {
    await taskRow(title).getByRole('button', { name: title, exact: true }).click()
    await taskPanel.getByRole('heading', { name: '待办详情', exact: true }).waitFor()
    if ((await taskPanel.count()) !== 1) fail('待办详情不应叠加多个 dialog')
  }

  await page.getByRole('button', { name: '新建待办', exact: true }).click()
  await taskPanel.getByRole('textbox', { name: '要做什么', exact: true }).fill(taskTitle)
  const { task: createdTask } = await write('POST', '/api/v1/tasks', () =>
    taskPanel.getByRole('button', { name: '保存', exact: true }).click(),
  )
  await taskPanel.waitFor({ state: 'detached' })
  await taskRow(taskTitle).waitFor()

  await openTask(taskTitle)
  await taskPanel.getByRole('button', { name: '编辑', exact: true }).click()
  await taskPanel.getByRole('textbox', { name: '要做什么', exact: true }).fill(editedTaskTitle)
  await taskPanel.getByRole('textbox', { name: '地点（可空）', exact: true }).fill('冒烟测试地点')
  await taskPanel.getByRole('textbox', { name: '备注（可空）', exact: true }).fill('待办持久化验收')
  await write('PATCH', `/api/v1/tasks/${createdTask.id}`, () =>
    taskPanel.getByRole('button', { name: '保存', exact: true }).click(),
  )
  await taskPanel.getByRole('heading', { name: '待办详情', exact: true }).waitFor()
  await taskPanel.getByText('冒烟测试地点', { exact: true }).waitFor()
  await taskPanel.getByText('待办持久化验收', { exact: true }).waitFor()
  log('✅ 待办编辑后回到同一详情，显示新地点与备注')

  await write('PATCH', `/api/v1/tasks/${createdTask.id}`, () =>
    taskPanel.getByRole('button', { name: '完成', exact: true }).click(),
  )
  await taskPanel.getByText('已完成', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await taskPanel.waitFor({ state: 'detached' })
  if ((await taskRow(editedTaskTitle).getAttribute('data-finished')) !== 'done') {
    fail('刚完成的待办没有留在原分组')
  }
  if (!(await taskRow(editedTaskTitle).getByRole('checkbox').isChecked())) {
    fail('完成后原行没有勾选')
  }

  // 刷新强制重新读取服务端；只看乐观结果不能证明写入成功。
  const reloadedTasks = page.waitForResponse((res) =>
    res.url().split('?')[0] === `${ORIGIN}/api/v1/tasks` && res.request().method() === 'GET',
  )
  await page.reload()
  await goTab('待办')
  if (!(await reloadedTasks).ok()) fail('刷新待办时服务端读取失败')
  if ((await taskRow(editedTaskTitle).count()) !== 0) fail('重新进入后完成项仍留在原分组')
  await page.getByRole('button', { name: /^已完成 \/ 已取消（/ }).click()
  await taskRow(editedTaskTitle).waitFor()
  await openTask(editedTaskTitle)
  await taskPanel.getByText('冒烟测试地点', { exact: true }).waitFor()
  await taskPanel.getByText('待办持久化验收', { exact: true }).waitFor()
  await taskPanel.getByText('已完成', { exact: true }).waitFor()
  await write('PATCH', `/api/v1/tasks/${createdTask.id}`, () =>
    taskPanel.getByRole('button', { name: '恢复待办', exact: true }).click(),
  )
  await taskPanel.getByText('未完成', { exact: true }).waitFor()
  await taskPanel.getByRole('button', { name: '删除…', exact: true }).click()
  await write('DELETE', `/api/v1/tasks/${createdTask.id}`, () =>
    taskPanel.getByRole('button', { name: '确认删除', exact: true }).click(),
  )
  await taskPanel.waitFor({ state: 'detached' })
  await taskRow(editedTaskTitle).waitFor({ state: 'detached' })
  log('✅ 待办完成留行，刷新后进入历史区，可打开、恢复并删除')

  // ── 6. 目标：创建 → 原行记录 → 编辑 → 刷新 → 删除 ────────────────────
  await goTab('目标')
  const goalTitle = `冒烟目标${stamp}`
  const editedGoalTitle = `${goalTitle}已编辑`
  const goalPanel = page.getByRole('dialog')
  const goalRow = (title) => page.getByRole('article', { name: title, exact: true })
  await page.locator('main header').getByRole('button', { name: '新建目标', exact: true }).click()
  await goalPanel.getByLabel('目标', { exact: true }).fill(goalTitle)
  await goalPanel.getByLabel('说明', { exact: true }).fill('目标持久化验收')
  await goalPanel.getByLabel('按数值衡量').check()
  await goalPanel.getByLabel('目标值', { exact: true }).fill('20')
  await goalPanel.getByLabel('单位', { exact: true }).fill('本')
  const { goal } = await write('POST', '/api/v1/goals', () =>
    goalPanel.getByRole('button', { name: '保存', exact: true }).click(),
  )
  await goalPanel.waitFor({ state: 'detached' })
  await goalRow(goalTitle).getByRole('button', { name: '记录进度', exact: true }).click()
  await goalRow(goalTitle).getByLabel('当前值', { exact: true }).fill('7')
  await write('PATCH', `/api/v1/goals/${goal.id}`, () =>
    goalRow(goalTitle).getByRole('button', { name: '保存', exact: true }).click(),
  )
  await goalRow(goalTitle).getByRole('button', { name: goalTitle, exact: true }).click()
  await goalPanel.getByRole('button', { name: '编辑', exact: true }).click()
  await goalPanel.getByLabel('目标', { exact: true }).fill(editedGoalTitle)
  await write('PATCH', `/api/v1/goals/${goal.id}`, () =>
    goalPanel.getByRole('button', { name: '保存', exact: true }).click(),
  )
  await page.keyboard.press('Escape')
  await page.reload()
  await goTab('目标')
  await goalRow(editedGoalTitle).waitFor()
  const persistedGoal = (await read('/api/v1/goals')).goals.find((row) => row.id === goal.id)
  if (persistedGoal?.currentValue !== 7 || persistedGoal.title !== editedGoalTitle ||
      persistedGoal.description !== '目标持久化验收' || persistedGoal.targetValue !== 20) {
    fail(`目标刷新后字段不一致：${JSON.stringify(persistedGoal)}`)
  }
  await goalRow(editedGoalTitle).getByRole('button', { name: editedGoalTitle, exact: true }).click()
  await goalPanel.getByRole('button', { name: '删除…', exact: true }).click()
  await write('DELETE', `/api/v1/goals/${goal.id}`, () =>
    goalPanel.getByRole('button', { name: '确认删除', exact: true }).click(),
  )
  await goalPanel.waitFor({ state: 'detached' })
  await goalRow(editedGoalTitle).waitFor({ state: 'detached' })
  if ((await read('/api/v1/goals')).goals.some((row) => row.id === goal.id)) fail('目标删除未持久化')
  log('✅ 目标创建、记录、编辑、刷新持久化与删除')

  // ── 7. 日程：同位编辑 → 刷新详情 → 删除，并清理另外两条系列 ───────────
  await goTab('今天')
  const editedTimedTitle = `${timedTitle}已编辑`
  const timedRow = page.locator('main li').filter({
    has: page.getByRole('button', { name: timedTitle }),
  })
  await timedRow.getByRole('button', { name: timedTitle }).click()
  await dayPanel.getByRole('button', { name: '编辑', exact: true }).click()
  await dayPanel.getByLabel('标题').fill(editedTimedTitle)
  const savedTimed = write('PATCH', `/api/v1/events/${timedEvent.id}`, () =>
    dayPanel.getByRole('button', { name: '保存', exact: true }).click(),
  )
  await dayPanel.getByRole('heading', { name: '日程详情', exact: true }).waitFor({ timeout: 5000 })
  await savedTimed
  await dayPanel.getByText(editedTimedTitle, { exact: true }).waitFor()
  const preparationTitle = `冒烟准备${stamp}`
  await dayPanel.getByRole('button', { name: '＋ 添加准备', exact: true }).click()
  await dayPanel.getByLabel('标题').fill(preparationTitle)
  const { event: preparation } = await write('POST', '/api/v1/events', () =>
    dayPanel.getByRole('button', { name: '保存', exact: true }).click(),
  )
  if (preparation.parentEventId !== timedEvent.id || preparation.type !== 'preparation') {
    fail('新建准备时段没有关联到当前日程')
  }
  await dayPanel.getByRole('heading', { name: '日程详情', exact: true }).waitFor()
  await dayPanel.getByText(preparationTitle, { exact: true }).waitFor()
  await page.reload()
  await goTab('日历')
  await pickDay(0)
  await dayPanel.locator('li').getByRole('button', { name: editedTimedTitle }).click()
  await dayPanel.getByText(editedTimedTitle, { exact: true }).waitFor()
  await dayPanel.getByText(preparationTitle, { exact: true }).waitFor()
  await dayPanel.getByRole('button', { name: '删除…', exact: true }).click()
  await write('DELETE', `/api/v1/events/${timedEvent.id}`, () =>
    dayPanel.getByRole('button', { name: '确认删除', exact: true }).click(),
  )
  await pickDay(0)
  await dayPanel.locator('li').getByRole('button', { name: editedTimedTitle })
    .waitFor({ state: 'detached' })
  if ((await countText(editedTimedTitle, dayPanel)) !== 0) fail('日程删除后仍显示')
  await dayPanel.locator('li').getByRole('button', { name: preparationTitle })
    .waitFor({ state: 'detached' })
  for (const event of [allDayEvent, repeatEvent]) {
    const entry = event.isAllDay
      ? dayPanel.getByRole('button', { name: `全天：${event.title}`, exact: true })
      : dayPanel.locator('li').getByRole('button', { name: event.title })
    await entry.click()
    await dayPanel.getByRole('button', { name: '删除…', exact: true }).click()
    await write('DELETE', `/api/v1/events/${event.id}`, () =>
      dayPanel.getByRole('button', { name: event.rrule === null ? '确认删除' : '删除这条系列', exact: true }).click(),
    )
    await pickDay(0)
  }
  const remaining = await read('/api/v1/events?from=2020-01-01T00:00:00.000Z&to=2030-01-01T00:00:00.000Z')
  if (remaining.instances.length !== 0 || (await read('/api/v1/tasks')).tasks.length !== 0) {
    fail('日程或待办删除未持久化')
  }
  log('✅ 日程编辑、准备时段关联、刷新跨页面一致及级联删除，测试业务数据均已移除')

  // ── 8. 退出 → 刷新仍未登录 → 重新登录 → 设置读取 → 再次退出 ──────────
  await page.keyboard.press('Escape')
  await goTab('设置')
  await write('POST', '/api/v1/auth/logout', () =>
    page.getByRole('button', { name: '退出登录', exact: true }).click(),
  )
  await page.getByLabel('用户名').waitFor()
  await page.reload()
  await page.getByLabel('用户名').waitFor()
  if ((await page.request.get(`${ORIGIN}/api/v1/auth/me`)).status() !== 401) {
    fail('退出后服务端会话仍有效')
  }
  await page.getByLabel('用户名').fill(username)
  await page.getByLabel('密码').fill(password)
  await write('POST', '/api/v1/auth/login', () =>
    page.getByRole('button', { name: '登录', exact: true }).last().click(),
  )
  await goTab('设置')
  await page.getByText(username, { exact: true }).waitFor()
  const credentials = await read('/api/v1/credentials/fudan')
  if (credentials.credential.configured) fail('独立测试账号不应出现其他账号的凭据')
  await write('POST', '/api/v1/auth/logout', () =>
    page.getByRole('button', { name: '退出登录', exact: true }).click(),
  )
  log('✅ 退出吊销会话、刷新、重新登录、设置读取及再次退出')

  log('')
  log('🎉 冒烟测试全部通过')
  return { username, userId: registered.user.id, checks }
}
