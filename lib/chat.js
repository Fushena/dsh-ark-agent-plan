import { LlmError, ToolCallId } from "@deepseek-ai/dsh-llm";
import { sanitizeText, wrapSystemReminder } from "./content.js";
import { iterateSse } from "./responses-sse.js";
import { failure, streamFailureCode } from "./errors.js";
import { resolveReasoningEffort } from "./harness.js";
import {
  formatOffloadedImage,
  formatRequestImageHandle,
  imageAttachmentKey,
  prepareRequestImages,
} from "./image-policy.js";

function contentBlocks(blocks, { versions, attachments, mapHostPath, allowImages, emptyText }) {
  const parts = [];
  let hasImage = false;
  for (const block of blocks ?? []) {
    if (block.type === "text" || block.type === "reasoning") {
      const t = sanitizeText(block.text);
      if (t) parts.push({ type: "text", text: t });
    } else if (block.type === "image") {
      if (block.offloaded === true) {
        parts.push({ type: "text", text: sanitizeText(formatOffloadedImage(block, attachments, mapHostPath)) });
      } else if (allowImages) {
        const version = versions?.get(imageAttachmentKey(block.attachment));
        if (!version) throw new LlmError("图片输入需要 DSH 附件服务", "UNSUPPORTED_CONTENT");
        const handle = formatRequestImageHandle(block.attachment, version, attachments, mapHostPath);
        if (handle) parts.push({ type: "text", text: sanitizeText(handle) });
        parts.push({
          type: "image_url",
          image_url: { url: `data:${version.mediaType};base64,${Buffer.from(version.data).toString("base64")}` },
        });
        hasImage = true;
      } else {
        throw new LlmError("Chat 路线不支持图片输入", "UNSUPPORTED_CONTENT");
      }
    } else if (block.type !== "tool-call" && block.type !== "tool-result"
      && block.type !== "tool-addition" && block.type !== "tool-removal" && block.type !== "file") {
      throw new LlmError(`Chat 路线不支持内容类型 ${block.type}`, "UNSUPPORTED_CONTENT");
    }
  }
  if (hasImage) return parts;
  return parts.map((p) => p.text).join("") || emptyText;
}

function lastRealUserIndex(rawMessages) {
  for (let i = rawMessages.length - 1; i >= 0; i--) {
    const m = rawMessages[i];
    if (m?.role !== "user") continue;
    const blocks = m.content ?? [];
    const hasOrdinary = blocks.some((b) => b.type !== "tool-result" && b.type !== "tool-addition" && b.type !== "tool-removal");
    if (hasOrdinary || blocks.length === 0) return i;
  }
  return -1;
}

function assistantMessage(message, attachments, mapHostPath, { includeReasoning = true } = {}) {
  const reasoning = includeReasoning
    ? (message.content ?? []).filter((block) => block.type === "reasoning").map((block) => sanitizeText(block.text)).join("")
    : "";
  const textParts = [];
  const toolCalls = [];
  for (const block of message.content ?? []) {
    if (block.type === "text") {
      textParts.push(sanitizeText(block.text));
    } else if (block.type === "tool-call") {
      toolCalls.push({
        id: String(block.id),
        type: "function",
        function: { name: block.name, arguments: sanitizeText(block.arguments || "{}") },
      });
    } else if (block.type === "image") {
      if (block.offloaded === true) {
        textParts.push(`\n${sanitizeText(formatOffloadedImage(block, attachments, mapHostPath))}`);
      } else {
        let hostPath;
        try { hostPath = attachments?.imageHostPath?.(block.attachment); } catch { hostPath = undefined; }
        const mapped = hostPath && typeof mapHostPath === "function" ? mapHostPath(hostPath) : hostPath;
        textParts.push(mapped ? `\n[生成的图片：${mapped}]` : "\n[生成的图片]");
      }
    } else if (block.type !== "reasoning" && block.type !== "file") {
      throw new LlmError(`Chat assistant 历史不支持内容类型 ${block.type}`, "UNSUPPORTED_CONTENT");
    }
  }
  return {
    role: "assistant",
    content: textParts.join(""),
    ...(reasoning ? { reasoning_content: reasoning } : {}),
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
  };
}

