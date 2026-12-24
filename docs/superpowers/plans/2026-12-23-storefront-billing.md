# sub2api-storefront Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把已在 OCI 运行的 Sub2API（0.2.32）切到 standard 计费模式（预充值余额按量扣 + 自助注册），并把开源首页 `Unit-777/sub2api-pages` 部署到 Cloudflare Pages + OCI 同机镜像，通过 `home_content` iframe 作为营业前台。

**Architecture:** 计费/注册/模型广场/充值全部用 Sub2API 原生能力（改 `.env` + 后台设置，不改二进制）；前台是一份纯静态 React 站点，`home_content` 指向它；CORS 白名单 + 同机镜像兜底可达性。

**Tech Stack:** Sub2API 0.2.32（Docker Compose，OCI Ubuntu 24.04 arm64，Caddy）、Cloudflare Pages（wrangler）、Vite 8 + React 19 + Tailwind 4（sub2api-pages，MIT）、Sub2API admin/user REST API。

**Spec:** `docs/superpowers/specs/2026-12-23-storefront-billing-design.md`

## Global Constraints

- 实例：`https://147-5-116-85.sslip.io`，SSH `ubuntu@147.5.116.85`（key: `../sub2api-oci/ssh/sub2api.key`），部署目录 `/opt/sub2api`，容器名 `sub2api` / `sub2api-postgres` / `sub2api-redis`。
- 管理员：`admin-62a422@sub2api.local`，密码见 `../sub2api-oci/prod/ADMIN-CREDENTIALS.txt`；**不得把密钥/密码写进任何提交文件**。
- 保留：`BIND_HOST=127.0.0.1`、`SERVER_PORT=8080`、`API_KEY_CREATE_MAX_ACTIVE_PER_USER=3`、PG/Redis 调参、Caddy TLS 与域名。
- 切 standard：`RUN_MODE=standard`，移除 `SIMPLE_MODE_CONFIRM`；改前必须备份 `/opt/sub2api`。
- 设置目标值：`registration_enabled=true`、`email_verify_enabled=false`、`password_reset_enabled=false`、`promo_code_enabled=true`、`model_plaza_enabled=true`、`payment_enabled=false`、`subscription_enabled=false`、`affiliate_enabled=false`；分组沿用 `openai-default`（id 2，`rate_multiplier=1.0`）；新用户余额 0。
- 前台：fork `Unit-777/sub2api-pages` 到 `sub2api-storefront/site/`（保留 MIT LICENSE）；文案最小改动（在线充值 → 联系主理人转账加余额）；`docs.html` = 朋友版文档 HTML；双托管（Pages + OCI `/home/`），`home_content` 用实测可达者。
- 充值口径：人民币按当日汇率折算美元（约 ¥7.3 = $1），管理员手动加余额。
- 占位：站点名、微信号未提供前，`site_name` 暂用 `Sub2API`，联系方式留空/「找主理人」，文档注明待填。

## Review Focus

1. **切 standard 后管理员自己还能不能登录/改设置**：切完立即 `GET /health` + 管理员登录 + `GET /api/v1/admin/settings`，失败就回滚 `.env` 备份。
2. **新注册用户余额 0 时必须被计费拦截**：注册测试用户 → 建 Key（绑 openai-default）→ `/v1/models` 200 → `/v1/chat/completions` 必须是余额不足类 4xx（不是 200/503）；管理员加 $5 后才越过余额检查。
3. **注册接口被关闭时前台「注册」入口会 404**：`registration_enabled=true` 后 `POST /api/v1/auth/register` 必须成功；若失败检查设置是否真正写入。
4. **`home_content` 指向的 iframe 不可达会让首页整页空白**：设置后从本机 `curl --noproxy` 与实例侧都要能 200；不可达就切另一个地址或清空回退。
5. **`cors.allowed_origins` 没加 Pages origin 时 iframe 停在「已识别实例」**：`GET /api/v1/settings/public` 带 `Origin: https://<project>.pages.dev` 应返回 `Access-Control-Allow-Origin`；CSP `frame-src` 含该 origin。

---

### Task 1: 切 standard 计费 + 后台设置 + API 级验证（OCI 实例）

**Files:**
- Modify: 远端 `/opt/sub2api/.env`（本地副本 `../sub2api-oci/prod/.env` 同步改，不入库）
- Create: `sub2api-storefront/scripts/verify-billing.mjs`（API 冒烟脚本，读环境变量 `SUB2API_BASE`、`ADMIN_EMAIL`、`ADMIN_PASSWORD`）

**Interfaces:**
- Produces: `node scripts/verify-billing.mjs` 输出逐项 `PASS/FAIL` 并以非零退出码表示失败。
- Consumes: admin API `PUT /api/v1/admin/settings`（部分字段）、`POST /api/v1/admin/users/:id/balance` `{balance, operation:"add", notes}`、`POST /api/v1/auth/register`、`POST /api/v1/auth/login`、`POST /api/v1/keys` `{name, group_id:2}`。

