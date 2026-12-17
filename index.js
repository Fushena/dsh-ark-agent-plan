import z from "@deepseek-ai/schemastery";
import { RetryPolicySchema } from "@deepseek-ai/dsh-llm";
import { DynamicCatalog, defaultCatalogCachePath } from "./lib/catalog.js";
import { ArkAgentPlanAdapter, DEFAULT_RETRY_POLICY } from "./lib/adapter.js";
import { normalizeHarnessMode } from "./lib/harness.js";
import { ArkQuota } from "./lib/quota.js";
import { AFP_PRICING } from "./lib/pricing.js";
import { createProxyFetch, redactProxyUrl } from "./lib/proxy.js";
import { trustedRouteRequest } from "./lib/route-guard.js";
import { handleCredentialRoute } from "./lib/credential-route.js";
import { createArkTools } from "./lib/ark-tools.js";
import { createSpeechInput } from "./lib/asr.js";

const DEFAULT_ENDPOINT = "https://ark.cn-beijing.volces.com/api/plan/v3";
const DEFAULT_KEY_CANDIDATES = ["ARK_AGENT_PLAN_CN_API_KEY", "ARK_AGENT_PLAN_API_KEY", "VOLCENGINE_ARK_PLAN_API_KEY", "ARK_CODE_API_KEY"];

export const name = "dsh-ark-agent-plan";
export const inject = ["llm", "credentials", "timer"];

