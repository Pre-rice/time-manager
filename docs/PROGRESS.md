# 进度与交接

> **用途**：让任何人（多半是 AI）接手时**一眼看清「现在在哪、什么能用、什么不能用」**。
> **全项目只有这一份文件写「做到哪了」** —— 别的文档一律指路（见 `AGENTS.md` §〇）。
> **每轮覆盖重写**，不做追加；历史剪进 `docs/PROGRESS-archive.md`（不必读，也不必回写）。
> **数字从命令输出里抄，不手写** —— 手抄的数字必然过期（这里曾写着「651」，真实是 636）。

**更新于**：2026-09-18

---

## 一句话现状

- **Web / 桌面端**：能连真后端跑通主流程（今天 / 日历 / 待办 / 目标 / 设置五个主视图）。
- **复旦两个数据源**：教务与 eLearning 都已用**真实凭据**跑通完整同步 —— 一次拿到 9 门课 / 13 个时间槽 / 7 场考试 / 9 条作业待办，0 失败。**定时触发还没做**（属 P2）。
- **Android**：在模拟器里跑通过（Metro 热更那一路）；原生工程与 APK **现在不在磁盘上**，要重编（见待办）。
- ⚠️ **服务端集成测试对到 Neon 的延迟敏感**，会偶发超时（证据与根治办法见下）。

---

## 现在好不好：`pnpm verify`

`pnpm verify` 的输出（2026-09-18 17:34，只摘数字；逐份文档行数由命令自己打印，**不抄到这里**）：

```
✅ typecheck exit 0   ✅ lint exit 0   ✅ test exit 0   ✅ docs exit 0   ✅ 全绿
测试数：shared 212 │ server 155 │ mobile 114 │ web 158 │ 合计 639
```

⚠️ **同一个命令在 16:46 是红的**（服务端 9 个用例超时）。查证结论：**是网络，不是代码** ——
① 当时实测到 Neon（sin1）的单次 SQL 往返是 **119–431 ms**；② 那 9 个用例都是「完整同步一次」，
含 30 多次 upsert，逐个一次往返；③ **同一个用例单独跑是通过的**；④ 17:00 同样那 29 个用例只用 118 秒全过。

**根治办法**（见 `docs/整顿计划.md` §六）：本地与 CI 各起一个真实 Postgres ——
现在集成测试直连云端库，等于把「网络抖动」直接变成「测试红」。

端到端冒烟**不在 `verify` 里**（要 server + web 都起着）：`pnpm --filter web smoke`。

---

## 怎么跑起来

```powershell
pnpm --filter server dev      # 后端 :3000
pnpm --filter web dev         # Web  :5173（默认就连真后端）
pnpm --filter desktop dev     # 桌面端（首次编译约 7 分钟）
pnpm --filter web smoke       # 端到端冒烟（要上面两个都起着）
```

**数据源**：`apps/web/src/data/source.ts` 的 `DEFAULT_SOURCE` 是 `'http'`。
**没后端时打开就是错误界面**（不是假数据），这是故意的；要看假数据：网址加 `?source=mock`。

**开发时的后端地址**（最容易踩的坑）：

| 端                 | API 地址写什么                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------ |
| Web / Windows      | `http://localhost:3000`                                                                          |
| **Android 模拟器** | ⚠️ `http://10.0.2.2:3000`（模拟器访问宿主机的专用地址）                                          |
| **Android 真机**   | ⚠️ **不能用 `localhost`**（那是手机自己）：用电脑的局域网 IP，或 `adb reverse tcp:3000 tcp:3000` |

**数据库**：开发期直接连 **Neon 的 `dev` 分支**（不在本地装 Postgres）；`main` 分支是生产。
⚠️ 免费档额度是**项目级**的，两个分支共享（开发用量极小，够用）。

---

## 最近一轮做完的（2026-09-18）

| 事                           | 说明                                                                                                                                                                                                                  |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **复旦教务抓取整层重写**     | 新版统一身份认证（9 步 + 自实现的 RSA PKCS#1 v1.5）+ 四个教务接口 + 三份真实 fixture。修掉三个真错误：**复旦周次从周日算起**、旧节次表第 4/5/9/10 节是错的、旧归并规则会把不同周次糊成一条                            |
| **eLearning（Canvas）接入**  | 作业 → 待办，`deadline = due_at ?? lock_at`；鉴权**账号密码 + SSO**，不生成令牌。**令牌替代不了密码**（Canvas 拿不到考试与课表）                                                                                      |
| **「第 N 教学周」**          | 新表 `semesters`（迁移 0008/0009）+ `GET /semester/current`；**没同步过就是 `null`**，不返回估算日期                                                                                                                  |
| **前端两个真 bug**           | ①「一直显示正在同步」（触发后只查一次状态，没有轮询）②「待办页一条都看不到」（同步后只重取了日程）                                                                                                                    |
| **文档与结构整理（第一轮）** | 状态只写一处 + `verify` 检查、界面工作流拆成独立文件、删掉 AGENTS 里重复的一份、5 份已完工的阶段提案退休、`ARCHITECTURE.md` 里已取消的并行前提改掉                                                                    |
| **「恢复被取消的这一次」**   | 按你选的**乙**：系列编辑弹窗里多一行「已取消 N 条」，展开是「时刻 + 恢复」。恢复走既有的 `deleteOccurrence`（删那条例外行），**不新造动作**                                                                           |
| **⚠️ 冒烟脚本一直跑不起来**  | `playwright-cli` 新版把整个文件包进 `(...)` 求值，而文件头有个孤立的 `;` → `(;async …)` 直接 `SyntaxError`。**它是「收工门槛」之一，却一直没跑成**。已修，并把它加进 `.prettierignore`（prettier 会把那个分号加回来） |