async function chatMessages(options, model, attachments, mapHostPath, imagePolicy) {
  const rawMessages = options.messages ?? [];
  const versions = await prepareRequestImages(rawMessages, {
    model,
    attachments,
    signal: options.signal,
    policy: imagePolicy,
    routeLabel: "Ark Chat",
  });
  const activeTurnStart = lastRealUserIndex(rawMessages);
  const messages = [];
  if (options.system) messages.push({ role: "system", content: sanitizeText(options.system) });
  let sawConversation = false;
  for (let idx = 0; idx < rawMessages.length; idx++) {
    const message = rawMessages[idx];
    if (message.role === "system" || message.role === "developer") {
      const text = contentBlocks(message.content, { versions, attachments, mapHostPath, allowImages: false, emptyText: "" });
      if (text !== "") {
        if (!sawConversation) {
          messages.push({ role: "system", content: text });
        } else {
          // systemPromptUpdate: "in-history" 场景下，中段 system/developer 增量投影为 <system-reminder> 用户消息，
          // 保持系统提示前缀稳定以命中隐式 KV 缓存。
          messages.push({ role: "user", content: wrapSystemReminder(text) });
        }
      } else if (message.role === "system" && !sawConversation) {
        messages.push({ role: "system", content: "" });
      }
      continue;
    }
    sawConversation = true;
    if (message.role === "assistant") {
      // 仅保留当前活跃轮次（最后一条真实用户消息之后）的思维链供交错工具调用使用；
      // 剔除已完结历史轮次的 reasoning_content，显著减少多轮长对话输入 Token。
      const includeReasoning = activeTurnStart < 0 || idx > activeTurnStart;
      messages.push(assistantMessage(message, attachments, mapHostPath, { includeReasoning }));
      continue;
    }
    if (message.role === "tool") {
      messages.push({
        role: "tool",
        tool_call_id: String(message.toolCallId),
        content: contentBlocks(message.content, {
          versions, attachments, mapHostPath, allowImages: true,
          emptyText: message.isError ? "(工具执行失败且没有输出)" : "(工具没有输出)",
        }),
      });
      continue;
    }
    const ordinary = (message.content ?? []).filter((block) => block.type !== "tool-result");
    const results = (message.content ?? []).filter((block) => block.type === "tool-result");
    // OpenAI Chat Completions 要求 role:"tool" 紧跟在上一条带 tool_calls 的 assistant 之后；
    // 先发全部 tool 结果，再仅在存在非空用户文本（或本条不含 tool-result）时发 role:"user"。
    for (const result of results) {
      messages.push({
        role: "tool",
        tool_call_id: String(result.toolCallId),
        content: contentBlocks(result.content, {
          versions, attachments, mapHostPath, allowImages: true,
          emptyText: result.isError ? "(工具执行失败且没有输出)" : "(工具没有输出)",
        }),
      });
    }
    const userContent = contentBlocks(ordinary, { versions, attachments, mapHostPath, allowImages: true, emptyText: "" });
    const hasContent = Array.isArray(userContent) ? userContent.length > 0 : userContent !== "";
    if (hasContent || (ordinary.length === 0 && results.length === 0)) {
      messages.push({ role: "user", content: userContent });
    }
  }
  return messages;
}

