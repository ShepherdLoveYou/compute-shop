# sub2api-storefront 设计文档：开源营业前台 + 预充值计费

- 日期：2026-12-23
- 状态：待评审（brainstorming 产物）
- 项目目录：`sub2api-storefront/`（新仓库；实例与运维脚本仍在 `sub2api-oci/`、文档在 `sub2api-edge/`）
- 一句话：给已在 OCI 上运行的 Sub2API（0.2.32）开启「**预充值余额按量扣费 + 自助注册**」，并用开源首页模板 **sub2api-pages** 部署到 **Cloudflare Pages** 作为营业前台（通过 Sub2API 内置 `home_content` iframe 嵌入）。

---

## 1. 意图与缘由

现状：`https://147-5-116-85.sslip.io` 上的 Sub2API 以 **simple 模式** 给朋友免费使用（跳过计费），无对外营业前台，注册关闭（`registration_enabled=false`），`home_content=""`。

主理人新要求：

- **朋友也要收费**：改为预充值余额、按量（token）扣费。
- **多租户口径**：每人一个账号（Sub2API 原生 user 级），分组当套餐；不做组织/团队级多租户。
- **加一层开源营业前台**：落地页 + 定价/充值入口 + 登录/注册入口 + 文档链接；尽量用 GitHub 开源项目，不重写 Sub2API 已有页面。
- **收款**：先**手动加余额**（朋友线下转账 → 管理员后台加余额）；易支付/官方支付放 P1。
- **定价**：先用内置官方模型价 + 分组倍率 1.0，后续后台可调。

## 2. 目标 / 非目标 / 反目标

### 目标（P0）

1. Sub2API 切回 **standard 模式**，计费生效：余额按 token 扣费；模型价格用内置官方价；分组倍率 1.0。
2. 开启自助注册（`registration_enabled=true`）与模型广场（`model_plaza_enabled=true`）；新用户初始余额 0、无赠送额度。
3. 上线开源营业前台：fork `Unit-777/sub2api-pages`（MIT），部署到 **Cloudflare Pages**，`home_content` 指向它；iframe 页面进入「已连接」状态。
4. 管理员手动加余额流程可用：转账 → 后台给用户加余额 → 用户即可调用 API，余额按 usage 扣减。
5. 保持每人最多 3 张 Key；Codex 账号 → 付费分组 → 用户 Key 的绑定正确。
6. 更新朋友版上手文档（注册 → 联系主理人充值 → 建 Key → 接入）。

### 非目标（本期不做）

- 接易支付 / 支付宝 / 微信 / Stripe 自动充值（**P1**；`payment_enabled=false`，模板自动隐藏在线充值或文案改为联系主理人）。
- 组织/团队级多租户、订阅套餐（`subscription_enabled` 暂不用）、邀请返佣、发票/工单、独立价格页站。
- 自写独立前台；不引入第二套网关（不做 New-API 门面）。

### 反目标

- 不重写 Sub2API 已有页面（登录/注册/模型广场/用户端/管理端）。
- 不引入第二套账本或双跳网关。
- 不让新注册用户白嫖：无初始赠送，余额 0 不可调用。
- 不改现有域名/TLS 结构（仍是 `https://147-5-116-85.sslip.io` + Caddy 反代）。

## 3. 约束与已核实事实（2026-12-23）