- [ ] **Step 1: 备份远端**：`ssh ... 'cd /opt && sudo tar czf /root/sub2api-backup-$(date +%F-%H%M).tgz sub2api'`，确认文件存在且 >1MB。
- [ ] **Step 2: 改远端 `.env`**：`RUN_MODE=standard`；删 `SIMPLE_MODE_CONFIRM`；`docker compose -f docker-compose.yml up -d`；等 `/health` 200；日志无 `Running in SIMPLE mode`。
- [ ] **Step 3: 检查合规确认状态**：admin 登录后 `GET /api/v1/admin/compliance`；若 `required=true`，`POST /api/v1/admin/compliance/accept` `{phrase:<ack_phrase_zh>, language:"zh"}`（记录到交付说明，提醒主理人自行阅读合规文档）。
- [ ] **Step 4: `PUT /api/v1/admin/settings`** 写入 Global Constraints 的设置目标值（`site_name` 暂 `Sub2API`，`site_subtitle`、`contact_info`、`doc_url` 后填）；`GET` 回读确认字段已生效。
- [ ] **Step 5: 写并跑 `scripts/verify-billing.mjs`**：
  - 注册 `qa-billing-<ts>@test.local` → 200；登录拿 token；`GET /api/v1/user`（或 me）余额 0；
  - 建 Key（`group_id:2`）→ 200；`GET /v1/models` 带 Key → 200 且 `data.length>0`；
  - `POST /v1/chat/completions` 带 Key → 期望 4xx 余额不足（记录 status+message，不可是 200）；
  - admin 给该用户 `POST /api/v1/admin/users/:id/balance {balance:5, operation:"add"}` → 用户余额变 5；再调 `/v1/chat/completions` → 不再因余额被拒（无上游账号时 503 属预期）；
  - 清理：禁用/删除测试用户（`DELETE /api/v1/admin/users/:id`），输出汇总。
- [ ] **Step 6: Commit** `feat: add billing verification script`（只提交脚本，不提交凭据）。

### Task 2: 营业前台（fork sub2api-pages → 配置 → 构建 → Pages + 同机镜像 → CORS → home_content）

**Files:**
- Create: `sub2api-storefront/site/`（fork 自 `https://github.com/Unit-777/sub2api-pages`，去掉其 `.git`，保留 `LICENSE`）
- Create: `sub2api-storefront/site/.env.production`、`sub2api-storefront/site/public/docs.html`（复制朋友版文档 HTML）
- Modify: 远端 `/etc/caddy/Caddyfile`（加 `/home/*` 静态路由）、远端 `/opt/sub2api-home/`
- Create: `sub2api-storefront/README.md`（管理员操作小抄 + 部署记录）

**Interfaces:**
- Produces: 首页 URL（Pages 或 `https://147-5-116-85.sslip.io/home/`）；`home_content` 设置值；`docs.html`。

- [ ] **Step 1: clone + 去 `.git` + 读 README 的 env/URL 参数**；`npm ci && npm run build` 先跑通原始构建。
- [ ] **Step 2: 查 Sub2API 前端模型广场路由与站点路径**（`frontend/src/router`），确定 `VITE_PRICING_URL`；写 `.env.production`（`VITE_SITE_NAME=Sub2API`、`VITE_SHOW_PRICING=always`、`VITE_DOCS_URL`、`VITE_PRICING_URL`、`VITE_CONTACT_URL` 留空）。
- [ ] **Step 3: 最小文案改动**（`src/i18n/zh.ts` / `content.ts`）：把「在线充值/立即充值」类表述改为「联系主理人充值」；不动布局与图。
- [ ] **Step 4: 构建**：`npm run build`，产物含 `dist/docs.html`。
- [ ] **Step 5: Cloudflare Pages 部署**：`npx wrangler pages deploy dist --project-name sub2api-home`（需用户已 `wrangler login` 或有 `CLOUDFLARE_API_TOKEN`；未登录则请用户执行 `npx wrangler login`）。记录实际 URL。
- [ ] **Step 6: 同机镜像**：`scp -r dist/* ubuntu@IP:/opt/sub2api-home/`；Caddyfile 加 `handle_path /home/* { root * /opt/sub2api-home; file_server }`；`caddy validate` + `systemctl reload caddy`；`curl --noproxy https://147-5-116-85.sslip.io/home/` 200。
- [ ] **Step 7: CORS**：`PUT /api/v1/admin/settings` 或 config 加 `cors.allowed_origins` 含 Pages origin（及 `https://147-5-116-85.sslip.io`）；带 `Origin` 请求 `/api/v1/settings/public` 验证 ACAO 头。
- [ ] **Step 8: `home_content`**：按可达性实测选 URL（`?theme=dark&lang=zh`）；`GET /api/v1/settings/public` 回读；`curl -I https://147-5-116-85.sslip.io/` 的 CSP `frame-src` 含该 origin；首页 200。
- [ ] **Step 9: Commit** 站点与 README。

### Task 3: 更新朋友版上手文档（md + html）

**Files:**
- Modify: `../sub2api-edge/docs/product/2026-12-21-friend-guide.md`、`.html`

- [ ] **Step 1**：流程改为「打开网站 → 注册/登录 → 联系主理人微信充值（按当日汇率，约 ¥7.3 = $1）→ 建 Key（选 `openai-default` 分组）→ 接入」；补余额/计费说明（按官方价从余额扣、余额不足报错）；「初始密码」改为备选；占位符（站点名/微信号）保留待填。
- [ ] **Step 2**：把更新后的 HTML 复制为 `sub2api-storefront/site/public/docs.html`，重建并重新部署/镜像。
- [ ] **Step 3**：Commit（两个仓库各自提交）。

### Task 4: QA 独立验收

- [ ] 由 QA 按 spec §10 验收清单逐项跑（API 级 + 页面可达 + iframe + 文档），输出 `PASS/FAIL` 报告与遗留项。

---

## 交付验收（对应 spec §10）

1. `health` 200，日志无 SIMPLE 提示。
2. public settings 字段正确（注册/模型广场开，支付/订阅/返佣关，`home_content` 已填）。
3. 新用户注册 → 余额 0 → Key → `/v1/models` 200、`/v1/chat/completions` 被余额拦截；加 $5 后不再被余额拦截。
4. 首页整页显示 landing，CSP 含 frame-src origin，页面「已连接」；登录/注册/模型广场/文档链接正确。
5. 朋友文档更新并提交；README 管理员小抄完成。
