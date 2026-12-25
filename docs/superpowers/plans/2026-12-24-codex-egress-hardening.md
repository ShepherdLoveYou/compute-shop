# Codex Egress Shim Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build and deploy a local Go egress normalizer (`codex-egress-shim`) between New API's Codex channel and `https://chatgpt.com` that injects per-model official Codex instructions for non-Codex traffic, anonymizes user/session identifiers into UUIDs, reconstructs outbound headers, and can switch/roll back without restarting New API.

**Architecture:** Single static Go 1.24 binary (stdlib only) running under systemd on OCI (`172.18.0.1:18083` and `127.0.0.1:18083`), listening only on loopback and the docker bridge gateway. Channel `id=1` `base_url` switches from legacy Caddy shim (`18082`) to sidecar (`18083`) via official `PUT /api/channel/` (which omits `key` and bumps `SyncTopicChannels`); legacy `18082` stays running for instant rollback.

**Tech Stack:** Go 1.24 (stdlib only: `net/http`, `encoding/json`, `crypto/hmac`, `crypto/sha256`, `crypto/rand`, `log/slog`, `sync/atomic`), Python 3 stdlib for deployment/switch scripts, systemd, PostgreSQL (`sub2api-postgres` DB `new_api`), local Docker `golang:1.24` image for offline build/test.

**Spec:** `D:\code\CrisisAlpha-Lab\New_API_account_pool\docs\superpowers\specs\2026-12-24-codex-egress-hardening-design.md` (approved by owner 2026-12-24)

## Global Constraints
- Pure Go stdlib only; `go.mod` declares `module codex-shim` and `go 1.24` (no external dependencies to download).
- Build via local Docker image `golang:1.24` using PowerShell (avoid Git Bash `/src` path mangling): `docker run --rm -v "${PWD}:/src" -v codex-shim-gocache:/root/.cache/go-build -w /src golang:1.24 go test ./...` from `sub2api-storefront/codex-shim/`. Production binary: same container with `CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o codex-egress-shim .`
- NEVER modify `stream` value in JSON body (never force `stream:true`); omit only if absent stays absent.
- NEVER put real OAuth tokens, HMAC salts, `ADMIN_ACCESS_TOKEN`, or user messages into git commits, stdout logs, or unit test fixtures with real values.
- `X-Pool-*` headers are internal-only between New API and sidecar and must NEVER appear on an upstream request.
- `safety_identifier`, `user`, `metadata`, `client_metadata` must NEVER be sent upstream (for all paths including compact; alpha/search passes raw body untouched by explicit spec exception — alpha body uses non-Responses schema `id`/`commands`).
- Do NOT restart `new-api` container. Do NOT push to public GitHub (`origin`) without explicit owner confirmation.
- Work happens on branch `feat/codex-egress-shim` inside `sub2api-storefront/`.

## Review Focus
1. **Empty `instructions` plus custom system prompt coming from chat→responses** — custom prompt must move to `input[0]` `developer` item while top-level `instructions` gets exact model's official template; pinned by `TestNonNativeCustomInstructionsMovedToDeveloper` in Task 3.
2. **`stream:false` or missing `stream` in request** — must remain `false` / absent upstream and upstream `400` JSON must keep non-SSE `Content-Type` and status; pinned by `TestStreamValuePreserved` (Task 3) and `TestNonStreamAndErrorKeepJSONContentType` (Task 4).
3. **Internal `X-Pool-*` headers and arbitrary client headers arriving from browsers/tools** — none may leak upstream; pinned by `TestUpstreamHeadersStrictAllowlist` (Task 4).
4. **Long-lived SSE chunks** — sidecar must flush each upstream chunk immediately rather than buffering until upstream finishes; pinned by `TestStreamFlushesChunksImmediately` (Task 4).
5. **Channel switch script accidentally writing masked/empty OAuth `key` or leaving `X-Pool-*` on legacy `18082`** — payload builder must never emit `key`, and rollback must emit both `base_url`=`http://172.18.0.1:18082` and `header_override`=`""` in ONE update call; pinned by `test_build_payload_never_contains_key` and `test_rollback_atomic_payload` (Task 5).

---

### Task 1: Module scaffold, config, and deterministic UUID identity helpers

**Files:**
- Create: `sub2api-storefront/codex-shim/go.mod`
- Create: `sub2api-storefront/codex-shim/config.go`
- Test: `sub2api-storefront/codex-shim/config_test.go`
- Create: `sub2api-storefront/codex-shim/identity.go`
- Test: `sub2api-storefront/codex-shim/identity_test.go`

**Interfaces:**
- Produces (consumed by Tasks 2–4):
  - `type Config struct { ListenDocker, ListenLoopback, UpstreamBase, HMACSalt string; Runtime RuntimeFlags }`
  - `type RuntimeFlags struct { InjectForPlainChat, AllowServiceTier bool; DefaultTemplateSlug string; MaxBodyBytes int64 }`
  - `LoadConfig(path string) (*Config, error)` — reads JSON; missing `inject_for_plain_chat` defaults `true`, explicit `false` preserved; missing `default_template_slug` defaults `"gpt-5.6-sol"`, missing `upstream_base` defaults `"https://chatgpt.com"`, missing `max_body_bytes` defaults `33554432`. Errors if `hmac_salt` empty/len<32 or `listen_docker`/`listen_loopback` empty.
  - `LoadRuntimeFlags(path string) (RuntimeFlags, error)` — parses config JSON and returns `RuntimeFlags` with same defaults (used by SIGHUP reload; ignores salt/listen changes).
  - `DeriveUUID(salt, seed string) string` — HMAC-SHA256(salt, seed), first 16 bytes, RFC4122 version=5 & variant bits set, canonical 36-char lowercase UUID string.
  - `NewRandomUUID() string` — crypto/rand 16 bytes, version=4 variant bits set, canonical 36-char UUID.

- [ ] **Step 1: Write failing tests `config_test.go` and `identity_test.go`**
  - `TestLoadConfigDefaultsAndExplicitFalse`: write temp JSON without optional flags → expect `InjectForPlainChat==true`, `MaxBodyBytes==33554432`, `UpstreamBase=="https://chatgpt.com"`, `DefaultTemplateSlug=="gpt-5.6-sol"`; second file with `"inject_for_plain_chat": false` → expect `false`. Short salt (`"short"`) → expect error.
  - `TestLoadRuntimeFlagsIgnoresSaltAndListen`: config with valid salt; `LoadRuntimeFlags` returns flags without error (does not care about listen fields? keep simple: test returns `InjectForPlainChat=false` as in file).
  - `TestDeriveUUIDDeterministicAndValidFormat`: same `(salt, seed)` twice → identical strings, regex `^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`; different seed → different UUID.
  - `TestNewRandomUUIDFormat`: matches UUIDv4 regex `^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` and two calls differ.
