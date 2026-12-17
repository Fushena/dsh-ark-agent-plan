/**
 * 插件页 API Key 安全凭据路由：严格通过宿主 `ctx.credentials` 读写，全程不回传、不落日志明文。
 *
 * 安全边界：
 * - 仅允许读写本插件配置白名单内的 credential ref（拒绝任意环境变量/凭据名注入）；
 * - 仅调用 `describe()` 读取状态，不调用 `resolve()`，已配置项一律返回固定长度掩码 `"••••••••••••"`
 *   （连字符数与首尾字符都不经 HTTP 暴露）；
 * - `POST` 强制 `application/json` 与 8 KiB 请求体上限，按 DSH 统一规则校验 API Key 合法字符；
 * - 捕获异常时绝不拼接或记录用户输入值。
 */
import { credentialRef } from "@deepseek-ai/dsh-credentials";

export const CREDENTIAL_REF_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const MASKED_PLACEHOLDER = "••••••••••••";
const LEGAL_API_KEY_RE = /^[\x21-\x7E]+$/;
const MAX_KEY_LENGTH = 512;
const MAX_BODY_BYTES = 8 * 1024;

function writeJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

/** 校验用户输入的 API Key，按 DSH 统一规则拦截误粘引号、Bearer、ENV=VAL 与非法字符。 */
export function validateApiKeyValue(raw) {
  if (typeof raw !== "string") {
    return { ok: false, code: "empty", error: "请输入 API Key" };
  }
  const value = raw.trim();
  if (value.length === 0) {
    return { ok: false, code: "empty", error: "API Key 不能为空" };
  }
  if (value.length > MAX_KEY_LENGTH) {
    return { ok: false, code: "too_long", error: "API Key 长度超出允许范围" };
  }
  if (
    (value.startsWith("\"") && value.endsWith("\""))
    || (value.startsWith("'") && value.endsWith("'"))
    || (value.startsWith("`") && value.endsWith("`"))
  ) {
    return { ok: false, code: "wrapped_quotes", error: "请只粘贴 API Key 本身，不要包含引号" };
  }
  if (/^bearer\s+/i.test(value)) {
    return { ok: false, code: "bearer_prefix", error: "请只粘贴 API Key 本身，不要包含 Bearer 前缀" };
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*=(?!=*$)/.test(value)) {
    return { ok: false, code: "env_assignment", error: "请只填写 API Key 值，不要包含变量名和等号" };
  }
  if (!LEGAL_API_KEY_RE.test(value)) {
    return { ok: false, code: "illegal_characters", error: "API Key 仅允许可见 ASCII 字符，不能包含空格、换行或中文" };
  }
  return { ok: true, value };
}

/** 规范化并去重本插件允许在插件页管理的凭据项白名单。 */
export function normalizeCredentialEntries(entries) {
  const seen = new Map();
  const out = [];
  for (const raw of Array.isArray(entries) ? entries : []) {
    const ref = typeof raw?.ref === "string" ? raw.ref.trim() : "";
    if (!ref || !CREDENTIAL_REF_RE.test(ref)) continue;
    const existing = seen.get(ref);
    if (existing) {
      if (raw.required) existing.required = true;
      continue;
    }
    const item = {
      id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : ref,
      ref,
      kind: typeof raw.kind === "string" && raw.kind.trim() ? raw.kind.trim() : "primary",
      required: Boolean(raw.required),
    };
    seen.set(ref, item);
    out.push(item);
  }
  return out;
}

function normalizeSource(source) {
  if (typeof source !== "string" || !source.trim()) return null;
  const low = source.trim().toLowerCase();
  if (low === "file") return "file";
  if (low === "env") return "env";
  if (low.includes("dotenv") || low.includes(".env")) return "dotenv";
  return "other";
}

function credentialsOf(ctx) {
  return ctx?.get?.("credentials") ?? ctx?.credentials;
}

async function describeEntry(creds, entry) {
  const canWriteMethods = typeof creds?.set === "function" && typeof creds?.unset === "function";
  if (!creds) {
    return { ...entry, configured: false, writable: false, canClear: false, source: null, masked: null };
  }
  if (typeof creds.describe === "function") {
    try {
      const info = await creds.describe(credentialRef(entry.ref));
      const configured = Boolean(info?.configured);
      const source = configured ? normalizeSource(info?.source) : null;
      const writable = Boolean(info?.writable && canWriteMethods);
      const canClear = Boolean(writable && configured && source !== "env" && source !== "dotenv");
      return {
        ...entry,
        configured,
        writable,
        canClear,
        source,
        // 严格不允许明文：一律返回固定占位掩码，不暴露字符内容与长度。
        masked: configured ? MASKED_PLACEHOLDER : null,
      };
    } catch {
      return { ...entry, configured: false, writable: false, canClear: false, source: null, masked: null };
    }
  }
  // 兼容缺少 describe() 的旧宿主/极简测试桩：仅判断布尔存在性，绝不保留或输出值。
  if (typeof creds.resolve === "function") {
    try {
      const resolved = await creds.resolve(credentialRef(entry.ref));
      const configured = typeof resolved?.value === "string" && resolved.value.trim() !== "";
      const source = configured ? normalizeSource(resolved?.source) : null;
      const canClear = Boolean(canWriteMethods && configured && source !== "env" && source !== "dotenv");
      return {
        ...entry,
        configured,
        writable: canWriteMethods,
        canClear,
        source,
        masked: configured ? MASKED_PLACEHOLDER : null,
      };
    } catch { /* fall through */ }
  }
  return { ...entry, configured: false, writable: canWriteMethods, canClear: false, source: null, masked: null };
}

