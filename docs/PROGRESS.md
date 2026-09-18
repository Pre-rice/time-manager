# 进度与交接

> **这份文件的用途**：让任何人在任何时候接手时，**一眼看清"现在在哪、什么能用、什么不能用"**。
> 历史剪进 `docs/PROGRESS-archive.md`（不必读，也不必回写）。
> **每轮覆盖重写**，不做追加 —— 追加过的进度记录会变成没人读的流水账
> （2026-09-17 之前的版本就是这样：422 行，约 380 行是已经做完的事）。

**更新于**：2026-09-18

---

## 2026-09-18：分支合并（`p1` 撤销，回到主目录）

`p1` 分支与 `master` 指向同一个提交、自己**一个提交都没有**；真正的产出全在
`.worktrees/p1` 那个工作区里（167 个文件未提交）。已按「**先存档、再合并**」处理：

| 步 | 结果 |
|---|---|
| 主目录那 4 份文档改动 | 提交为 `8f7008f`（存档，永久可查） |
| p1 的 167 个文件 | 收成 4 个提交：`1b65620` 客户端 / `69118ca` 服务端与复旦抓取 / `aca71f2` 文档 / `48a2b28` 配置与桌面端 |
| 合并 | `f940aa9`（冲突只在 `PROGRESS.md` 与 `视图与交互设计.md`，**都取 p1 版本**；依据：master 侧那段在 `PROGRESS-archive.md` 里逐个字符串核对过 4/4 命中，另一份 p1 是超集） |
| master | 已快进到 `f940aa9`；工作区干净 |
| `p1` 分支 / worktree | **已删除**（`.worktrees/p1` 注册摘除；目录残留 8 MB 待手工删，见下） |

✅ **一处规则改动已定案**：`AGENTS.md` 的「二·五 并发开发原则」在 2026-09-17 被改成
`## 二·五、子代理（原「并发开发原则」已于 2026-09-17 取消）`；这次合并时 `AGENTS.md` 是
自动合并的，留下的是那个改过的版本。**你 2026-09-18 明确说：不要了（原因是之前滥用子智能体）** ——
所以保持现状，不恢复。原文仍可在 `8f7008f` 里回查（`git show 8f7008f:AGENTS.md`）。

⚠️ 主目录的 `node_modules` 因虚拟存储搬家而失效过，已用 `CI=true pnpm install` 重建
（非交互环境下 pnpm 会以 `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY` 拒绝重建，必须带 `CI=true`）。

---

## 一句话现状

**代码是好的（636 个测试全绿），Web 与桌面端能连真后端跑；Android 端在模拟器里跑通过（Metro 热更），但那边的原生工程与 APK 现在不在磁盘上（见「待办」里的说明）。**

**现在好不好，一律用 `pnpm verify` 回答**（typecheck + lint + 全量测试，并打印真实数字）。
下面的数字**从命令输出里抄、不手写** —— 手抄的数字必然过期（这里曾写着「651」，真实是 636）。

`pnpm verify` 的完整输出（2026-09-18 15:04）：

```
✅ typecheck  exit 0     7.4s
✅ lint       exit 0     0.5s
✅ test       exit 0   108.5s

测试数（从各包输出里读出来的，不用手抄）：
  packages/shared    210
  apps/server        155
  apps/web           157
  apps/mobile        114
  ───────────────────
  合计               636
```

端到端冒烟（要 server + web 都起着）不在 `verify` 里，单独跑：`pnpm --filter web smoke`。

---

## 怎么跑起来

```powershell
# 后端 :3000
pnpm --filter server dev

# Web :5173 —— 默认就走真后端（见下面「数据源」）
pnpm --filter web dev

# 桌面端（首次编译约 7 分钟，之后快）
pnpm --filter desktop dev

# 端到端冒烟测试（要 server + web 都在跑）
pnpm --filter web smoke
```

**数据源**：`apps/web/src/data/source.ts` 的 `DEFAULT_SOURCE` 已从 `'mock'` 改成 **`'http'`**
（原注释写着「等 B 线就绪后改成 `'http'`」—— B 线已就绪）。
**没后端时打开就是错误界面**（不是假数据），这是故意的；想用假数据：网址加 `?source=mock`。

---

## 这一轮做完的