- [ ] **Step 2: Run tests to verify RED**
  - Run (PowerShell in `sub2api-storefront/codex-shim`): `docker run --rm -v "${PWD}:/src" -v codex-shim-gocache:/root/.cache/go-build -w /src golang:1.24 go test ./...`
  - Expected: FAIL (`undefined: Config`, `undefined: DeriveUUID`, etc. — note `go.mod` minimal module file needed for go test to run: create `go.mod` with `module codex-shim\n\ngo 1.24\n` before running RED; that is scaffold metadata, not production logic).
- [ ] **Step 3: Implement `config.go` and `identity.go`**
  - Use `json.RawMessage` map or a raw helper struct with `*bool` for `InjectForPlainChat` to distinguish missing from explicit false; copy into exported `Config`/`RuntimeFlags`.
  - UUID formatting via `fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])`.
- [ ] **Step 4: Run tests to verify GREEN**
  - Run same docker `go test ./...` → Expected: `ok codex-shim` (all PASS).
- [ ] **Step 5: Commit**
  - `git add codex-shim/go.mod codex-shim/config.go codex-shim/config_test.go codex-shim/identity.go codex-shim/identity_test.go` → `git commit -m "feat(codex-shim): config loading and UUID identity helpers"`

---

### Task 2: Prompt template cache (`prompts.go`) and upstream catalog sync

**Files:**
- Create: `sub2api-storefront/codex-shim/prompts.go`
- Test: `sub2api-storefront/codex-shim/prompts_test.go`

**Interfaces:**
- Consumes: nothing from Task 1 except none (self-contained; config passed as strings).
- Produces (consumed by Task 3, 4):
  - `type PromptCache struct { ClientVersion string `json:"client_version"`; FetchedAt int64 `json:"fetched_at"`; DefaultTemplateSlug string `json:"default_template_slug"`; Templates map[string]string `json:"templates"` }`
  - `type PromptStore struct { ... }`
  - `LoadPromptStore(path, defaultSlug string) (*PromptStore, error)` — loads JSON if file exists (missing file → empty in-memory store, nil error); invalid JSON on existing file returns error.
  - `(p *PromptStore) TemplateFor(model, defaultSlug string) (string, bool)` — non-empty exact `Templates[model]` → else non-empty `Templates[defaultSlug]` → else `("", false)`. Thread-safe via `sync.RWMutex`.
  - `(p *PromptStore) Info() (clientVersion string, modelCount int, fetchedAt int64)` — thread-safe snapshot for `/healthz`.
  - `(p *PromptStore) RefreshFromUpstream(ctx context.Context, upstreamBase string, authHeader string, accountID string, defaultSlug string, githubLatestURL string) (int, string, error)` — fetches latest GitHub release JSON (`tag_name` e.g. `"rust-v0.180.0"`), extracts version via regex `\d+\.\d+\.\d+`, GETs `upstreamBase + "/backend-api/codex/models?client_version=" + version` with `Authorization: <authHeader>`, `ChatGPT-Account-Id: <accountID>`, `User-Agent: codex-cli/<ver>`, `Accept: application/json`. Extracts `models[].slug` and `models[].model_messages.instructions_template`. Ignores empty templates and templates containing `"{{"`. If accepted templates count `< 8` or non-2xx response → return error and **leave in-memory and on-disk cache untouched**. On success updates `ClientVersion=version`, `FetchedAt=time.Now().Unix()`, `DefaultTemplateSlug=defaultSlug`, writes `<path>.tmp` with `json.Marshal` + `os.Chmod(...,0600)` + `f.Sync()` + close + `os.Rename`, and swaps in-memory map under write lock. Returns `(count, version, nil)`.
  - Note: `githubLatestURL` param allows tests to point GitHub release lookup at an `httptest` server without network; production passes `"https://api.github.com/repos/openai/codex/releases/latest"`.

- [ ] **Step 1: Write failing tests in `prompts_test.go`**
  - `TestLoadMissingFileThenSaveAndReload`: load non-existent temp path → nil err, `TemplateFor` returns false; after `RefreshFromUpstream` (mock below) file exists with mode 0600 (skip mode check on Windows? tests run inside Linux Docker → mode check works) and a NEW `LoadPromptStore` sees saved templates.
  - `TestTemplateForFallbackAndConcurrency`: store with `gpt-5.6-sol` template → exact hit for `gpt-5.6-sol`, fallback to default slug for unknown model, `("", false)` when both missing.
  - `TestRefreshFromUpstreamSuccessAndFiltering`: `httptest` servers for GitHub release (`{"tag_name":"rust-v0.180.0"}`) and upstream `/backend-api/codex/models` (assert query `client_version=="0.180.0"`, header `User-Agent=="codex-cli/0.180.0"`, header `Authorization` passed verbatim, return 10 models with 1 containing `"{{"` and 1 empty `instructions_template` → expect 8 accepted models). Call `RefreshFromUpstream` → returns `(8, "0.180.0", nil)`.
  - `TestRefreshTooFewTemplatesKeepsOldCache`: pre-populate cache with 1 marker template; mock upstream returns 5 valid templates → `RefreshFromUpstream` returns error and `TemplateFor(marker)` still returns old template and file bytes unchanged.
- [ ] **Step 2: Run tests to verify RED**
  - Run docker `go test ./...` → Expected: FAIL (`undefined: LoadPromptStore` etc.).
- [ ] **Step 3: Implement `prompts.go`**
  - Stdlib HTTP client with 20s timeout for refresh calls only (`http.Client{Timeout: 20*time.Second}` internal to refresh so it never touches streaming client). JSON unmarshal with `json.RawMessage` or struct tags `slug` and `model_messages.instructions_template`.
- [ ] **Step 4: Run full test suite GREEN**
  - `docker run ... go test ./...` → Expected: PASS for Tasks 1+2.
- [ ] **Step 5: Commit**
  - `git add codex-shim/prompts.go codex-shim/prompts_test.go` → `git commit -m "feat(codex-shim): official prompt template cache and live catalog sync"`

---

### Task 3: Request body normalization (`normalize.go`)

**Files:**
- Create: `sub2api-storefront/codex-shim/normalize.go`
- Test: `sub2api-storefront/codex-shim/normalize_test.go`