/** 读取有大小上限的 JSON 请求体；兼容真实 IncomingMessage 与测试桩。 */
export async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  if (req && typeof req.body === "object" && req.body !== null && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  const declared = Number(req?.headers?.["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw Object.assign(new Error("payload too large"), { status: 413, code: "payload_too_large" });
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.length;
    if (total > maxBytes) {
      throw Object.assign(new Error("payload too large"), { status: 413, code: "payload_too_large" });
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw Object.assign(new Error("invalid json"), { status: 400, code: "invalid_json" });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw Object.assign(new Error("invalid json object"), { status: 400, code: "invalid_json" });
  }
  return parsed;
}

function isJsonContentType(req) {
  const raw = req?.headers?.["content-type"];
  if (typeof raw !== "string") return false;
  return raw.split(";")[0].trim().toLowerCase() === "application/json";
}

/** 处理 `GET / POST / DELETE .../credentials`（调用方需先通过同源路由守卫）。 */
export async function handleCredentialRoute({ req, res, url, ctx, entries, onChanged, logger, pluginName }) {
  const allowed = normalizeCredentialEntries(entries);
  const byRef = new Map(allowed.map((entry) => [entry.ref, entry]));
  const creds = credentialsOf(ctx);
  const method = String(req?.method || "GET").toUpperCase();

  if (method === "GET") {
    const items = await Promise.all(allowed.map((entry) => describeEntry(creds, entry)));
    return writeJson(res, 200, { ok: true, items });
  }

  if (method === "POST") {
    if (!isJsonContentType(req)) {
      return writeJson(res, 415, { ok: false, code: "unsupported_media_type", error: "Content-Type 必须为 application/json" });
    }
    let body;
    try {
      body = await readJsonBody(req, MAX_BODY_BYTES);
    } catch (error) {
      const status = error?.status === 413 ? 413 : 400;
      const code = error?.code || "invalid_json";
      return writeJson(res, status, {
        ok: false,
        code,
        error: status === 413 ? "请求体过大" : "请求格式错误",
      });
    }
    const ref = typeof body.ref === "string" ? body.ref.trim() : "";
    if (!ref || !byRef.has(ref)) {
      return writeJson(res, 400, { ok: false, code: "invalid_ref", error: "不允许修改该凭据项" });
    }
    const check = validateApiKeyValue(body.value);
    if (!check.ok) {
      return writeJson(res, 400, { ok: false, code: check.code, error: check.error });
    }
    if (!creds || typeof creds.set !== "function") {
      return writeJson(res, 501, { ok: false, code: "read_only", error: "当前 DSH 凭据服务不支持写入" });
    }
    try {
      await creds.set(credentialRef(ref), check.value);
    } catch {
      // 绝不记录用户输入值或可能包含输入的原始异常文本。
      logger?.warn?.(`${pluginName}: 保存凭据 ${ref} 失败`);
      return writeJson(res, 500, { ok: false, code: "store_failed", error: "保存凭据失败，请检查 DSH 凭据存储权限" });
    }
    try { onChanged?.(ref, "set"); } catch { /* best effort */ }
    const items = await Promise.all(allowed.map((entry) => describeEntry(creds, entry)));
    const item = items.find((entry) => entry.ref === ref) ?? null;
    return writeJson(res, 200, { ok: true, item, items });
  }

  if (method === "DELETE") {
    let ref = url?.searchParams?.get("ref")?.trim() ?? "";
    if (!ref && isJsonContentType(req)) {
      try {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        ref = typeof body.ref === "string" ? body.ref.trim() : "";
      } catch (error) {
        const status = error?.status === 413 ? 413 : 400;
        return writeJson(res, status, {
          ok: false,
          code: error?.code || "invalid_json",
          error: status === 413 ? "请求体过大" : "请求格式错误",
        });
      }
    }
    if (!ref || !byRef.has(ref)) {
      return writeJson(res, 400, { ok: false, code: "invalid_ref", error: "不允许修改该凭据项" });
    }
    if (!creds || typeof creds.unset !== "function") {
      return writeJson(res, 501, { ok: false, code: "read_only", error: "当前 DSH 凭据服务不支持清除" });
    }
    try {
      await creds.unset(credentialRef(ref));
    } catch {
      logger?.warn?.(`${pluginName}: 清除凭据 ${ref} 失败`);
      return writeJson(res, 500, { ok: false, code: "store_failed", error: "清除凭据失败，请检查 DSH 凭据存储权限" });
    }
    try { onChanged?.(ref, "unset"); } catch { /* best effort */ }
    const items = await Promise.all(allowed.map((entry) => describeEntry(creds, entry)));
    const item = items.find((entry) => entry.ref === ref) ?? null;
    return writeJson(res, 200, { ok: true, item, items });
  }

  return writeJson(res, 405, { ok: false, code: "method_not_allowed", error: "method not allowed" });
}
