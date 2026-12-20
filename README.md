# Time Manager

## 设计理念

我们希望 Time Manager 能让人少为琐事分心，持续推进自己看重的事，也能安心休息。

个人助理（Agent）是应用的核心。它应当在授权范围内主动跟进事务，在你还有时间调整计划时提醒你，也要记得那些没有截止日期的长期目标。

你和助理是平等的伙伴。它可以提出不同意见，讲清理由，也尊重你的决定。在长期相处中，它应逐渐学会你希望它在什么事情上采取什么态度。

## 当前版本能做什么

上面描述的是设计目标。新的 Agent 核心还在独立验证，尚未接入当前应用。可以查看[产品要求](docs/产品需求文档.md)、[Agent 核心设计](docs/Agent核心设计.md)和[实验进展](docs/PROGRESS.md)。

- **管理时间。** 在今天、月历和待办里查看安排，管理重复日程和目标。也可以直接告诉助理要安排什么、怎么改，在对话中查看变更或确认操作。
- **跟踪学校事务。** 同步复旦教务的课程和考试，以及 eLearning 作业。论文考核记为待办。你可以按类型指定直接录入或先确认，助理会在对话里汇报新安排和变动。
- **跟踪飞书通知。** 用自己的飞书账号授权，选择要订阅的群。助理可以从消息和附件中整理安排，按你设定的方式添加，或将待确认事项发到对话里。
- **处理作业。** 助理可以读取作业要求和附件，在授权的 Windows 工作目录里生成成果。你可以按课程指定是否自动处理、是否需要审核再提交。需要审核时，可以从对话打开本机成果，再确认提交。

## 开始使用

1. 用管理员创建的账号登录站点。日历、待办和目标可以直接使用。
2. 在「设置 → AI → 日程 agent」填写自己的 DeepSeek API Key。之后可以直接跟助理说「把下周一的复习改到晚上」「还有哪些作业没交」。
3. 需要学校或飞书数据时，在「设置 → 复旦同步」配置复旦凭据，或在「设置 → 飞书」连接个人账号、选择订阅群。

学校同步和飞书通知由服务器处理。读取或生成本机文件时，需要 Windows 执行器在线。正式站可在助理输入区选择已登记的设备和目录，首次登记目前需要通过执行器的开发命令。见[设备与执行协议](docs/Agent设备执行协议.md)。

## 创建账号

生产站由管理员建号。在按自部署指南配置好的服务器终端执行一条命令。

```bash
sudo /opt/time-manager/node/bin/node --env-file=/etc/time-manager/standalone.env /opt/time-manager/standalone/apps/server/dist/create-user.js
```

输入用户名和两次密码，再用该账号登录网页。输入密码时终端不回显，建号后立即可登录。

## 自部署

在一台 Linux 服务器上运行 Web、API、PostgreSQL 和定时同步。安装、配置 HTTPS 和启用定时任务的完整步骤见 [Linux 自部署指南](docs/Linux自部署指南.md)。

## 本地开发

使用 Node.js 24、pnpm 11.22.0 和独立的开发 PostgreSQL 数据库。执行 `pnpm install --frozen-lockfile`，将 `.env.example` 复制为 `.env`，把两个数据库地址填为开发库。设置 `DATABASE_DRIVER=postgres`，并分别生成 `SESSION_SECRET` 和 `CREDENTIAL_MASTER_KEY`，例如每次运行 `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`。

```bash
pnpm db:migrate
```

在两个终端分别执行 `pnpm --filter server dev` 和 `pnpm --filter web dev`。打开[本机网页](http://localhost:5173/?source=http)，本机开发模式可以自助注册。Windows 上如需在本机网页选择目录，在 `.env` 加入 `TIME_MANAGER_LOCAL_WEB_ORIGIN=http://localhost:5173`，重启后端，再使用助理输入区的「选择工作目录」。

## 验证改动

装好依赖后即可执行以下命令，无需配置应用的 `.env` 或学校、飞书、模型账号。

| 命令                   | 检查范围                                                                            |
| ---------------------- | ----------------------------------------------------------------------------------- |
| `pnpm build`           | 构建 Web 和服务端                                                                   |
| `pnpm verify`          | 检查文档链接、类型和测试，列出跳过数。未指定测试库时跳过数据库集成测试              |
| `pnpm verify:isolated` | 创建临时 PostgreSQL，从空库执行迁移和约束校验，再做严格检查。结束后关闭并清理临时库 |

完整验证请用 Windows，确保 `initdb` 和 `pg_ctl` 在 PATH 中，也可将 `PGBIN` 指向 PostgreSQL 的 `bin` 目录。严格检查要求零跳过，其他系统会跳过 Windows 执行器测试。

如需复用测试库，在进程环境中设置 `TEST_DATABASE_URL`，指向已迁移、允许写入的专用测试库。`TEST_DATABASE_DRIVER` 默认为 `postgres`，使用 Neon HTTP 时设为 `neon`。运行 `pnpm verify --strict` 可直接严格检查。测试会写入账号和调度记录，切勿指定日常或生产库。

进一步了解[项目架构](ARCHITECTURE.md)和[代码目录](docs/代码地图.md)。

项目采用 [AGPLv3](LICENSE)。