**Interfaces:**
- Consumes: `RuntimeFlags` (Task 1), `DeriveUUID` (Task 1), `PromptStore.TemplateFor` (Task 2).
- Produces (consumed by Task 4):
  - `type ClientMeta struct { Originator, UserAgent, SessionID, RequestID, TurnState, RoutingHint, ResponsesLite string }`
  - `type NormalizeResult struct { Body []byte; IsNative, Injected, Stream bool; Model, PromptCacheKey string }`
  - `NormalizeBody(path string, rawBody []byte, meta ClientMeta, flags RuntimeFlags, prompts *PromptStore, salt string) (*NormalizeResult, error)`:
    - `path == "/backend-api/codex/alpha/search"`: return `&NormalizeResult{Body: rawBody}` verbatim (`Stream=false`, `PromptCacheKey=""`) without altering a single byte of body.
    - Parse JSON object into `map[string]json.RawMessage` (non-object or invalid JSON → non-nil `error`).
    - `model` string extracted from `m["model"]` (empty ok).
    - `isNative`: `meta.Originator` in `{codex_cli_rs, codex_vscode, codex_chatgpt_desktop, codex_atlas}` OR `instructions` string contains `"You are Codex"`.
    - For `/backend-api/codex/responses/compact`: delete general forbidden keys `user`, `metadata`, `safety_identifier`, `inference_geo` and `client_metadata`; if `prompt_cache_key` non-empty string → replace with `DeriveUUID(salt, "pk:"+val)` (if empty/absent leave absent); **do NOT touch `store`, `stream`, `input`, `instructions`, or any other field**; marshal and return with `IsNative=isNative`, `Stream` read from body `stream` bool (default false).
    - For `/backend-api/codex/responses` (also handle path if trailing query already stripped by `r.URL.Path`):
      - Delete general forbidden set: `user`, `metadata`, `safety_identifier`, `inference_geo`, plus `client_metadata` always. Rebuild map to whitelist:
        - Common allowed: `model`, `input`, `instructions`, `tools`, `tool_choice`, `parallel_tool_calls`, `reasoning`, `text`, `include`, `store`, `stream`, `prompt_cache_key`, `truncation`.
        - Native additionally allows `stream_options` (and `service_tier` only when `flags.AllowServiceTier`); non-native gets exactly the common 14 keys above.
      - `m["store"] = json.RawMessage("false")`. Leave `m["stream"]` untouched.
      - If `tools` missing or JSON array of length 0 → delete `m["tool_choice"]` (native and non-native both: an explicit `tool_choice` with no tools is invalid on upstream; native Codex always sends `tools` when `tool_choice` set, so safe).
      - `input` normalization: if `input` exists and unmarshal into string succeeds → wrap into `[{"role":"user","content":[{"type":"input_text","text":s}]}]`. If `input` is an array, keep items.
      - `instructions` rule:
        - `instructions` string value `ins`, trimmed `insTrim`, `isOfficial := strings.Contains(ins, "You are Codex")`.
        - If `isNative`:
          - if `insTrim == ""` → lookup `tpl, ok := prompts.TemplateFor(model, flags.DefaultTemplateSlug)`; if `ok` set `m["instructions"]` to `tpl` JSON string, `Injected=true` (else leave `instructions` as `""` / untouched).
          - else leave untouched.
        - If `!isNative` and shouldInject = `flags.InjectForPlainChat || hasNonEmptyToolsArray(m["tools"])`:
          - if `insTrim == ""` → if `tpl, ok` set `instructions`=`tpl`, `Injected=true`.
          - else if `isOfficial` → leave untouched, `Injected=false`.
          - else (custom non-official instructions): if `tpl, ok` → set `instructions`=`tpl`, `Injected=true`, and prepend to `input` array `{"role":"developer","content":[{"type":"input_text","text":ins}]}` (build input array from normalized `input` items or empty slice if `input` absent).
        - When `shouldInject` is false (`InjectForPlainChat=false` and `tools` absent or empty array): leave `m["instructions"]` untouched (if missing and `insTrim==""`? Only if `instructions` key entirely missing, upstream Codex backend requires it — set `""` empty JSON string like adaptor default so key always present per Codex requirement).
      - `prompt_cache_key` / `PromptCacheKey` (derive for both native & non-native `/responses`):
        - seed = `"pk:"+origPK` if original (pre-override) `prompt_cache_key` string non-empty;
        - else if `meta.SessionID != ""` → `"sess:"+meta.SessionID`;
        - else → `"chat:"+model+":"+firstUserText(input)` where `firstUserText` extracts text from first `input` element with `"role":"user"` (concatenate string `content` or array items' `text` fields, truncate to 2000 bytes on rune-safe boundary or byte slice).
        - If `origPK` empty and `meta.SessionID` empty and `firstUserText` is empty → `pk := NewRandomUUID()` (spec §6.6 totally-empty fallback), else `pk := DeriveUUID(salt, seed)`; set `m["prompt_cache_key"]` to JSON string `pk`; `res.PromptCacheKey = pk`.
      - Return `json.Marshal(m)` as `res.Body`, `res.Stream` from `m["stream"]` bool (before marshal, default false).

- [ ] **Step 1: Write failing tests in `normalize_test.go`**
  Write explicit unit tests asserting (use `map[string]any` decode of `res.Body` to assert):
  1. `TestNonNativeCustomInstructionsMovedToDeveloper`: non-native meta (`Originator:""`), `instructions="你是一个有帮助的助手"`, `input` 1 user msg → top-level `instructions` == official mock template for `gpt-5.6-sol`, `Injected==true`, `input[0].role=="developer"` containing original custom text, original user message at `input[1]`.
  2. `TestNonNativeEmptyInstructionsInjectedWithoutDeveloperPrepend`: `instructions=""` → official template set, no extra `developer` item added.
  3. `TestNativeInstructionsNotDuplicated`: `Originator:"codex_cli_rs"`, `instructions="You are Codex, base..."` (or custom native instructions) → `instructions` unchanged, `Injected==false`, no `developer` prepended; native with `Originator:"codex_vscode"` non-official custom instructions also left untouched (`isNative` → non-empty kept).
  4. `TestUnknownModelFallsBackToDefaultTemplate`, `TestEmptyPromptStoreSkipsInjection`, and `TestPlainChatFalseWithToolsStillInjects` (`InjectForPlainChat=false` with `tools` non-empty → injects and moves custom instructions to developer; `tools` empty with custom instructions → leaves custom `instructions` untouched and `Injected==false`).
  5. `TestStreamValuePreserved`: `stream:false` stays `false`, missing `stream` stays absent.
  6. `TestStrictBodyWhitelistAndForbiddenFields`: non-native body containing `user`, `metadata`, `client_metadata`, `safety_identifier`, `service_tier`, `stream_options`, `top_p`, `temperature`, `foo` → none present; allowed keys kept; `store==false` even when input `store:true`; non-native `tools:[]` with `tool_choice:"auto"` removes `tool_choice`; native keeps `stream_options` and drops `service_tier` when `AllowServiceTier=false`, keeps `service_tier` when `true`.
  7. `TestPromptCacheKeyUUIDAndStability`: original `prompt_cache_key` present → derived == `DeriveUUID(salt, "pk:...")`; absent pk but `meta.SessionID` set → derived from `"sess:"`; chat turns `input` with same first user message and extra second-turn messages → same derived `prompt_cache_key` across turn 1 & turn 2; format matches UUID regex.
  8. `TestCompactAndAlphaBranches`: compact keeps `store:true` untouched, keeps custom fields & `stream` absent, deletes `user` and `client_metadata`, transforms existing `prompt_cache_key` to UUID; alpha body returned byte-for-byte identical (`bytes.Equal`).
  9. `TestStringInputWrappedIntoList`: `input:"hello"` → `input` array of 1 user item with `text=="hello"`.
- [ ] **Step 2: Run tests RED** — docker `go test ./...` → Expected FAIL (`undefined: NormalizeBody` etc.).
- [ ] **Step 3: Implement `normalize.go`** with exact signatures above.
- [ ] **Step 4: Run full suite GREEN** — docker `go test ./...` → Expected all PASS (Tasks 1–3).
- [ ] **Step 5: Commit** — `git add codex-shim/normalize.go codex-shim/normalize_test.go` → `git commit -m "feat(codex-shim): Codex request normalization, template injection and ID derivation"`

---

### Task 4: Outbound header builder, HTTP proxy server, and main entrypoint

**Files:**
- Create: `sub2api-storefront/codex-shim/headers.go`
- Test: `sub2api-storefront/codex-shim/headers_test.go`
- Create: `sub2api-storefront/codex-shim/server.go`
- Test: `sub2api-storefront/codex-shim/server_test.go`
- Create: `sub2api-storefront/codex-shim/main.go`

**Interfaces:**
- Consumes: `Config`, `RuntimeFlags`, `LoadRuntimeFlags` (Task 1); `DeriveUUID`, `NewRandomUUID` (Task 1); `PromptStore`, `LoadPromptStore` (Task 2); `NormalizeBody`, `ClientMeta`, `NormalizeResult` (Task 3).
- Produces:
  - `BuildUpstreamHeaders(in http.Header, meta ClientMeta, res *NormalizeResult, path string, clientVersion string) http.Header` — returns brand-new `http.Header` containing ONLY:
    - `Authorization`: `in.Get("Authorization")`; `chatgpt-account-id`: `in.Get("chatgpt-account-id")`.
    - `Content-Type`: `"application/json"`.
    - `Accept`: `"text/event-stream"` if `path == "/backend-api/codex/responses"` and `res.Stream` is true, else `"application/json"`.
    - `Accept-Encoding`: `"identity"`.
    - `OpenAI-Beta`: `"responses=experimental"`.
    - `originator`: `meta.Originator` if `res.IsNative` and `meta.Originator != ""` else `"codex_cli_rs"`.
    - `User-Agent`: if `res.IsNative` and `strings.HasPrefix(meta.UserAgent, originator+"/")` → `meta.UserAgent`; else `fmt.Sprintf("%s/%s (Ubuntu 24.4.0; x86_64) xterm-256color", originator, clientVersion)` (if `clientVersion` empty use `"0.180.0"`).
    - `session_id`: `res.PromptCacheKey` only when `res.PromptCacheKey != ""`.
    - `x-client-request-id`: `NewRandomUUID()`.
    - If `res.IsNative`: `x-codex-turn-state` from `meta.TurnState` (if non-empty), `x-codex-routing-hint` from `meta.RoutingHint` (if non-empty), `x-openai-internal-codex-responses-lite` from `meta.ResponsesLite` (if non-empty).
    - Never sets `Host` header key manually (URL host `chatgpt.com` sets `req.Host` naturally) and never copies any other inbound header.
  - `type Server struct { ... }` and `NewServer(cfg *Config, prompts *PromptStore) *Server` and `(s *Server) Handler() http.Handler` and `(s *Server) ReloadFlags() error` and `(s *Server) Close() error` (closes idle connections on shutdown).
  - Path/method/IP rules (spec §6.1):
    - `GET /healthz` → only loopback (`net.ParseIP(host).IsLoopback()` from `net.SplitHostPort(r.RemoteAddr)`); returns 200 JSON `{"status":"ok","client_version":...,"prompt_models":N,"cache_age_seconds":...}`. Non-loopback → 404.
    - `POST /admin/refresh-prompts` → only loopback → 202 JSON `{"success":true}` and `go s.RefreshPromptsAsync(force=true)` (concurrency-guarded singleflight via `sync.Mutex.TryLock()` so parallel refreshes coalesce); non-loopback → 404.
    - Only `POST` on the 3 exact paths: `/backend-api/codex/responses`, `/backend-api/codex/responses/compact`, `/backend-api/codex/alpha/search`; all other method/path combos → 404.
  - Request handling on the 3 paths:
    - Load `flags := s.flags.Load()` (atomic pointer swapped on `ReloadFlags()` and initialized in `NewServer`).
    - Missing `Authorization` or `chatgpt-account-id` → 401 JSON `{"error":{"message":"missing upstream credentials"}}` (without contacting upstream).
    - `http.MaxBytesReader(w, r.Body, flags.MaxBodyBytes)`; on `http.MaxBytesError` → 413 JSON. For `/responses` & `/compact` non-object/invalid JSON → 400 JSON.
    - Capture `Authorization` and `chatgpt-account-id` into `s.lastAuth` (struct with mutex or atomic pointer) in memory only for background prompt refresh. On every proxied request: if `time.Since(lastRefresh) > 6*time.Hour` (or `lastRefresh` never set and cache older than 6h / `fetchedAt==0`? Use simple rule: at most once per 6h per process lifetime, first request triggers async non-blocking refresh via `TryLock` — acceptable because background refresh never blocks the user request and only swaps cache on success) trigger `go s.RefreshPromptsAsync(false)` which uses GitHub latest URL constant `https://api.github.com/repos/openai/codex/releases/latest` (also read from unexported var `defaultGithubLatestURL` so tests can override to mock).
    - Build `upstreamURL := strings.TrimRight(s.cfg.UpstreamBase, "/") + path`, `http.NewRequestWithContext(r.Context(), http.MethodPost, upstreamURL, bytes.NewReader(res.Body))`; set `req.Header = BuildUpstreamHeaders(...)`, `req.ContentLength = int64(len(res.Body))` (note when setting `req.Header` directly assign headers via copy or set fields individually after `NewRequest` — `http.NewRequest` pre-populates Content-Length? It sets `req.ContentLength` field and doesn't rely on header map for Content-Length; overwrite `req.Header` cleanly and leave `req.Host` default = `chatgpt.com`).
    - Upstream client (`s.client`) with `Transport{ Proxy:nil, DialContext:&net.Dialer{Timeout:10s}, DisableCompression:true, MaxIdleConns:128, MaxIdleConnsPerHost:64, IdleConnTimeout:90*time.Second, ResponseHeaderTimeout:300*time.Second, ForceAttemptHTTP2:true }`, and `http.Client` **with NO `Timeout` field** (must be 0 so SSE streams are never cut).
    - On upstream `Do` error: if `r.Context().Err() != nil` just return (client gone); else write 502 JSON.
    - Response: delete any hop-by-hop headers, copy `Cache-Control`, `x-request-id`, `openai-request-id`, `openai-processing-ms`, `Retry-After`, `x-codex-turn-state` and all `x-ratelimit-*` headers from upstream. Set `Content-Type`: force `"text/event-stream"` ONLY when `path == "/backend-api/codex/responses" && res.Stream && resp.StatusCode >= 200 && resp.StatusCode < 300`; otherwise use `resp.Header.Get("Content-Type")` (fallback `"application/json"`). Do NOT copy `Content-Length` (chunked fine). Write status code, then stream copy with a 16KB buffer writing & calling `w.(http.Flusher).Flush()` after every write.
    - Logging: `slog.New(slog.NewJSONHandler(os.Stdout, nil))` (pass logger into Server or use package-level logger) logs `method, path, status, ms, model, injected, native, req_bytes` — NEVER log auth, account-id, prompt text or `X-Pool-*` values.
  - `main.go`:
    - `-config` flag default `"/opt/codex-egress-shim/config.json"`, `-prompts` flag default `"/opt/codex-egress-shim/prompts-cache.json"`.
    - Loads config & `LoadPromptStore(cfgPathPrompts, cfg.Runtime.DefaultTemplateSlug)`.
    - Starts two `http.Server` (`Addr: cfg.ListenDocker` and `Addr: cfg.ListenLoopback`) sharing `s.Handler()`; if either `ListenAndServe` fails unexpectedly, fatal exit 1.
    - Signal loop: `syscall.SIGHUP` → call `s.ReloadFlags()` (logs reload ok/error, never exits on bad file); `SIGINT`/`SIGTERM` → context timeout 15s `Shutdown` both servers, `s.Close()`, exit 0.

- [ ] **Step 1: Write failing tests `headers_test.go` and `server_test.go`**
  - `TestUpstreamHeadersStrictAllowlist`: pass inbound `User-Agent: Mozilla/5.0`, `X-Pool-Client-Originator`, `X-Pool-Client-User-Agent`, `X-Forwarded-For`, `Cookie`, `Origin` — output must NOT contain `X-Pool-Client-Originator`, `X-Pool-Client-User-Agent`, `Cookie`, `X-Forwarded-For`, `Origin`; non-native UA is `codex_cli_rs/0.180.0 (Ubuntu 24.4.0; x86_64) xterm-256color`, originator `codex_cli_rs`, no `session_id` when `PromptCacheKey==""`; native meta `Originator:"codex_cli_rs", UserAgent:"codex_cli_rs/0.177.0 (Mac OS 26.1.0; arm64) zed"` passes that exact UA through and includes `x-codex-turn-state` when `meta.TurnState` non-empty and omits it for non-native even when `meta.TurnState` set.
  - `TestBuildUpstreamHeadersStreamAccept`: `res.Stream=true` on `/responses` → `Accept: text/event-stream`; `Stream=false` → `application/json`.
  - Server tests (mock upstream via `httptest.NewServer` whose handler inspects received headers/body, plus Server with `cfg.UpstreamBase = mock.URL`):
    - `TestServerProxiesAndStripsInternalHeaders`: real `httptest.NewServer(srv.Handler())` with client POST `http://127.0.0.1:port/backend-api/codex/responses` with `X-Pool-Client-Originator` etc. → mock upstream receives 200 stream request, receives zero `X-Pool-*` headers and no `user` field in body, receives SSE `Content-Type` from server.
    - `TestNonStreamAndErrorKeepJSONContentType`: (a) `stream:false` request with upstream `400` JSON → response status `400`, `Content-Type` contains `application/json`, body contains `Stream must be set to true`; (b) `stream:true` request where upstream returns `400` JSON → `Content-Type` must still be `application/json` (NOT forced to SSE); (c) compact upstream `200 application/json` → stays `application/json`.
    - `TestStreamFlushesChunksImmediately`: mock upstream writes `data: 1\n\n`, flushes, sleeps 200ms, writes `data: 2\n\n`, flushes → client reads first chunk and measures time before second arrives (first chunk received in `< 150ms`, total ≥ 200ms) proving no full-buffering.
    - `TestPathMethodAuthAndSizeGuards`: `GET /admin` → 404 and upstream not hit; `GET /backend-api/codex/responses` → 404; missing `Authorization` → 401 and upstream not hit; body larger than tiny `MaxBodyBytes` set in test → 413 and upstream not hit; `GET /healthz` via direct handler call with `RemoteAddr="10.1.2.3:5555"` → 404, via real loopback HTTP request → 200 with `status=="ok"` and `prompt_models` matching seeded store.
    - `TestReloadFlagsSwapsOnlyRuntimeFields`: change config file `inject_for_plain_chat` true→false and `hmac_salt` to different value → `srv.ReloadFlags()` → runtime flags `InjectForPlainChat` becomes false while derived `prompt_cache_key` on request stays identical (salt unchanged). Also SIGHUP handler wiring smoke-tested or logic factored into function called by signal loop.
- [ ] **Step 2: Run tests RED** — docker `go test ./...` → Expected FAIL (`undefined: NewServer`, `undefined: BuildUpstreamHeaders` etc.).
- [ ] **Step 3: Implement `headers.go`, `server.go`, `main.go`**
- [ ] **Step 4: Run full suite GREEN + vet** — docker `go test -race ./...` (if `-race` works in Linux golang container with CGO? `-race` requires cgo — default golang container has gcc so `go test -race` works with default CGO_ENABLED=1; run plain `go test -count=1 ./...` for green and `go test -race -count=1 ./...` for race check) and `go vet ./...` → all PASS with no vet warnings.
- [ ] **Step 5: Build static Linux binary** — docker container with `-e CGO_ENABLED=0 -e GOOS=linux -e GOARCH=amd64` `go build -trimpath -ldflags="-s -w" -o codex-egress-shim .` → `file codex-egress-shim` shows statically linked ELF x86-64 (note: keep compiled binary OUT of git — add `codex-shim/codex-egress-shim` to `.gitignore` or build into temp directory outside repo; `[我的选择]` build binary into workspace `newapi-migration/shim-build/codex-egress-shim` outside repo so git stays clean and binary sha256 recorded).
- [ ] **Step 6: Commit** — source & tests only: `git add codex-shim/headers.go codex-shim/headers_test.go codex-shim/server.go codex-shim/server_test.go codex-shim/main.go` → `git commit -m "feat(codex-shim): HTTP egress proxy server, header allowlist and main"`

---

### Task 5: Deployment scripts (TDD on payload builder), systemd unit, and README

**Files:**
- Create: `sub2api-storefront/codex-shim/deploy/switch_channel.py`
- Test: `sub2api-storefront/codex-shim/deploy/test_switch_channel.py`
- Create: `sub2api-storefront/codex-shim/deploy/switch-to-18083.sh`
- Create: `sub2api-storefront/codex-shim/deploy/rollback-to-18082.sh`
- Create: `sub2api-storefront/codex-shim/deploy/prepare_prompts.py`
- Test: `sub2api-storefront/codex-shim/deploy/test_prepare_prompts.py`
- Create: `sub2api-storefront/codex-shim/codex-egress-shim.service`
- Create: `sub2api-storefront/codex-shim/README.md`

**Interfaces:**
- `switch_channel.py`:
  - `build_payload(current: dict, mode: str) -> dict` — pure function (TDD target without network/SSH):
    - Input `current` is a dict of channel fields read from DB (includes `id`, `type`, `status`, `name`, `base_url`, `models`, `model_mapping`, `param_override`, `header_override`, `settings`, `setting`, `group`, etc.).
    - Output dict must NEVER contain key `"key"`.
    - `mode == "shim"`: returns copy of allowed fields with `base_url="http://172.18.0.1:18083"`, `header_override` = JSON string of the 7-key `X-Pool-Client-*` map from spec §6.2 (`X-Pool-Client-Originator`→`{client_header:originator}`, `X-Pool-Client-User-Agent`→`{client_header:User-Agent}`, `X-Pool-Client-Session-Id`→`{client_header:session_id}`, `X-Pool-Client-Request-Id`→`{client_header:x-client-request-id}`, `X-Pool-Client-Turn-State`→`{client_header:x-codex-turn-state}`, `X-Pool-Client-Routing-Hint`→`{client_header:x-codex-routing-hint}`, `X-Pool-Client-Responses-Lite`→`{client_header:x-openai-internal-codex-responses-lite}`).
    - `mode == "rollback"`: `base_url="http://172.18.0.1:18082"`, `header_override=""` in the SAME dict.
    - Preserve `param_override` from `current` unchanged (keeps `delete top_p` rule). Note `models` in DB is string comma-separated — pass through unchanged (`UpdateChannel` expects `Models` field `json:"models"` string — verify exact JSON field names in New API `model/channel.go` struct tags before writing script; executor reads `model/channel.go` struct json tags so PUT body fields bind correctly!). **`check` note for executor:** New API `PUT /api/channel/` binds `model.Channel` struct — fields like `setting`/`settings` have specific JSON names; executor MUST read `model/channel.go` `Channel` struct tags and map DB columns to exact JSON tags (or better: fetch full non-key fields via GET from DB and map tags 1:1), verify with a local dry-run unit test that marshalled JSON keys match struct json tags and omit `key`.
  - CLI execution: `python3 switch_channel.py <shim|rollback>` on OCI server:
    - Reads admin token from env `NEWAPI_ADMIN_TOKEN` (never argv) — caller passes it via SSH `read -s` or env from local credentials; executes `sudo docker exec sub2api-postgres psql -U newapi -d new_api -At --csv -c "SELECT row_to_json(t) FROM (SELECT <non-secret columns> FROM channels WHERE id=1) t"` to get `current` JSON dict.
    - Backs up `current` dict to `/opt/codex-egress-shim/channel-before-<mode>-<timestamp>.json` (`chmod 600`, excludes `key` column).
    - Sends `PUT http://127.0.0.1:8081/api/channel/` with `Authorization: Bearer $NEWAPI_ADMIN_TOKEN`, `New-Api-User: 1`, `Content-Type: application/json` body `build_payload(current, mode)`; checks HTTP 200 and JSON `"success": true` (if body fails validation e.g. field type mismatch, print upstream message and exit non-zero — never fall back to raw SQL writing `key`).
    - Waits/polls for cache reload: sleeps 3s then performs up to 12 attempts (10s interval max 120s? normal 5–10s: interval 5s, max 15 tries = 75s matching 60s sync fallback) of a lightweight DB check? DB is updated immediately — instead verify actual routing target by inspecting New API channel cache via a loopback check? No API exposes base_url without auth cache lag; simplest reliable evidence: poll `GET /api/channel/1` with same admin token (`GET /api/channel/1` may also hit memory cache — good! It reads `GetChannelById` → cache or DB). Check via `GET /api/channel/1` response `data.base_url == expected` and `data.header_override` empty for rollback (note GET response masks `key` but we never reuse its body). Once matches, run a live inference check only in our outer orchestration step.
- `switch-to-18083.sh` / `rollback-to-18082.sh` (700 root):
  - `#!/usr/bin/env bash` + `set -euo pipefail`; require `NEWAPI_ADMIN_TOKEN` env non-empty; `exec /usr/bin/python3 /opt/codex-egress-shim/switch_channel.py shim|rollback`.
- `prepare_prompts.py`:
  - Pure helper `extract_version_from_tag(tag: str) -> str` using `re.search(r"\d+\.\d+\.\d+", tag)` (raises ValueError if none) and `build_cache_json(models_payload: dict, client_version: str, default_slug: str) -> dict` filtering empty/`{{` templates and `{"slug": m}` fields, plus main on server that reads `channels.key` from DB via psql in memory, fetches GitHub latest release + `/backend-api/codex/models` with proper headers, writes `/opt/codex-egress-shim/prompts-cache.json` atomically with mode 0600 and prints ONLY version and template count (requires ≥ 12 templates? Require ≥ 8 per spec, assert all 12 pool slugs present and print pool coverage count).

- [ ] **Step 1: Write failing Python tests**
  - `test_switch_channel.py`: `test_build_payload_never_contains_key` (input has `key:"SECRET"`, assert `"key" not in out` and `param_override` unchanged); `test_shim_header_override_7_entries` (JSON parse `out["header_override"]`, len==7, all values `{client_header:...}`); `test_rollback_atomic_payload` (`out["base_url"]=="http://172.18.0.1:18082"` and `out["header_override"]==""` and `"key" not in out`).
  - `test_prepare_prompts.py`: `test_extract_version_from_tag` (`"rust-v0.180.0"` → `"0.180.0"`, `"v0.91.2"` → `"0.91.2"`, invalid raises ValueError); `test_build_cache_json_filters` (filters empty and `"{{"` templates, records `client_version` and `fetched_at` > 0).
- [ ] **Step 2: Run Python tests RED** — `python -m unittest discover -s sub2api-storefront/codex-shim/deploy -p "test_*.py" -v` → FAIL (module not found).
- [ ] **Step 3: Implement scripts, systemd unit, README**
  - Before coding `build_payload`, run `grep`/`sed` on D backup `model/channel.go` `type Channel struct` json tags to ensure exact `json:"..."` names (`models`, `model_mapping`, `param_override`, `header_override`, `setting`/`settings`, `group` etc.) so `PUT /api/channel/` binds cleanly and `validateChannel` passes.
  - `codex-egress-shim.service`: `ExecStart=/opt/codex-egress-shim/codex-egress-shim -config /opt/codex-egress-shim/config.json -prompts /opt/codex-egress-shim/prompts-cache.json`, `Restart=on-failure`, `RestartSec=3`, `User=root` (needs root only for config/cache; can run as `DynamicUser=no` fixed `root` since config files `600 root:root` — keep simple root + hardening `NoNewPrivileges=true`, `PrivateTmp=true`, `ProtectHome=true`, `ProtectSystem=strict`, `MemoryMax=256M`), `LimitNOFILE=65536`.
  - `README.md`: config fields, endpoints, build/test commands, deploy & rollback SOP (no real secrets).
- [ ] **Step 4: Run all Python & Go tests and shell syntax check** — `python -m unittest ... -v` all PASS, `bash -n` on both `.sh` files (on Windows Git Bash works for pure text bash syntax), Go `go test ./...` all PASS.
- [ ] **Step 5: Commit** — `git add codex-shim/ docs/superpowers/plans/2026-12-24-codex-egress-hardening.md` → `git commit -m "feat(codex-shim): deployment scripts, systemd unit and documentation"`

---

### Task 6: Independent whole-branch review and fixes (pre-production gate)

**Files:**
- Read: all files in `sub2api-storefront/codex-shim/` on branch `feat/codex-egress-shim` (`git diff main...HEAD`).

**Interfaces:**
- Consumes: Tasks 1–5 branch commits. Produces: clean review gate (0 open Critical/Important findings) and green test suite.

- [ ] **Step 1: Build review package** — run `bash C:/Users/Mac\ Jing/.workbuddy-ai/skills/subagent-driven-development/scripts/review-package PLAN_FILE $(git merge-base main HEAD) HEAD` from `sub2api-storefront/`.
- [ ] **Step 2: Dispatch fresh reviewer subagent** — general-purpose subagent (read-only prompt, must not edit files), given plan path, spec path, review package path, Review Focus verbatim from this plan, and ledger path (`Ruling:` lines). Use `requesting-code-review/code-reviewer.md` format (read it before dispatching).
- [ ] **Step 3: Grade and fix findings** — Critical/Important re-graded by production impact → fix in ONE pass with RED→GREEN tests each, full Go + Python suite green, commit fixes. Minors → ledger `Final: minor (deferred)` for final report. Rulings for declined findings → ledger `Final: Ruling:`.

---

### Task 7: Production grey deployment, smoke, cutover, rollback drill, E2E, docs & backups

**Files:**
- Server: `/opt/codex-egress-shim/` (binary `codex-egress-shim`, `config.json`, `prompts-cache.json`, `switch_channel.py`, `switch-to-18083.sh`, `rollback-to-18082.sh`), `/etc/systemd/system/codex-egress-shim.service`.
- Modify (private ops): `sub2api-oci/prod/NEWAPI-OWNER-RUNBOOK.md` (append 附4 sidecar chapter + OAuth authorization note), `HANDOVER.md` (update channel base_url/18082→18083 description, components, rollback steps & 运维补充记录).
- Modify (private backup): `private-secrets/server-config-backup/opt/codex-egress-shim/` (`config.json`, `prompts-cache.json`, scripts/unit), `private-secrets/SHA256SUMS.txt`, offline backup `D:\private-secrets-offline-backup-20261224` (hash-verified after update).

**Interfaces:**
- Consumes: built static binary (Task 4) and reviewed scripts/unit (Tasks 5–6). Requires local `ADMIN_ACCESS_TOKEN` from `sub2api-oci/prod/NEWAPI-CREDENTIALS.txt` (line containing `ADMIN_ACCESS_TOKEN（...）=`).

- [ ] **Step 1: Pre-checks on OCI** — verify `172.18.0.1` bridge exists (`ip -4 addr show`), `ss -ltnp` confirms `18083` free and old Caddy `18082` listening, `new-api` container healthy, `newapi-smtp-bridge.service` and `epusdt-reconciler.service` active. Backup `/opt/newapi/docker-compose.yml` untouched.
- [ ] **Step 2: Install sidecar (still on 18083, no traffic yet)** — upload binary to `/opt/codex-egress-shim/codex-egress-shim.new` → `chmod 755` → atomic `mv` to `codex-egress-shim`; generate `hmac_salt` via `openssl rand -hex 32` on server written directly into `/opt/codex-egress-shim/config.json` (`chmod 600`), `inject_for_plain_chat: true`, `allow_service_tier: false`, `default_template_slug: "gpt-5.6-sol"`, `listen_docker: "172.18.0.1:18083"`, `listen_loopback: "127.0.0.1:18083"`, `max_body_bytes: 33554432`; install `switch_channel.py` and wrappers (700); install systemd unit (`daemon-reload`); run `prepare_prompts.py` to pre-populate `prompts-cache.json` (assert ≥12 templates).
- [ ] **Step 3: Start & verify isolation** — `systemctl enable --now codex-egress-shim.service`, `systemctl is-active` == `active`; `ss -ltnp` shows ONLY `127.0.0.1:18083` and `172.18.0.1:18083` (no `0.0.0.0`/`147.5.116.85` binding); `curl -s http://127.0.0.1:18083/healthz` returns `status:ok` and `prompt_models >= 12`.
- [ ] **Step 4: Direct-to-sidecar upstream smoke tests (cases A–G from spec §10.2)** — run server-local Python script using current OAuth token in memory (never print token) against `http://127.0.0.1:18083` plus verify sidecar behavior via unit-verified assertions and upstream responses: case A chat custom instructions → 200 SSE text; case B native Codex instructions → 200 SSE; case C `stream:false` → 400 JSON body (non-SSE content-type, no 500); case D native with `client_metadata` → 200 SSE; case E `/responses/compact` → non-sidecar-404 (expect upstream response status passthrough, record result); case F `/alpha/search` → non-sidecar-404 passthrough; case G `/admin/api/v1/...` → 404. Also send request from `new-api` container network namespace (`sudo docker exec new-api wget -qO- ...` or node/curl availability check — verify container can reach `http://172.18.0.1:18083/backend-api/codex/responses` TCP, e.g. POST with fake token expecting upstream 401 NOT connection timeout).
- [ ] **Step 5: Cutover channel `base_url` to `18083`** — pass `NEWAPI_ADMIN_TOKEN` securely over SSH stdin/env (do NOT echo in bash history or logs) to `switch-to-18083.sh`; script updates via official API (`key` omitted), confirms API success; wait up to 15s and verify live traffic goes through sidecar: check `journalctl -u codex-egress-shim.service --since "-2 min"` shows proxied request log lines for subsequent API tests (and not `18082`).
- [ ] **Step 6: Full E2E regression through public domains** (using owner `API_KEY` from `NEWAPI-CREDENTIALS.txt` and standard OpenAI SDK UA so Cloudflare 1010 doesn't interfere) — all must pass:
  - `GET https://csapi2.pages.dev/v1/models` → 200, 12 models.
  - `/v1/chat/completions` `stream:true` (`gpt-5.6-sol` and `gpt-6.1-sol`) → 200 SSE with non-empty reply.
  - `/v1/responses` `stream:true` → 200 SSE text.
  - Simulated native Codex CLI call (`originator: codex_cli_rs`, `User-Agent: codex_cli_rs/0.180.0 (...)`, official-like instructions string containing `You are Codex`, `session_id` UUID header, `client_metadata` UUID JSON) via `/v1/responses` → 200 SSE (and verify sidecar log `native:true`, `injected:false` and prompt store unaffected).
  - `stream:false` `/v1/chat/completions` → HTTP 400 with JSON message containing `Stream must be set to true` (NOT 500, NOT empty).
  - Custom system instruction instruction-following test (`system` = `"请只回复：遵命"` in `/v1/chat/completions`, `stream:true`) → reply contains `遵命` (proves developer-message migration works and user prompt not lost).
  - Non-2xx error passthrough sanity (invalid model `nonexistent-model-test` via `/v1/chat/completions` stream:true) → clean non-200 / JSON error not 500 SSE hang.
  - Local CLI check: search for `codex` binary on Windows (`where.exe codex` in PowerShell, check `%APPDATA%\npm\codex*`, Codex Desktop resources); if found run isolated `CODEX_HOME` temp test (`codex exec` minimal prompt against `https://csapi2.pages.dev/v1` with env key) — if not found record explicit note and rely on protocol-level native test above.
  - Check services on OCI: `newapi-smtp-bridge.service` & `epusdt-reconciler.service` active, `new-api` container status healthy (`Up X hours` unchanged start time — proof no container restart occurred), SMTP bridge netns consistent (`sudo systemctl status newapi-smtp-bridge.service --no-pager | tail -5` or its 30s check OK).
  - Run local `node sub2api-storefront/scripts/test-proxy-paths.mjs` → 74/74 PASS.
- [ ] **Step 7: Plain-chat experience check & rollback drill**
  - Ask model a casual question via `/v1/chat/completions` (`"给我推荐一道家常菜，50字以内"`) → verify natural helpful reply (not hallucinating shell execution); if odd, note `inject_for_plain_chat` behavior and report honestly.
  - **Real rollback drill**: run `rollback-to-18082.sh` on server with `NEWAPI_ADMIN_TOKEN` → confirm script exit 0, DB `base_url` = `http://172.18.0.1:18082`, `header_override` = `""`; wait ~12s → send real `/v1/chat/completions` `stream:true` via `https://csapi2.pages.dev/v1` → 200 reply and confirm sidecar journal shows NO new request for this test (traffic actually back on 18082). Then run `switch-to-18083.sh` → confirm back on `18083` and next real API call 200 with sidecar log entry.
- [ ] **Step 8: Private docs, secrets backups, memory, and git branch finish**
  - Append `附4：Codex 上游出口规范化代理（codex-egress-shim）与 OAuth 授权说明` to `sub2api-oci/prod/NEWAPI-OWNER-RUNBOOK.md` (architecture, ports, paths, logs, `SIGHUP` reload flags vs restart, switch/rollback commands requiring `NEWAPI_ADMIN_TOKEN`, OAuth `client_id` & `codex login` import note, token usage increase note ~4–6k prompt tokens/round for injected non-native chats). Update `HANDOVER.md` sections 1, 3, 4, 8, and 运维补充记录.
  - Copy `/opt/codex-egress-shim/{config.json,prompts-cache.json,switch_channel.py}` + systemd unit into `private-secrets/server-config-backup/` mirroring paths; recompute `private-secrets/SHA256SUMS.txt`; robocopy sync to `D:\private-secrets-offline-backup-20261224` and verify 0 hash mismatches (PowerShell, ACL preserved).
  - Commit any private ops files? NO — private files stay untracked/uncommitted (outer git untouched). Ensure `sub2api-storefront` branch `feat/codex-egress-shim` has no secret files (`git status`, `git diff main...HEAD` check via gitleaks on branch commits!).
  - Run `gitleaks detect --source . --log-opts="main..feat/codex-egress-shim" --no-banner` (gitleaks v8 flag `--log-opts` verify via help or run `gitleaks protect`/full `detect` again) → 0 leaks.
  - Merge branch into local `main` in `sub2api-storefront` (`git checkout main && git merge --no-ff feat/codex-egress-shim`) after all tests & review clean — **do NOT push to GitHub `origin`**; report to user that local `main` has the merged code and ask if they want it pushed publicly. Keep Caddy `18082` running; keep sidecar running (`systemctl enable`).
  - Append final summary & rulings to workspace memory `.workbuddy-ai/memory/2026-12-24.md`.
