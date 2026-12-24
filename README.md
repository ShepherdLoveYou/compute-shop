# 算力小铺（compute-shop）· Sub2API 营业前台与运维手册

基于 **Sub2API 原版（v0.2.32，standard 计费模式）** 搭建的付费小圈子 AI API 网关：预充值余额按 token 计费、朋友自助注册建 Key、微信转账后由主理人手动加美元余额（约 ¥7.3 = $1，按当日汇率）。

- 设计文档：`docs/superpowers/specs/2026-12-23-storefront-billing-design.md`
- 实现计划：`docs/superpowers/plans/2026-12-23-storefront-billing.md`

## 1. 线上架构（前后端域名分离 + 源站隐藏）

| 入口 | 地址 | 作用 |
|---|---|---|
| 网站主域 | `https://compute-shop.pages.dev` | 落地页（静态 React）+ 朋友文档 `/docs`；`/login`、`/register`、用户面板及 `/api/v1`（非 admin）由 Pages Function 反代到源站 |
| API 短子域 | `https://csapi2.pages.dev` | 只反代推理/模型路径（`/v1/*`、`/backend-api/codex/*`、`/health`），供 Codex CLI / SDK / 客户端填写 Base URL（填到 `https://csapi2.pages.dev/v1`） |
| OCI 源站 | `https://147-5-116-85.sslip.io` | Sub2API + PostgreSQL + Redis（Docker Compose，`/opt/sub2api`）。Caddy 强制校验 `X-Origin-Auth` 密钥头，无密钥一律 **403**（仅 `/health` 开放） |

- 两个 Pages Function 从各自的 Cloudflare Pages secret `ORIGIN_AUTH_SECRET` 注入源站密钥（密钥保存在本地 `../sub2api-oci/prod/ORIGIN-SECRET.txt`，不入库）。
- **管理后台不对公网开放**：主域 Function 屏蔽 `/admin`、`/api/v1/admin`、`/setup`、`/home`（返回 404）；API 域只放行推理路径；容器只监听服务器 `127.0.0.1:8080`。主理人通过 SSH 本地端口转发进入后台。
- Cloudflare 免费层自带 L3/L4 与 L7 DDoS 清洗：公网流量先到 Pages（Cloudflare 边缘），源站即使被发现没有密钥也返回 403。
- 旧 Pages 项目 `sub2api-home` 已删除；`/opt/sub2api-home/` 镜像已不再作为主入口。

## 2. 主理人怎么进后台

### 方式 A：双击一键脚本（推荐）
- Windows：双击 `scripts/open-admin-tunnel.cmd`
- macOS / Git Bash：`bash scripts/open-admin-tunnel.sh`

保持窗口不关闭，浏览器打开 **`http://localhost:18080`**。

### 方式 B：手动命令
```bash
ssh -i "../sub2api-oci/ssh/sub2api.key" -N -L 18080:127.0.0.1:8080 ubuntu@147.5.116.85
```

- 管理员账号密码见 `../sub2api-oci/prod/ADMIN-CREDENTIALS.txt`（仅本地保存，不入库）。建议首次登录后立即修改密码。
- 登录页有 Cloudflare Turnstile 人机验证（已配置支持 `compute-shop.pages.dev` 与 `localhost`），正常浏览器登录会自动通过。

## 3. 日常运营小抄

### 3.1 加余额（微信转账后）
- 后台：**用户管理 → 找到该用户 → 编辑 → 余额 → 调整（加）**，填美元金额与备注。
- 汇率参考：约 ¥7.3 = $1（按当天实际汇率折算，在备注里写清微信实收人民币与汇率）。
- 等价 API（需后台登录态 JWT，脚本调 API 会受 Turnstile 拦截，推荐直接用网页操作）：
  `POST /api/v1/admin/users/<用户ID>/balance`，body `{"balance":7.3,"operation":"add","notes":"微信 ¥53.3 @7.3"}`

### 3.2 计费与分组
- `RUN_MODE=standard`：新用户初始余额 0，余额不足时调用模型返回 `403 INSUFFICIENT_BALANCE`。
- 分组 `openai-default`（id=2，platform=openai，`rate_multiplier=1.0`）。调整套餐价格：分组管理 → 编辑 → 倍率。
- 每人最多 3 张 Key（`API_KEY_CREATE_MAX_ACTIVE_PER_USER=3`）；Key 必须选 `openai-default` 分组。
- 已开启**默认用户每分钟请求数上限 `default_user_rpm_limit = 60`**，防止单个用户脚本失控刷量；`default.user_concurrency = 5`。

