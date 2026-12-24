# compute-shop（算力小铺）

> ## 2026-12-24 现行生产架构：New API + 自建 Epusdt（已上线验收）
>
> 生产已从 Sub2API 迁移到 **New API `calciumion/new-api:v1.0.0-rc.53`** 与自建 **Epusdt `gmwallet/epusdt:v2.1.10`（多链多币自动收款）**。下方原 Sub2API 说明仅作历史存档，现行运维手册见私有目录 `sub2api-oci/prod/NEWAPI-OWNER-RUNBOOK.md`。
>
> - **页面与 API 域**：`compute-shop.pages.dev` 全量反代 New API SPA 与 API（仅屏蔽 `/setup`、`/api/setup`，`dist/` 只放 `_headers`）；`csapi2.pages.dev` 仅放行 `/v1/`、`/v1/models` 和精确 `/api/user/epay/notify`（GET/POST）。
> - **P0 回调签名桥**（`api-proxy/functions/[[path]].js` + `api-proxy/lib/epay-translate.js`）：先按 Epusdt v2.1.10 原生规则验 MD5（实证：签名时 struct 的 `SignType` 为空，**digest 不含 `sign_type`**），校验 `pid` 与 `TRADE_SUCCESS` 后按 go-epay 规则（同样剔除 `sign_type`/空值）重签并注入 `X-Origin-Auth` 回源。HPP 重复参数、含 `&` 的值、非白名单路径一律拒绝且零回源（`scripts/test-proxy-paths.mjs` 67 例覆盖）。
> - **源站与收款过滤**（`scripts/lock-origin.sh`）：
>   - Caddy 443 反代 `127.0.0.1:8081`（`new-api` 容器），仅精确 `/api/status` 免密钥 200，其余无 `X-Origin-Auth` 一律 403；
>   - 真实客户端 IP：两个 Function 只取 CF 边缘 `cf-connecting-ip` 覆盖 `X-Real-Client-IP` 并收敛 `X-Forwarded-For` 为单值；Caddy 用 `map`（`X-Real-Client-IP` → `CF-Connecting-IP` → `{remote_host}`）覆盖 `X-Forwarded-For`/`X-Real-IP` 防伪造与防共享 CF 边缘 IP 登录限流，配合 `new-api` `TRUSTED_PROXIES` 生效；
>   - `127.0.0.1:8001`（任意 Host，绑定回环）反代 Epusdt `127.0.0.1:8000`，但 `/admin`、`/install`、`/api/install` 及子路径一律 404（Cloudflare Tunnel `pay.alphacrisis.com` 指向此端口）；
>   - `127.0.0.1:18082` 与 docker 网关 `172.18.0.1:18082` 内网 Codex shim：仅放行 `/backend-api/codex/*`，强制补 `Content-Type: text/event-stream`（修复上游 SSE 缺少该头导致 New API chat→responses 误判 JSON 500 的问题；需对 docker 网段放行 UFW 18082）。
> - **自动化脚本**：
>   - `scripts/configure-newapi.mjs`：root 初始化、USD/倍率/方案 A `PayMethods`/Epay/Pages 回调地址、12 个 Codex 模型白名单（渠道 `type=57`）、`chat_completions_to_responses_policy`、SMTP（`localhost:1025` AUTH PLAIN）与 Turnstile（最后一步开启）。
>   - `scripts/setup-epusdt.mjs`：无人值守 `/api/install`、强随机后台密码、4 链（`binance`/`tron`/`ethereum`/`arbitrum`）7 币（USDT×4 + USDC×3，`min_amount=0`）与 8 钱包池配置及断言。Windows Git Bash 调用时请加 `MSYS_NO_PATHCONV=1` 防止 `/app/runtime` 被转换为 Windows 路径。
>   - `scripts/extract-codex-key.py`：把 Sub2API `accounts.id=1` 的 `credentials` 提取为 New API Codex OAuth JSON。
>   - `smtp-bridge/`：把 Python SMTP→Mail Worker 桥迁移进 `new-api` netns 的脚本与 systemd 单元（30s netns 自检 timer）。
>   - `scripts/rollback-to-sub2api.sh`：一键回滚（停用 New API Codex 渠道、OAuth 凭据回写 Sub2API、Caddy 切回 `127.0.0.1:8080`、停 `new-api` 启 `sub2api`、恢复旧 SMTP 桥，绝不删除容器或数据卷）。
> - **Codex 使用约束**：上游强制 `stream:true`（客户端须开启流式），已开启 `global.chat_completions_to_responses_policy` 支持 `/v1/chat/completions` 流式调用。本地验收与生产冒烟均真实出 token 并按 `QuotaPerUnit=500000`、`Price=1` 扣费。

