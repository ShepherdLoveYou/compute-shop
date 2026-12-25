# codex-egress-shim

Codex 上游出口规范化代理（纯 Go 标准库单二进制，零第三方依赖）。部署在源站宿主机内网，位于 New API `type=57` Codex 渠道与 `https://chatgpt.com` 之间。

## 功能
- **按模型官方提示词**：从官方模型目录 `GET /backend-api/codex/models?client_version=...` 拉取 `model_messages.instructions_template` 并原子缓存到本地文件。非 Codex 客户端请求的自定义 `instructions` 被移入 `input` 首条 `developer` 消息，顶层 `instructions` 使用官方模板；原生 Codex 客户端（`originator` 为官方标识或已带官方 `instructions`）不重复注入。
- **身份脱敏**：删除 `user`、`metadata`、`client_metadata`、`safety_identifier` 等字段；`prompt_cache_key` 与 `session_id` 通过 HMAC-SHA256 确定性派生成标准 UUIDv5 格式，同一对话多轮保持稳定。
- **HTTP 指纹对齐**：出站请求头按白名单重新构造（`Authorization`、`chatgpt-account-id`、`Content-Type: application/json`、`OpenAI-Beta: responses=experimental`、`originator` 与官方格式 `User-Agent`），彻底消除 `Go-http-client/1.1` 与客户端内部头外泄。
- **兼容边界**：不修改 `stream` 值（`stream:false` 依旧收到上游原生 `400 Stream must be set to true` 的 JSON 错误体）；仅对 `2xx` 的流式 `/responses` 响应强制 SSE `Content-Type`，非 2xx / compact / alpha 响应原样透传上游状态码和 Content-Type；流式响应逐块 Flush 不缓冲整流。
- **安全边界**：仅绑定内网 Docker 网关 IP 与 `127.0.0.1`（绝不绑公网 IP）；`healthz` 与 `/admin/refresh-prompts` 仅允许 `127.0.0.1` 访问；其余路径一律 404。

## 配置（`config.json`，`600 root:root`）

| 字段 | 默认 | 说明 | SIGHUP 热重载 |
| --- | --- | --- | --- |
| `listen_docker` | 必填，如 `172.18.0.1:18083` | 供容器内 New API 访问的内网监听地址 | 否（需重启） |
| `listen_loopback` | 必填，`127.0.0.1:18083` | 本机管理/健康检查监听 | 否（需重启） |
| `upstream_base` | `https://chatgpt.com` | 上游 base（测试可指向 mock） | 否（需重启） |
| `hmac_salt` | 必填，≥32 字符随机串 | UUID 派生盐，一经上线不可随意更换（换了会改变所有 `prompt_cache_key`） | 否（重启才生效） |
| `inject_for_plain_chat` | `true` | 非原生流量无工具时也注入官方模板；`false` 时仅带非空 `tools` 的请求注入 | 是 |
| `allow_service_tier` | `false` | 原生流量是否允许透传 `service_tier` | 是 |
| `default_template_slug` | `gpt-5.6-sol` | 模型无专属模板时的兜底模板 slug | 是 |
| `max_body_bytes` | `33554432` | 最大请求体字节数 | 是 |

## 构建与测试

本机无 Go 工具链时可使用本地 Docker `golang:1.24` 离线编译（纯标准库）：

```bash
docker run --rm -v "<repo>/codex-shim:/src" -w /src golang:1.24 go test -count=1 ./...
docker run --rm -e CGO_ENABLED=0 -e GOOS=linux -e GOARCH=amd64 -v "<repo>/codex-shim:/src" -w /src golang:1.24 go build -trimpath -ldflags="-s -w" -o codex-egress-shim .
```

注意：若目标服务器为 ARM64（例如 OCI 免费机型 `aarch64`，可用 `uname -m` 确认），构建参数用 `GOARCH=arm64`（交叉编译纯 Go 静态文件即可），否则 systemd 会报 `Exec format error`。

Python 脚本测试：`cd deploy && python -m unittest discover -s . -p "test_*.py" -v`

## 部署、切流与回滚（服务器 `/opt/codex-egress-shim/`）

1. 上传二进制、`codex-egress-shim.service`（→ `/etc/systemd/system/`）、`deploy/` 下脚本（`switch_channel.py`、`switch-to-18083.sh`、`rollback-to-18082.sh`、`prepare_prompts.py`），生成 `config.json`（`openssl rand -hex 32` 生成 `hmac_salt`），运行 `sudo python3 prepare_prompts.py` 预热模板缓存后 `systemctl enable --now codex-egress-shim`。
2. 切流与回滚通过官方管理 API `PUT /api/channel/`（请求体**不含 `key`**，服务端永不覆盖 OAuth 凭据；`SyncTopicChannels` 在数秒内自动重载渠道内存缓存，无需重启 `new-api` 容器）：
   ```bash
   sudo NEWAPI_ADMIN_TOKEN='<管理 API token>' /opt/codex-egress-shim/switch-to-18083.sh
   sudo NEWAPI_ADMIN_TOKEN='<管理 API token>' /opt/codex-egress-shim/rollback-to-18082.sh
   ```
   - 切到 `18083`：设置 `base_url=http://172.18.0.1:18083` 和 7 个 `X-Pool-Client-*` 隧道头。
   - 回滚 `18082`：在**同一次 API 请求**中同时把 `base_url` 恢复为 `http://172.18.0.1:18082` 并把 `header_override` 清空为 `""`，杜绝内部头流入旧链路或上游。
3. 修改运行时开关（如 `inject_for_plain_chat`）后热重载：`sudo kill -HUP $(systemctl show -p MainPID --value codex-egress-shim)`。改 `hmac_salt` 或监听地址后需 `systemctl restart codex-egress-shim`。
4. 查日志：`journalctl -u codex-egress-shim.service -n 100 --no-pager`（日志不含 token 与对话正文）。