// DSH settings discover credential inputs through the Config schema's role.
export const Config = z.object({
  providerId: z.string().default("ark-agent-plan"),
  displayName: z.string().default("Volcengine Ark Agent Plan"),
  apiKeyEnv: z.string().role("credential-ref").default("ARK_AGENT_PLAN_CN_API_KEY"),
  extraKeyEnvs: z.array(z.string()).default([]),
  endpoint: z.string().default(DEFAULT_ENDPOINT),
  harness: z.any().default("auto"),
  defaultReasoning: z.string().default("high"),
  models: z.array(z.any()).default([]),
  excludeModels: z.array(z.string()).default([]),
  extraModels: z.array(z.string()).default([]),
  modelListUrls: z.array(z.string()).default([]),
  catalogRefreshMinutes: z.number().min(1).default(30),
  quotaRefreshMinutes: z.number().min(1).default(5),
  // 可选：火山引擎 AccessKey（用于无浏览器直连官方 GetAFPUsage OpenAPI 查额度；不配则走面板一键 OAuth 授权）。
  accessKeyIdEnv: z.string().role("credential-ref").default("VOLCENGINE_ACCESS_KEY_ID"),
  accessKeySecretEnv: z.string().role("credential-ref").default("VOLCENGINE_SECRET_ACCESS_KEY"),
  // 出站代理：留空读 HTTPS_PROXY/HTTP_PROXY/ALL_PROXY 环境变量；"none"/"off"/"direct" 强制直连。
  // Node 默认不继承系统代理，而控制台域名在无代理时 TLS 会被重置（额度面板报 fetch failed）。
  proxy: z.string().default(""),

  // 空闲超时（毫秒，不是总时长）：多久没有新字节算卡死。跨境静默窗口较长，默认 120000ms。
  requestTimeoutMs: z.number().min(1_000).default(120_000).description("空闲超时（毫秒，不是总时长）：多久没有新字节算卡死。"),
  // 请求重试策略（交给宿主 llm-retry 执行）：默认 2 次重试并在可重试码中补充 STREAM_CLOSED。
  retryPolicy: RetryPolicySchema.default({ ...DEFAULT_RETRY_POLICY }).description("请求重试策略（交给宿主 llm-retry 执行），默认 2 次重试并允许对 STREAM_CLOSED 重试。"),
  // 前缀缓存路由键：按 sessionId 派生稳定 prompt_cache_key 提升前缀缓存命中率，拒收路由自动静默回退。
  promptCacheKey: z.boolean().default(true).description("向方舟 API 发送由 sessionId 派生的匿名 prompt_cache_key 提升前缀缓存命中率；遇到不支持该字段的路由会自动静默回退。"),

  // ── Ark Responses API 的 MCP tools 声明 ────────────────────────────
  // 声明后 Ark 服务端会代替模型调用外部 MCP server，与内置工具（web_search 等）
  // 一起进 tools 数组。server_url 必填且必须 https + 非私网/本机地址（归一化时
  // 强制，不安全项被丢弃并记 warn）；headers 值支持 ${credential:REF} 模板，
  // 每次请求前经凭据服务展开（解析不到报错，不发字面量）。
  // 参考 https://www.volcengine.com/docs/82379/1851307
  mcpServers: z.array(z.object({
    server_url: z.string().required(),
    server_label: z.string().default(""),
    headers: z.dict(z.string(), z.string()).default({}),
    allowed_tools: z.array(z.string()).default([]),
    require_approval: z.union([z.boolean(), z.string()]).default(false),
  })).default([]),

  // ── Ark 多模态能力工具（生图/生视频/TTS） ──────────────────────────
  // 生图/生视频走 Ark 标准 v3 API（不是 Agent Plan 网关），用独立凭据。
  // 语音走 openspeech 的豆包语音接口（资源 seed-tts-2.0，不需要 endpoint id）。
  // 默认关闭；开启后会在 DSH 工具列表中注册对应工具。
  imageGeneration: z.object({
    enabled: z.boolean().default(false),
    // 生图模型的 endpoint id（如 ep-2025xxxx-xxxx）或模型名。必须填。
    model: z.string().default(""),
    // 走标准 Ark v3 API 的凭据（不是 Agent Plan 的 key）。
    apiKeyEnv: z.string().role("credential-ref").default("ARK_API_KEY"),
    // 默认尺寸：档位 "1K"/"1.5K"/"2K"，或精确 WxH（随模型有下限，如 5.0-lite 总像素≥3686400）
    defaultSize: z.string().default("2K"),
  }).default({}),
  videoGeneration: z.object({
    enabled: z.boolean().default(false),
    // 生视频模型的 endpoint id
    model: z.string().default(""),
    apiKeyEnv: z.string().role("credential-ref").default("ARK_API_KEY"),
    // 画幅比例：21:9 / 16:9 / 4:3 / 1:1 / 3:4 / 9:16 / adaptive（官方默认 adaptive）
    defaultRatio: z.string().default("adaptive"),
    // 分辨率 "480p" / "720p" / "1080p"（1080p 仅 2.5/2.0 系）
    defaultResolution: z.string().default("720p"),
    // 默认时长（秒）：2.5 系 4~30、2.0 系 4~15，-1 表示模型自选
    defaultDuration: z.number().default(5),
    // 轮询间隔（秒）
    pollIntervalSeconds: z.number().min(2).default(5),
    // 最长等待（秒）
    maxWaitSeconds: z.number().min(30).default(300),
  }).default({}),
  tts: z.object({
    enabled: z.boolean().default(false),
    // 默认端点是 Agent Plan 专属语音路径，故默认凭据与 Agent Plan 主凭据对齐；
    // 非套餐版覆盖 endpoint 时可同步改填对应按量/语音凭据名。
    apiKeyEnv: z.string().role("credential-ref").default("ARK_AGENT_PLAN_CN_API_KEY"),
    // 默认音色（豆包语音 2.0 公版音色；1.0 的 mars 音色在 2.0 资源下不可用）
    defaultVoice: z.string().default("zh_female_vv_uranus_bigtts"),
    // 覆盖端点：留空用 Agent Plan 专属地址；非套餐版填 .../api/v3/tts/unidirectional
    endpoint: z.string().default(""),
    // 语音资源 ID：默认 seed-tts-2.0；复刻音色用 seed-icl-2.0
    resourceId: z.string().default(""),
  }).default({}),

  // ── 多模态**对话**路线（模型选择器里选生图/生视频/语音/向量模型） ──────
  // 走 Agent Plan 网关与套餐 Key，与上面三个独立工具分开配置。
  mediaDefaults: z.object({
    imageSize: z.string().default("2K"),
    videoRatio: z.string().default("adaptive"),
    videoResolution: z.string().default("720p"),
    videoDuration: z.number().default(5),
    videoPollSeconds: z.number().min(2).default(5),
    videoMaxWaitSeconds: z.number().min(30).default(300),
    ttsSpeaker: z.string().default("zh_female_vv_uranus_bigtts"),
    ttsEndpoint: z.string().default(""),
    ttsResourceId: z.string().default(""),
  }).default({}),
});