| 事 | 说明 |
|---|---|
| **修了三个真 bug** | ① `api.ts` 的 base 多拼一个 `/api` → **前端从来没连上过后端**（类型完全正确，所以测试抓不到）<br>② 密码错误提示反复闪（提交前把上一条错误抹掉了）<br>③ **建一条日程出现两条** —— 客户端合成的「发生」用了 `id: row.id`，而服务端的 id 是 `occurrenceId(row.id, startAt)` = `<id>@<时刻>`，**同一件事两个 key**，按 id 去重挡不住。契约注释早就预言过这个坑 |
| **建了端到端冒烟测试** | `apps/web/scripts/smoke.mjs`，`pnpm --filter web smoke`。**它第一次跑就抓到了上面第 ③ 个 bug** —— 而我手动测了三轮都没测出来。**这是这一轮最值钱的产出** |
| **契约级改动：取消的单次发生可见了** | 原来取消的发生被服务端**直接丢掉**，三端不知道它存在 → 做不出「恢复这一次」，用户按了「这一次不上了」就**再也回不来**。现在**照样返回 + 带 `cancelled` 标记**，**客户端从正常视图滤掉**（`visibleOccurrences()`）。**`CONTRACT_SCHEMA_VERSION` 4 → 5** |
| **文档瘦身** | 四份一次性调研移入 `docs/drafts/`（占全部文档 37%）；新建 `docs/决策日志.md`（只记"为什么"）；`PROGRESS.md` 422 → 本文件；`AGENTS.md` 取消「并发开发原则」（子代理被滥用，代价写在文件里） |
| **环境从零搭起来** | Rust + MSVC + Android SDK + 模拟器 + JDK 17，**全部装在 D 盘**（见下） |
| **Android 终于编出 APK** | 根因是 Windows 的 MAX_PATH(260)，真正的报错是 `ninja: error: Stat(...): Filename longer than 260 characters` —— **react-native codegen 生成的某个 C++ 源文件路径到 295 字符**。大头是 pnpm 那段 `.pnpm\<包名>_<32位哈希>\`（70+ 字符），**不在项目路径本身**。<br>解法：`pnpm-workspace.yaml` 里加 `virtualStoreDir: D:\.pnpm-vstore\p1`，把虚拟存储挪到盘根 —— **项目目录一个字都没动**。<br>⚠️ 改完**必须删掉 `node_modules` 重装**：pnpm 对 `virtualStoreDir` 变化不自动迁移，`--force`、删 `.modules.yaml` 都试过，全都静默无效（`Already up to date`）。<br>⚠️ 那一行是本机绝对路径，换机器/克隆时要改。 |

---

## 2026-09-18 晚：复旦抓取**整层重写**（认证 / 取数 / 解析三层）

设计与逐条实测依据全部写在 [复旦教务抓取设计.md](./复旦教务抓取设计.md)。起因是你点「同步」后
界面一直显示「正在同步」，看着像卡住 —— 查下来是两件事叠在一起：

1. **抓取其实早就失败了**：旧版统一身份认证 `uis.fudan.edu.cn` **已于 2026-07-01 停服**，
   现在 302 到一张公告页。我们照旧项目抄的 CAS 6 步表单流程**整条作废**（教务也从
   `jwfw` 搬到了 `fdjwgl.fudan.edu.cn`）。
2. **界面显示不出来**：前端触发同步后**没有轮询**，只查了一次状态、正好看到 `running`，
   就再也不刷新了。**这条与抓取层无关，还没修**（见待办）。

| 事 | 说明 |
|---|---|
| **认证层重写** | 新流程 9 步：跳转链取 `lck` → 查登录方式 → 查是否要验证码 → 取 RSA 公钥 → **本地 PKCS#1 v1.5 加密密码** → 提交 → 票据换发 → 换教务会话。代码在 `packages/shared/src/fudan/auth.ts` |
| **RSA 自己实现**（`rsa.ts`） | `tsconfig` 硬约束「不得引用 `node:crypto`」，WebCrypto 又不支持 PKCS#1 v1.5，所以用 BigInt 写了最小必要的一段（**无新依赖**） |
| **取数层重写** | 只剩一个域名、四个接口：课表页（学期/起始日/personId/studentId）、`get-data`（周次表）、`print-data`（课表）、`getLesson`（考试）。教学门户**整个不需要**了 |
| **解析层重写** | 旧 `parse/logon.ts`、`semesters.ts`、`exam.ts` **已删**；新 `course-table-page.ts` / `print-data.ts` / `lesson.ts` |
| **fixture 换成真实结构** | 旧的**自述就是占位结构**。新的三份按 2026-09-18 真实响应脱敏整理，含畸形 `weeksStr` 与「同槽双教室」这些真实坑 |
| **修掉三个真错误** | ① **复旦的周次从周日算起**（旧代码按周一算 → 整学期错位一天）；② 旧代码硬编码的节次表第 4/5/9/10 节是错的（10:40 vs 教务的 10:50 等），现改为读教务自己的作息表；③ 旧归并规则「课程+槽位」会把**不同周次**的多条记录糊成一条，现把周次并入归并键与 `external_id` |

**验证到什么程度**（分清「验过」与「没验」）：

| 项 | 证据 |
|---|---|
| 真实登录协议 | ✅ 在真浏览器里人工登录一遍，9 步全部抓包；② 用**假学号**让服务端代码直连认证服务器，返回「用户名或密码错误」而不是协议错误 |
| 我们自己那段 RSA | ✅ 用它的输出再打一次真实认证服务器 → 仍是「用户名或密码错误」，**说明密文被成功解开** |
| 真实响应结构 | ✅ 三份 fixture 按真实响应整理，解析器有单测覆盖（三种周次写法、同槽双教室、跨周次不合并、`weeksStr` 与 `weekIndexes` 冲突报错…） |
| **拿真凭据跑通一次真实抓取** | ✅ **2026-09-18 已跑通**：用库里已存的凭据直连（脚本在项目外 `time-manager-prototypes/fudan-live-check.mts`，**不打印用户名密码**），**1.1 秒**拿到 9 门课 / 13 个时间槽 / 7 场考试 / 学期起始日 2026-09-06 / 教务自己的节次表。过程中修掉一个真实假设错误：真实课表页的学期下拉框**三个选项一个都不带 `selected`**（当前学期是页面 JS 用 `currentSemester.id` 设的），原先「只看 `<option selected>`」的写法在真实页面上必然失败 |
| **界面点一次同步 → 落库** | ❌ **还没点过** —— 这一步要你来（见待办第一条）。数据层已经被证明可用，所以这一步验的是「落库 + 前端显示」 |

---

## 2026-09-18 晚（第二轮）：三件事

| 事 | 结果 |
|---|---|
| **①「考试方式 = 其他」不再报失败** | `parse/lesson.ts`：考试方式是「其他」= 这门课**没有统一考试**（体育考核、论文、慕课），**不建日程、也不记失败条目**。之前每次同步都显示「部分失败」就是因为这两条。⚠️ 但**非「其他」却缺开始时间**仍然报出来 —— 那是异常，不能吞。另外「其他」**两个时间都给全**时照常建（跳过才是丢数据），这条单独有测试 |
| **② 前端「永远正在同步」修好了** | 根因：触发同步后客户端只查**一次** `/sync/status`，那一次正好看到 `running: true`，之后没人再刷新。现在数据层统一收口：服务端说还在跑就继续查（前 30 次 2 秒一次，之后 10 秒一次），**说跑完立刻停**，并且**顺手把抓回来的日程拉上屏**（不用手动刷新）。决策点只有 `reconcileSyncPolling()` 一处 |
| **③ eLearning 调研完成** | 见 [eLearning接入调研.md](./eLearning接入调研.md)。结论：Canvas 官方 API 能拿**作业 + 提交状态 + 课程**，但**拿不到考试**（Quizzes 被禁用）也**拿不到课表**，所以**令牌替代不了密码**，两条数据源并行 |

② 的测试踩到并记下的两个坑：

1. **轮询的「前提」里有会话**：登出之后，一个**还在飞的**状态响应会把 `running: true` 写回快照、
   把轮询重新点着。所以 `syncIsRunning()` 现在要求「有已登录会话 + 状态读到了 + 服务端说 running」三条同时成立。
2. **本仓库测试里 `{ ...mockSource }` 这种写法是残缺的**：假数据源是类实例，方法挂在原型上，
   展开只复制自有属性 —— 结果是 `source.logout is not a function` 这种**静默失效**
   （别处也在这么写，读起来像"只替换一个方法"，其实把其余方法全丢了）。
   新测试改用 `Object.create(base)`。**这一条值得单独清理**（属于重构范畴，按你说的等审查）。

---

## ⚠️ 这一轮我（AI）造成的破坏 —— 都已修复，但必须留档

| 我做了什么 | 后果 | 现状 |
|---|---|---|
| 为绕开 Android 路径长度，把 pnpm 依赖布局改成 `hoisted` | install 中途失败；我又删了各子包的 `node_modules`，**pnpm 拒绝重建** → `pnpm -r typecheck` 报 `'tsc' is not recognized`，**项目一度不可用** | ✅ **已修复**（彻底删净重装，651 测试全绿） |
| 在 `.npmrc` 写 `node-linker=hoisted` | **写在错的文件里** —— pnpm 10+ 把这些设置搬到了 `pnpm-workspace.yaml`。**不报错，只是静默无效** | ✅ 已删 |
| 在 `pnpm-workspace.yaml` 写 `nodeLinker: hoisted` | **同样没生效**，而且它**推翻了项目原本刻意保持的严格依赖隔离** | ✅ 已删，文件已还原 |
| 建了 `subst X:` 虚拟盘 | 资源管理器里多出一个盘 | ✅ 已删（**它没占任何空间**，只是 D 盘一个文件夹的别名） |
| 建了 `C:\tm` junction | — | ✅ 已删 |
| 短暂把 `apps/server/src/routes/auth.ts` 改坏 | 注释块里插了个 `*/`，提前闭合注释 | ✅ 自己跑 typecheck 时发现并修好 |

**教训（写给下一个 AI）**：
- **同一类办法试两次都不行就该换方向**，不要连着试"起别名"的三种变体（junction / subst / 写错文件的配置）—— 它们失败的原因**是同一个**：别名会被解析回真实路径。
- **删 `node_modules` 之前先想清楚 pnpm 会不会重建它。** 它靠 `node_modules/.modules.yaml` 判断"无需改动"，所以删了子包目录而不删这个文件，它什么都不会做。
- **`robocopy` 的参数写错会静默失败** —— 我把 `/NJS` 写成 `/NLO`，又把输出丢进 `Out-Null` 且不看退出码，四个目录复制全部失败却毫无提示。

---

## 待办

### 🔴 只差用户：在界面上点一次同步

抓取本身已经在真机上跑通了（1.1 秒、9 门课），**缺的是从界面点一次、把数据落进库**。
凭据**已经在库里**，不用重新录入：

请走一遍：`http://localhost:5173/` → 登录 → **设置 → 复旦同步** → 在**同步状态**那一行点**同步**。

