import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { attributionHeaders } from "@deepseek-ai/dsh-llm";
import builtin from "./builtin-catalog.json" with { type: "json" };
import { tryResolveApiKey } from "./apikey.js";
import { displayName, sortModels, FAMILY_DISPLAY } from "./model-display.js";

/**
 * Agent Plan 的全量模型发现。
 *
 * 实测结论（2026-11-05，火山方舟 cn-beijing）：
 * 1. Agent Plan 没有 /models 列表端点 —— 所有候选路径返回 404。
 * 2. Plan Key 不能调用标准方舟 v3 接口（401），所以拿不到「账号已开通模型」列表。
 * 3. 探测法（POST /responses 只带 model）对「胡编的名字」返回 404 UnsupportedModel，
 *    对「网关认识的名字」返回 400 MissingParameter。所以探测能判定「这个名字网关认不认识」。
 * 4. 但网关对未知变体做模糊回退：glm-5-2 -> glm-5.3，doubao-seed-2-1-turbo -> ...pro。
 *    因此候选池必须来自权威清单，不能靠猜名字枚举（猜出来的会被静默回退，显示成假模型）。
 *
 * 于是「动态获取全部可用模型」= 抓官方模型清单（权威候选池）+ 并发零 token 探测（可用性过滤）。
 * 官方清单抓取失败时退回内置快照，绝不失活。
 */

const DEFAULT_DOC_SOURCES = Object.freeze([
  "https://docs.volcengine.com/docs/ark/model-list?lang=zh",
  "https://www.volcengine.com/docs/82379/1330310",
]);
// The speech service has no model-only availability probe. Use the model IDs
// published in the Agent Plan speech documentation.
const PLAN_SPEECH_MODELS = ["doubao-seed-tts-2.0", "doubao-seed-asr-2.0"];

/** 非对话模型：仅过滤确实不是模型 ID 的噪声（导航、协议名等）。
 * 图像/视频/语音模型已纳入 Agent Plan 权益，允许进入候选池。 */
const NON_CHAT_PATTERNS = [
  /-vision\.png$/i, /pricing/i, /agreement/i,
  /assistant/i, /harness/i, /-docs?$/i, /^claude-code$/i,
];

/**
 * 已知不支持某多模态 transport 的低档套餐。
 * Small/Medium（含 Team Small/Team Medium）：图像、embedding、TTS、ASR（不支持视频）。
 * Large/Max 以及未来新增的未知套餐名保守放行，避免未知 tier 隐藏全部多模态模型。
 */
const MULTIMODAL_RESTRICTED = {
  video: new Set(["small", "medium", "team small", "team medium"]),
};

/**
 * 判断当前套餐等级是否支持指定多模态 transport。
 * - `3d` 尚未接入多模态路由，一律过滤，避免冒充 responses 对话模型；
 * - planType 为 null（未同步）或未知新套餐名时保守返回 true，避免误隐藏可用模型。
 */
function supportsMultimodal(planType, transport) {
  if (transport === "3d") return false;
  if (!planType) return true;
  const normalized = String(planType).toLowerCase().trim();
  const restricted = MULTIMODAL_RESTRICTED[transport];
  if (!restricted) return true;
  return !restricted.has(normalized);
}

/** 文档页里混入的导航/协议名，不是模型。 */
const NOISE = new Set([
  "deepseek-v4-1-flash", "deepseek-v4-1-flash-economy", "deepseek-v4-pro-ga",
  "deepseek-v4-flash-ga", "doubao-seed-2-1-pro", "doubao-seed-2-1-lite",
  "doubao-seed-2-1-turbo", "doubao-seed-2-0-pro", "doubao-seed-2-0-lite",
  "doubao-seed-2-0-mini", "doubao-seed-2-0-code", "doubao-seed-character",
  "doubao-seed-translation", "doubao-seed3d-2-0", "kimi-k3-1-pro",
  "glm-5-3-flash", "glm-5-2",
]);

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

function materializeAbortSignal(value) {
  if (typeof value !== "function") return value;
  try { return value(); } catch { return AbortSignal.abort?.(); }
}

function progressSnapshot(completed, total) {
  const done = Math.max(0, Math.trunc(Number(completed) || 0));
  const all = Math.max(done, Math.trunc(Number(total) || 0));
  return { completed: done, total: all, percent: all > 0 ? Math.round((done / all) * 100) : 0 };
}

function normalizePlanType(value) {
  if (value === null || value === undefined) return null;
  const normalized = String(value).trim().toLowerCase();
  return normalized || null;
}

/** 键排序的规范化 JSON：同内容同签名，与对象键插入顺序无关（signature 用，审计#10）。 */
function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function isNonChat(id) {
  return NON_CHAT_PATTERNS.some((pattern) => pattern.test(id));
}

/** 从官方文档 HTML 中提取模型 ID（含别名与带日期版本）。 */
export function extractModelIds(html) {
  const text = String(html ?? "");
  const found = text.match(/\b(?:deepseek|doubao|glm|kimi|minimax|qwen\d*(?:\.\d+)?|claude)-[a-z0-9][a-z0-9.\-]{2,55}\b/gi) ?? [];
  const ids = new Set();
  for (const raw of found) {
    const id = raw.toLowerCase();
    if (isNonChat(id)) continue;
    ids.add(id);
  }
  return [...ids];
}

/**
 * 把两种写法归一到同一个模型：
 *   deepseek-v4.1-flash  ≡  deepseek-v4-1-flash-261017
 *   glm-5.3-flash        ≡  glm-5-3-flash-260828
 * 做法：去掉日期后缀 → 把「点分版本」和「连字符分版本」统一成同一种键。
 */
function modelKey(id) {
  // 去掉日期后缀（-2026-12-14 / -20261214 / -261017 / -1214）；再去掉 GA 标记（-ga）。
  const base = String(id ?? "").trim().toLowerCase()
    .replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8}|\d{6}|\d{4})$/, "")
    .replace(/-ga$/, "");
  // 点分版本一律归一成连字符：v4.1→v4-1、2.0.1→2-0-1、5.3→5-3（正向后行断言避免 3 段版本号漏换第二个点）。
  return base.replace(/(?<=\d)\.(?=\d)/g, "-");
}

/**
 * 从文档模型 ID 派生无日期点分友好别名：
 *   kimi-k3-1-pro-261024       → kimi-k3.1-pro
 *   deepseek-v4-1-flash-261017 → deepseek-v4.1-flash
 *   deepseek-v4-1-flash-1214   → deepseek-v4.1-flash
 *   glm-5-4                    → glm-5.4
 * 已经无日期且无数字间连字符（如 kimi-k3.1-pro）时返回 null。
 */
export function friendlyAliasOf(id) {
  const raw = String(id ?? "").trim().toLowerCase();
  if (!raw) return null;
  const alias = raw
    .replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8}|\d{6}|\d{4})$/, "")
    .replace(/-ga$/, "")
    .replace(/(?<=\d)-(?=\d)/g, ".");
  return alias && alias !== raw ? alias : null;
}

