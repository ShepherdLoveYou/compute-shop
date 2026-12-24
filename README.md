# sub2api-storefront

给已在 OCI 上运行的 **Sub2API 0.2.32** 加上「**预充值余额按量计费 + 自助注册 + 开源营业前台**」。

- 设计文档：`docs/superpowers/specs/2026-12-23-storefront-billing-design.md`
- 实现计划：`docs/superpowers/plans/2026-12-23-storefront-billing.md`
- 实例：`https://147-5-116-85.sslip.io`（OCI `VM.Standard.A1.Flex` 1 OCPU / 4GB，`/opt/sub2api`，Docker Compose，Caddy 反代 `127.0.0.1:8080`）
- 前台静态页：`site/`（fork 自 [`Unit-777/sub2api-pages`](https://github.com/Unit-777/sub2api-pages)，MIT，保留 `site/LICENSE`）；线上镜像在 OCI 的 `/opt/sub2api-home/` → `https://147-5-116-85.sslip.io/home/`，`home_content` 指向它（`?theme=dark&lang=zh`）；Cloudflare Pages 作为备用托管（待 `wrangler login` 补齐 Pages 权限后部署）。

## 目录

```
docs/superpowers/specs/   设计文档
docs/superpowers/plans/   实现计划
scripts/verify-billing.mjs  计费冒烟脚本（注册→0 余额拦截→加余额→模型列表）
site/                     营业前台（sub2api-pages fork）
```

## 管理员操作小抄

> 管理员账号：`admin-62a422@sub2api.local`（密码见 `../sub2api-oci/prod/ADMIN-CREDENTIALS.txt`，不入库）。登录后先完成/确认管理员合规承诺弹窗。

### 1. 给朋友加余额（手动充值，按当日汇率折算：约 ¥7.3 = $1）

- 页面：**用户管理 → 找到该用户 → 编辑 → 余额 → 调整（加）**，填美元金额与备注。
- API（等价）：

```bash
TOKEN=$(curl -s -X POST https://147-5-116-85.sslip.io/api/v1/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"admin-62a422@sub2api.local","password":"<管理员密码>"}' | jq -r .data.access_token)
curl -s -X POST https://147-5-116-85.sslip.io/api/v1/admin/users/<用户ID>/balance \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"balance":7.3,"operation":"add","notes":"微信转账 ¥53.3，按 7.3 折算"}'
```

### 2. 看用量 / 余额

- 用户端：「用量」「日志」看自己的请求与 token；管理员在「用户管理 / 用量」看全部。
- 计费口径：按 Sub2API 内置官方模型价从余额按 token 扣；新用户初始余额 0，不充值无法调用（`INSUFFICIENT_BALANCE`）。

### 3. 调价 / 分组

- 分组：`openai-default`（id 2，platform=openai，`rate_multiplier=1.0`）。要整体加价/打折：**分组管理 → 编辑 → 倍率**。
- 新注册用户默认可选该分组；Key 新建时选 `openai-default`；每人最多 3 张 Key（`API_KEY_CREATE_MAX_ACTIVE_PER_USER=3`）。

### 4. 接入 Codex 上游账号（真实调用与扣费验证的前置）

- **账号 → 新建**：平台 OpenAI、类型 **Codex OAuth**，浏览器登录 ChatGPT，把跳回的 `http://localhost:1455/auth/callback?...` 整条 URL 粘回；确认账号在 `openai-default` 分组内。
- 加完账号后可用 `node scripts/verify-billing.mjs` 复验真实扣费（余额应随 usage 减少）。

### 5. 以后要接自动支付（P1）

- 系统设置 → 支付设置：配置 易支付（ZPay 等）/ 支付宝官方 / 微信官方 / Stripe 商户参数；保存后开启 `payment_enabled=true`，用户端 `/purchase` 即出现自助充值；首页「充值」入口随 `payment_enabled` 自动显示（当前为手动加余额，故隐藏）。

### 6. 站点设置（当前值）

| 设置 | 值 |
|---|---|
| `registration_enabled` | `true`（自助注册，无邮箱验证） |
| `model_plaza_enabled` | `true`（`/model-plaza` 模型广场/价格） |
| `payment_enabled` | `false`（先手动加余额） |
| `subscription_enabled` / `affiliate_enabled` | `false` |
| `promo_code_enabled` | `true`（兑换码留作后续活动） |
| `site_name` / `site_subtitle` | `Sub2API` / `小圈子 AI API 服务 · 按量计费`（站点名待主理人定） |
| `home_content` | `https://147-5-116-85.sslip.io/home/?theme=dark&lang=zh` |
| `doc_url` | `https://147-5-116-85.sslip.io/home/docs.html` |
| `contact_info` | 留空（待填主理人微信） |

## 前台构建 / 更新

```bash
cd site
# 更新文档：把最新的朋友版文档 HTML 复制为 public/docs.html
cp ../../sub2api-edge/docs/product/2026-12-21-friend-guide.html public/docs.html
npm ci
npm run build            # 产物 dist/（含 docs.html）
```

### 发布到 OCI 镜像（当前主用，同域最稳）

```bash
W="../sub2api-oci"; IP=$(cat $W/public-ip.txt); KEY="$W/ssh/sub2api.key"
ssh -i "$KEY" ubuntu@$IP 'rm -rf /tmp/sub2api-home && mkdir -p /tmp/sub2api-home'
scp -i "$KEY" -r dist/. ubuntu@$IP:/tmp/sub2api-home/
ssh -i "$KEY" ubuntu@$IP 'sudo rm -rf /opt/sub2api-home && sudo mv /tmp/sub2api-home /opt/sub2api-home && sudo chmod -R a+rX /opt/sub2api-home'
```

Caddyfile 已含：

```
handle_path /home/* {
    root * /opt/sub2api-home
    file_server
}
```

### 发布到 Cloudflare Pages（备用）

```bash
npx wrangler@4.176.2 login          # 需要带 Pages 权限的 OAuth token（当前 token 缺 pages scope）
npx wrangler@4.176.2 pages deploy dist --project-name sub2api-home --branch main
```

部署后把 Pages 源加入 Sub2API 的 CORS 白名单，并可选把 `home_content` 换成 Pages 地址。

## 计费冒烟脚本

```bash
cd sub2api-storefront
AE=$(grep '^ADMIN_EMAIL=' ../sub2api-oci/prod/.env | cut -d= -f2)
AP=$(grep '^ADMIN_PASSWORD=' ../sub2api-oci/prod/.env | cut -d= -f2-)
ADMIN_EMAIL="$AE" ADMIN_PASSWORD="$AP" node scripts/verify-billing.mjs
```

期望输出 `SUMMARY: 14/14 passed`（注册 → 0 余额被计费拦截 → 加 $5 → 模型列表 200 → 不再被余额拦截；无上游账号时 503 属预期）。

## 待主理人补的占位

- 站点名（现用 `Sub2API`）
- 主理人联系方式（微信）→ 填 Sub2API `contact_info` 与 `site/.env.production` 的 `VITE_CONTACT_URL`
- Cloudflare Pages 部署（需刷新 wrangler 登录）