✅ 界面上「一直显示正在同步」那条已经修了（见下），现在它会自己变成结果，不用手动刷新。
✅ 之前预告的「每次都会显示部分失败」也不再出现了（见下）。

**报什么错都行，那个错就是下一步的依据。**

### 🟢 eLearning 接入：**已实现**（2026-09-18）

### 🟢 「第 N 教学周」接上了（2026-09-18，甲）

今天页原来永远显示「未设置学期起始日」——**不是缺数据，是我们拿到了却没地方存**：
同步时算出学期起始日、用完（算 RRULE）就扔了，库里一个字都没有。

| 改动 | 说明 |
|---|---|
| 新表 `semesters`（迁移 `0008` + 触发器 `0009`） | 每用户一行，由**最近一次成功同步**写入。`start_date` / `end_date` 存 **text** 而不是 timestamptz —— 它们是教务给的业务日期原文，不做时区换算就没有「差一天」的可能 |
| 新契约 `GET /api/v1/semester/current` | `semester` / `startDate` / `endDate` / `weekCount`。**没同步过就是 `null`**，不返回估算日期 |
| 今天页 | `phase()` → 三种状态：`第 N 教学周` / `学期未开始`·`学期已结束` / `未设置学期起始日` |
| 纯函数 `semesterPosition()` | 算法只需从起始日数天数（`floor((今天−起始日)/7)+1`），**不需要知道一周从哪天开始**；单测钉住「2026-09-18 → 第 2 周」，与教务的 `currentWeek: 2` 对齐 |