细节见 `docs/复旦教务抓取设计.md`、`docs/eLearning接入调研.md`、`docs/整顿计划.md`。

---

## 待办

### 🔴 推进顺序（你定的三步：文档 → 结构 → Web → 三端上线）

1. **文档体系整顿** —— **已做完**（见 `docs/整顿计划.md`）
2. **项目结构** —— 改名、两条结构测试、两端语义清单都已做；**只剩 CI 门禁一项卡在下面那条**（要你拍板）
3. **Web 剩余功能** —— **做完了**（2026-09-18）。「恢复被取消的这一次」按你选的**乙**落地：系列编辑弹窗里多一行「已取消 N 条」。原型留档在 `<项目父目录>\time-manager-prototypes\restore-cancelled-occurrence.html`。
   - ⚠️ 顺带更正一条**过期信息**：这里原来写着「准备时段的界面入口没做」—— 那条是从 `PROGRESS-archive.md` 抄来的，早就不成立（`EventForm` 编辑已有日程时就有「准备 N 条 / ＋ 添加准备」）。
4. **三端上线 v1** —— 见 `ARCHITECTURE.md` §四 P4

### 🔴 待定的一项：CI 里跑真实的集成测试（**要你选**）

⚠️ **先纠正一个容易读错的前提**：**这个仓库还没有远端**（`git remote -v` 是空的），
所以 `.github/workflows/clients.yml` **从来没跑过** —— 下面说的「红」都是**推上 GitHub 之后**才会发生的事。
**今天真正在跑的门禁是本机那两条**：`pnpm verify --strict` 与 `pnpm --filter web smoke`（都是真跑）。

**那份配置将来会怎么跑**：契约 job 跑 `pnpm verify --strict` —— **跳过数不为 0 就是红**。
而服务端 12 处 `describe.skipIf(!hasDatabase)` 覆盖 **114 个用例**，
没有 `DATABASE_URL` 时它们**全部不跑**（实测：那种情况下服务端只跑 42 个）——
也就是说，**不配库就推上去，第一次 CI 就是红的**。这是故意的（红的时候输出里写明缺什么）。

**要它变绿只有两条路**：

| 选项           | 做法                                                                                   | 代价                                                                                                             |
| -------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **甲（推荐）** | 把一个**测试专用**的连接串存成仓库 secret `TEST_DATABASE_URL`（Neon 再开一个分支就行） | 你要去 GitHub 配一次 secret；测试数据落在云端（用例自己建临时用户、跑完删掉）                                    |
| **乙**         | 改代码让服务端能连本机 Postgres（CI 里起容器）                                         | **要动核心写入路径**：换驱动就得处理两处 `db.batch`（实测换完 13 个用例当场崩）；不换驱动就得碰 drizzle 私有 API |
| **丙**         | 接受「CI 不跑集成测试」，把 `--strict` 去掉                                            | 回到「绿但大半没跑」，只是这件事写明白了                                                                         |

**为什么「CI 里起个 Postgres」这么难**（实测，不是推测）：生产驱动是 `neon-http`
（为 Serverless 选的），它只会说 Neon 的 HTTP 协议、连不上本机 Postgres；而
`services/events.ts` 有两处 `db.batch([...])`，**只有 neon-http 有这个能力**。
（顺带验过一条路：Neon 官方的 `wsproxy` 能让 WebSocket 驱动连上本机 Postgres —— 卡点只在 `batch`。）

### 🟡 Android：原生工程与 APK 现在不在磁盘上（要重编）

`apps/mobile/android/` 被 git 忽略（Expo 的 CNG，`expo prebuild` 生成），它和里面编出来的 debug APK
随 `p1` worktree 一起被删掉了 —— 那是合并的副作用，如实记在这里。

**能编出来这件事本身验证过**（`BUILD SUCCESSFUL in 54s`、45.9 MB）；那道坎是 Windows 的 MAX_PATH，
解药是 `pnpm-workspace.yaml` 的 `virtualStoreDir`（**本机绝对路径，换机器要改**）。命令：

```powershell
cd apps/mobile
npx expo prebuild --platform android
cd android; ./gradlew assembleDebug -PreactNativeArchitectures=x86_64    # 模拟器
           ./gradlew assembleDebug -PreactNativeArchitectures=arm64-v8a  # 真机
```

