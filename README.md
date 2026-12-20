# dsh-ark-agent-plan

**火山方舟 Agent Plan 插件 · Volcengine Ark Agent Plan Provider Plugin for DeepSeek Harness (DSH 0.2.x / 0.3.x)**

[![npm](https://img.shields.io/npm/v/dsh-ark-agent-plan?style=flat-square)](https://www.npmjs.com/package/dsh-ark-agent-plan)
[![Release](https://img.shields.io/github/v/release/Fushena/dsh-ark-agent-plan?style=flat-square)](https://github.com/Fushena/dsh-ark-agent-plan/releases)
[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-0.2.x%20%7C%200.3.x-blue?style=flat-square)](#前置条件与平台支持--prerequisites)
[![License](https://img.shields.io/github/license/Fushena/dsh-ark-agent-plan?style=flat-square)](./LICENSE)

---

### 中文简介

面向 **DeepSeek Harness (DSH 0.2.x / 0.3.x)** 的火山引擎 **方舟（Ark）Agent Plan** 全功能模型路由与额度面板插件（已针对 **DSH 0.3.0-rc.3** 验证）：

- **动态目录快照与官方文档规格解析**：从火山方舟 `model-list` 官方清单动态解析各模型的**上下文窗口**（如 `doubao-seed-2.1-pro`、`doubao-seed-2.1-lite`、`glm-5.4` 的 1M 上下文）、**最大输出**、**视觉多模态**与**深度思考**能力，自动派生友好别名（如 `glm-5-4-261123` → `glm-5.4`）并在模型选择器中自动标注 DeepSeek 线上实际路由版本号（如 `DeepSeek-V4.1 Flash 1214` / `1017` / `0813` / `0731`），原子持久化至 `~/.dsh/.ark-plan-catalog-cache.json`（`0600`），并按订阅套餐等级（Small / Medium / Large / Max）动态过滤多模态模型。
- **双协议与深度思考控制**：主流模型走 Responses API，Kimi K2.7 Code 走 Chat Completions；按模型契约精确控制思考档位（`off` / `low` / `medium` / `high` / `max`），兼容 DSH 0.3 `developer` 消息、沙箱 `offloaded` 图片路径映射与历史助手图片文本投影。
- **内置工具与外部 MCP 集成**：支持服务端内置工具（`web_search`、`code_interpreter`、`web_extractor`）以及通过 `mcpServers` 声明外部 HTTPS MCP 服务（支持 `${credential:REF}` 凭据模板单遍展开与私网/DNS SSRF 防护）。
- **原生多模态与按需隔离本地工具**：支持 Seedream 生图、Seedance 生视频（支持首帧/参考图）、Seed3D、Embedding、TTS 与 ASR 语音转写，并可选启用 `ark_generate_image`、`ark_generate_video`、`ark_text_to_speech` 本地工具（DSH 0.3 通过 `tools.include` 按当前会话 provider 实时隔离，兼容 PTC schema）。
- **实时 AFP 额度徽标与面板**：输入框旁展示 5 小时窗口用量，点击查看 5h / 周 / 月三窗口余量与倒计时；同步间隔内按模型单价本地实时估账，额度直连火山官方 OpenAPI（一键 OAuth 授权或 AK/SK，全程免 Cookie、无需 Chrome）；无 `webServer` 的 headless/CLI/ACP profile 亦可正常激活。
- **稳定与安全**：可配置空闲超时（单定时器惰性重排）与重试策略（含 `STREAM_CLOSED`）、支持 HTTP/HTTPS 出站代理（自动绕过回环与 `NO_PROXY`）、内置 HTTPS/TLS 路由守卫、SSRF/逐跳 DNS/凭据脱敏防护。

### English Overview

A full-featured **Volcengine Ark Agent Plan** provider plugin for **DeepSeek Harness (DSH 0.2.x / 0.3.x)**, verified on **DSH 0.3.0-rc.3**:

- **Dynamic Catalog Snapshot & Official Doc Spec Parsing**: Parses live context windows (including 1M context on `doubao-seed-2.1-pro/lite` and `glm-5.4`), max output tokens, vision capabilities, and thinking support directly from Ark's official `model-list` docs, derives friendly aliases, surfaces live DeepSeek release versions in the model picker (e.g., `DeepSeek-V4.1 Flash 1214` / `1017` / `0813` / `0731`), persists snapshots atomically to `~/.dsh/.ark-plan-catalog-cache.json` (`0600`), and filters multimodal models by subscription tier (Small / Medium / Large / Max).
- **Dual Transport & Thinking-Effort Control**: Routes most models via the Responses API and Kimi K2.7 Code via Chat Completions, with per-model thinking-effort controls (`off` / `low` / `medium` / `high` / `max`), DSH 0.3 `developer` messages, sandboxed `offloaded` image path mapping, and assistant image projection.
- **Server-Side Harness & External MCP**: Declares built-in server tools (`web_search`, `code_interpreter`, `web_extractor`) and external HTTPS MCP servers (`mcpServers`) with per-request `${credential:REF}` template expansion.
- **Native Multimodal & Provider-Isolated Local Tools**: Supports Seedream (image), Seedance (video with reference images), Seed3D, embeddings, TTS, and ASR (`doubao-seed-asr-2.0`), plus opt-in local tools (`ark_generate_image`, `ark_generate_video`, `ark_text_to_speech`) scoped to the active provider via DSH 0.3 `tools.include` and PTC-compatible schemas.
- **Real-Time AFP Quota Badge & Panel**: Shows 5-hour window usage in the composer and 5h / weekly / monthly balances with live countdowns; ticks locally via per-model AFP pricing between console syncs, and syncs straight from Volcengine's official OpenAPI (one-click OAuth or AK/SK — completely cookie-free and Chrome-free), activating cleanly on headless/CLI/ACP profiles without `webServer`.
- **Resilience & Security**: Configurable idle timeout and retry policy (including `STREAM_CLOSED`), HTTP/HTTPS outbound proxy with loopback & `NO_PROXY` bypass, HTTPS-aware route guard, and built-in SSRF, per-hop DNS, and credential-redaction guards.

**Quick Install / 快速安装**: Paste `dsh-ark-agent-plan` in the DSH **Plugins** page (works directly via npm / npmmirror without Git), or run `dsh plugin --profile desktop add dsh-ark-agent-plan`.

---

## Installation / 如何安装

Three routes, all ending with the bundle enabled in your profile. Published on [npm](https://www.npmjs.com/package/dsh-ark-agent-plan); release tags & `.tgz` tarballs are also listed at <https://github.com/Fushena/dsh-ark-agent-plan/releases>.

**A. Plugins page (recommended — Desktop & Web, no Git required)**
Open the host's **Plugins** page (sidebar) or **Settings → Plugins**, click **Add Plugin** and enter the npm package name:

```
dsh-ark-agent-plan
```

DSH automatically resolves via npm / `npmmirror` (fast in mainland China, supports pre-install preview and one-click updates). Pin a version with `dsh-ark-agent-plan@1.1.18`, or fall back to GitHub (`github:Fushena/dsh-ark-agent-plan#v1.1.18`) / Release `.tgz` URL if needed. With HMR on it goes live after a page refresh, otherwise restart the host.

**B. Command line**

```sh
dsh plugin --profile <profile> add dsh-ark-agent-plan
```

Replace `<profile>` with the profile your host actually runs — the Desktop app's is usually `desktop` (`echo $DSH_PROFILE` inside a session shows it). Installing into the wrong profile (e.g. `web` while running Desktop) makes the plugin invisible to your app.

**C. From a clone (development / offline)**

```sh
git clone https://github.com/Fushena/dsh-ark-agent-plan.git
dsh plugin --profile <profile> add link:/absolute/path/to/dsh-ark-agent-plan
```

or ask a DSH agent to call `plugin_manager` → `install_bundle` with the clone's absolute directory as `target`.

**After install**: configure the credential reference `ARK_AGENT_PLAN_CN_API_KEY` under Settings → Models (see Prerequisites below), then pick the provider in the model selector. Updates: use DSH's built-in **Plugins → Check for updates**, or re-run `add dsh-ark-agent-plan@latest`.

## 前置条件与平台支持 / Prerequisites

- **DSH 版本**：兼容 DeepSeek Harness **0.2.x / 0.3.x**（已针对 **0.3.0-rc.3** 开发与验证）；`engines.dsh` 与 `@deepseek-ai/dsh-llm` / `@deepseek-ai/dsh-credentials` peer 依赖范围为 `>=0.2.1-rc.5 <0.4.0-0`，`webServer` 与 `tools` 均为可选依赖（headless/CLI/ACP profile 亦可正常激活）。
- **账号**：需要火山引擎 Ark **Agent Plan** 订阅，并在插件页或 Settings → Models 配置凭据引用
  `ARK_AGENT_PLAN_CN_API_KEY`；缺失时请求报 `MISSING_CREDENTIAL`。
- **额度面板免 Cookie 鉴权（彻底摆脱 `dsh-chrome-bridge`）**：
  - 推理 API Key 无法访问管控面额度接口，本插件直连火山方舟官方 OpenAPI `GetAFPUsage` / `GetPersonalPlan`（Volcengine Signature V4 签名），提供两种**免 Cookie、零扩展**鉴权方式：
    1. **一键 OAuth 授权（推荐）**：点额度面板「🔑 授权登录」，使用系统默认浏览器完成火山官方 OAuth 2.0 PKCE 授权（`signin.volcengine.com`，与 `volcengine-cli` / `ark-cli` 同源）；回调落盘至 `~/.dsh/.ark-plan-oauth.json`（`0600`），通过 `refresh_token` 自动静默续期 STS，**无需 Chrome、无需 `dsh-chrome-bridge`、无需 Cookie**；
    2. **AK/SK 无头直连**：在插件详情页凭据窗口或 DSH 凭据库配置可选的 `VOLCENGINE_ACCESS_KEY_ID` + `VOLCENGINE_SECRET_ACCESS_KEY`（支持只读最小权限 IAM 子账号），全程零浏览器直接查询额度。
  - 未配置额度鉴权时聊天与工具功能完全不受影响。
- **网络/代理**：如直连受限可配置 `proxy` 或 `HTTPS_PROXY`，见下文专节。
- **平台**：全功能（含 OAuth 授权、AK/SK 直连、动态目录、多模态与代理）完整支持跨平台（macOS / Windows / Linux）。

## Features

- Native model-picker integration through `registerConfigurableProviders` + `registerAdapter` (verified on DSH 0.2.x and 0.3.0-rc.2; emits public `llm/models-updated` on catalog changes).
- **Full dynamic model catalog with snapshot persistence & official doc spec parsing**: the Agent Plan has no `/models` endpoint and its key cannot call the standard Ark v3 APIs, so discovery works in two stages —
  1. fetch the official Ark `model-list` documentation as the authoritative candidate pool and parse live **context window**, **max output tokens**, **vision support**, and **thinking capability** directly from the doc tables (automatically skipping deprecated rows and taking the newest dated spec; name guessing is not viable because the gateway silently falls back on unknown variants);
  2. probe candidates with the same transport used for invocation, including `/responses`, `/chat/completions`, `/images/generations`, and `/contents/generations/tasks`, carrying only `model`. `404 UnsupportedModel` means unavailable, and `400 MissingParameter` means the name is recognized. The speech catalog uses published Agent Plan IDs because the separate speech service has no model-only probe.

  Alias and dated ids are folded into one entry per model (`deepseek-v4.1-flash` ≡ `deepseek-v4-1-flash-261017`, `glm-5.4` ≡ `glm-5-4-261123`), preferring the friendly alias. Successful snapshots persist atomically (`0600`) to `~/.dsh/.ark-plan-catalog-cache.json` for instant restart recovery; empty/failed refreshes keep the last good catalog.
- **Thinking-effort control** per model contract (`off/low/high/max` on V4.1 Flash, five tiers on V4 Pro/Flash, no-off on GLM/Kimi), including the explicit `thinking.type` toggle the gateway requires for V4.1 Flash / Seed 2.1 Turbo.
- **Harness capabilities**: server-side built-in tools declared through the Responses `tools` array — `web_search`, `code_interpreter`, `web_extractor` (verified to produce `web_search_call` items). Activity is rendered into the transcript as Markdown.
- **Quota badge & panel** (ChatGPT-style): the composer shows `Medium · 66.8%` — that figure is the **5-hour window's** used percentage (not the busiest of the three windows), matching what users watch while a session is running; clicking opens a panel with the 5-hour / weekly / monthly Agent Plan AFP quotas — remaining vs total, percent used, and a live reset countdown. Data comes directly from Volcengine Ark's official OpenAPI (`GetAFPUsage` / `GetPersonalPlan` on `ark.cn-beijing.volcengineapi.com`, signed with Volcengine Signature V4).

  **Between syncs, the numbers tick locally:** every completed inference is priced through a per-model AFP table (`lib/pricing.js`) and added to a local ledger, so the panel's percent-used updates in real time as you chat — marked with an "estimate" hint. Each successful OpenAPI sync replaces the estimate with the authoritative value, wiping drift.

  **Completely Chrome-bridge-free & cookie-free:** supports both (1) one-click official **Volcengine OAuth 2.0 PKCE** sign-in via your system default browser (`signin.volcengine.com` → local ephemeral `127.0.0.1:<port>/oauth/callback`, persisted to `~/.dsh/.ark-plan-oauth.json` with mode `0600` and auto-renewed via `refresh_token`), and (2) headless static **AccessKey (`VOLCENGINE_ACCESS_KEY_ID` / `VOLCENGINE_SECRET_ACCESS_KEY`)** configured directly in the plugin settings page. Host routes: `GET /ark-agent-plan/quota` (5 min cache), `POST /ark-agent-plan/quota/refresh`, `POST /ark-agent-plan/quota/login`, `POST /ark-agent-plan/quota/login/cancel`, `POST /ark-agent-plan/quota/logout`.
- Dual transport: Responses for most models, Chat Completions for Kimi K2.7 Code, plus dedicated endpoints for multimodal models (Images, Video, Audio, Embeddings).
- Credentials resolved per request via the DSH credential service (`ARK_AGENT_PLAN_CN_API_KEY` first, then common aliases), so key changes need no restart.
- **MCP server integration**: declare external MCP servers via `mcpServers` config — they are injected into the Responses API `tools` array as `{ type: "mcp", server_url, ... }` declarations. Ark's server-side agent calls these MCP tools on behalf of the model, alongside built-in tools (web_search etc.) and DSH local function tools. `server_url` must be **https and not a private/loopback address** (unsafe entries are dropped with a warning); only whitelisted optional fields (`allowed_tools`, `require_approval`) pass through. Header values support **`${credential:REF}` templates**, expanded through the DSH credential service before every request — an unresolvable ref fails the request instead of silently sending the literal template to Ark.
- **Multimodal model support**: Seedream (image generation), Seedance (video generation), Seed3D, embedding, TTS, and ASR models are included in the catalog. Each type follows its **documented** request/response contract (v1.1.1): images `POST /images/generations` (streaming only on `seedream-5.0-lite/4.5/4.0`, otherwise a single JSON), video `POST /contents/generations/tasks` → poll `GET tasks/{id}` (the create call returns only `{id}` — there is no video SSE), speech `POST https://openspeech.bytedance.com/api/v3/plan/tts/unidirectional` (line-delimited JSON, `X-Api-Key`, terminator code `20000000`), embeddings `POST /embeddings`. Generated media is downloaded and stored through the host attachment service, then handed back as a **file block** (a real `sha256:` reference); if storage is unavailable the reply degrades to the signed https link instead of inventing a reference. Cancellation, a truncated stream, or an empty result are reported as errors — never as a normal answer.

  v1.1.2 adds **reference images for video** (image attachments in the latest user message: one image sets `first_frame`, several become `reference_image`; <30 MiB each, ≤45 MiB total), **full embedding vectors in a JSON attachment** (inline JSON text when attachment storage is unavailable), and **ASR**: select `doubao-seed-asr-2.0` and attach a 16 kHz, 16-bit mono PCM WAV file up to 10 MiB in the current message. ASR streams over `wss://openspeech.bytedance.com/api/v3/plan/sauc/bigmodel_async` (`X-Api-Resource-Id: volc.seedasr.sauc.duration`) and keeps the real attachment reference across the host's file→text projection. Not yet exercised against the live gateway end-to-end; the contracts are pinned by real-HTTP and simulated-WebSocket regression cases.
- **Automatic plan-tier filtering**: the catalog reads your Agent Plan subscription tier from the quota sync (`planType`) and hides models your plan doesn't include — Small/Medium plans show image, embedding, TTS, and ASR models; Large/Max plans additionally show video generation models. Multimodal models in the picker display their tier requirement (e.g. "Video （需 Large+）").
- **Multimodal generation tools** (opt-in): register `ark_generate_image`, `ark_generate_video`, and `ark_text_to_speech` as DSH local tools. Image/video call Ark's standard v3 APIs and need an endpoint id plus a standard Ark API key (separate from the Agent Plan key); video generation polls the async task (hard deadline + abort-aware). **TTS needs no endpoint id** — it routes by voice resource (`seed-tts-2.0`) on the openspeech endpoint and needs a key valid for that resource. All three declare `output { schema, render }` + `timeoutMs` and return objects, so the host actually registers them (v1.1.1), and clamp `n` / `duration` / `speed_ratio` at runtime. **TTS saves the audio to a local MP3 file and returns its path** — DSH conversations cannot embed audio playback, so a file is the only usable deliverable.

## Config (Settings → Plugins → this plugin)

| Field | Meaning |
|---|---|
| `apiKeyEnv` | Primary credential ref (role `credential-ref`, editable in Settings → Models). |
| `extraKeyEnvs` | Additional candidate refs tried in order. |
| `endpoint` | Agent Plan base URL (default `https://ark.cn-beijing.volces.com/api/plan/v3`). |
| `harness` | `auto` / `none` / comma list of built-in tools. |
| `defaultReasoning` | Fallback effort when the session does not pick one. |
| `models` / `excludeModels` | Manual catalog overrides / exclusions. |
| `extraModels` | Extra candidate ids to probe beyond the official list. |
| `modelListUrls` | Override the official documentation URLs used as the candidate pool. |
| `catalogRefreshMinutes` | Probe interval (default 30). |
| `quotaRefreshMinutes` | Quota cache TTL & pure-Node background refresh interval in minutes (default 5). |
| `accessKeyIdEnv` / `accessKeySecretEnv` | Credential refs for the optional Volcengine AccessKey pair (default `VOLCENGINE_ACCESS_KEY_ID` / `VOLCENGINE_SECRET_ACCESS_KEY`). Enables headless cookie-free quota sync via official OpenAPI; when unset, use the panel's one-click Volcengine OAuth sign-in. |
| `requestTimeoutMs` | Idle timeout in ms (resets on every incoming chunk; default `120000`, min `1000`). |
| `retryPolicy` | Retry policy forwarded to host `llm-retry` (default `maxRetries: 2`, includes `STREAM_CLOSED`). |
| `promptCacheKey` | Send a session-derived anonymized `prompt_cache_key` to improve prefix KV cache hit rate; routes rejecting the field auto-fallback silently (default `true`). |
| `proxy` | Outbound proxy for quota/catalog/model requests. Empty = read `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` (skips unsupported schemes like `socks5://` and continues to next var); `none`/`off`/`direct` = force direct; automatically bypasses loopback and `NO_PROXY` hosts. |
| `mcpServers` | Array of MCP server declarations injected into the Responses API `tools` array. Each item: `{ server_url, server_label?, headers?, allowed_tools?, require_approval? }`. `server_url` is required, https-only, private/loopback addresses rejected. `headers` values may use `${credential:REF}` templates (resolved per request via the credential service / env). See [Ark MCP docs](https://www.volcengine.com/docs/82379/1851307). |
| `imageGeneration.enabled` | Register `ark_generate_image` DSH tool. Requires `imageGeneration.model` (endpoint id) and a standard Ark API key. |
| `imageGeneration.model` | Seedream endpoint id (e.g. `ep-2025xxxx-xxxx`). |
| `imageGeneration.apiKeyEnv` | Credential ref for the standard Ark v3 API key (default `ARK_API_KEY`). |
| `imageGeneration.defaultSize` | Default size: tier `1K`/`1.5K`/`2K`, or exact `WxH` (per-model pixel floor applies). Default `2K`. |
| `videoGeneration.enabled` | Register `ark_generate_video` DSH tool. |
| `videoGeneration.model` | Seedance endpoint id. |
| `videoGeneration.apiKeyEnv` | Credential ref for the standard Ark v3 API key. |
| `videoGeneration.defaultRatio` / `defaultResolution` / `defaultDuration` | Defaults for the tool: ratio (`adaptive` by default), resolution (`720p`; `1080p` only on 2.5/2.0), duration in seconds (2.5 series 4–30, 2.0 series 4–15, `-1` = model decides). |
| `videoGeneration.pollIntervalSeconds` / `maxWaitSeconds` | Async task polling interval (min 2, default 5) and hard deadline (min 30, default 300). |
| `tts.enabled` | Register `ark_text_to_speech` DSH tool. **No endpoint id needed** — speech routes by voice resource. |
| `tts.apiKeyEnv` | Credential ref for a key valid on the speech resource (default `ARK_AGENT_PLAN_CN_API_KEY`, aligned with the default Agent Plan speech endpoint; override when using a non-plan endpoint). |
| `tts.defaultVoice` | Default speaker id (Doubao speech 2.0 public voices, e.g. `zh_female_vv_uranus_bigtts`). |
| `tts.endpoint` / `tts.resourceId` | Override the speech endpoint / resource id. Empty = Agent Plan endpoint + `seed-tts-2.0`; non-plan accounts use `.../api/v3/tts/unidirectional`, cloned voices use `seed-icl-2.0`. |
| `mediaDefaults` | Defaults for the **conversation** multimodal route (picking a media model in the picker), which uses the Agent Plan gateway and plan key: `imageSize`, `videoRatio`, `videoResolution`, `videoDuration`, `videoPollSeconds`, `videoMaxWaitSeconds`, `ttsSpeaker`, `ttsEndpoint`, `ttsResourceId`. Separate from the three opt-in tools above. |

## 额度面板显示 `fetch failed` 怎么办

额度同步直连火山官方 OpenAPI（`ark.cn-beijing.volcengineapi.com`），OAuth 授权页在
`signin.volcengine.com`。这类火山域名在**没有可用代理**的网络环境下可能直接重置 TLS 握手
（实测 2026-11-09：`console.volcengine.com` 直连与 curl 走系统代理都是 `SSL_ERROR_SYSCALL`，
而同域的 `api.volcengine.com` 正常），面板因此报 `fetch failed`。这与插件凭据无关——
若授权过期或 AK/SK 无效，插件会明确提示「重新授权」/ 更新凭据，而不是 `fetch failed`
（OAuth 临时 STS 过期会先用 `refresh_token` 静默续期重试一次）。

关键点：**Node 的 `fetch` 默认不读系统代理设置**，所以即使你的系统代理（如
`127.0.0.1:7897`）是通的，插件也不会自动走它。解决方式二选一：

- 让插件识别代理：设置配置项 `proxy`，或在启动 DSH 前设置环境变量
  `HTTPS_PROXY=http://127.0.0.1:7897`（其他端口按实际填写）。
- 修正网络：切换可用代理节点，或把 `*.volcengine.com` / `*.volcengineapi.com` 加进直连规则。

配置生效后，额度路由的返回体会带上 `proxy` 字段（已脱敏），可直接确认代理是否接管。

## 本地回归测试

全部离线（不访问网络、不读取个人凭据），用注入式 fetch / 受控时钟驱动：

```bash
cd ark-agent-plan   # 进入本插件目录（clone 后的实际路径）
node test/run.mjs
```

测试用本机 DeepSeek Harness 内置运行时；其他安装路径用 `DSH_TEST_NODE` 指定。

共 22 个测试文件，以下列出部分回归场景。

| 用例 | 钉死的语义 |
|---|---|
| `test/client-badge.test.mjs` | 徽标示数固定取**近 5 小时**窗口的百分比，不是「三窗口最高」；缺 `fiveHour` 时才退回最高项 |
| `test/sse.test.mjs` | 按 UTF-8 字节限制单个事件，跳过已知心跳，遇到损坏的 JSON 明确报错。 `response.incomplete` 时未闭合块要补 `block-end`（不能抢在 max-tokens 前抛 `STREAM_CLOSED`）；内置工具活动项按 `output_index` 去重（无 `id` 时不得重复渲染） |
| `test/timeout.test.mjs` | 超时是**空闲超时**不是总时长：持续有数据的长回答不得被掐断 |
| `test/catalog.test.mjs` | 401/403/429/5xx 的探测结果一律「无结论」，刷新失败并保留旧目录；`excludes`/`overrides` 在初始快照即生效 |
| `test/quota.test.mjs` | 退避窗口内的面板轮询不得把退避自我放大到 30 分钟上限 |
| `test/proxy.test.mjs` | undici 候选目录不得含 `process.cwd()`（宿主 RCE 回归）；home 兜底用 `os.homedir()`（Windows 上 `process.env.HOME` 为空） |
| `test/route-guard.test.mjs` | Origin 必须按完整 authority（host+端口）校验：本机异端口 same-site 页面拒绝，合法同源/默认端口归一放行（2026-11-13 审计） |
| `test/errors.test.mjs` | 429/5xx 先按状态码分类（RATE_LIMIT/SERVER 可重试），不被 body 里的 quota 字样抢判；缺 `index` 的 tool_calls delta 合并为同一块（2026-11-13 审计） |
| `test/quota-audit.test.mjs` | 清除授权后丢弃旧请求数据，断网保留上次额度。 退避不挡手动「刷新」；并发手动刷新去重不互踩；窗口过期后 used 清零、remaining 恢复满额（2026-11-13 审计） |

v1.0.4（2026-11-13 安全与稳定性审计）另钉死：内置工具长时间执行时 SSE 进行中事件必须续命空闲超时（`stream.test.mjs` D / `sse.test.mjs`）；身份校验前缀按段对齐（`glm-5.3-flash` 回显 `glm-5.3` 判不同模型剔除）；瞬时探测故障不进 6h 缓存；目录 signature 覆盖全部规格字段。

v1.1.0（2026-11-24，MCP 声明 + 多模态工具，含发布前安全审计修复）新增 `test/mcp-tools.test.mjs` 钉死：

| 用例 | 钉死的语义 |
|---|---|
| `mcpToolDeclarations` 安全闸 | `server_url` 只收 https + 非私网/本机字面量（http/file/localhost/127.x/10.x/192.168.x/172.16-31.x/169.254.x/CGNAT/::1/fe80::/IPv4-mapped 全拒），坏项丢弃并记 warn；未知配置字段不透传（白名单 `allowed_tools`/`require_approval`） |
| `${credential:REF}` 展开 | headers 模板经凭据服务/环境变量展开后才进请求体；解析不到的引用 fail-closed 抛 `MISSING_CREDENTIAL`（不把字面量发给 Ark）；展开不改原声明（凭据不缓存） |
| `ark_text_to_speech` 落盘 | base64 音频解码落盘为本地 MP3（时间戳+UUID 文件名、`.part` 原子改名、失败清理、50MB 上限）；空/超长文本拒；上游空音频报错不留半截文件 |
| 工具工厂 | 按 `enabled` + `model` 过滤注册；生图/生视频请求体与返回值形状（mock fetch） |

同版顺手修复：多模态 SSE 解析器 finally 先 `reader.cancel()` 再 releaseLock（提前退出不再泄漏底层连接）；上游媒体 URL 只接受 https；未知上游事件只报事件名不透传 JSON 内容（提示注入面收敛）；`arkRequest` 非 JSON 响应归一化报错；视频轮询 sleep 正常到点移除 abort 监听器。

v1.1.1（2026-11-25，审计整改：工具注册、额度账本、多模态真实契约）新增 `test/multimodal.test.mjs`（28 组**真实 HTTP** 用例）并扩充 `mcp-tools` / `quota-audit` / `client-badge`：

| 用例 | 钉死的语义 |
|---|---|
| 工具注册（A1） | 三个工具都声明 `output { schema, render }` + `timeoutMs`、`execute` 返回**对象**（不是 JSON 字符串）；用宿主真实 `ToolsService.register` 验证能注册上（摘掉 `output` 必须抛 `must declare output`）；`n`/`duration`/`speed_ratio` 运行时钳制（宿主不校验 `parameters`，schema 里的 min/max 只是提示） |
| 额度窗口（A3） | 窗口过期后**立刻消耗**要把账滚进新窗口（旧实现抹掉 `resetAt` 导致旧满额压过新消耗、remaining 恒 0、工具持续被摘）；跨第二个窗口边界再归零；过期判定优先于滚窗判定 |
| 刷新竞态（A4） | 手动刷新接管后，晚到的旧响应不得覆盖新缓存/回滚账本（服务端单调序号 + 客户端 `load` 请求序号双守卫） |
| 视频契约（A2） | `POST /contents/generations/tasks` 只回 `{id}` → `GET tasks/{id}` 轮询到 `succeeded`；请求体用 `content:[{type:"text",…}]`、无顶层 `prompt`/`stream`；创建无 id、任务 failed、完成无地址都报错；一直 running 到总时限报 TIMEOUT；轮询中取消立刻 ABORTED |
| 图片契约（A2） | `stream:true` 只对 `seedream-5.0-lite/4.5/4.0` 发（pro/flash/5.5 传了会被上游 400）；事件名 `partial_succeeded`/`partial_failed`/`completed`/`error`；请求体无官方不存在的 `quality`/`n`；按**实际 Content-Type** 分流 SSE/JSON；长生图边读边产出不被空闲超时掐断 |
| 语音契约（A2） | Agent Plan 语音在 `openspeech.bytedance.com/api/v3/plan/tts/unidirectional`，`X-Api-Key` + `X-Api-Resource-Id: seed-tts-2.0`、请求体 `req_params`、语速用整数 `speech_rate`；响应逐行 JSON（`code:0` 累积 base64、`20000000` 终止）或二进制音频；**成功 = 终止码 + 非空音频 + 魔数像音频**（先报错再补终止码仍失败、半截流报 STREAM_CLOSED） |
| 产物落库（A2） | 图片经 `attachments.saveImage` 拿真引用后发 GUI 可展示的 `image` 块，续聊时助手图片投影成文本句柄；视频/音频经 `saveFile` 发 `file` 块。自造 `attachmentId` 会被宿主拒（且宿主没有「按 url 下载」通道）；落库失败/非法引用/下载回来是错误页 → 降级给 https 链接并记 warn，不伪造引用也不把整轮判失败 |
同版顺手修复：取消/断流不再伪装成功（宿主无 `finish` 时默认 `{kind:"stop"}`，旧代码 `signal.aborted → break` 会把半截产物当正常回答持久化）；图片/音频/视频产物过魔数校验（200 + 错误页不再被存成 `.png`/`.mp3`/`.mp4`）；媒体下载逐跳重校验 https 并续空闲超时；`media-io.js` 统一按行读（`\r\n`/`\n`/`\r` 都切、EOF 补尾行）。

v1.1.2（2026-11-25，整合 codex PR #1 + 整合复核修复）新增 `test/asr.test.mjs`（用**真实 `Context` + `LlmRuntime`** 跨宿主 file→text 投影边界验证 ASR）并扩充 `catalog` / `errors` / `multimodal` / `stream`：

| 用例 | 钉死的语义 |
|---|---|
| ASR 附件真引用 | 宿主会把 `file` 块投影成文本，ASR 必须在 `llm/stream` waterfall 里抢在投影前拿到真附件引用；只收 16 kHz/16-bit/单声道 PCM WAV ≤10 MiB；空转写报 `EMPTY_RESPONSE`、提前关闭报 `STREAM_CLOSED` |
| 心跳续命 | SSE 注释行/心跳（`: keep-alive`）也要重置空闲超时——只在产出 chunk 时续命会把纯心跳的长任务误判 TIMEOUT |
| 流内错误分类 | 流内错误按**结构化 code 优先**（限流/超时/网关故障可重试），code 缺失才看 message 文本（含中文「请求过于频繁」「服务繁忙」）；多模态流内错误同口径，不被 body 里的 `quota` 字样抢判 |
| tool_calls 归并 | 空串 `id` 不得覆盖真 id（否则 `tool_result` 对不上上游调用）；无主续片段只在「当前仅一个工具块」时复用上一块，并行调用不得把两条参数拼成坏 JSON |
| 目录判定 | `doubao-seedream-*` / `doubao-seedance-*` 不再被 `^doubao` 抢判成对话模型；探测端点按 transport 选（语音走已发布 ID，不做 model-only 探测）；身份校验不为媒体端点创建计费任务；套餐过滤先于探测 |
| 视频参考图 / 向量落库 | 单图 `first_frame`、多图 `reference_image`，单图 <30 MiB、合计 ≤45 MiB；无附件服务且有图报 `UNSUPPORTED_CONTENT`；向量必须是有限数且完整落 JSON 附件 |

整合复核另修三处 PR 自带缺陷：空串 `id` 覆盖（与 qwen Q13 同源）、`lastToolBlock` 在并行调用下污染已正确的块、`streamFailureCode` 缺文本兜底导致「只给 message」的限流/故障被判不可重试。

v1.1.3（2026-11-26，高/中/低危全量审计修复 + 回归测试补齐）整合 `fix/high-severity-audit-bugs` 分支，新增 `test/chat.test.mjs` 与 `test/audit-medium-low.test.mjs`（共 18 个测试文件全部通过）：

| 用例 / 模块 | 修复的缺陷 |
|---|---|
| `lib/client.js` | 用 ref 跟踪面板 `open` 状态，避免点开面板触发轮询 `useEffect` 重跑并把强制刷新 `load(true)` 取消；`payload.provider.id` 变化时即时重探徽标可见性 |
| `lib/chat.js` | 流式 `tool_calls` 续传分片忽略空串 / `null` 的 `function.name`，防止覆盖真实工具名；`role: "tool"` 严格排在尾随非空 `role: "user"` 消息之前 |
| `lib/content.js` | SSRF 防护补充拦截带尾点 `localhost.` 与十六进制 IPv4-mapped IPv6 地址 |
| `lib/quota.js` | 手动 `allowBrowser` 刷新跳过陈旧本地 Cookie；严格校验控制台 Cookie 域与 URL 主机名；页面内回落取数后绝不落盘已知 `COOKIE_EXPIRED` 的失效 Cookie |
| `lib/ark-tools.js` | 未显式传 `n`（或传入非整数）时省略 `n` 字段而非默认塞 `n: 1`；三个工具对空/nullish 入参做防御 |
| `lib/catalog.js` / `index.js` | 过滤空的 `excludeModels` 项避免误清目录；保留 `extraModels` 追加的语音模型；脱敏 `proxyFetch.proxyUrl`（支持裸 `host:port`） |
| `lib/harness.js` / `adapter.js` | 内置模型尊重配置 `defaultReasoning`，并对拒绝 `off` 的模型（如 GLM）安全降级 |
| `lib/media-io.js` | 非法重定向 `Location` URL 捕获归一化为 `PROVIDER_ERROR` |
| `lib/model-display.js` | 多模态家族先于 `doubao` 匹配，未知家族排序位挪到 `99`（与 `dsh-qwen-token-plan-full` 保持逐字节同步） |

v1.1.4（2026-11-26，全量深度审计整改：9 项高危 + 18 项中危）新增 `test/deep-audit-fixes.test.mjs`（16 项回归，共 19 个测试文件全部通过）：

| 模块 | 修复内容 |
|---|---|
| `lib/route-guard.js` | 校验 `req.socket.remoteAddress` 为回环；拒通配绑定（`0.0.0.0`/`::`）并支持裸 IPv6；拒数组型 `sec-fetch-site` 与 `same-site`；严校验 `Host`/`Origin` 无 userinfo/path 且 `Origin === url.origin` |
| `lib/media-io.js` / `lib/responses-sse.js` | 媒体下载接入完整私网/DNS SSRF 防护与凭据拒收；`iterateSse`/`iterateLines` 加 32 MB 缓冲上限；`readSpeechAudio` 跳过标准 SSE 控制/注释行并兼容字符串错误码与 `error` 信封 |
| `lib/proxy.js` / `lib/content.js` | `redactProxyUrl` 拒绝无协议头 opaque scheme 防明文密码入日志；暴露 `proxyFetch.close()` 卸载释放连接池并守卫 `undici.WebSocket`；`expandCredentialTemplates` 改单遍替换；MCP 拒收日志脱敏并扩充私网段 |
| `lib/catalog.js` | `refresh(signal)` 中止不覆写目录、新 `unknown` 候选不再跳过验身发布；修 3 段版本归一化与 `servedMatches` 跨次版本绕过；未知套餐保守放行多模态；`seed3d` 归 `transport: "3d"` |
| `index.js` / `lib/adapter.js` / `lib/chat.js` / `lib/ark-tools.js` | `ctx.inject(["tools"])` 注册多模态工具并校验句柄；`providerRetryPolicy()` 纳入 `STREAM_CLOSED`；Responses 补空 `call_id` 与 `done` 回填；Chat 过滤空 `finish_reason`、无碰撞 `wireIndex`、`function_call`/带工具 `stop` 映射、`off` 省略 `reasoning_effort`；`deferToolCalls` 覆盖 `mcpTools`；AFP 账本补计 `cacheWriteTokens`；`tts.apiKeyEnv` 默认对齐 `ARK_AGENT_PLAN_CN_API_KEY` |
| `lib/multimodal.js` / `lib/ark-api.js` | `promptText` 仅取最新一轮 user 消息；视频轮询单次请求与睡眠均受 `deadline` 约束 |
| `lib/quota.js` / `lib/client.js` | 移除 `bytepluses.com` 混收并过滤过期 Cookie；`saveStoredCookie` 改原子 `0600` 写；`fetchUsageWithCookie` 禁自动重定向并识别 3xx/401/403 过期；`ArkQuota` 接入卸载 `dispose()`；`#applyLedger` 同步滚窗 `resetAt` 修复「已重置 后重置」；`!mine` 重置面板并停轮询、清理定时器与在途请求 |

v1.1.5（2026-11-26，发布后复核收口）：
- `lib/responses-sse.js` / `lib/media-io.js`：SSE 单事件与行流超出 32 MB 缓冲上限时改为抛出不可重试的 `MALFORMED_RESPONSE`（此前抛 `STREAM_CLOSED` 在开启断流重试后会被无意义重试）。
- `lib/adapter.js` / `index.js`：默认重试上限收口为 `maxRetries: 2`（配 `initialDelayMs: 1000` / `maxDelayMs: 10000` / `jitterRatio: 0.1`），并向 `Config` 暴露 `requestTimeoutMs`（默认 120000 ms、最小 1000 ms）传给适配器。

v1.1.6（2026-11-27，动态目录快照持久化 + 新模型点分别名自动派生 + 补齐 Kimi K3.1 Pro）：
- `lib/catalog.js` / `index.js`：将目录启动快照改为动态持久化（`~/.dsh/.ark-plan-catalog-cache.json`，原子 `0600` 写入），每次刷新成功后自动落盘，重启优先加载最新动态快照，仅在首次安装或缓存损坏时退回内置种子。
- `lib/catalog.js`：新增 `friendlyAliasOf()`，对官方文档里带日期的新模型（如 `kimi-k3-1-pro-261024`）自动派生无日期点分友好别名（`kimi-k3.1-pro`）一并进入零 token 探测，存活后按 `modelKey` 优先友好别名折叠去重、友好别名 404 时自动回落带日期 ID。
- `lib/builtin-catalog.json` / `lib/pricing.js`：内置种子与本地 AFP 计价表同步补齐 `kimi-k3.1-pro`。

v1.1.7（2026-12-01，provider 工具隔离与多模态续聊修复）：
- `index.js`：本地生成工具通过 `tools.register(..., { when })` 仅在 Ark provider 上下文启用，不再泄漏到其他模型线路。
- `lib/multimodal.js` / `lib/content.js`：生成图片经 `attachments.saveImage()` 发真实 `image` 块；历史助手图片仅投影为文本路径，失效附件的 `imageHostPath()` 异常降级为 `[生成的图片]`，不再阻断续聊。视频/音频仍发 `file` 块。
- `lib/quota.js`：浏览器桥请求使用 `crypto.randomUUID()` 防止并发 ID 冲突，并显式传递 `timeoutMs`。

v1.1.8（2026-12-15，DSH 0.3.0 全面适配与深度审计修复）：
- **DSH 0.3.0 兼容适配**：
  - `package.json`：声明 `engines.dsh: ">=0.2.1-rc.5 <0.4.0-0"` 与兼容 `cordis 4.2` / `schemastery 3.20` / `dsh-llm` / `dsh-credentials 0.3.x` 的 `peerDependencies`。
  - `lib/apikey.js`：适配 `dsh-llm 0.3` 移除 `assertUsableApiKey` 的变更，改用 `dsh-credentials` 的 `normalizeApiKey` + `INVALID_CREDENTIAL_CODE`，并校验凭据引用名防非法引用抛未捕获 `TypeError`。
  - `index.js`：适配 `dsh-tools 0.3` 移除 `register(tool, { when })` 第二参数的变更，优先经 `tools.include(registry)` 按 `scope.model.current()?.provider` 实时隔离工具；将 `webServer` 改为可选注入（无 WebServer 的 headless/CLI/ACP profile 可正常激活 provider）；目录刷新改发公开 `llm/models-updated` 事件。
  - `lib/ark-tools.js`：移除 DSH 0.3 PTC 不支持的 `minimum`/`maximum` 参数关键字（`n` 改用 `enum`），防止 PTC 模式下工具签名退化为 `unknown`；安全校验上游 `url`/`b64_json`。
  - `lib/content.js` / `lib/multimodal.js`：遵守 DSH 0.3 `ImageBlock.offloaded` 契约（卸载图片投影为文本占位，不再重读磁盘）；显式处理 `developer` 消息；扩充 IPv6 6to4/Teredo 私网拦截。
  - `lib/route-guard.js`：适配 DSH 0.3 HTTPS/TLS 监听协议（`server.protocol` / `req.socket.encrypted`），端口 443 同源请求不再误报 403。
- **稳定性与细节优化**：
  - `lib/multimodal.js` / `lib/ark-api.js`：视频轮询容忍连续瞬时网络/429/5xx 抖动并附带 `taskId`；视频成品下载超时退化为返回链接而非触发上层重试重复建单；`ark-api` 补齐 `attributionHeaders()`。
  - `lib/catalog.js` / `lib/adapter.js` / `lib/asr.js`：并发 `refresh()` 去重、导出 `describeModel` 防止启动期 ASR/TTS/多模态模型误路由、别名验身失败回落带日期原 ID、修复 `reasoningInfo`/`displayModel` 覆盖边界、ASR 不在 `sendAudio` 里续空闲超时且安全关闭 socket。
  - `lib/quota.js` / `lib/pricing.js` / `lib/media-io.js` / `lib/client.js` / `lib/proxy.js` / `lib/timeout.js`：手动 `POST /quota/refresh` 绕过失败退避；桥 RPC 接入 `AbortSignal`/长度上限/`unref`；账本滚窗改 `O(1)` 并补齐模型单价；`media-io` 非阻塞 cancel、DNS 可取消、不丢弃 TTS 终止帧音频；`undici` 优先从 DSH 运行时解析；`client.js` 修复 `fetchQuota({ login: true })` 方法、卸载清理样式并在窗口 resize 时重排面板；`timeout.js` 防 `dispose()` 后误重装定时器。

v1.1.9（2026-12-15，动态目录官方文档规格解析与新模型自动适配）：
- `lib/catalog.js`：新增 `extractDocModelSpecs()`，在抓取火山方舟 `model-list` 官方清单时同步解析每款模型的真实**上下文窗口**、**最大输出**、**多模态视觉理解**与**深度思考**能力（自动跳过「即将下线」旧行并按日期取最新规格）。新发现模型（如 `doubao-seed-2.1-lite`、`glm-5.4`）和已升级的内置模型（如 `doubao-seed-2.1-pro` 升级至 1M 上下文）均自动获取最新官方规格，不再卡死在静态家族默认值。
- `lib/catalog.js`：扩展 `friendlyAliasOf()` / `modelKey()` / `servedMatches()` 支持 4/6/8 位日期与连字符版本号（如 `glm-5-4` / `glm-5-4-261123` 自动派生点分友好别名 `glm-5.4` 并支持回落校验）；为动态发现的推理模型补齐 `defaultReasoningEffort`；离线刷新时保留上次动态快照已解析的规格避免回退。

v1.1.10（2026-12-16，全量深度审计修复与稳定性优化）：
- **DSH 0.3 沙箱与消息契约**：`lib/content.js` / `lib/chat.js` / `lib/adapter.js` 补齐 `resolveImageAttachmentAccess(attachments, mapHostPath, ref)` 三参调用并贯通 `fs.processPathFromHostPath`；Chat 路线（Kimi 等）支持 `offloaded` 图片与历史助手图片文本投影，不再抛 `UNSUPPORTED_CONTENT`。
- **动态目录与命名**：`lib/catalog.js` 支持动态列识别与 `qwen` 家族匹配、仅在官方文档未提供规格时回落旧缓存、持久化未过滤的原始模型列表并防全空清空、为显式 `extraModels`/`overrides` 保留独立去重键、同步升级 `maxTokens` 与内置种子 `doubao-seed-2.1-pro` 1M 上下文；`lib/model-display.js` 支持 8 位/ISO 日期后缀与动态跨年窗口。
- **额度、路由、代理与超长流**：`index.js` 增加已落盘 Cookie 的启动期与周期性纯 Node 额度同步（驱动 headless 套餐过滤与缓存保鲜），瞬时刷新失败保留旧快照；`lib/quota.js` 为浏览器桥全部阶段贯通 `AbortSignal` 并归一化模型 ID 命中 `AFP_PRICING`；`lib/route-guard.js` 传递实际协议修 HTTPS 默认端口误判；`lib/proxy.js` 支持回环/`NO_PROXY` 绕过与非 HTTP 代理环境变量跳过续查；`lib/timeout.js` 改单定时器惰性重排并钳制 32 位上限。
- **多模态、ASR 与 UI**：`lib/asr.js` 补齐分片发送续命、已中止信号预检与二进制错误帧（type 15）解码；`lib/ark-tools.js` / `lib/ark-api.js` / `lib/multimodal.js` / `lib/media-io.js` 严校图片 URL/data URL、支持 `file_url`、单定时器替代每轮 `AbortSignal.timeout`、空 prompt 预检与字节级流续命；`lib/client.js` 修复英文缩写、45s/90s 超时、Escape 关闭与 resize 锚点重测。

v1.1.11（2026-12-16，DeepSeek 实际服务版本号展示与打包元信息完善）：
- **模型选择器显示 DeepSeek 版本号**：`lib/catalog.js` 新增 `extractReleaseTag()` 与 `formatModelDisplayName()`，在探测验身阶段保留网关返回的真实 `servedModel`（并落盘至 `~/.dsh/.ark-plan-catalog-cache.json`，文档规格与旧缓存依次兜底）。对无日期别名的 DeepSeek 模型自动展示 4 位发布版本（如 `deepseek-v4.1-flash` → `DeepSeek-V4.1 Flash 1214`、`deepseek-v4.1-flash-economy` → `DeepSeek-V4.1 Flash Economy 1017`、`deepseek-v4-pro` → `DeepSeek-V4 Pro 0813`、`deepseek-v4-flash` → `DeepSeek-V4 Flash 0731`），同时保持上游路由 `model.id` 不变且完全尊重用户 `overrides[].name`。
- **模型检索增强**：`lib/adapter.js` 在模型 `description` 中附带实际服务 `servedModel`（当与 `id` 不同时），在 DSH 模型搜索框中直接搜索 `1214` 或 `261214` 均可命中；同步补齐 `test/deep-audit-fixes.test.mjs` 离线回归测试。
- **打包元信息与免 Git 安装包**：`package.json` 补齐 `keywords`、`repository`、`homepage`、`bugs` 标准元信息（为发布 npm 与接入插件市场索引就绪），并在 GitHub Release 附带 `dsh-ark-agent-plan-1.1.11.tgz` 预打包文件。

v1.1.12（2026-12-16，正式发布至 npm）：
- `package.json`：新增 `author` 与 `publishConfig`（`registry: https://registry.npmjs.org/`、`access: public`），正式上架 npm 公共仓库 `dsh-ark-agent-plan`（支持 DSH 国内 `npmmirror` 免 Git 直装、安装前预览与内置一键升级）。
- `README.md`：更新安装说明与 npm 徽标，首选直接输入包名 `dsh-ark-agent-plan` 安装，同时保留 GitHub / `.tgz` / 本地目录方式。

v1.1.13（2026-12-16，Token 深度节流、DSH 0.3.0-rc.3 全面适配与原生主题修复）：
- **大幅降低日常与后台 Token / 额度消耗**：
  - `lib/image-policy.js` / `lib/content.js` / `lib/chat.js` / `lib/adapter.js`：接入 DSH 0.3 `attachments.readImageRequest()` 自动按预算（长边 ≤2000px、单图 ≤1MB）缩放请求图片（0.2.x 回退 `readImage`），实现 `imageRequestTarget` 与 `imageRequestPricing` 精准视觉 Token 计量；超单次预算自动抛 `IMAGE_OFFLOAD_REQUIRED` 配合宿主无感卸载最旧图片；Chat 路线新增视觉 `image_url` 支持。
  - `lib/adapter.js` / `lib/content.js` / `lib/chat.js` / `lib/harness.js`：对话模型声明 `systemPromptUpdate: "in-history"` 并将对话中段 `system`/`developer` 增量投影为 `<system-reminder>` 用户消息，配合按 `sessionId` 派生的匿名 `prompt_cache_key`（拒收路由 400/422 自动去键自愈）最大化前缀 KV 缓存命中；`compaction` 复用原对话工具与思考前缀保护热缓存；`session-title`/`timeline-report` 独立辅助调用自动禁止注入内置工具与外部 MCP 并压低至最低思考档位（尊重 GLM/Kimi 的 `rejectedReasoningEfforts`）；Chat 路线自动裁剪已完成旧轮次 `reasoning_content`；压缩 `formatHarnessActivity` URL 与日志长度。
  - `lib/catalog.js`：`verifyIdentity` 身份校验为思考模型关闭/降档思考，重启读取 6 小时内磁盘快照直接复用已校验 `servedModel` 缓存，免去每次重启重复发 15+ 付费探测。
- **DSH 0.3.0-rc.3 全面适配与原生主题 UI 修复**：
  - `lib/client.js`：修复此前引用不存在的 `--dsh-surface-raised`/`--dsh-text-primary` 导致浅色主题始终黑底的问题，全面改用 DSH 原生 `--dsw-specific-menu` / `--dsw-alias-*` / `body[data-ds-dark-theme]` 主题变量（完美适配浅色、深色与 `dsh-opencode-palette`）；接入 `useProjection("modelSelection")` 与 `useDocumentPortal()` 消除流式输出期间的全页 `MutationObserver` 开销（0.2.x 自动回退），页面隐藏自动暂停轮询。
  - `lib/adapter.js` / `lib/responses-sse.js` / `lib/ark-tools.js` / `index.js` / `package.json`：实现 `prepareCall()` 原子快照绑定、`listModels()` 原生 DSH 0.3 `badge`（省额/多模态/视觉等，同时保留完整 `servedModel` 检索）、`usage.totalTokens` 透传、三项本地多模态工具声明 `isConcurrencySafe`、`registerConfigurableProviders` 补齐 `defaultBaseURL`/`nativeAuth`、`package.json` 补齐 `icon` 与 `dsh.manifestVersion: 1`。
  - **验证**：新增 `test/dsh-optimization.test.mjs`（5 项端到端与回归用例），20 个测试文件全部通过。

v1.1.14（2026-12-16，插件页精简简介与 API Key 安全隔离配置窗口）：
- **插件页简介精简**：精简 `package.json` 与 `locale/{zh,en}.json` 简介文案，并新增 `locale/detail.{zh,en}.md`（经 DSH 原生 `meta.detail` 挂载），插件页仅展示精炼的核心功能说明。
- **插件页内置 API Key 配置窗口（`plugins.bundle.config`）**：
  - `lib/client.js` / `lib/credential-route.js` / `index.js`：在 DSH 插件详情页提供本插件专属的 API Key 录入卡片（支持火山方舟 Agent Plan API Key 与可选的标准方舟 v3 生图/生视频 Key）；输入/粘贴时明文可见便于核对，点击「保存」后立即清空页面草稿并收起为固定掩码 `••••••••••••`，密钥通过宿主 `ctx.credentials.set/unset` 隔离存入 DSH 凭据库并触发目录热更新；接口受同源守卫、凭据名白名单与 JSON 请求校验保护，绝不回传明文或落盘至插件配置。
  - **验证**：新增 `test/plugin-credentials.test.mjs`（5 项用例），21 个测试文件全部通过。

v1.1.15（2026-12-17，额度鉴权全面免 Cookie：火山官方 OAuth 2.0 + AK/SK 直连官方 OpenAPI）：
- **彻底移除 `dsh-chrome-bridge` 与浏览器 Cookie 依赖**：`lib/quota.js` 重写（481→158 行核心逻辑），删除全部 Cookie 收割/存储/浏览器桥代码，新增 `lib/volc-auth.js`（Volcengine Signature V4 HMAC-SHA256 签名 + 官方 OAuth 2.0 PKCE），额度直连火山方舟官方 OpenAPI `GetAFPUsage` / `GetPersonalPlan`（`ark.cn-beijing.volcengineapi.com`，Version `2024-01-01`）。
- **两种免浏览器扩展鉴权方式**：
  - **一键 OAuth 授权（推荐）**：面板「🔑 授权登录」经系统默认浏览器完成火山官方 OAuth 2.0 PKCE 授权（`signin.volcengine.com`，与 `volcengine-cli` / `ark-cli` 同源），回环端口自动接收令牌并换取 STS，会话隔离落盘 `~/.dsh/.ark-plan-oauth.json`（`0600`），`refresh_token` 自动静默续期；STS 过期自动续期重试一次；支持取消与退出授权（`POST quota/login/cancel` / `POST quota/logout`）。
  - **AK/SK 无头直连**：插件详情页凭据窗口或 DSH 凭据库配置 `VOLCENGINE_ACCESS_KEY_ID` / `VOLCENGINE_SECRET_ACCESS_KEY`（兼容 `VOLC_ACCESSKEY` / `VOLC_SECRETKEY` 别名，支持只读最小权限 IAM 子账号），静态 AK/SK 优先于 OAuth，全程零浏览器；凭据热更新自动触发额度重新同步。
- **配置与路由变更**：移除 `allowBrowserForQuota`，新增 `accessKeyIdEnv` / `accessKeySecretEnv`（role `credential-ref`）；`GET quota` 返回新 `auth` 字段（`bridge` 字段移除）；新增 `POST quota/login`、`quota/login/cancel`、`quota/logout`；未授权时聊天与工具功能完全不受影响。
- **验证**：`quota-harvest.test.mjs` 重写为免 Cookie 鉴权端到端回归（V4 签名含 STS、OAuth 回环防 state 伪造、`0600` 原子落盘、过期静默续期、AK/SK 优先级），`browser-discipline.test.mjs` 钉死源码零 Cookie/零桥依赖与「浏览器只从手动入口开」纪律，21 个测试文件全部通过。

v1.1.16（2026-12-17，全量代码审查修复：SK 凭据校验、OAuth 生命周期加固、思考关断与调色板 UI 统一）：
- **凭据与 OAuth/额度鉴权加固**：
  - `lib/credential-route.js` / `lib/client.js`：修复 `ENV=VALUE` 正则误拦以 `=`/`==` 结尾的真实火山 IAM Base64 Secret Access Key 问题。
  - `lib/volc-auth.js` / `lib/quota.js` / `index.js`：修复外部 `signal.abort()` 跳过 `VolcOAuthAuth.dispose()` 导致回调端口泄漏的问题；合并并发 `start()`、引入单调 `#authEpoch` 与回调 `AbortController` 杜绝取消/退出后会话复活、校验 `saveOAuthSession()` 返回值；AK/SK 改为成对解析防止跨账号混配、`.env` 按 `(mtimeMs, size)` 缓存并支持行内 `#` 注释与同名后值覆盖；Windows `openSystemBrowser` 改用 PowerShell 避开 `cmd.exe` 变量展开；新增 `invalidateCredentials()`、凭据变更清缓存/重置退避并去重重复拉取，补充 `redirect: "error"` 与 `closeIdleConnections()`。
- **协议、思考控制、目录与多模态优化**：
  - `lib/content.js` / `lib/chat.js` / `lib/adapter.js` / `lib/harness.js`：所有推理模型在 `reasoningEffort: "off"` 时均发送 `thinking: { type: "disabled" }`（修复用户关闭思考及 `session-title`/`timeline-report` 白烧思考 Token）；对齐 `toolsById` 防止并发工具调用复用 `index: 0` 时损坏参数；修复纯 `tool-addition`/`tool-removal` 元数据消息误裁当前轮思维链与插空 user 消息的问题；补齐 `</system-reminder>` 转义、assistant `offloaded` 图片投影、`cache_creation_input_tokens` 透传、未知模型 `reasoning: false` 及 `formatHarnessActivity` 日志/URL 瘦身。
  - `lib/ark-api.js` / `lib/multimodal.js` / `lib/catalog.js` / `lib/media-io.js` / `lib/image-policy.js` / `lib/proxy.js` / `lib/route-guard.js` / `lib/timeout.js`：视频单次轮询补 30s 超时且 `readJson` 纳入瞬断重试；官方文档拉取补 8s 单源超时、5 MiB 上限与 6h 内存缓存；补 `Content-Length` 预检、图片并发缩放限流（6）、`NO_PROXY=""` 不遮蔽 `no_proxy`、路由守卫严格比对 `originProtocol !== scheme` 与单调时钟 `performance.now()`。
- **前端 UI 与 `dsh-opencode-palette` 配色统一**：
  - `lib/client.js`：保存按钮改用 `--dsw-alias-button-primary-fill` + `--dsw-alias-label-primary-foreground`（修复亮主色主题白字不可读）；弹层优先 `--dsw-alias-bg-overlay` 跟随调色板；提高 `a.arkq-btn` / `h4.arkq-cfg-title` / `code.arkq-cfg-code` 选择器权重防止被调色板委托规则覆盖；将未定义 `--dsw-font-mono` 换为 `--ds-font-family-code` 并拆分 `font:` 简写；接入面板「退出授权」按钮、展示 OAuth 失败原因、修复 2.5s 轮询误取消在途请求、502 错误 JSON 解析与英文窗口名展示。
- **验证**：新增 `test/audit-2026-12-17.test.mjs`（11 组端到端与回归用例），22 个测试文件全部通过。

### v1.1.18（2026-12-20，模型目录同步与流式兼容性）

- 探测过程中切换套餐时补跑目录同步，避免升级后缺少视频模型或降级后仍展示视频模型。
- 流式回复兼容 CR、LF、CRLF 混合换行和跨分片分隔符。
- 打开额度面板可查看模型目录状态、进度和本轮探测请求数。请求数不等同于扣费次数。过期数据保留上次同步时间并标注缓存。
- 点击「导出脱敏诊断」在本机保存 JSON。文件包含插件名、目录状态、进度、探测请求数和同步时间戳（毫秒），不含密钥、账号、会话正文或原始错误。
- GitHub Actions 在推送、拉取请求或手动触发时运行回归。使用 Node.js 24，执行 `npm ci --prefix .github/ci --ignore-scripts` 安装锁定依赖后，在仓库根目录运行 `DSH_TEST_NODE="$(command -v node)" DSH_TEST_RUNTIME="$PWD/.github/ci" node test/run.mjs` 和 `node .github/ci/diagnostics.mjs`。测试需要本机回环端口，无需真实模型凭据。
- 可锁定 `dsh-ark-agent-plan@1.1.18` 或 `github:Fushena/dsh-ark-agent-plan#v1.1.18`。

### v1.1.17（2026-12-17，流式回复完整性与额度状态修复）

- 修复流式回复遇到损坏的 JSON 或 UTF-8 时仍按正常结束交付的问题。按字节限制单个 SSE 事件，兼容分片和常见心跳。
- 清除授权或凭据失效后清空旧额度，防止晚到的请求带回旧套餐。临时断网时保留并标注上次数据。
- 补充流式解析、授权切换和额度面板回归测试。

## License

MIT