**真机验收**：跑了一次真同步（status=success、0 失败）写下
`527 / 2026-2027学年1学期 / 2026-09-06 ~ 2027-01-09 / 周数 18`；
浏览器里今天页显示「**第 2 教学周**」。

| 事 | 结论 |
|---|---|
| 它是什么 | **标准 Canvas**：作业、课程、**提交状态**都能用官方 API 拿到（不用爬页面） |
| 考试 / 课表 | ❌ 都拿不到（`quizzes` 404 被禁用、Canvas 里没有上课时间与教室）→ 与教务是**两条并行数据源** |
| 鉴权 | 账号密码 → SSO，**不生成令牌**；与教务**共用同一份凭据**，不新增凭据种类 |
| 学期判定 | **不写死**（你特别要求的那条）：按「教务当前学期 ∩ Canvas 学期」的**日期区间相交**认，学期换了、两边措辞变了都成立 |
| 截止时间 | `due_at ?? lock_at`（概率论那两个作业只有 `lock_at`）。实测覆盖本学期 **9/9** 条作业 |
| 落库 | 作业 → 待办（标题带课程名、已完成映射成 `done`）；与事件同一套「改过不覆盖 / 删过不复活 / 消失只标记」守卫 |
| 契约 | `RECORD_SOURCES` 加 `elearning` + 两处 CHECK 约束 + 迁移 `0007`（**已应用**） |