- **实例**：OCI `VM.Standard.A1.Flex` 1 OCPU / 4GB，Ubuntu 24.04 arm64，`/opt/sub2api`，Docker Compose 本地目录版，`weishaw/sub2api:latest`（实测 **0.2.32**），Caddy 2.6.2 反代 `127.0.0.1:8080`，域名 `https://147-5-116-85.sslip.io`（Let's Encrypt 正常）。
- **当前 `.env`**：`RUN_MODE=simple`、`SIMPLE_MODE_CONFIRM=true`、`BIND_HOST=127.0.0.1`、`SERVER_PORT=8080`、`API_KEY_CREATE_MAX_ACTIVE_PER_USER=3`、`SIMPLE_MODE_KEY_RATE_LIMIT_ENABLED=true`、PG/Redis 4GB 调参；管理员 `admin-62a422@sub2api.local`（凭据在 `sub2api-oci/prod/ADMIN-CREDENTIALS.txt`）。
- **当前 public settings**（`GET /api/v1/settings/public`）：`version=0.2.32`、`registration_enabled=false`、`payment_enabled=false`、`model_plaza_enabled=false`、`home_content=""`、`subscription_enabled=true`。
- **实例存量数据（2026-12-23 实查）**：`users` 只有 1 个管理员（`admin-62a422@sub2api.local`）；`accounts=0`、`api_keys=0`；`groups` 有 7 个默认分组，其中 `openai-default`（id 2，platform=openai，`rate_multiplier=1.0`）。**没有存量成员/Key/上游账号需要迁移**。
- **内置价目表**：实例 `/app/data/model_pricing.json` 已覆盖主流 GPT-5 / Codex 模型（`gpt-5.1-codex`、`gpt-5.2-codex`、`gpt-5.3-codex`、`gpt-5.4`、`gpt-5.5`、`gpt-5.5-pro` 等）→ 「只用内置官方价」成立；上线后对实际售卖的模型再核对一次即可。
- **用户可选分组**：本地实测（0.2.32）成员 `allowed_groups=null` 时可以把自己的 Key 绑定到 `openai-default`（PUT `/api/v1/keys/:id` `{group_id:3}` 返回 200）→ 新注册用户默认可选 `openai-default`，靠「余额 0」拦截白嫖，不需要管理员逐个授权分组。
- **Sub2API 首页机制**：设置项「设置 → 站点 → 首页内容」= `home_content`；以 `http(s)://` 开头时 `HomeView.vue` 把它当 iframe `src` 整页渲染（父站顶栏/页脚不再出现）；后端 `GetFrameSrcOrigins()` 自动把它的 origin 注入父站 CSP `frame-src`，无需手改 CSP；父站 `X-Frame-Options: DENY` 不影响 iframe 子页。清空 `home_content` 即回退默认首页。
- **开源首页 `Unit-777/sub2api-pages`**（MIT，0★，最后更新 2026-10-21；React 19 + Vite 8 + Tailwind 4，纯静态、零后端；面向 Sub2API 0.2.17）：
  - `npm ci && npm run build` → `dist/`；可部署 Vercel / Cloudflare Pages / Netlify / Nginx。
  - 实例地址推导：`?api=` → `VITE_SUB2API_BASE_URL` → `document.referrer` 的 origin（iframe 嵌入时自动生效，零配置）。
  - 读取 `GET /api/v1/settings/public`：成功为「已连接」（站点名/Logo/版本/开关用实例真实值）；被 CORS 拦截为「已识别实例」；无实例为「预览模式」。
  - URL 参数：`?theme=light|dark|auto`、`?lang=zh|en|ja`、`?api=`、`?live=0`、`?pricing=auto|always`、`?price=`、`?site=`。
  - 构建期变量：`VITE_SITE_NAME`、`VITE_DOCS_URL`、`VITE_REPO_URL`、`VITE_CONTACT_URL`、`VITE_PRICING_URL`、`VITE_SHOW_PRICING`（`auto` 跟随 `payment_enabled`）。
  - 页面区块：Hero、Capabilities、Flow、Protocols、QuickStart、RoutingSchematic、Upstreams、TopBar/Footer；导航按实例开关显示「模型广场」「充值」、登录/注册入口。
- **Sub2API 计费相关（源码/配置示例）**：`default.user_balance: 0`（新用户初始余额 0）、`rate_multiplier: 1.0`（分组倍率）、`minimum_balance_reserve`、余额预扣/结算；只有 standard 模式做余额/计费检查（simple 跳过）。`SIMPLE_MODE_CONFIRM` 仅 simple 模式需要。
- **Cloudflare Pages**：静态站点可用 `wrangler pages deploy dist --project-name <name>` 或 Git 集成部署；需用户 Cloudflare 登录态或 API Token（本机当前无 `~/.wrangler` 登录态）。
- **本机环境**：Windows + Git Bash，Node 22.23.4，npm 10.9.9；`sub2api-oci/` 有实例 ID、公网 IP、SSH key、`prod/.env`、`prod/ADMIN-CREDENTIALS.txt`；SSH 可达实例（`ubuntu@147.5.116.85`）。

