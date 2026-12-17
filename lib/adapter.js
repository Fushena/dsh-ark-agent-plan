import { LlmAdapter, LlmError, attributionHeaders, resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { buildRequestBody, mcpToolDeclarations, expandMcpHeaders } from "./content.js";
import { buildChatRequestBody, chatToDshChunks } from "./chat.js";
import { describeModel } from "./catalog.js";
import { runMultimodal } from "./multimodal.js";
import { responsesToDshChunks } from "./responses-sse.js";
import {
  selectHarnessTools,
  describeHarnessTools,
  resolveDefaultReasoningEffort,
  shouldSuppressToolsForPurpose,
  derivePromptCacheKey,
  isUnsupportedPromptCacheKeyError,
} from "./harness.js";
import { failure, httpFailure, retryAfterMs } from "./errors.js";
import { resolveApiKey } from "./apikey.js";
import { DEFAULT_REQUEST_TIMEOUT_MS, requestDeadline, classifyFetchError } from "./timeout.js";
import { latestSpeechAttachment } from "./asr.js";
import { computeImageRequestTarget, buildImageRequestPricing } from "./image-policy.js";

const EFFORT_NAMES = Object.freeze({
  off: "关闭", none: "关闭", minimal: "最小", low: "低", medium: "中", high: "高", xhigh: "超高", max: "最大",
});

function reasoningInfo(model, defaultReasoning) {
  if (!model.reasoning) return undefined;
  const ids = Array.isArray(model.reasoningEfforts) && model.reasoningEfforts.length > 0
    ? model.reasoningEfforts
    : ["low", "high", "max"];
  const candidate = resolveDefaultReasoningEffort(model, defaultReasoning) ?? model.defaultReasoningEffort;
  const defaultEffort = candidate && ids.includes(candidate) ? candidate : undefined;
  return {
    efforts: ids.map((id) => ({ id, name: EFFORT_NAMES[id] ?? String(id) })),
    ...(defaultEffort ? { defaultEffort } : {}),
  };
}

function formatContextTag(contextWindow) {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return "";
  if (contextWindow >= 1_000_000) {
    const m = contextWindow / 1_048_576;
    return `${Math.abs(m - Math.round(m)) < 0.05 ? Math.round(m) : Math.round(m * 10) / 10}M`;
  }
  return `${Math.round(contextWindow / 1024)}K`;
}

function modelBadge(model) {
  if (model.tier === "economy") return { text: { en: "Economy", zh: "省额" }, tone: "success" };
  switch (model.transport) {
    case "images": return { text: { en: "Image", zh: "生图" }, tone: "info" };
    case "video": return { text: { en: "Video", zh: "视频" }, tone: "info" };
    case "audio": return { text: { en: "TTS", zh: "语音" }, tone: "info" };
    case "asr": return { text: { en: "ASR", zh: "转写" }, tone: "info" };
    case "embedding": return { text: { en: "Embed", zh: "向量" }, tone: "neutral" };
    default: break;
  }
  const hasVision = Array.isArray(model.input) && model.input.includes("image");
  const harnessCount = Array.isArray(model.harnessTools) ? model.harnessTools.length : 0;
  if (hasVision && harnessCount >= 3) return { text: { en: "Vision · Tools", zh: "视觉 · 工具" }, tone: "info" };
  if (hasVision) return { text: { en: "Vision", zh: "视觉" }, tone: "info" };
  if (harnessCount > 0) return { text: { en: "Tools", zh: "内置工具" }, tone: "neutral" };
  return undefined;
}

function displayModel(provider, model, { includeBadge = false } = {}) {
  const transportLabels = {
    responses: "Responses",
    chat: "Chat",
    images: "Images",
    video: "Video",
    audio: "Audio",
    asr: "ASR（WAV 附件）",
    embedding: "Embedding",
  };
  const label = transportLabels[model.transport] ?? model.transport;
  // 多模态模型在描述中标注套餐等级要求
  const tierHint = model.transport === "video" ? "（需 Large+）"
    : ["images", "audio", "asr", "embedding"].includes(model.transport) ? "（需 Small+）" : "";
  const isChatOrResponses = model.transport === "responses" || model.transport === "chat";
  const parts = [];
  if (isChatOrResponses) {
    const ctxTag = formatContextTag(model.contextWindow);
    if (ctxTag) parts.push(ctxTag);
    if (Array.isArray(model.input) && model.input.includes("image")) parts.push("视觉");
  }
  parts.push(`${label}${tierHint}`);
  if (typeof model.servedModel === "string" && model.servedModel && model.servedModel !== model.id) {
    parts.push(model.servedModel);
  }
  parts.push(describeHarnessTools(model.harnessTools));
  const badge = includeBadge ? modelBadge(model) : undefined;
  return {
    provider,
    id: model.id,
    name: model.name || model.id,
    description: parts.join(" · "),
    inputModalities: [...(model.input ?? ["text"])],
    ...(model.output ? { outputModalities: [...model.output] } : {}),
    ...(badge ? { badge } : {}),
  };
}

/**
 * Volcengine Ark Agent Plan 适配器：
 * - 默认走 Responses API（服务端内置工具、图片输入、推理档位）
 * - Kimi K2.7 Code 等走 OpenAI Chat Completions
 * - 目录由 DynamicCatalog 提供（内置快照 + 零 token 探测动态合并）
 */
/** 默认重试策略：与 Qwen 同口径（默认 2 次重试、1000→10000ms 退避，重试集含 STREAM_CLOSED）。 */
export const DEFAULT_RETRY_POLICY = Object.freeze({
  mode: "normal",
  maxRetries: 2,
  retryableCodes: ["EMPTY_RESPONSE", "RATE_LIMIT", "SERVER", "TIMEOUT", "TRANSPORT", "STREAM_CLOSED"],
  backoff: { initialDelayMs: 1_000, maxDelayMs: 10_000, jitterRatio: 0.1 },
});

export class ArkAgentPlanAdapter extends LlmAdapter {
  #ctx;
  #catalog;
  #fetch;
  #quota;
  #retryPolicy;
  #unsupportedCacheKeyRoutes = new Set();
  providerId;
  displayName;
  apiKeyCandidates;
  endpoint;
  chatEndpoint;
  harnessMode;
  pluginName;
  defaultReasoning;
  requestTimeoutMs;
  promptCacheKey;
  media;

  constructor({ ctx, catalog, providerId, displayName, apiKeyCandidates, endpoint, chatEndpoint, harnessMode, pluginName, defaultReasoning, requestTimeoutMs, retryPolicy, quota, fetchImpl = globalThis.fetch, mcpServers, media, speechAttachment, promptCacheKey = true }) {
    super();
    this.#ctx = ctx;
    this.#catalog = catalog;
    this.#fetch = fetchImpl;
    this.providerId = providerId;
    this.displayName = displayName;
    this.apiKeyCandidates = apiKeyCandidates;
    this.endpoint = endpoint;
    this.chatEndpoint = chatEndpoint ?? endpoint.replace(/\/responses\/?$/, "/chat/completions");
    this.harnessMode = harnessMode;
    this.pluginName = pluginName;
    this.requestTimeoutMs = Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
      ? requestTimeoutMs : DEFAULT_REQUEST_TIMEOUT_MS;
    this.promptCacheKey = promptCacheKey !== false;
    this.#retryPolicy = resolveRetryPolicy(
      retryPolicy ?? DEFAULT_RETRY_POLICY,
      `${pluginName}: provider "${providerId}" retryPolicy`,
    );
    this.defaultReasoning = defaultReasoning;
    this.#quota = quota;
    // 多模态默认参数与语音端点（Agent Plan 网关路线；独立工具另有自己的配置）。
    this.media = media ?? {};
    this.speechAttachment = speechAttachment;
    // 预归一化 MCP tool 声明（https/私网闸 + 字段白名单），避免每次 stream() 重新解析。
    // headers 里的 ${credential:REF} 模板保留到 stream() 再展开——凭据每次调用
    // 重新解析（改 Key 不用重启），展开结果不缓存。
    this.mcpTools = mcpToolDeclarations(mcpServers, ctx.logger);
  }

  providerInfo(provider) {
    return { id: provider, name: this.displayName };
  }

  providerRetryPolicy(_provider) {
    return this.#retryPolicy;
  }

  async listModels() {
    return this.#catalog.snapshot().models.map((model) => displayModel(this.providerId, model, { includeBadge: true }));
  }

  #lookupModel(modelId) {
    const found = this.#catalog.find(modelId);
    const inferred = found ? null : describeModel(modelId);
    // 仅当目录未命中且并非已知多模态/特殊传输模型时退化为通用文本兜底；
    // 若是已知 ASR/TTS/生图/生视频模型（启动刷新尚未完成），按家族规则保留正确 transport 与模态。
    return found ?? (inferred && inferred.transport !== "responses" ? inferred : null);
  }

  #resolveInfoForModel(provider, modelId, model) {
    if (!model) {
      return {
        provider, id: modelId, name: modelId,
        description: "未出现在当前目录中；可尝试调用，但不注入内置工具",
        inputModalities: ["text"],
        systemPromptUpdate: "in-history",
      };
    }
    const isMultimodal = ["images", "video", "audio", "asr", "embedding", "3d"].includes(model.transport);
    const reasoning = reasoningInfo(model, this.defaultReasoning);
    return {
      ...displayModel(provider, model, { includeBadge: false }),
      ...(Number.isSafeInteger(model.contextWindow) && model.contextWindow > 0 ? { context: { contextWindow: model.contextWindow } } : {}),
      ...(Number.isSafeInteger(model.maxTokens) && model.maxTokens > 0 ? { defaultMaxTokens: model.maxTokens } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(!isMultimodal ? { systemPromptUpdate: "in-history" } : {}),
    };
  }

  async resolveModel(provider, modelId) {
    return this.#resolveInfoForModel(provider, modelId, this.#lookupModel(modelId));
  }

  /** DSH 0.3+: 告知宿主单张请求图片的目标缩放尺寸与字节预算。 */
  imageRequestTarget(_provider, _model, image) {
    return computeImageRequestTarget(image);
  }

  /** DSH 0.3+: 告知 dsh-token-meter 与 dsh-compaction 精准的视觉 Token 估算与卸载文本。 */
  imageRequestPricing(_provider, modelId) {
    const model = this.#lookupModel(modelId) ?? { id: modelId, input: ["text"] };
    const attachments = this.#ctx.get?.("attachments");
    const mapHostPath = (hostPath) => this.#ctx.get?.("fs")?.processPathFromHostPath?.(hostPath) ?? hostPath;
    return buildImageRequestPricing({ model, attachments, mapHostPath });
  }

  /** DSH 0.3+: 单步调用前原子绑定目录模型与端点快照，防止后台目录刷新撕裂单步状态。 */
  async prepareCall(provider, modelId, _signal) {
    const snapshot = {
      model: this.#lookupModel(modelId),
      endpoint: this.endpoint,
      chatEndpoint: this.chatEndpoint,
    };
    const model = this.#resolveInfoForModel(provider, modelId, snapshot.model);
    return {
      model,
      stream: (options) => (this.stream === ArkAgentPlanAdapter.prototype.stream
        ? this.#streamWithSnapshot(options, snapshot)
        : this.stream(options)),
    };
  }

  /**
   * 判断 harness 权益是否已经用完（任一额度窗口 remaining <= 0）。
   *
   * 只读缓存（peek），绝不触发网络或浏览器标签：额度同步由面板的定时刷新负责。
   * 拿不到额度、或缓存从未成功过时返回空数组 —— 宁可继续声明内置工具，
   * 也不要把「查不到额度」误判成「额度用完」，否则会在正常可用时白掉能力。
   *
   * @returns 已耗尽的额度窗口标签；空数组表示权益仍可用。
   */
  #exhaustedHarnessTools() {
    if (!this.#quota) return [];
    let peeked;
    try { peeked = this.#quota.peek(); } catch { return []; }
    if (!peeked?.ok || !Array.isArray(peeked.windows) || peeked.windows.length === 0) return [];
    const exhausted = peeked.windows.filter((w) => Number.isFinite(w.quota) && w.quota > 0 && Number.isFinite(w.remaining) && w.remaining <= 0);
    return exhausted.map((w) => w.label ?? w.short ?? w.key ?? "额度");
  }

  /**
   * 多模态路线的默认请求参数（图片尺寸档位、视频比例/分辨率/时长、语音音色）。
   *
   * 与独立工具（imageGeneration/videoGeneration/tts，走标准 v3 + 独立 Key）分开：
   * 这里走 Agent Plan 网关和套餐 Key，默认值按 Agent Plan 官方档位取。
   */
  #mediaDefaults(transport) {
    const media = this.media ?? {};
    if (transport === "images") return { size: media.imageSize };
    if (transport === "video") {
      return { ratio: media.videoRatio, resolution: media.videoResolution, duration: media.videoDuration };
    }
    if (transport === "audio") return { speaker: media.ttsSpeaker };
    return {};
  }

  /** 多模态请求也带 DSH 归因头（含媒体下载），与对话路线一致。 */
  #mediaFetch(url, init) {
    return this.#fetch(url, { ...init, headers: { ...attributionHeaders(), ...(init?.headers ?? {}) } });
  }

  stream(options) {
    return this.#streamWithSnapshot(options, null);
  }

  async *#streamWithSnapshot(options, snapshot) {
    const lookedUp = snapshot ? snapshot.model : this.#lookupModel(options.model);
    const model = lookedUp ?? {
      id: options.model, reasoning: false, input: ["text"],
      maxTokens: options.maxTokens ?? 16384, harnessTools: [], transport: "responses",
    };
    const useChat = model.transport === "chat";
    const isMultimodal = ["images", "video", "audio", "asr", "embedding", "3d"].includes(model.transport);
    const suppressForPurpose = shouldSuppressToolsForPurpose(options);
    // 权益降级：额度（5 小时/周/月任一窗口）用尽后不再声明服务端内置工具，
    // 同名 DSH 本地工具随即自动接管（见 content.js 的让位规则）。
    // 额度不可得（未登录/未同步）时不降级，避免把「暂时查不到」当成「已用完」。
    const exhausted = useChat || isMultimodal || suppressForPurpose ? [] : this.#exhaustedHarnessTools();
    const harnessTools = useChat || isMultimodal || suppressForPurpose || exhausted.length > 0
      ? []
      : selectHarnessTools(model.harnessTools, this.harnessMode);
    if (exhausted.length > 0) {
      this.#ctx.logger?.info?.(
        `ark-agent-plan: harness 权益额度已用尽（${exhausted.join("、")}），本轮改用 DSH 本地工具；额度窗口重置后自动恢复。`,
      );
    }
    const endpoint = snapshot?.endpoint ?? this.endpoint;
    const chatEndpoint = snapshot?.chatEndpoint ?? this.chatEndpoint;
    const url = isMultimodal
      ? endpoint.replace(/\/responses\/?$/, "")
      : useChat ? chatEndpoint : endpoint;
    const routeName = `${this.displayName}（${model.transport}）`;
    const key = await resolveApiKey(this.#ctx, this.apiKeyCandidates, this.pluginName);
    const attachments = this.#ctx.get?.("attachments");
    const mapHostPath = (hostPath) => this.#ctx.get?.("fs")?.processPathFromHostPath?.(hostPath) ?? hostPath;
    // headers 凭据模板在每次请求前展开（解析不到的引用抛 MISSING_CREDENTIAL，
    // 不把字面量 ${credential:…} 发给 Ark 导致 MCP 鉴权静默失败）。
    const mcpTools = isMultimodal || useChat || suppressForPurpose
      ? []
      : this.mcpTools.length > 0
        ? await expandMcpHeaders(this.mcpTools, this.#ctx, this.pluginName)
        : this.mcpTools;
    const cacheRouteKey = `${url}|${model.id}`;
    const promptCacheKey = !isMultimodal && this.promptCacheKey && !this.#unsupportedCacheKeyRoutes.has(cacheRouteKey)
      ? derivePromptCacheKey(options.sessionId, "dsh-ark")
      : undefined;
    const body = isMultimodal
      ? null // 多模态请求体由 runMultimodal 按官方形态构建（视频要发多次请求）
      : useChat
        ? await buildChatRequestBody(options, model, this.defaultReasoning, attachments, mapHostPath, { promptCacheKey })
        : await buildRequestBody(options, model, attachments, harnessTools, this.defaultReasoning, mcpTools, mapHostPath, { promptCacheKey });

    // 显式超时 + 可重试错误码：undici 默认 headersTimeout/bodyTimeout 都是 300 秒，
    // 不自己设超时就会「突然卡 5 分钟后报 fetch failed」；而原先的 NETWORK 码不在
    // DSH 的 DEFAULT_RETRYABLE_CODES 里，网络抖动一次就终结本轮。两者一起修。
    //
    // 注意超时的生命周期必须覆盖**整个请求**，包括 SSE body 读取阶段：
    // fetch() 只是拿到响应头就 resolve，真正的数据还在后面一点点流。旧代码
    // 在拿到响应头就 finally→dispose() 清掉定时器，于是 body 卡住时又退回
    // undici 的 300 秒兜底（正是 timeout.js 注释声称已修的场景）。所以这里
    // 把 dispose 放进包住整个流的 try/finally，流结束/抛错/提前退出都会清定时器。
    const deadline = requestDeadline(options.signal, this.requestTimeoutMs);
    try {
      let source;
      if (isMultimodal) {
        // 多模态四条路线的响应形态互不相同（视频=异步任务+轮询、图片=按模型决定
        // 流式或单 JSON、语音=openspeech 的逐行 JSON、向量=单 JSON），所以由
        // runMultimodal 自己发请求并解析；adapter 只保留超时/取消分类与记账。
        source = runMultimodal({
          model,
          options,
          baseUrl: url,
          apiKey: key,
          fetchImpl: (target, init) => this.#mediaFetch(target, init),
          signal: deadline.signal,
          externalSignal: options.signal,
          attachments,
          speechAttachment: model.transport === "asr"
            ? this.speechAttachment?.() ?? latestSpeechAttachment(options.messages)
            : undefined,
          openWebSocket: this.#fetch.openWebSocket,
          logger: this.#ctx.logger,
          routeName,
          touch: () => deadline.touch(),
          defaults: this.#mediaDefaults(model.transport),
          video: {
            pollIntervalMs: this.media?.videoPollIntervalMs,
            maxWaitMs: this.media?.videoMaxWaitMs,
          },
          tts: {
            endpoint: this.media?.ttsEndpoint,
            resourceId: this.media?.ttsResourceId,
          },
        });
      } else {
        const post = async (payload) => {
          try {
            return await this.#fetch(url, {
              method: "POST",
              headers: {
                ...attributionHeaders(),
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
                Accept: "text/event-stream",
              },
              body: JSON.stringify(payload),
              signal: deadline.signal,
            });
          } catch (error) {
            const failure = classifyFetchError(error, {
              externalAborted: Boolean(options.signal?.aborted),
              timedOut: deadline.timedOut(),
              timeoutMs: this.requestTimeoutMs,
            });
            throw new LlmError(`${routeName} ${failure.message}`, failure.code, { cause: failure.cause });
          }
        };

        let response = await post(body);
        deadline.touch();
        if (!response.ok) {
          let text = await response.text().catch(() => "");
          // 部分兼容端点或老模型若拒收 prompt_cache_key，自动记录该路由并无感重试一次。
          if (body.prompt_cache_key && isUnsupportedPromptCacheKeyError(response.status, text)) {
            if (this.#unsupportedCacheKeyRoutes.size < 256) this.#unsupportedCacheKeyRoutes.add(cacheRouteKey);
            this.#ctx.logger?.debug?.(`ark-agent-plan: ${model.id} 拒收 prompt_cache_key，已自动回退无键请求`);
            const { prompt_cache_key: _drop, ...fallbackBody } = body;
            deadline.touch();
            response = await post(fallbackBody);
            deadline.touch();
            if (!response.ok) text = await response.text().catch(() => "");
          }
          if (!response.ok) {
            const code = httpFailure(response.status, text);
            const retryMs = retryAfterMs(response.headers);
            throw new LlmError(
              `${routeName} API 返回 HTTP ${response.status}${text ? `：${text.slice(0, 600)}` : ""}`,
              code,
              { status: response.status, ...(retryMs ? { providerRetryAfterMs: retryMs } : {}) },
            );
          }
        }
        if (!response.body) throw new LlmError(`${routeName} API 没有返回响应流`, "PROVIDER_ERROR", { status: response.status });

        // 解析器用**融合信号**（外部取消 + 空闲超时）：只传 options.signal 的话，
        // 空闲超时触发时只有 undici 的 body 被取消，解析器自己的 signal 检查看不到；
        // 传融合信号后，超时与用户取消在流读取层都能立刻中断。外部取消的判定仍用
        // options.signal（用来区分 ABORTED 与 TIMEOUT，见下面的 classify）。
        const streamSignal = deadline.signal;
        // 声明了服务端内置工具时，工具调用块要等末尾的内置工具活动文本之后才发，
        // 否则 assistant 会留下 "tool-call 后面还有文本" 的块序，DeepSeek 官方
        // Messages 协议会拒绝这种历史（"tool_use ids were found without
        // tool_result blocks immediately after"）。
        const onData = () => deadline.touch();
        source = useChat
          ? chatToDshChunks(response.body, streamSignal, onData)
          : responsesToDshChunks(response.body, streamSignal, undefined, {
            deferToolCalls: harnessTools.length > 0 || mcpTools.length > 0,
            onData,
          });
      }
      // 透传流的同时收集 usage，结束后记入本地 AFP 账本（面板数字实时滚动的来源）。
      try {
        for await (const chunk of source) {
          // 每收到一个 chunk 就重置空闲超时：超时语义是「多久没动静算卡死」，
          // 不是「一次请求最多花多久」。不 touch 的话，正常的长回答（>60s 流式
          // 输出）会被当成超时掐断（2026-11-10 实测复现）。
          deadline.touch();
          // 解析器的续命信号（内置工具进行中等事件）：已 touch，不转发给上层。
          if (chunk?.type === "heartbeat") continue;
          if (chunk?.type === "usage" && chunk.usage && this.#quota) {
            try {
              this.#quota.recordUsage({
                model: model.id,
                inputTokens: chunk.usage.inputTokens,
                outputTokens: chunk.usage.outputTokens,
                cacheReadTokens: chunk.usage.cacheReadTokens ?? 0,
                cacheWriteTokens: chunk.usage.cacheWriteTokens ?? 0,
                reasoningTokens: chunk.usage.reasoningTokens ?? 0,
              });
            } catch { /* 记账失败不影响回答 */ }
          }
          yield chunk;
        }
      } catch (error) {
        // 解析器自己抛的协议错误（STREAM_CLOSED 等）已经分好类，原样透出。
        // 但 ABORTED 需要再分一次：解析器看到的是**融合信号**，空闲超时到点
        // 时它会同样抛 ABORTED。只有「外部取消」才是真的 ABORTED，
        // 因超时中断的要改报 TIMEOUT（否则超时会被当成用户取消，且不会重试）。
        if (error instanceof LlmError) {
          if (error.code === "ABORTED" && deadline.timedOut() && !options.signal?.aborted) {
            throw new LlmError(`${routeName} 请求超时：等待响应超过 ${this.requestTimeoutMs}ms 没有新数据`, "TIMEOUT", { cause: error });
          }
          throw error;
        }
        // 流读取阶段的超时/取消/连接中断也要归类：超时到点会 abort 请求信号，
        // undici 随之取消 body，read() 抛的是 AbortError —— 不归类就会变成
        // 未分类异常（用户看到不明所以的 "Aborted"）。这里沿用同一套 classify，
        // 保证 TIMEOUT / ABORTED / TRANSPORT 判定在流阶段同样有效。
        const failure = classifyFetchError(error, {
          externalAborted: Boolean(options.signal?.aborted),
          timedOut: deadline.timedOut(),
          timeoutMs: this.requestTimeoutMs,
        });
        throw new LlmError(`${routeName} ${failure.message}`, failure.code, { cause: failure.cause });
      }
    } finally {
      deadline.dispose();
    }
  }
}