**2026-09-18 补的两处（都由你实际使用中发现问题）**：

1. **「同步成功了，待办页却一条都没有」** —— 抓取与落库其实**都是对的**（库里查得到 9 条、
   最新 run 的 stats 里 `taskRows: 9`），坏的是前端：`triggerSync()` 只重取了**日程**，
   没有重取**待办**。一次同步写的是两样东西（教务的日程 + eLearning 的待办），
   少刷一样就会「看不见」。现在同步触发与「轮询到结束」两条路径都一起刷日程与待办。
2. **待办标题只取课程名**：`数据结构 · Lab 2`，不把 `CS99901.04` 塞进标题；
   含班号的完整课程名改写到描述第一行（`课程：CS99901.04 数据结构`）—— 去标题不等于丢信息。
3. **「待办页一直显示无法连接服务端、刷新也没用」**（2026-09-18，实测复现并定位）：
   真因是 **Vite 发的是改动前的旧模块** —— `packages/shared/src/contracts` 已经给
   `RECORD_SOURCES` 加了 `elearning`，但 dev server 内存里那份仍是
   `["manual","fudan","feishu"]`。于是客户端用 zod 校验服务端返回的行时炸在 `source` 上，
   而那个错**不是** `ApiRequestError`，被 `toLoadError` 兜底成了「无法连接服务端」——
   看起来像「连不上后端」，实际上 `curl` 打同一个接口是 **200**。
   ⚠️ 判别方法：`curl "http://localhost:5173/@fs/<绝对路径>/packages/shared/src/contracts/index.ts"`
   看服务端发出的那一份里 `RECORD_SOURCES` 是不是最新取值。
   ⚠️ **规矩：改完 `packages/shared` 就重启一次 web dev server**（本 dev server 的 root 是
   `apps/web`，shared 在它外面，改 shared 不会让这里的模块图失效）。
   这一条已写进 `apps/web/vite.config.ts` 的注释（那里本来就记着两次同类事故）。

细节、决策与真机验收见 [eLearning接入调研.md](./eLearning接入调研.md)。
**还没做的是「在界面上点一次同步，把待办真落进库」** —— 那一步留给你（和教务那次一样）。

### 🟡 Android：原生工程与 APK 现在不在磁盘上（要重编）

**2026-09-18 的事实**：`apps/mobile/android/` 被 git 忽略（Expo 的 CNG，见 `apps/mobile/.gitignore`），
所以它和在里面编出来的 debug APK **随 `p1` worktree 一起被删掉了** —— 那是这次合并的副作用，如实记在这里。

**能编出来这件事本身是验证过的**（`BUILD SUCCESSFUL in 54s`、45.9 MB），路径长度那道坎的结论
记在「这一轮做完的」里（关键是 `pnpm-workspace.yaml` 的 `virtualStoreDir`，**与 android/ 无关**）。
要 APK 就重新生成 + 重新编，命令写在 `apps/mobile/.gitignore` 的注释里：