**从来没验过的**：APK 装进模拟器跑起来（之前跑通的是 Metro 热更那一路）。
**要「clone 下来就能编」**就得改走 bare workflow（把 `apps/mobile/.gitignore` 里的 `/android` 去掉、原生工程入库）—— 要改说一声。

### 🟡 已知缺口（不影响当前使用）

| 项                                 | 说明                                                                                                                                                                                         |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 例外行的并发保护只到「源记录」一层 | 两个客户端同时改**同一次发生**时检测不出冲突，后写静默覆盖。契约里 `exceptionId` 的注释与实现**自相矛盾**，要理顺                                                                            |
| Serverless 的 `waitUntil` 没接     | 手动同步现在是**就地 fire-and-forget**，只在常驻服务器（`serve.ts`）上有效                                                                                                                   |
| 真机 `expo-secure-store` 未验      | 有运行时证据（注入替身证明 token 只落安全区），没上过真机                                                                                                                                    |
| `CREDENTIAL_MASTER_KEY` 不支持轮换 | 密文头部有版本号所以**格式**可演进，但换主密钥后**旧密文全解不开**                                                                                                                           |
| **公网部署前必须先做**             | 把注册邀请码加回来；注册与登录限流                                                                                                                                                           |
| **没有 lint**                      | 仓库没装 eslint、也没有配置。四个包的 `lint` 只打印「暂无 lint」—— `pnpm -r lint` 退出码 0 是**「零规则」**，不是「检查过了」                                                                |
| **移动端的「同步中」不会自己结束** | web 已修（轮询到 `running: false` 才停），移动端 `TodayScreen.handleSync` 还是「触发 → 查一次 → 结束」；服务端还在跑时界面就一直显示同步中。这是两端语义清单第 6 条，**等 web 定稿后一起做** |

---

## 环境清单（这一轮从零装的，别丢）

| 组件                     | 位置                                        | 大小           |
| ------------------------ | ------------------------------------------- | -------------- |
| Android SDK              | `D:\devtools\android-sdk`                   | 8.84 GB        |
| 模拟器数据（AVD + 快照） | `D:\devtools\android-home`                  | 5.19 GB        |
| Gradle 缓存              | `D:\devtools\gradle`                        | 2.93 GB        |
| Rust 工具链 / Cargo      | `D:\devtools\rustup` ／ `D:\devtools\cargo` | 1.28 / 0.50 GB |
| pnpm 内容存储            | `D:\.pnpm-store\v11`                        | —              |
| **pnpm 虚拟存储**        | `D:\.pnpm-vstore\p1`                        | —              |

**pnpm 虚拟存储是 Android 路径问题的解药**，由 `pnpm-workspace.yaml` 的 `virtualStoreDir` 指定，
**换机器要改**；改完**必须删掉 `node_modules` 重装**（pnpm 对它的变化不自动迁移，`--force` 与删
`.modules.yaml` 都试过，全部静默无效）。

**只能在 C 盘、挪不走的**：VS 2022 生成工具 + C++ 工作负载（Tauri 在 Windows 上必须要 MSVC 链接器，
微软安装器不支持搬迁）；JDK 17（`C:\Program Files\Microsoft\jdk-17.0.20.101-hotspot`）。

**已设的持久环境变量**（`setx`，**只对新开的进程生效** —— 老终端要重启）：
`ANDROID_HOME`、`ANDROID_SDK_ROOT`、`ANDROID_AVD_HOME`、`GRADLE_USER_HOME`、`CARGO_HOME`、`RUSTUP_HOME`。

**模拟器怎么用**：`emulator -list-avds` → `emulator -avd oneplus13t`（1216 × 2640 @ 460dpi）。
它比普通手机高（比例 2.17:1），**窗口可能超出屏幕** —— `Alt+Space` → 「移动」→ 方向键拉回来，或启动时加 `-scale 0.5`。

### ⚠️ 这台机器的四个坑（不知道就会卡住半天）

| 坑                       | 症状                                                                  | 解法                                                                                     |
| ------------------------ | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| **Node 的 TLS**          | `unable to verify the first certificate`（Expo 下载等）               | `NODE_OPTIONS=--use-system-ca`                                                           |
| **Java 的 TLS**          | `PKIX path building failed`（Gradle 下载）                            | `GRADLE_OPTS=-Djavax.net.ssl.trustStoreType=WINDOWS-ROOT`                                |
| **Expo Go 跑不了本项目** | 红屏 `expo-notifications ... was removed from Expo Go`                | 用 **development build**（`expo run:android`）                                           |
| **Vite 发旧模块**        | `packages/shared` 改了，dev server 还在发旧版（看着像「连不上后端」） | 改完 shared **必须重启 web dev server**；判别方法写在 `apps/web/vite.config.ts` 的注释里 |

**非交互环境重装依赖**要 `CI=true pnpm install`（否则 pnpm 以 `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY` 拒绝重建）。
