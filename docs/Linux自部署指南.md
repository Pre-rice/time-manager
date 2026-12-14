# Linux 自部署指南

适用于包含 `ops/systemd/time-manager-standalone.service`、配套定时器和 `apps/server/scripts/create-user.ts` 的常驻服务版本。先确认待部署的版本包含这些文件，缺少时不应套用下方命令。

一台 Linux 服务器可以同时运行网页、API、PostgreSQL 和定时同步。这份指南从源码安装，采用 Debian／Ubuntu、systemd 和 Caddy。Node 服务只监听本机，Caddy 对外提供 HTTPS。准备一个指向服务器的域名，开放 TCP 80 和 443，并在系统目录安装 Node.js 24 和 pnpm 11.22.0。示例里的域名、仓库地址和密码均需换成自己的值。

## 1. 构建应用并创建数据库

用有 sudo 权限的部署账号运行以下命令。systemd 模板使用 `/opt/time-manager/node/bin/node`。如果 Node.js 24 安装在别处，把三个 `.service` 文件里的 `ExecStart` 和下文命令换成实际的系统 Node 路径。服务需要能读取该路径。

```bash
sudo apt install git postgresql caddy curl openssl
sudo useradd --system --user-group --no-create-home time-manager
sudo install -d -o "$(id -un)" /opt/time-manager/standalone
git clone '你的仓库地址' /opt/time-manager/standalone
cd /opt/time-manager/standalone
pnpm install --frozen-lockfile
pnpm build

sudo -u postgres createuser --pwprompt time_manager
sudo -u postgres createdb --owner=time_manager time_manager
```

`createuser` 会询问数据库密码。若密码含 `@`、`:` 等 URL 保留字符，请在数据库连接串里填写其百分号编码。

## 2. 配置并启动服务

生成三个独立的随机值，分别填入下方的 `SESSION_SECRET`、`CREDENTIAL_MASTER_KEY` 和 `CRON_SECRET`。

```bash
for i in 1 2 3; do openssl rand -hex 32; done
sudo install -d -m 0750 /etc/time-manager
sudo test -e /etc/time-manager/standalone.env || sudo install -m 0600 /dev/null /etc/time-manager/standalone.env
sudoedit /etc/time-manager/standalone.env
```

```dotenv
DATABASE_DRIVER=postgres
DATABASE_URL=postgresql://time_manager:数据库密码@127.0.0.1:5432/time_manager
DATABASE_URL_MIGRATE=postgresql://time_manager:数据库密码@127.0.0.1:5432/time_manager
SESSION_SECRET=填入第一个随机值
CREDENTIAL_MASTER_KEY=填入第二个随机值
CRON_SECRET=填入第三个随机值
PUBLIC_BASE_URL=https://time.example.com
WEB_BASE_URL=https://time.example.com
AGENT_STORAGE_ROOT=/var/lib/time-manager/artifacts
```

两个数据库地址应指向同一个库。两个站点地址均填写最终 HTTPS 地址。保留 `CREDENTIAL_MASTER_KEY`，它用于解密已保存的用户凭据。

从部署目录应用数据库迁移，再启动应用和定时器。首次启动时，systemd 会建立持久数据目录。

```bash
sudo /opt/time-manager/node/bin/node --env-file=/etc/time-manager/standalone.env apps/server/scripts/migrate.mjs
sudo install -m 0644 ops/systemd/time-manager-standalone* /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now time-manager-standalone.service
sudo systemctl enable --now time-manager-standalone-daily.timer time-manager-standalone-elearning.timer
curl --fail http://127.0.0.1:4182/api/v1/health
```

## 3. 开通 HTTPS

在 `/etc/caddy/Caddyfile` 添加以下站点。确认 DNS 已生效，Caddy 会申请和续期证书。

```caddyfile
time.example.com {
    reverse_proxy 127.0.0.1:4182
}
```

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl enable --now caddy
sudo systemctl reload caddy
```

## 4. 创建账号并登录

在服务器上按照同版本[项目说明](../README.md)的「创建账号」一节运行建号命令。打开你配置的 HTTPS 地址，用新账号登录。

## 5. 飞书个人授权（可选）

在环境文件加入 `FEISHU_APP_ID` 和 `FEISHU_APP_SECRET`，在应用后台登记 `PUBLIC_BASE_URL` 下的 `/api/v1/feishu/callback`，再重启应用。处理群 PDF 需要安装 `poppler-utils`，确认服务账号能调用 `pdftotext`。

按 `apps/server/src/services/feishu/oauth.ts` 申请个人权限。群和消息需要 `im:chat:read`、`im:message:readonly`、`im:message.group_msg:get_as_user`，附件与文档需要 `im:resource`、`wiki:node:read`、`docx:document:readonly`，持续授权还需 `offline_access`。登录后用本人能读的群验证文字、附件和文档的实际可见范围，见[来源与同步](来源与同步.md)。

## 6. 日常维护

### 查看服务和同步

| 在检查什么              | 命令                                                             |
| ----------------------- | ---------------------------------------------------------------- |
| 应用进程及最近日志      | `sudo systemctl status time-manager-standalone.service`          |
| 下次定时同步            | `systemctl list-timers 'time-manager-standalone-*'`              |
| 手动触发教务同步        | `sudo systemctl start time-manager-standalone-daily.service`     |
| 手动触发 eLearning 查新 | `sudo systemctl start time-manager-standalone-elearning.service` |
| 应用日志                | `sudo journalctl -u time-manager-standalone.service -n 100`      |

教务批次每天北京时间 04:00 触发，根据学期和数据源的更新频率决定抓取范围。eLearning 每天 08:00 到 22:00 每两小时查新，近期已查过的账号会跳过。关机错过定时任务时，systemd 恢复后补触发一次。两条定时服务通过回环地址请求应用，使用同一个独立的 `CRON_SECRET`。同一生产库只安排一套定时触发。

定时服务返回成功表示应用接受了派发。实际抓取结果和来源错误在用户的同步记录里查看。作业进入自动流程后，还要看课程规则是否启用、指定设备是否在线，以及该任务是否需要审核。

### 备份与更新

备份需要同时保留 PostgreSQL 数据库、环境文件和 `AGENT_STORAGE_ROOT`。数据库可用 `pg_dump` 导出，文件目录应在一致的时间点备份。环境文件和备份存放在仅管理员可读的位置，保留原 `CREDENTIAL_MASTER_KEY`，并定期在隔离库演练恢复。

更新前核对迁移并备份，先在独立目录构建新版本。确认构建成功后安排维护窗口，停止两个定时器和应用，使用原环境文件将迁移应用到目标库，再切换发布目录并恢复服务。若要回退，先核对旧程序能否使用迁移后的结构。需要恢复备份时，数据库、文件和密钥应使用同一套备份。最后验证站点登录、主要页面和下次定时时间。

### HTTPS 与飞书

保持后端及数据库只监听回环，HTTPS 入口流式转发上传和助手响应。使用自定义反向代理时，避免对已登录 API 或文件使用共享缓存。若启用访问日志，飞书授权回调只记录路径，不记录含授权码的查询参数。