```powershell
cd apps/mobile
npx expo prebuild --platform android
cd android; ./gradlew assembleDebug -PreactNativeArchitectures=x86_64      # 模拟器
           ./gradlew assembleDebug -PreactNativeArchitectures=arm64-v8a    # 真机
```

**一件仍没验的事**：APK **从没装进模拟器跑过**（之前跑通的是 Metro 热更那一路）。

**如果你要「clone 下来就能编」**：把 `apps/mobile/.gitignore` 里 `/android`、`/ios` 两行去掉、
把原生工程入库即可（那是 bare workflow）。当前选的是 CNG，所以我没替你入库 —— 要改说一声。

### 🟠 取消掉的单次发生：「恢复」的界面入口还没做

**数据层已就绪**（契约 `eventOccurrenceSchema.cancelled`、服务端照常返回、客户端 `visibleOccurrences()` 滤掉）。
**缺的是界面入口** —— 「在哪里能看到被取消的那一次、并恢复它」。

候选：**甲** 在日程列表里画成划掉的一行／**乙** 在系列的编辑弹窗里列出／**丙** 设置页一个清单。
**AI 推荐乙**（取消是针对某条系列的某一次，恢复也该在同一处）。

⚠️ **这属于界面设计，必须走 `AGENTS.md` §二·六 的五步流程**（先出原型，用户点头才写代码）。

### 🟡 已知缺口（都不影响当前使用）

| 项 | 说明 |
|---|---|
| **例外行的并发保护只到"源记录"一层** | `patchOccurrence` 校验的是**源记录**的版本。两个客户端同时改**同一次发生**时版本相同 → 检测不出冲突，**后写静默覆盖**。补它是契约级改动。<br>⚠️ 契约里 `exceptionId` 的注释写的是「非 null → 基线是**例外行自己的** `updatedAt`」，而服务端用的是**源记录**的 —— **契约内部自相矛盾**，需要理顺 |
| **文档里还剩 7 处划线** | 都是「现行规则 + 一句废除史」，**留着无害**（真正臃肿的两块已经处理掉了） |
| **移动端假数据源走不通"取消→恢复"** | `apps/mobile/src/dev/fixtures.ts` 里没有取消态的记录，注释已如实写明 |
| **真机 `expo-secure-store` 未验** | 已有运行时证据（注入替身证明 token 只落安全区），但**没上过真机** |
| **Serverless `waitUntil` 没接** | 后台抓取默认就地 fire-and-forget，只在 `serve.ts` 上有效 |
| **不支持 `CREDENTIAL_MASTER_KEY` 轮换** | 换密钥后旧密文全解不开 |
| **公网部署前必须先做** | 把注册邀请码加回来（现在能访问到服务的人都能注册）；注册与登录限流尚未实现 |
| **没有静态检查（lint）** | 仓库**没装 eslint、也没有配置**。四个包的 `lint` 脚本原本写着 `eslint src`（跑必失败），2026-09-18 改成如实说明「暂无 lint」—— **不是修好了，是把假话去掉了**。要真上 lint，得先决定规则集（那是设计决策，不是顺手能加的） |
| **`apps/mobile/android/` 不入库** | Expo 的 CNG（`expo prebuild` 生成）。代价已经发生过一次：原生工程与 APK 随 worktree 删除而消失。要「clone 就能编」就得改走 bare workflow（见「待办」里那条） |

---

## 环境清单（**这一轮从零装的，别丢**）

### 全部装在 D 盘

| 组件 | 位置 | 大小 |
|---|---|---|
| **Android SDK**（模拟器引擎 + 系统镜像 + build-tools + NDK） | `D:\devtools\android-sdk` | 8.84 GB |
| **模拟器数据**（AVD + 快照） | `D:\devtools\android-home` | 5.19 GB |
| **Gradle 缓存** | `D:\devtools\gradle` | 2.93 GB |
| **Rust 工具链** | `D:\devtools\rustup` | 1.28 GB |
| **Cargo** | `D:\devtools\cargo` | 0.50 GB |

**pnpm 的两个存储也在 D 盘**（不在 `D:\devtools` 下，但同属本机环境）：