### 3.3 安全与防刷配套现状
| 项目 | 状态 | 说明 |
|---|---|---|
| 源站隐藏与回源鉴权 | ✅ 已开启 | Caddy 校验 `X-Origin-Auth`；密钥只存在 Pages secret |
| 管理后台公网隔离 | ✅ 已开启 | 公网 admin 路径 404；仅 SSH 隧道可达 |
| Cloudflare Turnstile | ✅ 已开启 | 登录、注册均需人机验证（凭据备份在 `../sub2api-oci/prod/TURNSTILE.txt`） |
| 登录/注册接口限流 | ✅ 内置开启 | 服务端自带限流（Redis 异常时 fail-close） |
| 用户 RPM 限流 | ✅ 60 RPM | `default_user_rpm_limit=60` |
| 每日数据库备份 | ✅ 已配置 | systemd timer `sub2api-backup.timer` 每天 19:30 UTC（北京时间 03:30）执行 `/root/backup-sub2api.sh`，产物在 `/root/backups/sub2api/`，保留 14 天（含 `pg_dump` 压缩包与配置归档，权限 600） |
| 邮箱验证 / 找回密码 | ⏸ 待配 SMTP | 需 SMTP 发信凭据，配置 `smtp_host`/`smtp_port`/`smtp_username`/`smtp_password`/`smtp_from_email`/`smtp_from_name` 后再开启 `email_verify_enabled` / `password_reset_enabled` |
| 在线支付自动充值 | ⏸ P1 后续 | 当前手动加余额；接入支付网关后开 `payment_enabled` |
| 上游账号余量邮件告警 | ⏸ 依赖 SMTP | SMTP 配好后可开 `balance_low_notify_enabled` / `account_quota_notify_emails` |

> 关于把 OCI 安全列表 80/443 只放行 Cloudflare IP：当前源站证书是 Caddy 用 Let's Encrypt HTTP-01/TLS-ALPN 签发的（`sslip.io` 不属于我们的 Cloudflare 账号），若限制 80/443 来源会导致证书续期失败。现有 `X-Origin-Auth` 密钥锁已能阻断非 Pages 回源的应用层请求；若以后换成自有域名 + Cloudflare 回源，再收紧网络层白名单。

### 3.4 接入 Codex 上游账号（真实出 token 的前提）
- 后台 **账号 → 新建**：平台 OpenAI、类型 **Codex OAuth**，登录 ChatGPT 后把回调 URL 粘回；确保账号归入 `openai-default` 分组。
- 上游账号接入前，已充值用户请求会返回 503（无可用上游），属预期。

## 4. 目录与发布

```
api-proxy/                API 短子域 csapi2 的 Pages Function（wrangler.toml + functions/[[path]].js）
site/                     主域 compute-shop 源码（fork 自 Unit-777/sub2api-pages，MIT）
site/functions/[[path]].js 主域 Pages Function：静态白名单优先，控制台与 /api 反代并屏蔽 admin
scripts/open-admin-tunnel.* 一键打开后台 SSH 隧道（.cmd 可双击）
scripts/verify-billing.mjs 线上黑盒冒烟测试（适配 Turnstile，不污染生产数据）
```

### 发布主域 `compute-shop`
```bash
cd site
cp ../../sub2api-edge/docs/product/2026-12-21-friend-guide.html public/docs.html
npm ci
npm run build
export CLOUDFLARE_API_TOKEN=$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.env.APPDATA + '/xdg.config/cloudflare/config/default.json','utf8')).oauth_token)")
export CLOUDFLARE_ACCOUNT_ID=e84b6fb131dff2aa2914ba30e180bd49
npx wrangler@4.176.2 pages deploy dist --project-name compute-shop --branch main --commit-dirty=true
```
注意：不要给 `site/public` 加 SPA 全兜底 `_redirects`，也不要改 Pages 项目的 SPA fallback 配置，否则 `[[path]].js` 的静态白名单判定会受影响。

### 发布 API 域 `csapi2`
```bash
cd api-proxy
npx wrangler@4.176.2 pages deploy dist --project-name csapi2 --branch main --commit-dirty=true
# wrangler.toml 必须保留 compatibility_flags = ["nodejs_compat"]（流式转发依赖）
# 首次或密钥轮换时需重新设置 secret：
# npx wrangler@4.176.2 pages secret put ORIGIN_AUTH_SECRET --project-name csapi2
# npx wrangler@4.176.2 pages secret put ORIGIN_AUTH_SECRET --project-name compute-shop
```

## 5. 线上冒烟测试

```bash
node scripts/verify-billing.mjs
# 可选：拿一张测试 Key（绑定 openai-default）验证 0 余额 403 / 有余额 200
TEST_API_KEY=sk-... node scripts/verify-billing.mjs
```
测试不会注册临时用户、不会写脏数据，期望输出 `SUMMARY: 10/10 passed`（提供 `TEST_API_KEY` 时为 `11/11`）。