## 4. 方案与选择（对话中已定，用户拍板）

| 决策点 | 选择 | 被否方案 |
|---|---|---|
| 营业前台 | **A：开源首页模板 sub2api-pages**（`home_content` iframe 嵌入） | B 自写独立前台（Astro/Next）；C New-API 当门面 |
| 静态页托管 | **Cloudflare Pages** | 同机 Caddy `/home/`；Vercel |
| 收费模式 | **预充值余额按量扣**（余额 + 模型单价 × 分组倍率） | 月付订阅套餐；两者并行 |
| 多租户粒度 | **每人一个账号**（Sub2API user 级；分组当套餐） | 组织/团队级多租户 |
| 收款 | **先手动加余额**（管理员后台加）；支付网关 P1；**人民币按当日汇率折算美元余额（约 ¥7.3 = $1）** | 易支付/官方支付（P1）；兑换码 |
| 定价 | 内置官方模型价 + 分组倍率 1.0，后续可调 | 自定义价目 |
| 注册 | 开启自助注册（配合前台「注册」入口）；管理员仍可后台建号 | 仅后台建号 |
| 朋友网络 | **两边都有** → Pages + 同机镜像双托管，实测选可达者 | 仅 Pages / 仅同机 |

## 5. 详细设计

### 5.1 Sub2API 计费模式切换（OCI 实例）

1. **备份**：`/opt/sub2api` 整目录 tar + `.env` 备份（沿用 `sub2api-edge` 部署手册 §3.6）。
2. **改 `.env`**（`/opt/sub2api/.env`）：
   - `RUN_MODE=standard`（原 `simple`）；删除 `SIMPLE_MODE_CONFIRM`（仅 simple 需要）；`SIMPLE_MODE_KEY_RATE_LIMIT_ENABLED` 可留可删。
   - 保留：`BIND_HOST=127.0.0.1`、`SERVER_PORT=8080`、`API_KEY_CREATE_MAX_ACTIVE_PER_USER=3`、`API_KEY_CREATE_MAX_PER_USER_PER_HOUR=20`、密钥、PG/Redis 调参、`TZ`。
   - 重启：`docker compose -f docker-compose.yml up -d`；日志确认不再出现 `Running in SIMPLE mode`。
3. **后台设置**（管理员登录 `https://147-5-116-85.sslip.io`，或经 admin API；精确端点/字段由架构师核实）：
   - `registration_enabled=true`；`email_verify_enabled=false`（无 SMTP）；`password_reset_enabled=false`（忘记密码找管理员重置）；`promo_code_enabled=true`（只有管理员生成兑换码才生效，留作后续活动）。
   - `model_plaza_enabled=true`；`payment_enabled=false`（先手动加余额）；**`subscription_enabled=false`**（本期不用订阅，避免用户端出现套餐购买入口）；`affiliate_enabled=false`。
   - 站点信息：`site_name`、`site_subtitle`、`site_logo`（可空）、`doc_url`、`contact_info`；`home_content` 待 Pages 上线后填。
4. **分组与定价**：
   - 沿用 `openai-default`（platform=openai，`rate_multiplier=1.0`）；把 Codex OAuth 账号绑定到该分组；新注册用户 `allowed_groups=null` 即可自选该分组（已实测），靠余额 0 拦截白嫖。
   - 模型价格用 Sub2API 内置官方价（不自定义）；后续要调价改分组倍率即可。
5. **管理员手动加余额**：用户管理 → 编辑用户 → 调整余额（加 $X）；余额变动有流水；精确入口/接口由架构师核实（`user_handler.go` 相关端点）。
6. **行为预期**：新用户余额 0 → 调用被拒（余额不足）；管理员加余额后可调用，余额按 usage 扣减；预扣/结算由 Sub2API 负责。
7. **真实扣费验收依赖**：上游 Codex OAuth 账号只能由管理员在后台用浏览器授权（当前 `accounts=0`）。因此 P0 先验到「余额 0 拦截 → 加余额 → 模型列表可用」；**「加余额后真实调用并扣减余额」需主理人先授权至少 1 个 Codex 账号**，授权后复验（作为上线后复验项，不阻塞其余 P0）。

