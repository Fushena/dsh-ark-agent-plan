import { INVALID_CREDENTIAL_CODE, LlmError } from "@deepseek-ai/dsh-llm";
import * as credentialsModule from "@deepseek-ai/dsh-credentials";

const { credentialRef } = credentialsModule;
const LEGAL_API_KEY = /^[\x21-\x7E]+$/;
const CREDENTIAL_REF_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isValidCredentialRef(ref) {
  if (typeof ref !== "string" || ref === "") return false;
  if (typeof credentialsModule.isCredentialRefName === "function") {
    return credentialsModule.isCredentialRefName(ref);
  }
  return CREDENTIAL_REF_RE.test(ref);
}

function normalizeKey(raw) {
  if (typeof credentialsModule.normalizeApiKey === "function") {
    return credentialsModule.normalizeApiKey(raw);
  }
  const value = raw.trim();
  if (value.length === 0) return { ok: false, reason: "empty" };
  if (!LEGAL_API_KEY.test(value)) return { ok: false, reason: "illegalCharacters" };
  return { ok: true, value };
}

function assertUsableApiKey(raw, pluginName, ref) {
  const checked = normalizeKey(raw);
  if (checked.ok) return checked.value;
  throw new LlmError(
    checked.reason === "empty"
      ? `${pluginName}: the API key resolved from ${ref} is blank; set ${ref} to the raw key (the web Models page writes it) or export it in the launching environment`
      : `${pluginName}: the API key resolved from ${ref} contains characters no HTTP header can carry; set ${ref} to the raw key alone (the web Models page writes it)`,
    INVALID_CREDENTIAL_CODE,
  );
}

/**
 * 凭据解析：DSH 凭据服务 → 环境变量。每次调用重新解析（改 Key 不用重启）。
 * 候选名按顺序尝试：配置首选 + Agent Plan 常见别名。
 */
export async function resolveApiKey(ctx, candidates, pluginName) {
  const service = ctx?.get?.("credentials") ?? ctx?.credentials;
  for (const ref of candidates) {
    if (typeof ref !== "string") continue;
    const name = ref.trim();
    if (name === "") continue;
    let stored;
    if (service && isValidCredentialRef(name)) {
      try {
        const hit = await service.resolve(credentialRef(name));
        stored = hit?.value;
      } catch { /* 非法引用或读取失败继续查 env / 下一候选 */ }
    }
    const envVal = process.env[name];
    const raw = (typeof stored === "string" && stored.trim() !== "") ? stored : envVal;
    if (typeof raw === "string" && raw.trim() !== "") {
      return assertUsableApiKey(raw, pluginName, name);
    }
  }
  throw new LlmError(
    `${pluginName}: 缺少 API Key（已尝试 ${candidates.join(" / ")}）。请在 Settings → Models 中为该 provider 配置凭据，或导出同名环境变量。`,
    "MISSING_CREDENTIAL",
  );
}

/** 软解析：拿不到 Key 返回 undefined，不抛错（目录刷新/探测等后台任务用）。 */
export async function tryResolveApiKey(ctx, candidates, pluginName) {
  try {
    return await resolveApiKey(ctx, candidates, pluginName);
  } catch {
    return undefined;
  }
}