/** Kimi K2.7 Code 等走 OpenAI Chat Completions（enable_thinking + reasoning_effort）。 */
export async function buildChatRequestBody(options, model, fallbackEffort, attachments, mapHostPath, extra = {}) {
  const maximum = Number.isFinite(model.maxTokens) && model.maxTokens > 0 ? model.maxTokens : 32768;
  const requested = Number.isFinite(options.maxTokens) && options.maxTokens > 0 ? options.maxTokens : maximum;
  const effort = resolveReasoningEffort(options, model, fallbackEffort);
  const tools = (options.tools ?? []).map((tool) => ({
    type: "function",
    function: { name: tool.name, description: sanitizeText(tool.description), parameters: tool.parameters },
  }));
  return {
    model: model.id,
    messages: await chatMessages(options, model, attachments, mapHostPath, extra?.imagePolicy),
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: Math.max(1, Math.min(Math.floor(requested), maximum)),
    ...(typeof extra?.promptCacheKey === "string" && extra.promptCacheKey ? { prompt_cache_key: extra.promptCacheKey } : {}),
    ...(effort ? { enable_thinking: effort !== "off", ...(effort !== "off" ? { reasoning_effort: effort } : {}) } : {}),
    ...(tools.length ? { tools, tool_choice: "auto" } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(options.stop?.length ? { stop: options.stop } : {}),
  };
}

function mappedUsage(usage) {
  const totalInput = Number.isFinite(usage?.prompt_tokens) ? usage.prompt_tokens : 0;
  const output = Number.isFinite(usage?.completion_tokens) ? usage.completion_tokens : 0;
  const cacheRead = Number.isFinite(usage?.prompt_tokens_details?.cached_tokens)
    ? usage.prompt_tokens_details.cached_tokens
    : Number.isFinite(usage?.prompt_cache_hit_tokens) ? usage.prompt_cache_hit_tokens : 0;
  const cacheWrite = Number.isFinite(usage?.cache_creation_input_tokens)
    ? usage.cache_creation_input_tokens
    : Number.isFinite(usage?.prompt_tokens_details?.cache_creation_tokens)
      ? usage.prompt_tokens_details.cache_creation_tokens
      : 0;
  const reasoning = usage?.completion_tokens_details?.reasoning_tokens;
  const total = Number.isFinite(usage?.total_tokens) && usage.total_tokens > 0 && usage.total_tokens >= totalInput + output
    ? usage.total_tokens
    : undefined;
  return {
    inputTokens: Math.max(0, totalInput - cacheRead),
    outputTokens: output,
    ...(total !== undefined ? { totalTokens: total } : {}),
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
    ...(Number.isFinite(reasoning) && reasoning > 0 ? { reasoningTokens: reasoning } : {}),
  };
}

function mappedFinish(reason) {
  if (reason === "stop") return { kind: "stop" };
  if (reason === "tool_calls" || reason === "function_call") return { kind: "tool-calls" };
  if (reason === "length") return { kind: "max-tokens" };
  if (reason === "content_filter") return { kind: "error", failure: failure(`Chat 异常结束：${reason}`, "CONTENT_REFUSED") };
  return { kind: "error", failure: failure(`Chat 异常结束：${reason}`, String(reason || "UNKNOWN").toUpperCase()) };
}

function closeBlock(block) {
  if (block.kind === "text") return { type: "text", text: block.text };
  if (block.kind === "reasoning") return { type: "reasoning", text: block.text };
  return { type: "tool-call", id: ToolCallId(block.id || `call_${block.wireIndex}`), name: block.name || "", arguments: block.text || "{}" };
}

/** 把 OpenAI Chat Completions SSE 翻译为 DSH StreamChunk。 */
export async function* chatToDshChunks(body, signal, onData) {
  let nextIndex = 0;
  let textBlock;
  let reasoningBlock;
  const toolsByIndex = new Map();
  const toolsById = new Map();
  let toolCount = 0;
  let lastToolBlock;
  const order = [];
  let finish;
  let usage;
  const open = (kind, extra = {}) => {
    const block = { kind, index: nextIndex++, text: "", ...extra };
    order.push(block);
    return block;
  };

  for await (const chunk of iterateSse(body, signal, onData)) {
    if (chunk?.error) throw new LlmError(`${chunk.error.code ?? "error"}: ${chunk.error.message ?? "Chat 流错误"}`, streamFailureCode(chunk.error));
    for (const choice of chunk?.choices ?? []) {
      const delta = choice.delta ?? {};
      if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
        if (!reasoningBlock) {
          reasoningBlock = open("reasoning");
          yield { type: "block-start", index: reasoningBlock.index, blockType: "reasoning" };
        }
        reasoningBlock.text += delta.reasoning_content;
        yield { type: "reasoning-delta", index: reasoningBlock.index, text: delta.reasoning_content };
      }
      if (typeof delta.content === "string" && delta.content) {
        if (!textBlock) {
          textBlock = open("text");
          yield { type: "block-start", index: textBlock.index, blockType: "text" };
        }
        textBlock.text += delta.content;
        yield { type: "text-delta", index: textBlock.index, text: delta.content };
      }
      for (const call of delta.tool_calls ?? []) {
        // 空串不是 id：`call.id !== undefined` 会让续片段的 id:"" 覆盖真 id，
        // tool_result 就对不上上游那条调用了（与 qwen 侧 Q13 同款）。
        const rawId = call.id == null ? "" : String(call.id);
        const id = rawId === "" ? undefined : rawId;
        let block;
        let wireIndex;
        if (id !== undefined && toolsById.has(id)) {
          block = toolsById.get(id);
          wireIndex = block.wireIndex;
        } else if (Number.isInteger(call.index)) {
          wireIndex = call.index;
          const byIndex = toolsByIndex.get(wireIndex);
          // 仅当该槽位尚未绑定不同 id 时复用；若不同并行调用复用了同一 index（如都发 index:0），
          // 必须开新块而不是把两条调用的参数拼成坏 JSON。
          if (byIndex && (id === undefined || byIndex.id === "" || byIndex.id === id)) {
            block = byIndex;
          }
        } else {
          // 服务端省略 index（审计#8，2026-11-13）：无 id 时只在「当前仅一个工具块」时复用上一块。
          if (id === undefined && toolCount === 1) block = lastToolBlock;
          if (block) {
            wireIndex = block.wireIndex;
          } else {
            let nextWire = 0;
            while (toolsByIndex.has(nextWire)) nextWire += 1;
            wireIndex = nextWire;
          }
        }
        if (!block) {
          if (wireIndex === undefined) {
            let nextWire = 0;
            while (toolsByIndex.has(nextWire)) nextWire += 1;
            wireIndex = nextWire;
          }
          block = open("tool-call", { wireIndex, id: id ?? "", name: "" });
          toolCount += 1;
          toolsByIndex.set(wireIndex, block);
          if (id !== undefined) toolsById.set(id, block);
          yield { type: "block-start", index: block.index, blockType: "tool-call" };
        }
        lastToolBlock = block;
        if (id !== undefined) {
          block.id = id;
          toolsById.set(id, block);
        }
        // 续片段常带 name:"" 或 name:null，仅非空字符串才更新工具名，避免覆写为空串或 "null"。
        const fnName = typeof call.function?.name === "string" && call.function.name !== "" ? call.function.name : undefined;
        if (fnName !== undefined) block.name = fnName;
        const fragment = typeof call.function?.arguments === "string" ? call.function.arguments : "";
        block.text += fragment;
        if (fragment || id !== undefined || fnName !== undefined) {
          yield {
            type: "tool-call-delta", index: block.index, id: ToolCallId(block.id || `call_${wireIndex}`),
            ...(block.name ? { name: block.name } : {}), argumentsDelta: fragment,
          };
        }
      }
      if (typeof choice.finish_reason === "string" && choice.finish_reason !== "") finish = mappedFinish(choice.finish_reason);
    }
    if (chunk?.usage) usage = mappedUsage(chunk.usage);
  }

  if (signal?.aborted) throw new LlmError("Chat 请求已取消", "ABORTED", { cause: signal.reason });
  if (!finish) throw new LlmError("Chat 流在 finish_reason 前关闭", "STREAM_CLOSED");
  for (const block of order) yield { type: "block-end", index: block.index, block: closeBlock(block) };
  if (usage) yield { type: "usage", usage };
  const hasToolCall = order.some((block) => block.kind === "tool-call");
  yield {
    type: "finish",
    reason: finish.kind === "stop" && order.length === 0
      ? { kind: "error", failure: failure("Chat 返回空回复", "EMPTY_RESPONSE") }
      : finish.kind === "stop" && hasToolCall
        ? { kind: "tool-calls" }
        : finish,
  };
}