### 5.2 营业前台（sub2api-pages → Cloudflare Pages）

1. **代码**：在 `sub2api-storefront/site/` 放置 fork 的 `Unit-777/sub2api-pages`（保留 `LICENSE` 与版权声明，README 注明 fork 来源与改动）。
2. **构建配置**（`.env.production` 或 CF Pages 环境变量）：
   - `VITE_SITE_NAME=<站点名>`、`VITE_DOCS_URL=https://<project>.pages.dev/docs.html`（把 `sub2api-edge/docs/product/2026-12-21-friend-guide.html` 复制为站点 `docs.html` 一起部署）、`VITE_CONTACT_URL=<联系方式>`、`VITE_PRICING_URL=<模型广场地址>`、`VITE_SHOW_PRICING=always`（先让价格/充值入口可见）。
3. **最小文案微调**：把模板里「在线充值」相关表述改成「联系主理人转账后加余额」，或让「充值/价格」入口指向模型广场 + 联系说明；其余区块保持原样。
4. **部署**：`npm ci && npm run build` → `npx wrangler pages deploy dist --project-name sub2api-home`（项目名可换；或 Git 集成）；产出地址形如 `https://sub2api-home.pages.dev`。需要用户 Cloudflare 登录（`wrangler login`）或 `CLOUDFLARE_API_TOKEN`。
   - **可达性兜底（双托管）**：同一份 `dist/` 同时放到 OCI 的 Caddy 静态目录（`/opt/sub2api-home/` → `https://147-5-116-85.sslip.io/home/`）作为镜像；部署后分别实测 Pages 与同机镜像的可达性，`home_content` 用**朋友常用网络下可达的那个**（若朋友主要在中国大陆、`pages.dev` 不稳定，则直接用同机地址）。
5. **CORS**：Sub2API `cors.allowed_origins` 加入 Pages origin（`https://<project>.pages.dev`），让 iframe 内页面可读 `/api/v1/settings/public` 进入「已连接」。
6. **首页内容**：`home_content = https://<project>.pages.dev/?theme=dark&lang=zh`（或 auto）；保存后打开 `https://147-5-116-85.sslip.io` 应整页显示 landing。
7. **回退**：清空 `home_content` 即恢复默认首页；Pages 项目可随时回滚部署。

### 5.3 文档与运营

- **朋友版上手文档**（`sub2api-edge/docs/product/2026-12-21-friend-guide.md/.html`）更新：
  - 流程改为「打开网站 → 注册/登录 → 联系主理人充值（微信转账，按当日汇率折算美元余额，约 ¥7.3 = $1）→ 在「API 密钥」页建 Key → 接入」；
  - 补充余额/计费说明（按官方价从余额扣、余额不足报错、找主理人充值）；「初始密码」改为备选（管理员仍可后台建号）。
- **管理员操作小抄**（`sub2api-storefront/README.md`）：加余额、查用量、调倍率、分组绑定、接支付（P1 指引）。
- **价格/充值入口**：模型广场（内置）+ 首页价格/充值入口。

### 5.4 部署顺序

1. 备份 `/opt/sub2api` 与 `.env`。
2. 切 standard 模式重启，确认健康、日志无 SIMPLE 提示。
3. 后台设置：注册/模型广场/站点信息/分组/倍率；API 级验证注册、余额 0 拦截、加余额、Key 与模型列表。
4. Fork + 配置 + 构建 sub2api-pages → 部署 Cloudflare Pages → 配 CORS → 填 `home_content`。
5. 更新朋友文档并提交；逐条过验收清单。

## 6. 范围

- **P0**：5.1–5.4 全部；Cloudflare Pages 部署；CORS；`home_content`；文档更新；验收（API 级 + 页面可达 + iframe 生效）。
- **P1**：易支付/支付宝/微信/Stripe 自动充值（`payment_enabled=true` + 商户号）；自定义倍率/套餐；独立价格页；兑换码/邀请返佣；文档站（VitePress/Starlight）。
- **P2 / 不做**：组织级多租户、自研前台、New-API 门面、订阅套餐（本期不启用）。