---

## 历史存档：原 Sub2API 前台方案

基于原版 [Wei-Shaw/sub2api](https://github.com/Wei-Shaw/sub2api)（`standard` 预充值计费模式）搭建的开源 AI API 营业前台与网关方案。前端落地页与用户控制台托管在 Cloudflare Pages，推理流量经独立 API 域名反代到后端源站；源站隐藏在密钥锁之后，管理后台不暴露公网。

> 本项目只包含营业网关、反代、邮件桥接与运维脚本，不包含也不修改 Sub2API 后端本体。后端请单独部署原版 `Wei-Shaw/sub2api`。

## 功能亮点

- **原版预充值计费**：直接使用 Sub2API `RUN_MODE=standard`（初始余额 0、余额不足返回 `403 INSUFFICIENT_BALANCE`、分组倍率计费、每人最多 N 张 Key），不魔改后端，方便跟随上游升级。
- **前后端域名分离 + 源站密钥锁**：
  - 主域 Pages（如 `https://<main>.pages.dev`）：静态落地页（`/`、`/docs`）+ 反代用户控制台与 `/api/v1`（非 admin）。
  - API 域 Pages（如 `https://<api>.pages.dev`）：只反代推理路径 `/v1/`、`/backend-api/codex/`、`/v1/models`、`/health`，供 Codex CLI / OpenAI SDK / 聊天客户端填写。
  - 源站 Caddy 强制校验 `X-Origin-Auth` 密钥头（由 Pages Function 注入），无密钥一律返回 403，仅 `/health` 开放。
- **管理后台公网隔离**：主域 Function 屏蔽 `/admin`、`/api/v1/admin`、`/setup`、`/home`（404）；源站容器只监听 `127.0.0.1:8080`，仅能通过 SSH 本地端口转发访问后台。
- **防机器人与限流**：Cloudflare Turnstile 保护登录/注册；服务端登录、注册、发验证码接口内置限流（Redis 异常 fail-close）；支持用户级 RPM 限制（如 `default_user_rpm_limit = 60`）与用户并发上限，防止脚本刷爆共享账号池。
- **邮箱验证码注册与找回密码**：通过独立 Cloudflare Worker 调用 **Cloudflare Email Sending**（`send_email` 绑定）发送验证码，配合自包含 Python SMTP → HTTPS 桥，无需第三方 SMTP 服务，零 Python 第三方依赖。
- **每日自动备份**：支持用 systemd timer 每日定时执行 `pg_dump` 与配置归档（保留 N 天、权限 600），可按需开启余额不足 / 上游额度邮件告警。

## 架构图

```
                         浏览器（用户 / 朋友）                          Codex CLI / SDK / 客户端
                                  │                                            │
                                  │ https://<main>.pages.dev                    │ https://<api>.pages.dev/v1
                                  │  (落地页 /docs · 控制台 · /api/v1)            │  (/v1/* · /backend-api/codex/*)
                                  ▼                                            ▼
                 ┌──────────────────────────────────┐          ┌──────────────────────────────────┐
                 │   Cloudflare Pages：主域 site/     │          │  Cloudflare Pages：API 域 api-proxy│
                 │   [[path]].js                     │          │   functions/[[path]].js            │
                 │   · 静态白名单优先                 │          │   · 仅白名单推理路径               │
                 │   · 屏蔽 /admin 等路径 (404)       │          │   · 25MB 请求体上限 · 头清洗        │
                 │   · 注入 X-Origin-Auth             │          │   · 注入 X-Origin-Auth              │
                 └──────────────────┬───────────────┘          └─────────────────┬────────────────┘
                                    │      HTTPS (Header: X-Origin-Auth: <SECRET>)│
                                    └───────────────────┬────────────────────────┘
                                                        ▼
                                    ┌────────────────────────────────────────────┐
                                    │   源站（如 OCI / VPS）· Caddy (443)           │
                                    │   · /health 放行；无 X-Origin-Auth 一律 403   │
                                    │   · 反向代理 127.0.0.1:8080 (flush -1 流式)  │
                                    └───────────────────┬────────────────────────┘
                                                        ▼
                         ┌───────────────────────────────────────────────────────────┐
                         │  Docker Compose (/opt/sub2api)：sub2api + PostgreSQL + Redis│
                         │  RUN_MODE=standard · email_verify_enabled=true              │
                         │  SMTP: localhost:1025 (UseTLS=false, AUTH PLAIN)            │
                         └───────┬───────────────────────────────────────────┬───────┘
                                 │                                           │
   主理人管理后台（不开放公网）     │ 127.0.0.1:1025 (容器 netns)               │
                                 ▼                                           ▼
   ┌──────────────────────┐   ┌─────────────────────────────────┐   ┌──────────────────────────────┐
   │ 浏览器                │   │ sub2api-smtp-bridge.service     │   │ 上游 ChatGPT / Codex 账号池   │
   │ http://localhost:18080│  │ bridge.py (SMTP → HTTPS 桥)     │   │ (Sub2API 后台配置 Codex OAuth)│
   └──────────┬───────────┘   └─────────────────┬───────────────┘   └──────────────────────────────┘
              │ SSH 本地端口转发                  │ POST https://<worker>.workers.dev/send
              │ -L 18080:127.0.0.1:8080         │ Authorization: Bearer <BRIDGE_TOKEN>
              ▼                                 ▼
   ┌──────────────────────┐   ┌─────────────────────────────────┐   ┌──────────────────────────────┐
   │ 源站 sshd (22)       │   │ Cloudflare Worker mail-worker/  │──▶│ Cloudflare Email Sending     │
   │ 转发 127.0.0.1:8080  │   │ env.EMAIL.send() (send_email)   │   │ 发件人 verify@<你的域名>      │
   └──────────────────────┘   └─────────────────────────────────┘   └──────────────────────────────┘
```

## 目录结构

| 目录 / 文件 | 说明 |
|---|---|
| `site/` | 主域落地页（React + Vite）与主域 Pages Function `site/functions/[[path]].js`。前端 fork 自 [`Unit-777/sub2api-pages`](https://github.com/Unit-777/sub2api-pages)（MIT License，见 `site/LICENSE`）。 |
| `api-proxy/` | API 短子域的 Cloudflare Pages 项目：`wrangler.toml` 与 `functions/[[path]].js`（仅放行推理与模型列表路径，25MB 请求体上限，开启 `nodejs_compat` 支持流式转发）。 |
| `mail-worker/` | 独立发信 Cloudflare Worker（`src/index.js` + `wrangler.toml`）。通过 `send_email` 绑定走 Cloudflare Email Sending 发信，接收 SMTP 桥的 Bearer 认证 HTTPS 请求。 |
| `smtp-bridge/` | Python 标准库实现的 SMTP → HTTPS 桥（`bridge.py`）及生产自包含部署文件：netns 包装脚本、systemd service / 自检 timer 模板、`bridge.env.example`。 |
| `scripts/` | 运维脚本：SSH 后台隧道（`.sh` / `.cmd`）、源站密钥锁与 CORS 配置（`lock-origin.sh`）、无状态黑盒冒烟测试（`verify-billing.mjs`）。 |

## 从零部署与配置指南

### 0. 前置条件

- 一个 Cloudflare 账号（开通 Pages、Workers、**Cloudflare Email Sending**，并将你的发件域名接入 Email Sending 完成验证；免费层即可）。
- 一台 Linux 源站服务器（推荐 Ubuntu，安装好 Docker、Docker Compose、Caddy），域名或 `sslip.io` 类泛域名指向源站 IP 并能通过 Caddy 自动签发证书。
- 原版 `Wei-Shaw/sub2api` 后端（Sub2API + PostgreSQL + Redis），通过 Docker Compose 部署在源站 `/opt/sub2api`（本项目脚本默认该路径，可按需调整）。

### 1. 源站 Sub2API（standard 模式）

在 `/opt/sub2api` 的 Compose 配置中确保 Sub2API 以 standard 计费模式运行，并监听本机回环：

- `RUN_MODE=standard`：开启预充值按量计费（新用户余额 0，余额不足返回 403 `INSUFFICIENT_BALANCE`）。
- 端口映射建议只绑定 `127.0.0.1:8080:8080`，避免绕过 Caddy 直接访问 8080。
- 可选运营参数（环境变量或后台系统设置）：`API_KEY_CREATE_MAX_ACTIVE_PER_USER=3`（每人最多 3 张 Key）、`default_user_rpm_limit=60`（用户每分钟请求上限）、`default.user_concurrency=5`（用户并发上限）、关闭在线支付 `payment_enabled=false`（微信/人工转账后后台手动加余额）。
- 在 Sub2API 后台「账号」中添加上游账号（如 OpenAI Codex OAuth），并确认归入用户 Key 选择的默认分组（如 `openai-default`）。

> Caddy 最初可以先放行 80/443 让证书签发成功；部署完 Pages 后运行 `scripts/lock-origin.sh` 一键加上 `X-Origin-Auth` 强制校验。

### 2. 部署主域 Pages（`site/`）

`site/` 是 React + Vite 落地页，构建产物在 `site/dist`，Pages Function 位于 `site/functions/[[path]].js`。

**方式 A：连接 GitHub 仓库（Git 集成，推荐）**
在 Cloudflare Dashboard → Workers & Pages → Create → Pages → Connect to Git，选中本仓库：
- Project name：自定义（下文以 `<main-project>` 代指）
- Build command：`cd site && npm ci && cp .env.example .env.production && npm run build`（也可以直接配置 Pages 构建环境变量 `VITE_SUB2API_BASE_URL`、`VITE_API_PUBLIC_URL`，Vite 会优先读取构建环境变量）
- Build output directory：`site/dist`
- Root directory：`site`（Pages 会自动读取该目录下的 `functions/[[path]].js`）。
- 注意保证 `site/public` 不加 SPA 全兜底 `_redirects`。

**方式 B：Direct Upload（Wrangler 直接发布）**
```bash
cd site
npm ci
cp .env.example .env.production   # 首次构建先复制并修改里面的两个域名
npm run build
npx wrangler@4 pages deploy dist --project-name <main-project> --branch main
```

在主域 Pages 项目中通过 secret 配置 `ORIGIN_URL`（源站完整地址，不带结尾 `/`）和 `ORIGIN_AUTH_SECRET`（随机强密钥，Caddy 也用同一个值）：

```bash
npx wrangler@4 pages secret put ORIGIN_URL --project-name <main-project>
npx wrangler@4 pages secret put ORIGIN_AUTH_SECRET --project-name <main-project>
```

> **为什么 `ORIGIN_URL` 也建议存成 Secret**：Secret 跨部署保留；而在带 `wrangler.toml` 的目录执行 `wrangler pages deploy` 时，普通 `env_vars` 可能被 `wrangler.toml` 的配置覆盖清空。
> **重要**：Pages Function 只在部署时读取环境变量快照。**修改 Pages 环境变量或 Secret 后，必须重新部署一次 Pages（Redeploy）才会生效。**
> 另外：不要给 `site/public` 添加 SPA 全兜底 `_redirects`，也不要改 Pages 项目的 SPA fallback 配置，否则会干扰 `[[path]].js` 的静态白名单判定。
> 若启用 Cloudflare Turnstile，请在 Turnstile 控制台把你的主域 `*.pages.dev`（或自定义主域）以及 `localhost`（如需本地隧道登录）加入允许域名。

### 3. 部署 API 域 Pages（`api-proxy/`）

API 域独立成一个 Pages 项目（如 `<api-project>`），只需要纯 Functions。`dist/` 里不要放 `index.html` 占位页（否则根路径等非 API 请求会命中静态回退返回 HTML），只放一个 `_headers` 让目录非空并加上 `nosniff`，所有请求统一进入 Function 由白名单判定（非白名单一律 404 JSON）：

```bash
mkdir -p api-proxy/dist
printf '/*\n  X-Content-Type-Options: nosniff\n' > api-proxy/dist/_headers
cd api-proxy
# wrangler.toml 已含 pages_build_output_dir = "./dist" 与 compatibility_flags = ["nodejs_compat"]
npx wrangler@4 pages secret put ORIGIN_URL --project-name <api-project>
npx wrangler@4 pages secret put ORIGIN_AUTH_SECRET --project-name <api-project>
# 配好 secret 后执行部署：
npx wrangler@4 pages deploy dist --project-name <api-project> --branch main
```

部署完成后，OpenAI 兼容客户端与 Codex CLI 的 Base URL 填 `https://<api-project>.pages.dev/v1`（Function 同时放行 `/backend-api/codex/` 路径）。

### 4. 源站密钥锁与 CORS（`scripts/lock-origin.sh`）

在源站服务器上执行（脚本会备份 `config.yaml` 和 `/etc/caddy/Caddyfile`，幂等写入 CORS 白名单，重建并等待 `/health` 200，写入强制 `X-Origin-Auth` 的 Caddyfile 并 reload）：

```bash
sudo ORIGIN_DOMAIN=<你的源站域名> \
     MAIN_ORIGIN=https://<main-project>.pages.dev \
     SITE_NAME=算力小铺 \
     bash scripts/lock-origin.sh "<与 Pages secret 相同的 ORIGIN_AUTH_SECRET>"
```

脚本最后会自动输出无密钥访问（期望 403）与 `/health`（期望 200）的检查结果。所有文件均使用 LF 换行（仓库 `.gitattributes` 已强制）。

### 5. 部署发信 Worker（`mail-worker/`）

前置：在 Cloudflare Dashboard → Email Sending 中完成你的发件域名接入与 DNS 记录验证，并确保 `wrangler.toml` 中 `allowed_sender_addresses` 包含你的发件邮箱。

1. 编辑 `mail-worker/wrangler.toml` 的 `[vars]`（以及 `[[send_email]]` 的 `allowed_sender_addresses`）：
   - `MAIL_FROM_ADDRESS`：发件邮箱，如 `verify@yourdomain.com`（**必须在 `allowed_sender_addresses` 里**）。
   - `MAIL_FROM_NAME`：发件人显示名，默认 `算力小铺`。
   - `MAIL_REPLY_TO`：回复地址。
2. 部署 Worker 并设置共享密钥（生成一个随机强字符串作为 `BRIDGE_TOKEN`）：
   ```bash
   cd mail-worker
   npx wrangler@4 deploy
   npx wrangler@4 secret put BRIDGE_TOKEN
   # 记下部署后的 Worker 地址，如 https://sub2api-mail-sender.<你的子域>.workers.dev
   ```
   若改了 `wrangler.toml` 的 `name`，Worker 地址前缀也会相应改变，下文 `MAIL_WORKER_URL` 要对应填写 `https://<worker-name>.<子域>.workers.dev/send`。

### 6. 部署 SMTP → HTTPS 桥（`smtp-bridge/`）

Sub2API（Go `net/smtp` 的 `smtp.PlainAuth`）要求明文 SMTP 连接的目标主机名为 `localhost`，而桥要放进 Sub2API 容器的网络命名空间监听 `127.0.0.1:1025`，通过本机网络出栈访问 Worker（桥内自带系统 DNS 失败时的 UDP DNS 兜底查询与自定义 `User-Agent: sub2api-smtp-bridge/1.0`）。

在源站服务器上执行：

```bash
sudo mkdir -p /opt/smtp-bridge
sudo cp smtp-bridge/bridge.py smtp-bridge/run-in-sub2api-netns.sh smtp-bridge/ensure-synced.sh /opt/smtp-bridge/
sudo chmod +x /opt/smtp-bridge/run-in-sub2api-netns.sh /opt/smtp-bridge/ensure-synced.sh

sudo cp smtp-bridge/bridge.env.example /opt/smtp-bridge/bridge.env
sudo nano /opt/smtp-bridge/bridge.env   # 按下表修改
sudo chmod 600 /opt/smtp-bridge/bridge.env

sudo cp smtp-bridge/sub2api-smtp-bridge.service.example /etc/systemd/system/sub2api-smtp-bridge.service
sudo cp smtp-bridge/sub2api-smtp-bridge-check.service.example /etc/systemd/system/sub2api-smtp-bridge-check.service
sudo cp smtp-bridge/sub2api-smtp-bridge-check.timer.example /etc/systemd/system/sub2api-smtp-bridge-check.timer

sudo systemctl daemon-reload
sudo systemctl enable --now sub2api-smtp-bridge.service sub2api-smtp-bridge-check.timer
sudo systemctl status sub2api-smtp-bridge.service --no-pager
```

`bridge.env` 说明：

| 变量 | 示例值 | 说明 |
|---|---|---|
| `BIND_HOST` | `127.0.0.1` | 在 sub2api 容器 netns 内只监听回环，绝不暴露公网 |
| `BIND_PORT` | `1025` | SMTP 监听端口 |
| `BRIDGE_SMTP_USER` | `sub2api` | SMTP AUTH 用户名（Sub2API 后台 `smtp_username` 与此一致） |
| `BRIDGE_SMTP_PASS` | 随机强密码 | SMTP AUTH 密码（Sub2API 后台 `smtp_password` 与此一致） |
| `MAIL_WORKER_URL` | `https://<worker>.<subdomain>.workers.dev/send` | 你的发信 Worker `/send` 地址 |
| `BRIDGE_TOKEN` | 与 Worker secret `BRIDGE_TOKEN` 相同的随机串 | Bearer 鉴权令牌 |
| `MAIL_ALLOWED_FROM_DOMAIN` | `yourdomain.com` | 仅允许该域名的 envelope from（应与 `MAIL_FROM_ADDRESS` 域名一致） |

工作原理：`sub2api-smtp-bridge.service` 先等待 `sub2api` 容器 Running，再通过 `run-in-sub2api-netns.sh` 用 `nsenter -t <sub2api_pid> -n` 把 `bridge.py` 放进容器网络命名空间执行。`sub2api-smtp-bridge-check.timer` 每 30 秒运行 `ensure-synced.sh`，对比容器 PID 与桥 `MainPID` 的 `/proc/<pid>/ns/net`，若 sub2api 容器重建导致 netns 变化则自动重启桥。

### 7. Sub2API 后台邮件与安全设置

进入管理后台（通过 SSH 隧道访问 `http://localhost:18080`），在系统设置 / 邮件与认证设置中配置（也可写入配置文件）：

```ini
smtp_host=localhost
smtp_port=1025
smtp_use_tls=false
smtp_username=sub2api
smtp_password=<你的 BRIDGE_SMTP_PASS>
smtp_from_email=<你的发件邮箱，如 verify@yourdomain.com>
smtp_from_name=算力小铺
email_verify_enabled=true
password_reset_enabled=true
turnstile_enabled=true
```

同时建议在后台开启 `registration_enabled=true`、`model_plaza_enabled=true`，关闭 `payment_enabled` / `subscription_enabled`（纯手动充值场景），并配置好 Turnstile Site Key / Secret Key。

## 运维与管理后台入口

### 1. 管理后台入口（双层保护：Cloudflare Access + Sub2API 网站登录）

后台既可以通过 SSH 本地隧道私密访问（见下方备用方式），也可以用推荐的**浏览器直达双层门禁**方案：使用者先过 **Cloudflare Access**（例如只允许主理人邮箱通过一次性验证码 OTP 登录），再输入 **Sub2API 网站管理员账号密码**登录；`cs-admin.<你的域名>` 之外，公开主域和 API 域依然屏蔽所有 admin 路径（404）。

推荐的独立隧道 + Access 搭建方式（需要你在 Cloudflare 已有一个托管域名 zone，例如 `example.com`）：

1. **建隧道**：Cloudflare Zero Trust → Networks → Tunnels → Create a tunnel（选 `cloudflared`、远程管理模式），或 API 创建 `POST /accounts/<acc>/cfd_tunnel`（`config_src: cloudflare`）。
2. **建 Access 应用与策略**：Zero Trust → Access → Applications → Add → Self-hosted，域名填 `admin.example.com`（假设你用它做后台入口），创建 Allow 策略（Include → Emails → 填你自己的邮箱，如 `you@example.com`），登录方式选 One-time PIN。记下应用的 **AUD tag**。
3. **配隧道 ingress（开启源站侧 Access JWT 校验）**：隧道 Settings / Configuration 或 API 设置 `config.ingress`：
   ```json
   {
     "config": {
       "ingress": [
         {
           "hostname": "admin.example.com",
           "service": "http://127.0.0.1:8080",
           "originRequest": {
             "access": { "audTag": ["<你的Access应用AUD>"], "required": true, "teamName": "<你的团队名>" }
           }
         },
         { "service": "http_status:404" }
       ]
     }
   }
   ```
   `teamName` 是你的 Zero Trust 团队域前缀（如 `https://<teamName>.cloudflareaccess.com` 中的部分）。`http://127.0.0.1:8080` 直连容器回环，不经过公网 Caddy。
4. **DNS 与启动隧道**：添加 proxied `CNAME admin.example.com → <tunnel-id>.cfargotunnel.com`；在服务器安装官方 `cloudflared` 包，用环境变量 `TUNNEL_TOKEN`（通过 `600` 权限的 systemd `EnvironmentFile` 注入）运行 `cloudflared --no-autoupdate tunnel run`。
5. **Turnstile 白名单同步**：因为 Sub2API 登录页带 Turnstile，务必在 Cloudflare Turnstile 组件的 Domains 里同时加入 `admin.example.com`（和 `compute-shop.pages.dev`、`localhost`），否则过了 Access 后登录表单的人机验证会报域名不匹配。

> 这样公网上任何未通过 Access 的请求只会收到 `302` 跳转到 Cloudflare 登录页；隧道内也强制校验 Access JWT（`originRequest.access.required=true`），即使绕过边缘直连隧道配置也无法穿透。

### 2. 备用：一键打开管理后台 SSH 隧道

管理后台也可以在完全不开放任何公网入口的情况下，通过 SSH 本地隧道私密访问（需通过环境变量指定 SSH 登录信息，切勿把私钥或 `.env` 提交进 Git）：

```bash
# macOS / Linux / Git Bash
export SUB2API_SSH_HOST='ubuntu@<服务器IP>'          # SSH 登录目标（user@host）
export SUB2API_SSH_KEY="$HOME/.ssh/your-key.pem"   # 本地 SSH 私钥路径
export ADMIN_LOCAL_PORT=18080                      # 可选，默认 18080
bash scripts/open-admin-tunnel.sh
```

Windows 可在命令提示符先 `set SUB2API_SSH_HOST=...` 和 `set SUB2API_SSH_KEY=...` 后双击 `scripts/open-admin-tunnel.cmd`（或在终端直接运行）。缺少必填变量时会打印中文提示并退出。

隧道建立后保持窗口不关闭，浏览器打开 `http://localhost:18080` 进入 Sub2API 后台。

### 3. 线上黑盒冒烟测试（`scripts/verify-billing.mjs`）

只发公开 GET 与被 Turnstile 拦截的 POST，不登录、不注册测试用户、不写脏数据：

```bash
# 默认测试 https://compute-shop.pages.dev 和 https://csapi2.pages.dev，可用 MAIN_BASE / API_BASE 覆盖
MAIN_BASE=https://<main-project>.pages.dev \
API_BASE=https://<api-project>.pages.dev \
node scripts/verify-billing.mjs

# 可选：传入一张绑定默认分组的测试用户 Key，额外验证余额门控（0 余额 403 / 有余额 200）
TEST_API_KEY=sk-... MAIN_BASE=... API_BASE=... node scripts/verify-billing.mjs
```

默认输出 `SUMMARY: 12/12 passed`（传入 `TEST_API_KEY` 时为 `13/13`）。

另有本地单元回归脚本 `node scripts/test-proxy-paths.mjs`（38 项断言，无需联网、不碰生产），专门验证两个 Pages Function 的百分号编码/双重编码/大小写/反斜杠/路径穿越封禁不会被绕过（如 `%61dmin`、`%2561dmin`、`%2e%2e` 一律在边缘返回 404 且不打上游），正常路径转发给上游时也只使用规范化后的路径。检查项涵盖：落地页、用户文档 `/docs`、Sub2API 控制台反代、公开设置（注册/模型广场开启、在线支付关闭、Turnstile 开启、`email_verify_enabled=true`、`password_reset_enabled=true`）、两个域名屏蔽 admin API、API 域不放行登录接口、无 Turnstile token 登录被拒、API 域无 Key 返回 401。

### 4. 源站加锁（`scripts/lock-origin.sh`）

```bash
sudo ORIGIN_DOMAIN=origin.example.com \
     MAIN_ORIGIN=https://<main-project>.pages.dev \
     bash scripts/lock-origin.sh "<ORIGIN_AUTH_SECRET>"
```

- 参数 `$1`：必填，`ORIGIN_AUTH_SECRET`。
- 环境变量 `ORIGIN_DOMAIN`：必填，源站域名（不含 `https://`）。
- 环境变量 `MAIN_ORIGIN`：可选，默认 `https://compute-shop.pages.dev`，写入 `cors.allowed_origins`。
- 环境变量 `SITE_NAME`：可选，默认 `算力小铺`（用于日志标识）。
- 脚本不调用任何需要 Turnstile 的登录接口，只用 `http://127.0.0.1:8080/health` 判断后端就绪。备份文件带时间戳 `.bak.<ts>`。

## 安全最佳实践清单

1. **密钥绝不入库**：`ORIGIN_AUTH_SECRET`、`BRIDGE_TOKEN`、`BRIDGE_SMTP_PASS`、Turnstile Secret、数据库密码等一律通过 Pages Secret / Worker Secret / 源站 600 权限 env 文件配置。`.gitignore` 已忽略 `.env*`（仅放行 `.env.example`）、`*.pem`、`*.key`、`*.local`、`.dev.vars` 等文件，提交前仍请自行 `git status` 检查。
2. **源站 IP 不公开**：源站域名不要写进公开前端仓库代码（统一通过 `ORIGIN_URL` 变量注入）；Pages 环境变量或 Secret 修改后记得**重新部署 Pages** 才会生效。
3. **源站双重收敛**：源站必须开启 Caddy 的 `X-Origin-Auth` 校验（无密钥 403），Sub2API 8080 端口只绑定 `127.0.0.1`，`smtp-bridge` 在 netns 内只绑定 `127.0.0.1:1025`。若以后源站改用接入你自己 Cloudflare 账号的域名 + Cloudflare 回源证书，可进一步在防火墙/安全组只对 Cloudflare IP 段开放 80/443。
4. **立即修改默认管理员密码**：首次登录 Sub2API 后台后立刻改掉默认/初始密码（`ADMIN_EMAIL`/`ADMIN_PASSWORD` 默认值不要用上线）。
5. **开启 2FA 与后台网络隔离**：支持 2FA 的系统/账号务必开启；SSH 建议仅允许密钥登录、禁用密码登录，云安全组限制 22 端口来源 IP。
6. **邮件发件人与 Worker 权限最小化**：`mail-worker` 的 `BRIDGE_TOKEN` 独立于其他服务，发件地址固定且受 `MAIL_ALLOWED_FROM_DOMAIN` 与 Worker `allowed_sender_addresses` 双重约束；桥日志和 Worker 日志均不记录收件人、主题或正文内容。
7. **数据库定时备份**：配置每日 systemd timer 执行 `pg_dump` 与配置归档，保留至少 7–14 天，权限设为 `600`，并定期演练恢复流程。

## 开源许可证

- 本项目自有代码（Pages Functions、`mail-worker/`、`smtp-bridge/`、`scripts/`、文档等）采用 **MIT License**（见根目录 [`LICENSE`](LICENSE)）。
- `site/` 前端 fork 自 [`Unit-777/sub2api-pages`](https://github.com/Unit-777/sub2api-pages)，遵循其原始 **MIT License**（见 [`site/LICENSE`](site/LICENSE)）。
- 后端 [`Wei-Shaw/sub2api`](https://github.com/Wei-Shaw/sub2api) 作为独立进程部署使用，遵循其自身的 **LGPL-3.0** 许可证；其他第三方依赖各自遵循其原许可证。
