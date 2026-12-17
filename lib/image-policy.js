/**
 * 请求图片缩放、视觉 Token 计量与旧图自动卸载策略（DSH 0.3+ 适配 + 0.2.x 兼容）。
 *
 * 为什么必须有：
 * - 直接调用 `attachments.readImage()` 会把未经缩放的 Retina 原图（单张 3-8MB、
 *   数千视觉 Token）在每轮对话里反复整张发给上游，既快速消耗 5 小时/周/月套餐额度又易撞请求体上限；
 * - DSH 0.3 提供 `attachments.readImageRequest(ref, target, signal)` 按像素与字节预算
 *   确定性缩放/重编码，并提供 `LlmAdapter.imageRequestTarget` / `imageRequestPricing`
 *   让 `dsh-token-meter` 精准计量视觉 Token、`dsh-compaction-image-offload` 在超出
 *   单请求图片数/字节预算时自动按批次卸载最旧图片（`IMAGE_OFFLOAD_REQUIRED`）。
 * - 在不支持 `readImageRequest` 的 DSH 0.2.x 或精简单测桩下，自动回退到 `readImage`。
 */

import * as llmModule from "@deepseek-ai/dsh-llm";

const { LlmError } = llmModule;

/** 默认图片预算（与 DSH pi-ai 及方舟视觉模型推荐限制对齐）。 */
export const DEFAULT_IMAGE_POLICY = Object.freeze({
  maxPixels: 2048 * 2048,
  maxDimension: 2000,
  maxImageBytes: 1024 * 1024,
  imageTargetBytes: 1024 * 1024,
  maxRequestImageBytes: 20 * 1024 * 1024,
  maxRequestImages: 50,
  countQuantum: 10,
});

const IMAGE_OFFLOAD_REQUIRED_CODE = llmModule.IMAGE_OFFLOAD_REQUIRED_CODE ?? "IMAGE_OFFLOAD_REQUIRED";

function positiveInt(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.max(1, Math.floor(value)) : fallback;
}

/** 合并可选配置与默认图片预算。 */
export function resolveImagePolicy(overrides = {}) {
  const maxImageBytes = positiveInt(overrides?.maxImageBytes, DEFAULT_IMAGE_POLICY.maxImageBytes);
  return {
    maxPixels: positiveInt(overrides?.maxPixels, DEFAULT_IMAGE_POLICY.maxPixels),
    maxDimension: positiveInt(overrides?.maxDimension, DEFAULT_IMAGE_POLICY.maxDimension),
    maxImageBytes,
    imageTargetBytes: Math.min(maxImageBytes, positiveInt(overrides?.imageTargetBytes, maxImageBytes)),
    maxRequestImageBytes: positiveInt(overrides?.maxRequestImageBytes, DEFAULT_IMAGE_POLICY.maxRequestImageBytes),
    maxRequestImages: positiveInt(overrides?.maxRequestImages, DEFAULT_IMAGE_POLICY.maxRequestImages),
    countQuantum: positiveInt(overrides?.countQuantum, DEFAULT_IMAGE_POLICY.countQuantum),
  };
}

/**
 * 计算单张图片发往上游时的目标尺寸与字节上限（绝不放大原图、保持纵横比）。
 * 与 `LlmAdapter.imageRequestTarget` 返回值形状完全一致。
 */
export function computeImageRequestTarget(image, policy = DEFAULT_IMAGE_POLICY) {
  const srcW = positiveInt(image?.width, 1);
  const srcH = positiveInt(image?.height, 1);
  const resolved = resolveImagePolicy(policy);
  let scale = 1;
  const longEdge = Math.max(srcW, srcH);
  if (longEdge > resolved.maxDimension) {
    scale = Math.min(scale, resolved.maxDimension / longEdge);
  }
  const pixels = srcW * srcH;
  if (pixels * scale * scale > resolved.maxPixels) {
    scale = Math.min(scale, Math.sqrt(resolved.maxPixels / pixels));
  }
  const width = scale < 1 ? Math.max(1, Math.floor(srcW * scale)) : srcW;
  const height = scale < 1 ? Math.max(1, Math.floor(srcH * scale)) : srcH;
  return {
    width,
    height,
    maxImageBytes: resolved.maxImageBytes,
    imageTargetBytes: resolved.imageTargetBytes,
  };
}

/**
 * 基于主流 28px 视觉 patch 网格估算单张已缩放图片的视觉 Token 数（同步、无 I/O）。
 * 供 `dsh-token-meter` 做上下文压力估算；真实计费仍以流尾 usage 为准。
 */