## 7. 我做的决定与用户拍板（可推翻）

**用户已拍板**：
1. 朋友网络：**两边都有**（大陆 + 海外）→ Pages 与同机 Caddy 镜像都部署，实测后 `home_content` 用可达性好的那个地址。
2. 充值口径：**按汇率折算**（示例 ¥7.3 = $1；管理员每次按当日汇率把收到的人民币折算成美元余额加进去；首页/文档写「按当日汇率，约 ¥7.3 = $1」）。
3. 站点名：自定义名称（**具体名字待主理人提供**，未提供前先用占位 `Sub2API`，上线前替换）。
4. 联系方式：微信（**微信号待主理人提供**，未提供前 `contact_info`/`VITE_CONTACT_URL` 先留空并写「找主理人」）。

**我做的决定**：
5. 手动加余额为默认充值路径；支付网关 P1。
6. 新用户初始余额 0、无赠送额度；`registration_enabled=true` 自助注册；邮箱验证关闭（无 SMTP）。
7. 首页 URL 带 `?theme=dark&lang=zh`；`VITE_SHOW_PRICING=always` 展示价格/充值入口。
8. 倍率 1.0、官方内置价；每人 3 张 Key 不变；`subscription_enabled=false`、`affiliate_enabled=false`。
9. 前台仓库放 `sub2api-storefront/site/`（fork 自 sub2api-pages，保留 MIT）；朋友文档 HTML 作为 `docs.html` 随站点一起部署。

## 8. 留给构建者决定

- admin API 精确端点与字段名（设置更新、用户余额调整、分组 CRUD、CORS 写入方式）。
- Cloudflare Pages 部署方式（wrangler 直传 vs Git 集成）与项目名。
- 模板需微调的具体文案与位置（保持最小改动）。
- 模型广场在前端的路由与定价链接目标。

## 9. 风险与缓解

| 风险 | 缓解 |
|---|---|
| 模板按 0.2.17 写、实例是 0.2.32 | 部署后实测「已连接」与各链接；不兼容则最小 patch |
| 切 standard 后行为变化（余额 0 不能用、Key 需绑分组） | 上线前备份；已实查实例只有管理员、0 账号 0 Key，无存量迁移；先在测试用户上验证 |
| 无上游账号时无法端到端验证扣费 | 先做 API 级验证（余额拦截/增加/模型列表）；真实扣费在管理员授权 Codex 账号后复验 |
| Cloudflare Pages 需用户登录/Token | 部署前请用户 `wrangler login` 或给 API Token |
| `pages.dev` 在部分网络（尤其大陆）不稳定 → 首页 iframe 空白 | 同机 Caddy 同步挂一份镜像（`/home/`），实测后 `home_content` 选可达的那个地址 |
| 公开注册带来陌生注册 | 初始余额 0 无法调用；必要时后台一键关闭注册改回管理员建号 |

## 10. 验收清单

- [ ] 日志无 `Running in SIMPLE mode`；`/health` 200
- [ ] public settings：`registration_enabled=true`、`model_plaza_enabled=true`、`payment_enabled=false`、`home_content=<Pages 地址>`、`version=0.2.32`
- [ ] 新用户可自助注册/登录；余额 0；用其 Key 调 `/v1/models` 返回模型列表；调 `/v1/chat/completions` 因余额不足被拒
- [ ] 管理员给该用户加 $5；余额显示 5；调用不再因余额被拒（无上游账号时 503 属预期；接入账号后验证扣费）
- [ ] 打开 `https://147-5-116-85.sslip.io` 显示开源 landing；CSP `frame-src` 含所用首页 origin；页面显示「已连接」
- [ ] Pages 与同机镜像（`/home/`）至少一个在朋友常用网络下可达，`home_content` 用的是可达的那个
- [ ] 页面「登录/注册/模型广场/文档」链接指向正确页面；`docs.html` 可打开
- [ ] 朋友文档更新并提交；管理员操作小抄完成