| 内容 | 位置 | 说明 |
|---|---|---|
| 内容寻址存储（包本体） | `D:\.pnpm-store\v11` | 本来就在这儿 |
| **虚拟存储**（依赖的真实目录） | `D:\.pnpm-vstore\p1` | **2026-09-18 挪的**，Android 路径问题的解药；由 `pnpm-workspace.yaml` 的 `virtualStoreDir` 指定，**换机器要改** |

**已设的持久环境变量**（`setx`，**只对新开的进程生效** —— 老终端要重启）：
`ANDROID_HOME`、`ANDROID_SDK_ROOT`、`ANDROID_AVD_HOME`、`GRADLE_USER_HOME`、`CARGO_HOME`、`RUSTUP_HOME`

### 只能在 C 盘、挪不走的

- **VS 2022 生成工具 + C++ 工作负载**（3.4 GB，`C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools`）
  —— Tauri 在 Windows 上**必须要 MSVC 链接器**，微软安装器不支持搬迁
- **JDK 17**（0.3 GB，`C:\Program Files\Microsoft\jdk-17.0.20.101-hotspot`）—— `sdkmanager` 和 Gradle 要 11+

### 模拟器怎么用

```powershell
emulator -list-avds              # 看有哪些
emulator -avd oneplus13t         # 启动「一加 13T」
adb devices                      # 确认连上
```

**已有的 AVD**：`oneplus13t` —— **1216 × 2640 @ 460dpi**，就是一加 13T 的屏幕
（[官方参数](https://antutu.com/doc/134199.htm)：6.32 英寸 / 2640×1216 / 460 PPI）。
它比普通手机高（比例 2.17:1），**窗口可能会超出屏幕** ——
救法：`Alt+Space` → 「移动」→ 方向键拉回来；或启动时加 `-scale 0.5`（**分辨率不变，只是显示缩小**）。

### ⚠️ 这个网络环境的两个 TLS 坑（**必读，否则联网的构建全挂**）

这台机器有中间人代理，**Node 和 Java 各有一套信任库**，要分别处理：

| 运行时 | 症状 | 解法 |
|---|---|---|
| **Node**（Expo 下载 Expo Go 等） | `unable to verify the first certificate` | `NODE_OPTIONS=--use-system-ca` |
| **Java**（Gradle 下载发行包） | `PKIX path building failed` | `GRADLE_OPTS=-Djavax.net.ssl.trustStoreType=WINDOWS-ROOT`（微软 OpenJDK 支持） |

（已实测：Java 默认 ❌，加上那个参数 **HTTP 200** ✓）

### 移动端的另一个坑：**Expo Go 跑不了这个项目**

Expo 从 **SDK 53** 起把推送能力移出了 Expo Go，而本项目用了 `expo-notifications`
→ 一加载就红屏：`expo-notifications: Android Push notifications ... was removed from Expo Go`。
**必须用 development build**（`expo run:android`）—— 而那条路又撞上上面的路径长度问题。

---

## 这一轮学到的东西（值得记住的）

1. **测试绿 ≠ 能用。** 651 个测试全绿的同时，前端**从来没连上过后端**（路径拼错，类型完全正确）。
   类型系统对「运行时拼出来的路径」天生无感。
   → **`pnpm --filter web smoke` 是这一轮唯一能抓到那类 bug 的东西。它是收工门槛。**
2. **注释与代码会各自漂移，而且没人对账。** 一天里挖出六处：`routes/auth.ts` 说「响应体里带 token」但代码没有（导致 Android 那条设计一直是死的）、`env.ts` 里 `INVITE_CODE` 必填却零读取点、`mockApiClient` 引用已删除的 schema……
   → **凡是注释里写下"会怎样"的行为，都该有一条会失败的测试。**
3. **同一个坑会被踩第二次。** 焦点蓝框的「双圈」先在登录页修过一次，凭据表单又犯一遍。
   → 用户定案：**同一类东西必须统一**（写在 `AGENTS.md` §二·六）。
4. **「环境陈旧」和「代码坏了」长得一模一样。** 凭据那一行显示「无法连接服务端」，我一开始判成代码 bug，
   实际是 **dev server 发了旧模块**。修法完全不同（一个改代码，一个重启）。
   → 冒烟测试每次从干净状态起进程，天然能把这两者分开。