export function estimateVisualTokens(width, height) {
  const w = positiveInt(width, 28);
  const h = positiveInt(height, 28);
  const patches = Math.ceil(w / 28) * Math.ceil(h / 28);
  return Math.max(64, Math.min(4096, patches));
}

export function resolveImageAccess(attachments, mapHostPath, ref) {
  if (!attachments || !ref) return undefined;
  const mapper = typeof mapHostPath === "function" ? mapHostPath : (p) => p;
  if (typeof llmModule.resolveImageAttachmentAccess === "function") {
    try {
      return llmModule.resolveImageAttachmentAccess(attachments, mapper, ref);
    } catch { /* fallback below */ }
  }
  try {
    const hostPath = attachments.imageHostPath?.(ref);
    if (!hostPath) return undefined;
    const mapped = mapper(hostPath);
    return mapped ? { readonlyPath: mapped } : undefined;
  } catch {
    return undefined;
  }
}

export function formatOffloadedImage(block, attachments, mapHostPath) {
  const access = resolveImageAccess(attachments, mapHostPath, block?.attachment);
  if (typeof llmModule.offloadedImageText === "function" && block?.attachment && typeof block.attachment === "object") {
    try {
      return llmModule.offloadedImageText(block.attachment, access);
    } catch { /* fallback below */ }
  }
  return access?.readonlyPath ? `[图片已卸载至本地：${access.readonlyPath}]` : "[图片已卸载]";
}

/** 为保留图片生成确定性路径/尺寸提示（仅当宿主导出 requestImageHandleText 且 ref 为规范对象时）。 */
export function formatRequestImageHandle(ref, version, attachments, mapHostPath) {
  if (typeof llmModule.requestImageHandleText !== "function") return "";
  if (!ref || typeof ref !== "object" || !ref.attachmentId) return "";
  if (!Number.isFinite(version?.width) || !Number.isFinite(version?.height)) return "";
  try {
    const access = resolveImageAccess(attachments, mapHostPath, ref);
    return llmModule.requestImageHandleText(ref, version, access);
  } catch {
    return "";
  }
}

function base64Length(bytes) {
  return Math.ceil(Math.max(0, bytes) / 3) * 4;
}

/** 遍历所有会作为真实图片发送的未卸载图片块（按 wire 顺序，不含 assistant 历史图）。 */
function* retainedInputImageBlocks(messages) {
  for (const message of messages ?? []) {
    if (!message || message.role === "assistant" || message.role === "system" || message.role === "developer") continue;
    for (const block of message.content ?? []) {
      if (block?.type === "image" && block.offloaded !== true) {
        yield block;
      } else if (block?.type === "tool-result") {
        for (const inner of block.content ?? []) {
          if (inner?.type === "image" && inner.offloaded !== true) yield inner;
        }
      }
    }
  }
}

function attachmentKey(ref) {
  return ref && typeof ref === "object" && ref.attachmentId !== undefined ? ref.attachmentId : ref;
}

function offloadedPrefixCount(lengths, budget) {
  const total = lengths.reduce((sum, bytes) => sum + bytes, 0);
  const excessCount = budget.maxImages === undefined ? 0 : Math.max(0, lengths.length - budget.maxImages);
  const excessBytes = budget.maxBytes === undefined ? 0 : Math.max(0, total - budget.maxBytes);
  if (excessCount === 0 && excessBytes === 0) return 0;
  const countQuantum = budget.countQuantum ?? 1;
  const byteQuantum = budget.byteQuantum ?? 1;
  const removeCount = excessCount === 0 ? 0 : Math.ceil(excessCount / countQuantum) * countQuantum;
  const removeBytes = excessBytes === 0 ? 0 : Math.ceil(excessBytes / byteQuantum) * byteQuantum;
  let count = 0;
  let removedBytes = 0;
  for (const imageBytes of lengths) {
    const byteTargetMet = removeBytes === 0
      || (byteQuantum === 1 ? removedBytes >= removeBytes : removedBytes > removeBytes);
    if (count >= removeCount && byteTargetMet) break;
    removedBytes += imageBytes;
    count += 1;
  }
  return count;
}

const MAX_IMAGE_PREPARE_CONCURRENCY = 6;

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await worker(items[current], current);
    }
  }));
  return results;
}

/**
 * 读取并缩放当前请求中的所有未卸载输入图片，并检查总张数 / base64 字节预算。
 * 超出预算时抛 `LlmError(..., "IMAGE_OFFLOAD_REQUIRED", { offloadImages })`，
 * 由宿主 `dsh-compaction-image-offload` 自动卸载最旧的 N 张图片并无感重试。
 */