function cleanDocCell(html) {
  return String(html ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/[\u200b\s]+/g, " ")
    .trim();
}

function parseArkSize(raw, { binaryK = true } = {}) {
  const m = String(raw ?? "").match(/(\d+(?:\.\d+)?)\s*([KkMm])?/);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = (m[2] ?? "").toLowerCase();
  if (unit === "m") return Math.round(num * (binaryK ? 1048576 : 1000000));
  if (unit === "k") return Math.round(num * (binaryK ? 1024 : 1000));
  return Math.round(num);
}

function dateRankOf(id) {
  const s = String(id ?? "").toLowerCase();
  const iso = s.match(/-(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return Number(`${iso[1]}${iso[2]}${iso[3]}`);
  const d8 = s.match(/-(\d{8})$/);
  if (d8) return Number(d8[1]);
  const d6 = s.match(/-(\d{6})$/);
  if (d6) return Number(`20${d6[1]}`);
  const d4 = s.match(/-(\d{4})$/);
  if (d4) {
    const month = Number(d4[1].slice(0, 2));
    const day = Number(d4[1].slice(2));
    const now = new Date();
    const curYear = now.getUTCFullYear();
    const curMonth = now.getUTCMonth() + 1;
    const year = curMonth >= 7
      ? (month <= 6 ? curYear + 1 : curYear)
      : (month >= 7 ? curYear - 1 : curYear);
    return year * 10000 + month * 100 + day;
  }
  return 0;
}

const DOC_MODEL_ID_RE = /\b((?:deepseek|doubao|glm|kimi|minimax|qwen\d*(?:\.\d+)?|claude)-[a-z0-9][a-z0-9.\-]{2,55})\b/i;

/**
 * 从火山方舟官方文档（model-list）HTML 表格中动态提取各模型的真实规格：
 *   上下文窗口（1024K→1048576 / 256K→262144）、最大输出（384K→384000 / 256K→256000）、
 *   多模态理解（input: ["text", "image"]）、深度思考（reasoning）。
 * 动态定位模型 ID 列、能力列与上下限列（兼容带 rowspan 分组列或中间列的表格）；
 * 同 modelKey 有多个日期版本时，优先未标「即将下线」且日期最新的条目。
 * @returns {Map<string, { id: string, contextWindow?: number, maxTokens?: number, supportsImage?: boolean, reasoning?: boolean, dateRank: number, deprecated: boolean }>}
 */
export function extractDocModelSpecs(html) {
  const specs = new Map();
  const text = String(html ?? "");
  const trs = text.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? [];
  for (const tr of trs) {
    const cells = [...tr.matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((m) => cleanDocCell(m[1]));
    if (cells.length < 2) continue;
    const limitsIdx = cells.findIndex((c) => /上下文窗口/.test(c));
    if (limitsIdx < 0) continue;
    const limitsCell = cells[limitsIdx];
    const idIdx = cells.findIndex((c, idx) => idx !== limitsIdx && DOC_MODEL_ID_RE.test(c));
    if (idIdx < 0) continue;
    const idCell = cells[idIdx];
    const idMatch = idCell.match(DOC_MODEL_ID_RE);
    if (!idMatch) continue;
    const id = idMatch[1].toLowerCase();
    if (isNonChat(id)) continue;
    const key = modelKey(id);
    if (!key) continue;

    const deprecated = /即将下线|已下线/.test(idCell);
    const dateRank = dateRankOf(id);
    const capText = cells.filter((_, idx) => idx !== limitsIdx && idx !== idIdx).join(" ");
    const hasCapSignals = /深度思考|文本生成|多模态理解|视觉理解|图像理解|工具调用|翻译增强|结构化输出/.test(capText);
    const ctxMatch = limitsCell.match(/上下文窗口[:：]\s*([0-9.]+\s*[KkMm]?)/);
    const outMatch = limitsCell.match(/最大输出[:：]\s*([0-9.]+\s*[KkMm]?)/);
    const contextWindow = ctxMatch ? parseArkSize(ctxMatch[1], { binaryK: true }) : null;
    // Ark 的 max_output_tokens 按十进制 K 计（384K→384000、256K→256000、128K→128000），避免超限 400。
    let maxTokens = outMatch ? parseArkSize(outMatch[1], { binaryK: false }) : null;
    if (maxTokens && contextWindow && maxTokens > contextWindow) maxTokens = contextWindow;
    const supportsImage = hasCapSignals ? /多模态理解|视觉理解|图像理解/.test(capText) : undefined;
    const reasoning = hasCapSignals
      ? (/深度思考/.test(capText) ? true : (/文本生成/.test(capText) ? false : undefined))
      : undefined;

    const prev = specs.get(key);
    const better = !prev
      || (prev.deprecated && !deprecated)
      || (prev.deprecated === deprecated && dateRank > prev.dateRank);
    if (better) {
      specs.set(key, {
        id,
        ...(contextWindow ? { contextWindow } : {}),
        ...(maxTokens ? { maxTokens } : {}),
        ...(typeof supportsImage === "boolean" ? { supportsImage } : {}),
        ...(typeof reasoning === "boolean" ? { reasoning } : {}),
        dateRank,
        deprecated,
      });
    }
  }
  return specs;
}

/** 默认动态目录快照路径（尊重 DSH_HOME，与 volc-auth.js OAuth 会话文件同目录）。 */
export function defaultCatalogCachePath() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  return path.join(home, ".ark-plan-catalog-cache.json");
}

function isValidMmdd(mmdd) {
  if (!/^\d{4}$/.test(mmdd)) return false;
  const month = Number(mmdd.slice(0, 2));
  const day = Number(mmdd.slice(2, 4));
  return month >= 1 && month <= 12 && day >= 1 && day <= 31;
}

/**
 * 从网关实际回显的 served 模型 ID（或官方文档带日期 ID）中提取 4 位发布版本号（MMDD）：
 *   deepseek-v4-1-flash-1214-261214    → "1214"（优先采用上游 4 位发布号）
 *   deepseek-v4-1-flash-economy-261017 → "1017"
 *   deepseek-v4-pro-ga-260813          → "0813"
 *   deepseek-v4-flash-ga-260731        → "0731"
 *   deepseek-v4-1-flash-2026-12-14     → "1214"
 *   deepseek-v4-1-flash-261214-01      → "1214"
 * 无有效月日（01..12 / 01..31）时返回 null。
 */
export function extractReleaseTag(servedId) {
  const raw = String(servedId ?? "").trim().toLowerCase();
  if (!raw) return null;
  // 若尾部同时带有「4 位上游发布号 + 6/8 位方舟快照日期」（如 -1214-261214），优先取上游发布号。
  const dual = raw.match(/-(\d{4})-(?:\d{4}-\d{2}-\d{2}|\d{8}|\d{6})(?:-[a-z0-9]{1,8})?$/);
  if (dual && isValidMmdd(dual[1])) return dual[1];
  const m = raw.match(/-(?:(\d{4})-(\d{2})-(\d{2})|(\d{8})|(\d{6})|(\d{4}))(?:-[a-z0-9]{1,8})?$/);
  if (!m) return null;
  let mmdd = "";
  if (m[1] && m[2] && m[3]) mmdd = `${m[2]}${m[3]}`;
  else if (m[4]) mmdd = m[4].slice(4, 8);
  else if (m[5]) mmdd = m[5].slice(2, 6);
  else if (m[6]) mmdd = m[6];
  return isValidMmdd(mmdd) ? mmdd : null;
}

/**
 * 生成目录展示名：
 * - 对无日期后缀的 DeepSeek 模型，若已获知网关实际 servedModel（或文档最新快照 ID），
 *   附加 4 位发布版本号（如 deepseek-v4.1-flash + deepseek-v4-1-flash-1214-261214 → "DeepSeek-V4.1 Flash 1214"），
 *   与千问插件的 DeepSeek 版本号展示保持一致；
 * - id 本身已带日期后缀或其他家族模型仍沿用共享 displayName(id)。
 */
export function formatModelDisplayName(id, servedModel) {
  const base = displayName(id);
  const rawId = String(id ?? "").trim().toLowerCase();
  if (!rawId.startsWith("deepseek-")) return base;
  if (extractReleaseTag(rawId)) return base;
  const tag = extractReleaseTag(servedModel);
  if (!tag) return base;
  return `${base} ${tag}`;
}

function hydrateModel(model) {
  const family = catalogFamily(model.id);
  const servedModel = typeof model.servedModel === "string" && model.servedModel.trim()
    ? model.servedModel.trim()
    : undefined;
  return {
    ...model,
    ...(servedModel ? { servedModel } : {}),
    // 展示名一律现算：旧快照里的旧 name 不再生效；DeepSeek 自动附加实际 served 版本号。
    name: formatModelDisplayName(model.id, servedModel),
    brand: family?.brand ?? model.brand ?? "第三方",
    familyOrder: family?.order ?? 99,
    familyKey: family?.key ?? (model.id.split("-")[0] ?? "zzz"),
  };
}

function loadCachedCatalog(cacheFile) {
  if (!cacheFile) return null;
  try {
    const raw = fs.readFileSync(cacheFile, "utf8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed?.models) || parsed.models.length === 0) return null;
    const valid = parsed.models.filter((m) => m && typeof m === "object" && typeof m.id === "string" && m.id.trim());
    if (valid.length === 0) return null;
    return {
      models: valid.map((m) => hydrateModel(m)),
      syncedAt: typeof parsed.syncedAt === "string" ? parsed.syncedAt : null,
    };
  } catch {
    return null;
  }
}

function saveCachedCatalog(cacheFile, payload, logger) {
  if (!cacheFile) return;
  const dir = path.dirname(cacheFile);
  const tmp = `${cacheFile}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    try { fs.chmodSync(tmp, 0o600); } catch { /* 平台不支持时忽略 */ }
    fs.renameSync(tmp, cacheFile);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    logger?.warn?.(`ark-agent-plan: 写入动态目录快照失败（${error?.message ?? error}）`);
  }
}

/** 候选 ID 排序权重：点分友好无日期 (0) > 其他无日期 (1) > 带日期版本 (2)。 */
function candidateRank(id) {
  if (/-(?:\d{4}-\d{2}-\d{2}|\d{8}|\d{6}|\d{4})$/.test(id)) return 2;
  if (/(?<=\d)-(?=\d)/.test(id)) return 1;
  return 0;
}

/**
 * 从文档原始 ID 列表中按 modelKey 保留代表候选（每个模型保留最优无日期 ID 与最新带日期 ID，
 * 以便点分别名失败时仍能自动回落到带日期原 ID，无需手写 NOISE 列表）。
 */
function preferCanonical(ids) {
  const groups = new Map();
  for (const id of ids) {
    const key = modelKey(id);
    const group = groups.get(key) ?? [];
    group.push(id);
    groups.set(key, group);
  }
  const picked = [];
  for (const group of groups.values()) {
    const undated = group.filter((id) => candidateRank(id) < 2).sort((a, b) => candidateRank(a) - candidateRank(b));
    const dated = group.filter((id) => candidateRank(id) === 2).sort((a, b) => dateRankOf(b) - dateRankOf(a));
    if (undated[0]) picked.push(undated[0]);
    if (dated[0]) picked.push(dated[0]);
  }
  return picked;
}

// 展示名 / 排序 / 家族归属的唯一规则源：lib/model-display.js
// （与 qwen-token-plan-full 的同名文件逐字节一致，双方测试互相校验防漂移）。
export { displayName, sortModels } from "./model-display.js";

/** 家族规格推断表；显示字段（order/key/brand）来自 model-display.js 的 FAMILY_DISPLAY。
 * transport 决定 adapter 路由：
 *   "responses" → POST /responses（对话模型，支持 harness 工具）
 *   "chat"      → POST /chat/completions（Kimi K2.7 Code 等）
 *   "images"    → POST /images/generations（Seedream 生图）
 *   "video"     → POST /contents/generations/tasks（Seedance 生视频）
 *   "audio"     → POST /audio/speech（TTS）
 *   "embedding" → POST /embeddings（向量化）
 */
const FAMILY_SPEC = {
  deepseek: { transport: "responses", reasoning: true, efforts: ["off", "low", "high", "max"], ctx: 1048576, max: 384000, input: ["text"], harness: ["web_search", "code_interpreter", "web_extractor"] },
  doubao: { transport: "responses", reasoning: true, efforts: ["off", "low", "high", "max"], ctx: 262144, max: 256000, input: ["text", "image"], harness: ["web_search"] },
  glm: { transport: "responses", reasoning: true, efforts: ["low", "high", "max"], rejectsOff: true, ctx: 1048576, max: 128000, input: ["text"], harness: ["web_search"] },
  kimi: { transport: "responses", reasoning: true, efforts: ["low", "high", "max"], rejectsOff: true, ctx: 1048576, max: 128000, input: ["text", "image"], harness: ["web_search"] },
  minimax: { transport: "responses", reasoning: true, efforts: ["off", "low", "high", "max"], ctx: 1048576, max: 128000, input: ["text", "image"], harness: ["web_search"] },
  qwen: { transport: "responses", reasoning: true, efforts: ["off", "low", "high", "max"], ctx: 1048576, max: 65536, input: ["text", "image"], harness: ["web_search"] },
  // ── 多模态模型（Agent Plan 套餐已包含） ──────────────────────────────
  seedream: { transport: "images", reasoning: false, ctx: 0, max: 0, input: ["text"], output: ["image"] },
  seedance: { transport: "video", reasoning: false, ctx: 0, max: 0, input: ["text", "image"], output: ["video"] },
  seed3d: { transport: "3d", reasoning: false, ctx: 0, max: 0, input: ["text", "image"], output: ["3d"] },
  embedding: { transport: "embedding", reasoning: false, ctx: 8192, max: 0, input: ["text"] },
  tts: { transport: "audio", reasoning: false, ctx: 0, max: 0, input: ["text"], output: ["audio"] },
  asr: { transport: "asr", reasoning: false, ctx: 0, max: 0, input: ["text"], output: ["text"] },
};
const FAMILY = FAMILY_DISPLAY.map((entry) => ({ ...entry, ...FAMILY_SPEC[entry.key] }));

function catalogFamily(id) {
  const name = id.replace(/^doubao-(?=seedream|seedance|seed3d)/i, "");
  const specific = FAMILY.find((entry) => entry.key !== "doubao" && entry.test.test(name));
  return specific ?? FAMILY.find((entry) => entry.test.test(name));
}

/** 用家族推断 + 官方文档表格规格给动态发现的模型补齐规格；内置快照精确配置与最新官方文档升级合并生效。 */
function describeModel(id, known, docSpec = null) {
  const family = catalogFamily(id);
  const rawAliases = { minimal: "low", medium: "high", xhigh: "max" };
  const filterAliases = (aliases, efforts) => {
    if (!aliases || !Array.isArray(efforts) || efforts.length === 0) return {};
    return Object.fromEntries(
      Object.entries(aliases).filter(([from, to]) => !efforts.includes(from) && efforts.includes(to)),
    );
  };
  const baseReasoning = family?.reasoning ?? true;
  const docReasoning = typeof docSpec?.reasoning === "boolean" ? docSpec.reasoning : baseReasoning;
  const isChatOrResponses = (family?.transport ?? "responses") === "responses" || family?.transport === "chat";
  const resolvedReasoning = isChatOrResponses ? docReasoning : baseReasoning;
  const baseEfforts = family?.efforts ?? (baseReasoning === false ? [] : ["low", "high", "max"]);
  const resolvedEfforts = resolvedReasoning ? baseEfforts : [];
  const docInput = isChatOrResponses && typeof docSpec?.supportsImage === "boolean"
    ? (docSpec.supportsImage ? ["text", "image"] : ["text"])
    : (family?.input ?? ["text"]);
  const initialServed = (typeof known?.servedModel === "string" && known.servedModel.trim())
    ? known.servedModel.trim()
    : (docSpec?.id && extractReleaseTag(docSpec.id) ? docSpec.id : undefined);
  const inferred = {
    id,
    name: formatModelDisplayName(id, initialServed),
    ...(initialServed ? { servedModel: initialServed } : {}),
    transport: family?.transport ?? "responses",
    reasoning: resolvedReasoning,
    reasoningEfforts: resolvedEfforts,
    ...(resolvedReasoning ? { defaultReasoningEffort: resolvedEfforts.includes("high") ? "high" : resolvedEfforts[0] } : {}),
    rejectedReasoningEfforts: resolvedReasoning && family?.rejectsOff ? ["off"] : undefined,
    reasoningAliases: filterAliases(rawAliases, resolvedEfforts),
    input: docInput,
    contextWindow: (isChatOrResponses && docSpec?.contextWindow) ? docSpec.contextWindow : (family?.ctx ?? 262144),
    maxTokens: (isChatOrResponses && docSpec?.maxTokens) ? docSpec.maxTokens : (family?.max ?? 32768),
    harnessTools: family?.harness ?? [],
    brand: family?.brand ?? "第三方",
    familyOrder: family?.order ?? 99,
    familyKey: family?.key ?? (id.split("-")[0] ?? "zzz"),
    discovered: true,
    ...(family?.output ? { output: family.output } : {}),
  };
  if (!known) return inferred;
  const merged = {
    ...inferred,
    ...known,
    id,
    ...(initialServed ? { servedModel: initialServed } : {}),
    name: formatModelDisplayName(id, initialServed),
  };
  if (!known.reasoningAliases && Array.isArray(merged.reasoningEfforts)) {
    merged.reasoningAliases = filterAliases(rawAliases, merged.reasoningEfforts);
  }
  // 已知内置模型：官方文档明确扩大上下文窗口/最大输出或新增视觉理解时自动升级，不降级已验证字段。
  if (isChatOrResponses && docSpec) {
    if (Number.isFinite(docSpec.contextWindow) && docSpec.contextWindow > (merged.contextWindow ?? 0)) {
      merged.contextWindow = docSpec.contextWindow;
    }
    const ctxCap = Number.isFinite(merged.contextWindow) && merged.contextWindow > 0 ? merged.contextWindow : Infinity;
    if (Number.isFinite(docSpec.maxTokens) && docSpec.maxTokens > (merged.maxTokens ?? 0) && docSpec.maxTokens <= ctxCap) {
      merged.maxTokens = docSpec.maxTokens;
    }
    if (docSpec.supportsImage === true && Array.isArray(merged.input) && !merged.input.includes("image")) {
      merged.input = [...merged.input, "image"];
    }
  }
  return merged;
}

/**
 * 零 token 探测：根据模型类型走不同端点。
 *
 * 对话模型（responses/chat）：请求对应的端点，只带 model。
 *   404 UnsupportedModel = 不可用；400 MissingParameter = 网关认识。
 *
 * 多模态模型（images/video/audio/embedding）：走各自专用端点。
 *   图像：POST /images/generations（只带 model）
 *   视频：POST /contents/generations/tasks（只带 model）
 *   语音：已公布的 Agent Plan 模型使用专用语音服务
 *   向量：POST /embeddings（只带 model）
 *
 * 三态返回（这个「null」第三态是必需的）：
 *   true  → 网关明确认识这个名字（400 MissingParameter 或 2xx）
 *   false → 网关明确不认识（404 / UnsupportedModel）
 *   null  → 结果不可判读（401/403/408/429/5xx、网络异常）
 *
 * 为什么不能像以前那样「其余一律 true」：Key 失效（401）、限流（429）、网关 5xx
 * 时，每个候选都会收到同样的错误响应，而旧逻辑把它当成「可用」，于是整份文档
 * 候选被宣布存活并发布进模型选择器（alive 全真），还会白跑一轮身份校验请求。
 * 不可判读的候选一律不进目录，宁可用上一份已验证的目录。
 */
const PROBE_PATH = {
  chat: "/chat/completions",
  images: "/images/generations",
  video: "/contents/generations/tasks",
  embedding: "/embeddings",
};

async function probeModel(fetchImpl, url, key, { id, transport }, signal) {
  const path = PROBE_PATH[transport];
  const probeUrl = path ? url.replace(/\/responses\/?$/, path) : url;
  let response;
  try {
    response = await fetchImpl(probeUrl, {
      method: "POST",
      headers: { ...attributionHeaders(), Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: id }),
      signal,
    });
  } catch {
    return null;
  }
  try {
    const text = await response.text().catch(() => "");
    if (response.status === 404 || /UnsupportedModel/i.test(text)) return false;
    if (response.status === 400) return /MissingParameter/i.test(text);
    if (response.ok) return true;
    // 401/403/408/429/5xx（以及其它未知状态）：探测本身没有结论 ——
    // 凭据失效/限流/网关故障时每个候选都收到同样的错误，绝不能当成「模型可用」。
    return null;
  } finally {
    try { await response.body?.cancel?.(); } catch { /* already drained */ }
  }
}

/**
 * 身份校验：探测只能证明「网关认识这个名字」，但网关对未知变体做模糊回退
 * （实测 glm-5-2-260617 → glm-5.3、doubao-seed-2-1-turbo → ...pro）。
 * 因此对探测通过的候选再做一次极小成本调用（input 极短、max_output_tokens=1），
 * 比对响应里的 served model 是否与候选 ID 同族：
 *   同族 → 真实独立模型，保留
 *   跨族/降级到别的系列 → 网关瞎猜，剔除
 * 一次约 14 token；只在目录刷新时执行，并缓存结果避免重复扣费。
 */
async function verifyIdentity(fetchImpl, url, key, model, signal) {
  const { id, transport } = model;
  // Media endpoints use different payloads and may create billable jobs. The
  // model-only probe is the last check for those endpoints.
  if (transport !== "responses" && transport !== "chat") return { ok: true, served: null };
  const probeUrl = transport === "chat" ? url.replace(/\/responses\/?$/, PROBE_PATH.chat) : url;
  // 尽量关闭或压低推理档位，避免 1-token 身份校验触发默认 high 思考白烧额度。
  const thinkingHint = transport === "responses"
    ? (model.explicitThinkingToggle
      ? { thinking: { type: "disabled" } }
      : (model.reasoning && Array.isArray(model.reasoningEfforts) && model.reasoningEfforts.includes("low")
        ? { reasoning: { effort: "low" } }
        : {}))
    : {};
  const body = transport === "chat"
    ? { model: id, messages: [{ role: "user", content: "hi" }], max_completion_tokens: 1 }
    : { model: id, input: "hi", max_output_tokens: 1, ...thinkingHint };
  let response;
  try {
    response = await fetchImpl(probeUrl, {
      method: "POST",
      headers: { ...attributionHeaders(), Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
  } catch {
    return { ok: true, served: null }; // 网络问题不判定为假模型
  }
  try {
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      // 404/UnsupportedModel：网关确实不认识这个名字 —— 剔除。
      if (response.status === 404 || /UnsupportedModel/i.test(text)) return { ok: false, served: null };
      // 401/403/408/429/5xx：凭据失效/限流/网关故障，问题不在「模型是否存在」——
      // 保留，避免把一次限流误判成假模型，整份目录被清空。
      return { ok: true, served: null };
    }
    const data = await response.json().catch(() => null);
    const served = String(data?.model ?? "");
    if (!served) return { ok: true, served: null };
    return { ok: servedMatches(id, served), served };
  } finally {
    try { await response.body?.cancel?.(); } catch { /* already consumed */ }
  }
}

/** 判断 served 回显是否确实是候选 ID 对应的模型（允许版本点号/连字符与 served 日期/构建后缀差异）。 */
export function servedMatches(candidate, served) {
  const norm = (id) => String(id ?? "").toLowerCase()
    .replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8}|\d{6}|\d{4})$/, "")
    .replace(/-ga$/, "")
    .replace(/(?<=\d)\.(?=\d)/g, "-");
  const c = norm(candidate);
  const servedNorm = norm(served);
  if (!c || !servedNorm) return false;
  if (c === servedNorm) return true;
  // 非对称后缀匹配：仅允许 served 在候选基础上追加「日期/快照构建尾段」
  // （如 -1214、-261017、-20261017、-2026-10-17、-261017-01），绝不允许跨次版本模糊回退
  // （glm-5 ↔ glm-5.3、deepseek-v4.1 → deepseek-v4）或跨规格回退（flash/pro）。
  if (!servedNorm.startsWith(`${c}-`)) return false;
  const tail = servedNorm.slice(c.length + 1);
  return /^(?:\d{4}|\d{6}|\d{8}|\d{4}-\d{2}-\d{2})(?:-[a-z0-9]+)?$/.test(tail);
}

async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

const BASE = (() => {
  const snapshot = builtin;
  if (!Array.isArray(snapshot?.models) || snapshot.models.length < 2) {
    throw new Error("内置模型目录至少需要两个模型");
  }
  // 展示名一律用共享规则现算：内置 JSON 的旧 name 写法不再生效。
  return deepFreeze({ ...snapshot, models: snapshot.models.map((model) => ({ ...model, name: displayName(model.id) })) });
})();

const DOC_FETCH_TIMEOUT_MS = 8_000;
const DOC_MAX_BYTES = 5 * 1024 * 1024;
const DOC_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

async function readTextBounded(response, maxBytes = DOC_MAX_BYTES) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await response.body?.cancel?.(); } catch { /* best effort */ }
    throw new Error(`doc response exceeds ${maxBytes} bytes`);
  }
  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`doc response exceeds ${maxBytes} bytes`);
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`doc response exceeds ${maxBytes} bytes`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { void reader.cancel().catch(() => {}); } catch { /* ignore */ }
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * 动态模型目录：
 *   权威候选池 = 内置快照 ∪ 官方文档抓取 ∪ 用户配置追加
 *   可用集     = 并发零 token 探测通过的名字
 *   最终目录   = 可用集（内置快照有精确规格的沿用，新发现的按家族推断）
 */
export class DynamicCatalog {
  #models;
  #rawModels;
  #fetch;
  #probeUrl;
  #ctx;
  #apiKeyCandidates;
  #pluginName;
  #overrides;
  #excludes;
  #logger;
  #docSources;
  #extraCandidates;
  #quota;
  #cacheFile;
  source = "builtin";
  syncedAt = null;
  lastError = null;
  docModelCount = 0;
  /** 身份校验缓存：候选 ID → { ok, served, at }，避免重复扣费。 */
  #verified = new Map();
  #verifyTtlMs = 6 * 60 * 60 * 1000;
  #docCache = null;
  #docTimeoutMs;
  #docMaxBytes;
  #docCacheTtlMs;
  #inflight = null;
  #queuedRefresh = null;
  #activeRun = null;
  #lastRunStatus = null;

  constructor({ ctx, probeUrl, apiKeyCandidates, pluginName, overrides = [], excludes = [], fetchImpl = globalThis.fetch, logger, docSources = DEFAULT_DOC_SOURCES, extraCandidates = [], quota = null, cacheFile = null, docTimeoutMs = DOC_FETCH_TIMEOUT_MS, docMaxBytes = DOC_MAX_BYTES, docCacheTtlMs = DOC_CACHE_TTL_MS }) {
    this.#ctx = ctx;
    this.#probeUrl = probeUrl;
    this.#apiKeyCandidates = apiKeyCandidates;
    this.#pluginName = pluginName;
    this.#overrides = overrides;
    this.#excludes = Array.isArray(excludes)
      ? excludes.map((s) => String(s).trim()).filter(Boolean)
      : [];
    this.#fetch = fetchImpl;
    this.#logger = logger;
    this.#docSources = docSources;
    this.#extraCandidates = extraCandidates;
    this.#quota = quota;
    this.#cacheFile = cacheFile ? String(cacheFile) : null;
    this.#docTimeoutMs = Number.isFinite(docTimeoutMs) && docTimeoutMs > 0 ? docTimeoutMs : DOC_FETCH_TIMEOUT_MS;
    this.#docMaxBytes = Number.isFinite(docMaxBytes) && docMaxBytes > 0 ? docMaxBytes : DOC_MAX_BYTES;
    this.#docCacheTtlMs = Number.isFinite(docCacheTtlMs) && docCacheTtlMs >= 0 ? docCacheTtlMs : DOC_CACHE_TTL_MS;
    // 优先加载上次成功刷新落盘的动态快照；仅在首次安装或缓存损坏时退回内置种子。
    const cached = loadCachedCatalog(this.#cacheFile);
    let initial;
    if (cached) {
      initial = cached.models;
      this.source = "cache";
      this.syncedAt = cached.syncedAt;
      // 重启复用 6 小时内磁盘快照的 servedModel 校验结果，避免每次重启对全部模型重打付费身份探测。
      const syncedMs = Date.parse(cached.syncedAt ?? "");
      const now = Date.now();
      if (Number.isFinite(syncedMs) && syncedMs <= now + 60_000 && now - syncedMs < this.#verifyTtlMs) {
        for (const model of cached.models) {
          if ((model.transport === "responses" || model.transport === "chat")
            && typeof model.servedModel === "string" && model.servedModel.trim()
            && servedMatches(model.id, model.servedModel)) {
            this.#verified.set(JSON.stringify([model.transport, model.id]), {
              ok: true,
              served: model.servedModel.trim(),
              at: syncedMs,
            });
          }
        }
      }
    } else {
      initial = BASE.models.map((model) => hydrateModel({ ...model, discovered: false }));
    }
    this.#rawModels = initial;
    // 初始快照同样要应用 excludes/overrides 与套餐多模态过滤：首次 refresh 若失败（无 Key、离线、
    // 探测无结论），用户配置的排除与覆盖也必须立刻生效 —— 旧代码只在 refresh()
    // 里应用，于是「refreshed 之前」的模型选择器会漏掉排除项、显示未覆盖的名字。
    const planType = this.#quota?.planType ?? null;
    this.#models = deepFreeze(sortModels(
      this.#applyConfig(initial).filter((model) => supportsMultimodal(planType, model.transport)),
    ));
  }

  /**
   * 应用用户配置：excludes 过滤 + overrides 浅合并。
   *
   * 构造函数与 refresh() **共用这一份实现**，不能各写一套规则 ——
   * 两份规则漂移时会出现「首次失败后退回内置快照，排除项又冒出来」这种
   * 难查的行为差异。返回新数组，不修改入参。
   */
  #applyConfig(models) {
    const kept = models.filter((model) => !this.#excludes.some((pattern) => pattern && (model.id === pattern || model.id.startsWith(pattern))));
    for (const override of this.#overrides) {
      if (!override?.id) continue;
      const at = kept.findIndex((model) => model.id === override.id);
      if (at >= 0) kept[at] = { ...kept[at], ...override };
    }
    return kept;
  }

  snapshot() {
    return {
      version: 1, source: this.source, syncedAt: this.syncedAt,
      models: this.#models, lastError: this.lastError, docModelCount: this.docModelCount,
    };
  }

  #currentPlanType() {
    return normalizePlanType(this.#quota?.planType ?? null);
  }

  #beginRun() {
    const run = { progressCompleted: 0, progressTotal: 0, probeRequests: 0, outcome: null };
    this.#activeRun = run;
    return run;
  }

  #finishRun(run, succeeded) {
    if (this.#activeRun !== run) return;
    this.#lastRunStatus = {
      outcome: succeeded ? "completed" : "failed",
      progressCompleted: run.progressCompleted,
      progressTotal: run.progressTotal,
      probeRequests: run.probeRequests,
    };
    this.#activeRun = null;
  }

  #recordImmediateFailure() {
    this.#lastRunStatus = {
      outcome: "failed",
      progressCompleted: 0,
      progressTotal: 0,
      probeRequests: 0,
    };
  }

  #probeFetchFor(run) {
    return (url, init) => {
      if (this.#activeRun === run) run.probeRequests += 1;
      return this.#fetch(url, init);
    };
  }

  #queueRefresh(signal, opts = {}) {
    if (!this.#queuedRefresh) {
      let resolveQueued;
      const promise = new Promise((resolve) => { resolveQueued = resolve; });
      this.#queuedRefresh = { signal, opts: { ...opts }, promise, resolve: resolveQueued };
    } else {
      if (signal) this.#queuedRefresh.signal = signal;
      this.#queuedRefresh.opts = { ...this.#queuedRefresh.opts, ...opts };
    }
    return this.#queuedRefresh;
  }

  /** 面板刷新状态：排队/探测中/完成、探测进度与真实探测请求次数。 */
  refreshStatus() {
    const queued = Boolean(this.#queuedRefresh);
    const active = this.#activeRun;
    const last = this.#lastRunStatus;
    const completed = active ? active.progressCompleted : (last?.progressCompleted ?? 0);
    const total = active ? active.progressTotal : (last?.progressTotal ?? 0);
    const state = queued ? "queued" : active ? "probing" : (last?.outcome ?? "idle");
    return {
      state,
      queued,
      probing: Boolean(active),
      completed: state === "completed",
      progress: progressSnapshot(completed, total),
      probeRequests: active ? active.probeRequests : (last?.probeRequests ?? 0),
    };
  }

  find(modelId) {
    return this.#models.find((model) => model.id === modelId);
  }

  /** 抓官方模型清单页（权威候选池 + 官方规格表）。单文档独立 8s 超时 + 5 MiB 上限 + 6 小时内存缓存。 */
  async #fetchDocCandidates(signal, { forceDocRefresh = false } = {}) {
    if (
      !forceDocRefresh
      && this.#docCache
      && this.#docCacheTtlMs > 0
      && Date.now() - this.#docCache.at < this.#docCacheTtlMs
    ) {
      return { ids: [...this.#docCache.ids], specs: new Map(this.#docCache.specs) };
    }
    const collected = new Set();
    const specs = new Map();
    for (const url of this.#docSources) {
      if (signal?.aborted) break;
      try {
        const timeout = AbortSignal.timeout(this.#docTimeoutMs);
        const docSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
        const response = await this.#fetch(url, {
          headers: { "user-agent": "Mozilla/5.0 (compatible; dsh-ark-agent-plan)" },
          signal: docSignal,
        });
        if (!response.ok) {
          try { await response.body?.cancel?.(); } catch { /* best effort */ }
          continue;
        }
        const html = await readTextBounded(response, this.#docMaxBytes);
        const ids = extractModelIds(html);
        for (const id of ids) collected.add(id);
        for (const [k, v] of extractDocModelSpecs(html)) {
          if (!specs.has(k)) specs.set(k, v);
        }
        if (collected.size > 0) break;
      } catch {
        // 文档站不可达、超时或超限时继续尝试下一个来源或使用内置快照
      }
    }
    const ids = preferCanonical([...collected].filter((id) => !NOISE.has(id)));
    if ((ids.length > 0 || specs.size > 0) && this.#docCacheTtlMs > 0) {
      this.#docCache = { at: Date.now(), ids: [...ids], specs: new Map(specs) };
    }
    return { ids, specs };
  }

  /**
   * 刷新目录。返回 true 表示目录发生变化。
   * 无 Key / 全部探测失败时保留上一份目录。
   */
  async refresh(signal, opts = {}) {
    if (typeof signal !== "function" && signal?.aborted) {
      this.lastError = "aborted";
      this.#recordImmediateFailure();
      return false;
    }
    if (this.#inflight) {
      // 套餐等级变化必须补跑一轮：在途刷新可能拿着旧套餐过滤，不能直接复用它。
      if (this.#currentPlanType() !== this.#inflight.planType) {
        return this.#queueRefresh(signal, opts).promise;
      }
      return this.#inflight.promise;
    }
    const run = this.#beginRun();
    const inflight = {
      promise: null,
      planType: this.#currentPlanType(),
      sourceSignal: signal,
      opts,
    };
    const task = this.#doRefresh(signal, opts, run, inflight).finally(() => {
      if (this.#inflight === inflight) {
        this.#inflight = null;
        this.#finishRun(run, run.outcome === "completed");
        if (this.#queuedRefresh) {
          const queued = this.#queuedRefresh;
          this.#queuedRefresh = null;
          this.refresh(queued.signal, queued.opts).then(queued.resolve, () => queued.resolve(false));
        }
      }
    });
    inflight.promise = task;
    this.#inflight = inflight;
    return task;
  }

  async #doRefresh(signalSource, opts = {}, run = null, inflight = null) {
    const signal = materializeAbortSignal(signalSource);
    if (signal?.aborted) { this.lastError = "aborted"; return false; }
    const key = await tryResolveApiKey(this.#ctx, this.#apiKeyCandidates, this.#pluginName);
    if (!key) { this.lastError = "missing-credential"; return false; }
    if (signal?.aborted) { this.lastError = "aborted"; return false; }

    const { ids: docCandidates, specs: docSpecs } = await this.#fetchDocCandidates(signal, opts);
    if (signal?.aborted) { this.lastError = "aborted"; return false; }
    this.docModelCount = docCandidates.length;

    // 套餐等级过滤：Small/Medium 不支持视频生成，隐藏 seedance 模型。
    const planType = this.#quota?.planType ?? null;
    const planTypeAtStart = normalizePlanType(planType);
    const known = new Map(BASE.models.map((model) => [model.id, model]));
    const knownByKey = new Map(BASE.models.map((model) => [modelKey(model.id), model]));
    const cachedSpecByKey = new Map();
    const cachedServedByKey = new Map();
    for (const model of this.#rawModels ?? this.#models) {
      const k = modelKey(model.id);
      if (k && typeof model.servedModel === "string" && model.servedModel.trim() && !cachedServedByKey.has(k)) {
        cachedServedByKey.set(k, model.servedModel.trim());
      }
      if (k && !knownByKey.has(k) && !cachedSpecByKey.has(k)) {
        cachedSpecByKey.set(k, {
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
          input: model.input,
          reasoning: model.reasoning,
          reasoningEfforts: model.reasoningEfforts,
          ...(model.defaultReasoningEffort ? { defaultReasoningEffort: model.defaultReasoningEffort } : {}),
          ...(model.rejectedReasoningEfforts ? { rejectedReasoningEfforts: model.rejectedReasoningEfforts } : {}),
        });
      }
    }
    // 候选池 = 内置种子 ∪ 动态快照已有模型 ∪ 语音模型 ∪ 官方文档 ∪ 用户追加。
    // 对文档里带日期或连字符版本的新模型（如 kimi-k3-1-pro-261024、glm-5-4-261123）同时派生
    // 无日期点分友好别名（kimi-k3.1-pro、glm-5.4）进入零 token 探测池，存活后按 modelKey
    // 优先友好别名折叠去重，无需手写内置清单或 NOISE 列表即可自动发现并适配新模型。
    const seenIds = new Set();
    const baseKeys = new Set();
    const ids = [];
    const explicitIds = new Set([
      ...this.#extraCandidates,
      ...this.#overrides.map((o) => o?.id).filter(Boolean),
    ]);
    const addCandidate = (id) => {
      if (!id || seenIds.has(id)) return;
      seenIds.add(id);
      ids.push(id);
    };
    const addPrimary = (id, { exactOnly = false, lockKey = false } = {}) => {
      if (!id || seenIds.has(id)) return;
      const key = modelKey(id);
      if (!exactOnly && baseKeys.has(key)) return;
      if (lockKey) baseKeys.add(key);
      // 若已有缓存模型是连字符版本（如旧快照里的 glm-5-4），同时派生点分别名 glm-5.4 参与探测升级。
      const alias = exactOnly ? null : friendlyAliasOf(id);
      if (alias) addCandidate(alias);
      addCandidate(id);
    };
    for (const model of BASE.models) addPrimary(model.id, { lockKey: true });
    for (const model of this.#rawModels ?? this.#models) addPrimary(model.id);
    for (const id of PLAN_SPEECH_MODELS) addPrimary(id, { lockKey: true });
    // 用户显式配置的 extraModels / overrides 按精确 id 去重，不被同 modelKey 的内置项吞掉。
    for (const id of explicitIds) {
      addPrimary(id, { exactOnly: true });
    }
    // 同一 modelKey 的多个文档候选（如 undated + dated）一并入池，让友好别名与带日期原 ID 都能按优先级探测。
    for (const id of docCandidates) {
      const key = modelKey(id);
      if (baseKeys.has(key)) continue;
      const alias = friendlyAliasOf(id);
      if (alias) addCandidate(alias);
      addCandidate(id);
    }
    // 构建未应用用户 overrides/excludes/planType 的原始规格列表，用于离线缓存落盘；
    // 仅在文档不可达（docSpec 缺失）时才回落 cachedSpecByKey，防止旧缓存压制最新官方文档。
    const rawDescribed = ids.map((id) => {
      const k = modelKey(id);
      const docSpec = docSpecs.get(k) ?? null;
      const baseKnown = known.get(id) ?? knownByKey.get(k) ?? (docSpec ? undefined : cachedSpecByKey.get(k));
      const cachedServed = cachedServedByKey.get(k);
      const knownWithServed = cachedServed && !docSpec?.id
        ? { ...(baseKnown ?? {}), servedModel: cachedServed }
        : baseKnown;
      return describeModel(id, knownWithServed, docSpec);
    });
    const rawById = new Map(rawDescribed.map((m) => [m.id, m]));
    const configured = this.#applyConfig(rawDescribed)
      .filter((model) => supportsMultimodal(planType, model.transport));
    const isSpeech = (model) => model.transport === "audio" || model.transport === "asr";
    const candidates = configured.filter((model) => !isSpeech(model));
    const speech = configured.filter((model) => isSpeech(model)
      && (PLAN_SPEECH_MODELS.includes(model.id)
        || this.#extraCandidates.includes(model.id)
        || this.#overrides.some((entry) => entry?.id === model.id)));

    if (run) {
      run.progressTotal = candidates.length;
      run.progressCompleted = 0;
    }
    const probeFetch = this.#probeFetchFor(run);
    const verdicts = await pool(candidates, 8, async (model) => {
      try {
        return await probeModel(probeFetch, this.#probeUrl, key, model, signal);
      } finally {
        if (run && this.#activeRun === run) run.progressCompleted += 1;
      }
    });
    // 刷新超时/取消：绝不把半途探测的结果覆盖进目录。
    if (signal?.aborted) {
      this.lastError = "目录刷新已中止（超时或取消）";
      return false;
    }
    const rawAlive = [];
    const unknown = [];
    candidates.forEach((model, index) => {
      if (verdicts[index] === true) rawAlive.push(model);
      else if (verdicts[index] === null) unknown.push(model);
    });
    // 探测通过后按 modelKey 分组：优先校验无日期友好别名；若该别名身份校验失败（模糊回退），
    // 再回落校验同组带日期的原始模型 ID；用户显式配置的 extraModels/overrides 独立分组保留。
    const aliveGroups = new Map();
    for (const model of rawAlive) {
      const k = explicitIds.has(model.id) ? `explicit:${model.id}` : modelKey(model.id);
      const list = aliveGroups.get(k) ?? [];
      list.push(model);
      aliveGroups.set(k, list);
    }
    const orderedGroups = [...aliveGroups.values()].map((group) =>
      group.slice().sort((a, b) => candidateRank(a.id) - candidateRank(b.id) || dateRankOf(b.id) - dateRankOf(a.id)));
    const alive = orderedGroups.map((group) => group[0]);
    if (alive.length === 0) {
      this.lastError = unknown.length > 0
        ? `探测无结论（${unknown.length} 个候选全部无法判定，可能是凭据失效、限流或网关故障）`
        : "探测全部失败";
      return false;
    }

    // 二级校验：探测通过 ≠ 真实模型（网关会模糊回退到别的模型）。
    // 用极小成本调用拿 served 回显，剔除「网关瞎猜」的候选。
    const now = Date.now();
    const checkOne = async (model) => {
      if (signal?.aborted) return { model, ok: false, served: null };
      const cacheKey = JSON.stringify([model.transport, model.id]);
      const cached = this.#verified.get(cacheKey);
      if (cached && now - cached.at < this.#verifyTtlMs) return { model, ...cached };
      const result = await verifyIdentity(probeFetch, this.#probeUrl, key, model, signal);
      if (!signal?.aborted && (result.served !== null || result.ok === false)) {
        this.#verified.set(cacheKey, { ...result, at: now });
      }
      return { model, ...result };
    };
    const overriddenNames = new Set(
      this.#overrides
        .filter((o) => o?.id && typeof o.name === "string" && o.name.trim() !== "")
        .map((o) => o.id),
    );
    const applyServed = (model, served) => {
      const resolvedServed = (typeof served === "string" && served.trim())
        ? served.trim()
        : model.servedModel;
      if (!resolvedServed) return model;
      const next = { ...model, servedModel: resolvedServed };
      if (!overriddenNames.has(model.id)) {
        next.name = formatModelDisplayName(model.id, resolvedServed);
      }
      return next;
    };
    const rejected = [];
    const groupResults = await pool(orderedGroups, 8, async (group) => {
      for (const candidate of group) {
        if (signal?.aborted) return null;
        const entry = await checkOne(candidate);
        if (entry.ok) return applyServed(entry.model, entry.served);
        rejected.push(`${entry.model.id}→${entry.served ?? "?"}`);
      }
      return null;
    });
    if (signal?.aborted) {
      this.lastError = "目录身份校验已中止（超时或取消）";
      return false;
    }
    const confirmed = groupResults.filter(Boolean);

    // A-H6：部分限流/瞬断时，unknown 候选**仅保留先前已在目录中的模型**，
    // 新发现但探测无结论的文档候选绝不绕过身份校验直接发布进选择器。
    const previouslyKnownIds = new Set(this.#models.map((model) => model.id));
    const confirmedKeys = new Set(confirmed.map((model) => modelKey(model.id)));
    const retainedUnknown = unknown.filter((model) => previouslyKnownIds.has(model.id) && !confirmedKeys.has(modelKey(model.id)));

    // 全部候选身份校验被拒（网关瞬时错路由）时保留上一份可用目录，防止目录被清空成仅剩语音模型。
    if (confirmed.length === 0 && retainedUnknown.length === 0) {
      this.lastError = `身份校验全部未通过（剔除 ${rejected.length} 个候选），保留上一份目录`;
      return false;
    }

    // 套餐在探测/身份校验期间发生变化：不提交按旧套餐过滤的目录，排队补跑一轮。
    if (this.#currentPlanType() !== planTypeAtStart) {
      if (!this.#queuedRefresh) this.#queueRefresh(inflight?.sourceSignal, inflight?.opts);
      return false;
    }

    // 新增模型按家族推断；内置快照里的精确规格优先。
    // excludes/overrides 统一走 #applyConfig，与构造函数保持同一份规则。
    const models = sortModels([...confirmed, ...speech, ...retainedUnknown]);
    // 落盘保存未叠加用户 overrides 的原始模型清单，防止删除 override/exclude 后旧值残留；
    // 同步保留实测到的 servedModel，确保重启后 DeepSeek 等模型立即展示最新版本号。
    const rawModelsToSave = sortModels(
      [...confirmed, ...speech, ...retainedUnknown].map((m) => {
        const base = rawById.get(m.id) ?? m;
        if (!m.servedModel) return base;
        return {
          ...base,
          servedModel: m.servedModel,
          name: formatModelDisplayName(base.id, m.servedModel),
        };
      }),
    );

    const next = deepFreeze(models);
    const signature = (list) => list.map((model) => canonicalJson(model)).join("|");
    const changed = signature(next) !== signature(this.#models);
    this.#models = next;
    this.#rawModels = rawModelsToSave;
    this.source = docCandidates.length > 0 ? "docs+probe" : "probe";
    this.syncedAt = new Date().toISOString();
    this.lastError = null;
    saveCachedCatalog(this.#cacheFile, {
      version: 1,
      source: this.source,
      syncedAt: this.syncedAt,
      models: rawModelsToSave,
    }, this.#logger);
    this.#logger?.info?.(
      `${this.#pluginName}: 模型目录已刷新 → ${models.length} 个可用模型` +
      `（官方清单候选 ${docCandidates.length}，探测存活 ${alive.length}，身份校验剔除 ${rejected.length}，不确定 ${unknown.length}` +
      (planType ? `；套餐 ${planType}` : "") + `）`
      + (rejected.length ? `；剔除的回退模型：${rejected.join("、")}` : ""),
    );
    if (run && this.#activeRun === run) run.outcome = "completed";
    return changed;
  }
}

export { BASE as BUILTIN_CATALOG, DEFAULT_DOC_SOURCES, describeModel };