const ROUTE_PREFIX = "/ark-agent-plan";

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Web 路由守卫：拒绝浏览器跨站 / DNS rebinding 的请求。
 *
 * 为什么必须有：插件路由走 `webServer.register`，**绕过 DSH 自己的
 * `isTrustedApiRequest` 鉴权**（实测 `GET /` 401、`GET /ark-agent-plan/quota` 200）。
 * 旧实现 `Origin === Host` 是自比（两个值都归攻击者），已实测被
 * `Host: evil.example` + `Origin: http://evil.example` 绕过并返回 200。
 *
 * 规则实现在 lib/route-guard.js（纯函数，可单测）：
 *   Host 必须 loopback 或 bind 地址 → sec-fetch-site 不许 cross-site →
 *   Origin（若有）必须 loopback/bind（`null` 拒绝）→ 无 Origin 的本机进程放行。
 * @param req - node:http 请求。
 * @param bindHost - webServer 的 bind 地址（`server.host`），可空。
 */
function trustedRequest(req, bindHost, protocol) {
  const verdict = trustedRouteRequest(req, bindHost, protocol);
  if (!verdict.ok) {
    // 只记原因到日志，不回给客户端（避免泄露判定细节）。
    return false;
  }
  return true;
}

export function apply(ctx, config = {}) {
  const providerId = String(config.providerId || "ark-agent-plan");
  const displayName = String(config.displayName || "Volcengine Ark Agent Plan");
  const endpoint = String(config.endpoint || DEFAULT_ENDPOINT).trim().replace(/\/+$/, "") || DEFAULT_ENDPOINT;
  const responsesUrl = `${endpoint}/responses`;
  const chatUrl = `${endpoint}/chat/completions`;
  const harnessMode = normalizeHarnessMode(config.harness);
  const defaultReasoning = String(config.defaultReasoning || "high");

  const apiKeyCandidates = [
    String(config.apiKeyEnv || DEFAULT_KEY_CANDIDATES[0]),
    ...DEFAULT_KEY_CANDIDATES,
    ...(Array.isArray(config.extraKeyEnvs) ? config.extraKeyEnvs.map(String) : []),
  ].map((value) => value.trim()).filter(Boolean).filter((value, index, all) => all.indexOf(value) === index);

  const overrides = Array.isArray(config.models) ? config.models : [];
  const excludes = Array.isArray(config.excludeModels)
    ? config.excludeModels.map((s) => String(s).trim()).filter(Boolean)
    : [];
  const refreshMinutes = Number.isFinite(config.catalogRefreshMinutes) && config.catalogRefreshMinutes >= 1
    ? config.catalogRefreshMinutes : 30;

  const extraCandidates = Array.isArray(config.extraModels)
    ? config.extraModels.map((s) => String(s).trim()).filter(Boolean)
    : [];
  const docSources = Array.isArray(config.modelListUrls) && config.modelListUrls.length > 0
    ? config.modelListUrls.map(String)
    : undefined;
  const quotaRefreshMinutes = Number.isFinite(config.quotaRefreshMinutes) && config.quotaRefreshMinutes >= 1
    ? config.quotaRefreshMinutes : 5;
  // 出站代理：Node 的 fetch 不读系统代理，而 volcengine 控制台在无可用代理时
  // TLS 会被重置（额度面板 fetch failed）。这里统一构造一个走代理的 fetch，
  // 未配置且无环境变量时原样返回原生 fetch —— 行为与改动前完全一致。
  const proxyFetch = createProxyFetch({ proxy: config.proxy, logger: ctx.logger });
  const proxyLabel = redactProxyUrl(proxyFetch.proxyUrl);
  if (proxyLabel) ctx.logger?.info?.(`${name}: 出站请求经代理 ${proxyLabel}`);

  let stopped = false;
  const lifetime = new AbortController();
  const refreshSignal = () => AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)]);

  const accessKeyIdEnv = String(config.accessKeyIdEnv || "VOLCENGINE_ACCESS_KEY_ID").trim() || "VOLCENGINE_ACCESS_KEY_ID";
  const accessKeySecretEnv = String(config.accessKeySecretEnv || "VOLCENGINE_SECRET_ACCESS_KEY").trim() || "VOLCENGINE_SECRET_ACCESS_KEY";

  const quota = new ArkQuota({
    ctx,
    logger: ctx.logger,
    ttlMs: quotaRefreshMinutes * 60_000,
    afpPricing: AFP_PRICING,
    fetchImpl: proxyFetch,
    signal: lifetime.signal,
    accessKeyIdEnv,
    accessKeySecretEnv,
    onAuthorized: (res) => syncPlanType(res),
  });

  const catalog = new DynamicCatalog({
    ctx, probeUrl: responsesUrl, apiKeyCandidates, pluginName: name,
    overrides, excludes, logger: ctx.logger, fetchImpl: proxyFetch,
    extraCandidates, ...(docSources ? { docSources } : {}),
    quota,
    cacheFile: defaultCatalogCachePath(),
  });

  const mediaDefaults = config.mediaDefaults ?? {};
  const speech = createSpeechInput(providerId, catalog);
  const adapter = new ArkAgentPlanAdapter({
    ctx, catalog, providerId, displayName, apiKeyCandidates,
    endpoint: responsesUrl, chatEndpoint: chatUrl,
    harnessMode, pluginName: name, defaultReasoning, quota, fetchImpl: proxyFetch,
    requestTimeoutMs: config.requestTimeoutMs,
    retryPolicy: config.retryPolicy,
    promptCacheKey: config.promptCacheKey !== false,
    mcpServers: config.mcpServers,
    speechAttachment: speech.attachment,
    media: {
      imageSize: mediaDefaults.imageSize,
      videoRatio: mediaDefaults.videoRatio,
      videoResolution: mediaDefaults.videoResolution,
      videoDuration: mediaDefaults.videoDuration,
      videoPollIntervalMs: Number.isFinite(mediaDefaults.videoPollSeconds) ? mediaDefaults.videoPollSeconds * 1000 : undefined,
      videoMaxWaitMs: Number.isFinite(mediaDefaults.videoMaxWaitSeconds) ? mediaDefaults.videoMaxWaitSeconds * 1000 : undefined,
      ttsSpeaker: mediaDefaults.ttsSpeaker,
      ttsEndpoint: mediaDefaults.ttsEndpoint,
      ttsResourceId: mediaDefaults.ttsResourceId,
    },
  });

  // 向 DSH 模型管理与设置页注册可配置 provider（DSH 0.2.x / 0.3.x 均兼容）。
  ctx.llm.registerConfigurableProviders([{
    provider: providerId,
    displayName,
    declared: false,
    defaultBaseURL: endpoint,
    nativeAuth: { env: apiKeyCandidates, oauth: false },
    settingsNs: ctx.fiber.entry?.options.id ?? "ark-agent-plan",
    settingsPath: [],
  }]);

  const makeTimer = (fn, ms) => (typeof ctx.interval === "function" ? ctx.interval(fn, ms) : setInterval(fn, ms));
  const clearTimer = (timer) => { try { if (typeof timer === "function") timer(); else clearInterval(timer); } catch { /* best effort */ } };

  const notifyCatalogUpdated = () => {
    if (stopped) return;
    if (typeof ctx.emit === "function") ctx.emit("llm/models-updated", providerId);
    if (typeof ctx.llm.emitAdaptersUpdated === "function") ctx.llm.emitAdaptersUpdated();
  };
  const refreshCatalog = () => catalog.refresh(refreshSignal()).then((updated) => {
    if (updated) notifyCatalogUpdated();
    return updated;
  });
  let lastPlanType = quota.peek()?.planType ?? null;
  const syncPlanType = (result) => {
    if (stopped || !result?.ok) return;
    const nextPlan = result.data?.planType ?? null;
    if (nextPlan && nextPlan !== lastPlanType) {
      lastPlanType = nextPlan;
      refreshCatalog().catch(() => {});
    }
  };
  const refreshQuotaIfAuthorized = async ({ bypassBackoff = false } = {}) => {
    if (stopped) return null;
    const ready = await quota.hasCredentials().catch(() => false);
    if (stopped || !ready) return null;
    return quota.refresh({ force: true, bypassBackoff }).then((result) => {
      syncPlanType(result);
      return result;
    }).catch(() => null);
  };
  // 防止 creds.set/unset 同时经 credentials/reference-updated 与路由 onChanged 双触发并行重复 GetAFPUsage。
  let lastQuotaCredRef = null;
  let lastQuotaCredSource = null;
  let lastQuotaCredAt = 0;
  const onQuotaCredentialChanged = (ref, source) => {
    if (stopped) return;
    const now = Date.now();
    if (source !== lastQuotaCredSource && ref === lastQuotaCredRef && now - lastQuotaCredAt < 250) {
      return;
    }
    lastQuotaCredRef = ref;
    lastQuotaCredSource = source;
    lastQuotaCredAt = now;
    quota.invalidateCredentials();
    refreshQuotaIfAuthorized({ bypassBackoff: true }).catch(() => {});
  };

  ctx.effect(() => {
    const handle = ctx.llm.registerAdapter([providerId], adapter);
    return () => {
      try { if (typeof handle === "function") handle(); else handle?.dispose?.(); } catch { /* best effort */ }
    };
  }, "ark-agent-plan: adapter");

  if (typeof ctx.on === "function") ctx.on("llm/stream", speech.intercept);

  // 注册 Ark 多模态工具（生图/生视频/TTS）。
  // 通过 ctx.inject(["tools"], ...) 声明对 tools 服务的可选子依赖：
  // dsh-tools 晚初始化或被隔离时不会阻塞主插件，且 tools 就绪后自动注册；
  // 仅当 toolsSvc.register 真实执行并返回有效句柄时才记成功日志。
  const registerToolsOn = (targetCtx) => {
    targetCtx.effect(() => {
      const toolsSvc = targetCtx.get?.("tools") ?? targetCtx.tools;
      if (typeof toolsSvc?.include !== "function" && typeof toolsSvc?.register !== "function") return () => {};
      const tools = createArkTools({ ctx: targetCtx, config, fetchImpl: proxyFetch });
      if (tools.length === 0) return () => {};
      const handles = [];
      // 按 provider 隔离：仅在当前会话选中本插件 provider 时暴露 Ark 多模态工具，
      // 避免切到千问或 DSH 自带模型时与 qwen_generate_* 同场竞争或跨云误调。
      // DSH 0.3+ 移除 tools.register 的第二参数 options.when，改用 tools.include(registry)
      // 按 viewing scope（Agent）实时读取 scope.model.current()?.provider 门控；
      // 旧版宿主/无 include 替身回落到 tools.register(tool, { when })。
      if (typeof toolsSvc.include === "function") {
        const byName = new Map(tools.map((t) => [t.name, t]));
        const admits = (scope) => {
          if (scope === undefined) return true;
          const active = scope?.model?.current?.()?.provider ?? scope?.modelSelection?.provider;
          return active === providerId;
        };
        const registry = {
          get: (toolName, scope) => (admits(scope) ? byName.get(toolName) : undefined),
          getAll: (scope) => (admits(scope) ? [...tools] : []),
        };
        try {
          const handle = toolsSvc.include(registry);
          if (handle) {
            handles.push(handle);
            for (const tool of tools) ctx.logger?.info?.(`${name}: 已注册工具 ${tool.name}`);
          } else {
            ctx.logger?.warn?.(`${name}: 通过 tools.include 注册工具未返回有效句柄`);
          }
        } catch (error) {
          ctx.logger?.warn?.(`${name}: 注册工具失败（${error instanceof Error ? error.message : String(error)}）`);
        }
      } else {
        const toolGate = { when: (context) => context?.modelSelection?.provider === providerId };
        for (const tool of tools) {
          try {
            const handle = toolsSvc.register(tool, toolGate);
            if (handle) {
              handles.push(handle);
              ctx.logger?.info?.(`${name}: 已注册工具 ${tool.name}`);
            } else {
              ctx.logger?.warn?.(`${name}: 注册工具 ${tool.name} 未返回有效句柄`);
            }
          } catch (error) {
            ctx.logger?.warn?.(`${name}: 注册工具 ${tool.name} 失败（${error instanceof Error ? error.message : String(error)}）`);
          }
        }
      }
      return () => {
        for (const handle of handles) {
          try { if (typeof handle === "function") handle(); else handle?.dispose?.(); } catch { /* best effort */ }
        }
      };
    }, "ark-agent-plan: tools");
  };
  if (typeof ctx.inject === "function") {
    ctx.inject(["tools"], (innerCtx) => registerToolsOn(innerCtx));
  } else {
    registerToolsOn(ctx);
  }

  ctx.effect(() => {
    if (typeof ctx.on !== "function") return () => {};
    const watchedCatalogRefs = new Set(apiKeyCandidates);
    const watchedQuotaRefs = new Set([accessKeyIdEnv, accessKeySecretEnv]);
    const onCredUpdate = (ref) => {
      if (stopped) return;
      const key = String(ref ?? "");
      if (watchedCatalogRefs.has(key)) refreshCatalog().catch(() => {});
      if (watchedQuotaRefs.has(key)) onQuotaCredentialChanged(key, "event");
    };
    const off = ctx.on("credentials/reference-updated", onCredUpdate);
    return () => { try { if (typeof off === "function") off(); else ctx.off?.("credentials/reference-updated", onCredUpdate); } catch { /* best effort */ } };
  }, "ark-agent-plan: credential watcher");

  ctx.effect(() => {
    refreshCatalog().catch(() => {});
    refreshQuotaIfAuthorized().catch(() => {});
    const timer = makeTimer(() => { if (!stopped) refreshCatalog().catch(() => {}); }, refreshMinutes * 60_000);
    const quotaTimer = makeTimer(() => { if (!stopped) refreshQuotaIfAuthorized().catch(() => {}); }, quotaRefreshMinutes * 60_000);
    return () => {
      stopped = true;
      lifetime.abort();
      quota.dispose();
      Promise.resolve(proxyFetch.close?.()).catch(() => {});
      clearTimer(timer);
      clearTimer(quotaTimer);
    };
  }, "ark-agent-plan: catalog refresh");

  // 额度面板数据路由（仅同源）：GET /ark-agent-plan/quota。
  // 通过 ctx.inject(["webServer"], ...) 可选依赖注入：headless/CLI/ACP 等无 webServer
  // 的 profile 不会阻塞整个 LLM provider 的激活。
  const registerQuotaRouteOn = (targetCtx) => {
    targetCtx.effect(() => {
      const server = targetCtx.get?.("webServer");
      if (server === undefined || typeof server.register !== "function") return () => {};
      // bind 地址用于 Host 栅栏的第二条：请求 Host 等于监听地址时也放行
      // （适用于显式 bind 到非 loopback 单接口的场景）。只读配置值，不随请求变化。
      const bindHost = typeof server.host === "string" ? server.host : undefined;
      const protocol = typeof server.protocol === "string" ? server.protocol : undefined;
      try {
        const handle = server.register({
          kind: "prefix",
          path: ROUTE_PREFIX,
          async handler(req, res) {
            // 所有路由分支之前先过守卫（含 404 分支，避免路径枚举）。
            if (!trustedRequest(req, bindHost, protocol)) return json(res, 403, { error: "forbidden" });
            let sub = "";
            let parsedUrl = null;
            try {
              parsedUrl = new URL(req.url ?? "/", "http://localhost");
              sub = parsedUrl.pathname
                .slice(ROUTE_PREFIX.length).replace(/^\/+/, "");
            } catch { /* keep "" */ }
            if (req.method === "GET" && (sub === "quota" || sub === "")) {
              const peeked = quota.peek();
              // 后端缓存过期才回源；全程走官方 OpenAPI（AK/SK 或 OAuth STS），绝不碰浏览器或 Cookie。
              const result = peeked.stale ? await quota.refresh({ force: true }) : { ok: true, data: peeked };
              syncPlanType(result);
              const auth = await quota.authState();
              const latest = quota.peek();
              return json(res, 200, result.ok
                ? { ok: true, provider: { id: providerId, name: displayName }, data: result.data, auth, proxy: proxyLabel ?? null }
                : { ok: false, provider: { id: providerId, name: displayName }, ...(latest.ok ? { data: latest } : {}), error: result.error, auth, proxy: proxyLabel ?? null });
            }
            // 手动发起火山官方 OAuth 2.0 PKCE 授权（不依赖 Chrome 扩展，不读 Cookie）。
            if (req.method === "POST" && sub === "quota/login") {
              const login = await quota.startOAuthLogin({ openBrowser: true });
              const auth = await quota.authState();
              const peeked = quota.peek();
              return json(res, login.ok ? 200 : 502, {
                ok: login.ok,
                provider: { id: providerId, name: displayName },
                ...(peeked.ok ? { data: peeked } : {}),
                login,
                auth,
                ...(login.ok ? {} : { error: login.message }),
                proxy: proxyLabel ?? null,
              });
            }
            if (req.method === "POST" && sub === "quota/login/cancel") {
              quota.cancelOAuthLogin("用户取消了授权");
              const auth = await quota.authState();
              return json(res, 200, { ok: true, provider: { id: providerId, name: displayName }, auth, proxy: proxyLabel ?? null });
            }
            if (req.method === "POST" && sub === "quota/logout") {
              quota.logoutOAuth();
              const auth = await quota.authState();
              return json(res, 200, { ok: true, provider: { id: providerId, name: displayName }, auth, proxy: proxyLabel ?? null });
            }
            if (req.method === "POST" && sub === "quota/refresh") {
              const result = await quota.refresh({ force: true, bypassBackoff: true });
              syncPlanType(result);
              const auth = await quota.authState();
              return json(res, 200, result.ok
                ? { ok: true, provider: { id: providerId, name: displayName }, data: result.data, auth, proxy: proxyLabel ?? null }
                : { ok: false, provider: { id: providerId, name: displayName }, error: result.error, auth, proxy: proxyLabel ?? null });
            }
            if (sub === "credentials") {
              const primaryRef = apiKeyCandidates[0] || DEFAULT_KEY_CANDIDATES[0];
              const imageRef = String(config.imageGeneration?.apiKeyEnv || "ARK_API_KEY").trim() || "ARK_API_KEY";
              const videoRef = String(config.videoGeneration?.apiKeyEnv || "ARK_API_KEY").trim() || "ARK_API_KEY";
              const ttsRef = String(config.tts?.apiKeyEnv || primaryRef).trim() || primaryRef;
              const credentialEntries = [
                { id: "primary", ref: primaryRef, required: true, kind: "agent-plan" },
                { id: "ark-v3", ref: imageRef, required: false, kind: "ark-v3" },
                ...(videoRef !== imageRef ? [{ id: "ark-v3-video", ref: videoRef, required: false, kind: "ark-v3-video" }] : []),
                ...(ttsRef !== primaryRef ? [{ id: "tts", ref: ttsRef, required: false, kind: "tts" }] : []),
                { id: "volc-ak", ref: accessKeyIdEnv, required: false, kind: "volc-ak" },
                { id: "volc-sk", ref: accessKeySecretEnv, required: false, kind: "volc-sk" },
              ];
              return await handleCredentialRoute({
                req,
                res,
                url: parsedUrl,
                ctx,
                pluginName: name,
                logger: ctx.logger,
                entries: credentialEntries,
                onChanged(ref) {
                  if (stopped) return;
                  if (apiKeyCandidates.includes(ref)) {
                    refreshCatalog().catch(() => {});
                  }
                  if (ref === accessKeyIdEnv || ref === accessKeySecretEnv) {
                    onQuotaCredentialChanged(ref, "route");
                  }
                },
              });
            }
            return json(res, 404, { error: "not found" });
          },
        });
        return typeof handle === "function" ? handle : () => { try { handle?.dispose?.(); } catch { /* best effort */ } };
      } catch (error) {
        ctx.logger?.warn?.(`${name}: 额度路由注册失败（${error instanceof Error ? error.message : String(error)}）`);
        return () => {};
      }
    }, "ark-agent-plan: quota route");
  };
  if (typeof ctx.inject === "function") {
    ctx.inject(["webServer"], (innerCtx) => registerQuotaRouteOn(innerCtx));
  } else {
    registerQuotaRouteOn(ctx);
  }

  const mcpCount = Array.isArray(config.mcpServers) ? config.mcpServers.filter((s) => s?.server_url).length : 0;
  const enabledTools = [
    config.imageGeneration?.enabled ? "生图" : null,
    config.videoGeneration?.enabled ? "生视频" : null,
    config.tts?.enabled ? "TTS" : null,
  ].filter(Boolean);
  ctx.logger?.info?.(
    `${name}: 已注册 provider "${providerId}"（Responses=${responsesUrl}；Chat=${chatUrl}；` +
    `内置工具 ${harnessMode.mode}；目录每 ${refreshMinutes} 分钟刷新；额度每 ${quotaRefreshMinutes} 分钟刷新；默认思考 ${defaultReasoning}；` +
    `MCP servers ${mcpCount} 个${enabledTools.length ? `；多模态工具 ${enabledTools.join("/")}` : ""}）`,
  );
}

apply.inject = inject;
apply.Config = Config;
export default apply;