export async function prepareRequestImages(messages, {
  model,
  attachments,
  signal,
  policy = DEFAULT_IMAGE_POLICY,
  routeLabel = "Ark",
} = {}) {
  const occurrences = [...retainedInputImageBlocks(messages)];
  if (occurrences.length === 0) return new Map();

  if (!(model?.input ?? []).includes("image")) {
    throw new LlmError(`模型 ${model?.id ?? "unknown"} 不支持图片输入`, "UNSUPPORTED_CONTENT");
  }
  if (!attachments) {
    throw new LlmError("图片输入需要 DSH 附件服务", "UNSUPPORTED_CONTENT");
  }

  const resolved = resolveImagePolicy(policy);
  const uniqueRefs = new Map();
  for (const block of occurrences) {
    const key = attachmentKey(block.attachment);
    if (!uniqueRefs.has(key)) uniqueRefs.set(key, block.attachment);
  }

  const entries = await mapWithConcurrency([...uniqueRefs.entries()], MAX_IMAGE_PREPARE_CONCURRENCY, async ([key, ref]) => {
    const canResize = typeof attachments.readImageRequest === "function"
      && ref && typeof ref === "object"
      && Number.isFinite(ref.width) && Number.isFinite(ref.height);
    if (canResize) {
      const target = computeImageRequestTarget(ref, resolved);
      const version = await attachments.readImageRequest(ref, target, signal);
      const bytes = Number.isFinite(version?.bytes) ? version.bytes : (version?.data?.byteLength ?? 0);
      return [key, {
        mediaType: version?.mediaType ?? ref.mediaType ?? "image/png",
        data: version?.data,
        bytes,
        width: version?.width ?? target.width,
        height: version?.height ?? target.height,
        resized: true,
      }];
    }
    const stored = await attachments.readImage(ref, signal);
    const data = stored?.data;
    const bytes = data?.byteLength ?? Buffer.byteLength(data ?? "");
    return [key, {
      mediaType: stored?.ref?.mediaType ?? stored?.mediaType ?? ref?.mediaType ?? "image/png",
      data,
      bytes,
      width: stored?.ref?.width ?? ref?.width,
      height: stored?.ref?.height ?? ref?.height,
      resized: false,
    }];
  });
  const versions = new Map(entries);

  const lengths = occurrences.map((block) => base64Length(versions.get(attachmentKey(block.attachment))?.bytes ?? 0));
  const offloadImages = offloadedPrefixCount(lengths, {
    maxBytes: resolved.maxRequestImageBytes,
    maxImages: resolved.maxRequestImages,
    countQuantum: resolved.countQuantum,
  });
  if (offloadImages > 0) {
    const message = `${routeLabel} 请求图片超出单次预算（${occurrences.length} 张 / ${lengths.reduce((a, b) => a + b, 0)} base64 字节）；需卸载最旧的 ${offloadImages} 张图片。`;
    const err = new LlmError(message, IMAGE_OFFLOAD_REQUIRED_CODE, { offloadImages });
    if (err.failure && err.failure.offloadImages === undefined) {
      try { err.failure = { ...err.failure, offloadImages }; } catch { /* frozen in 0.3+ where ctor already set it */ }
    }
    throw err;
  }

  return versions;
}

/** 构造 DSH 0.3 `LlmImageRequestPricing` 实例（供 `LlmAdapter.imageRequestPricing` 返回）。 */
export function buildImageRequestPricing({ model, attachments, mapHostPath, policy = DEFAULT_IMAGE_POLICY }) {
  if (!model || !(model.input ?? []).includes("image")) {
    return {
      priceImages: (images) => images.map(({ attachment }) => ({
        visualTokens: 0,
        text: typeof llmModule.textOnlyImageText === "function" && attachment && typeof attachment === "object"
          ? llmModule.textOnlyImageText(attachment)
          : "[图片]",
      })),
    };
  }
  const resolved = resolveImagePolicy(policy);
  return {
    priceImages: (images) => images.map((block) => {
      if (block?.offloaded === true) {
        return { visualTokens: 0, text: formatOffloadedImage(block, attachments, mapHostPath) };
      }
      const target = computeImageRequestTarget(block?.attachment, resolved);
      return {
        visualTokens: estimateVisualTokens(target.width, target.height),
        text: formatRequestImageHandle(block?.attachment, target, attachments, mapHostPath),
      };
    }),
  };
}

export function imageAttachmentKey(ref) {
  return attachmentKey(ref);
}
