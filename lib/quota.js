/**
 * 火山方舟 Agent Plan 额度查询（5 小时 / 周 / 月）。
 *
 * 完全脱离 dsh-chrome-bridge 与浏览器 Cookie：
 *   - 调用火山方舟官方管控面 OpenAPI `GetAFPUsage`（以及按需补齐 `GetPersonalPlan`），
 *     端点 https://ark.cn-beijing.volcengineapi.com/?Action=GetAFPUsage&Version=2024-01-01，
 *     统一走 Volcengine Signature V4（HMAC-SHA256）签名。
 *   - 鉴权优先级：
 *     1) 静态 AccessKey（VOLCENGINE_ACCESS_KEY_ID + VOLCENGINE_SECRET_ACCESS_KEY，无浏览器永久直连）；
 *     2) 官方火山引擎 OAuth 2.0 PKCE 授权会话（临时 STS + refresh_token 长期静默自动续期）。
 */
import {
  VOLC_ARK_OPENAPI_HOST,
  VOLC_ARK_REGION,
  VOLC_ARK_SERVICE,
  VOLC_ARK_VERSION,
  VolcOAuthAuth,
  resolveStaticVolcAccessKey,
  signVolcRequest,
} from "./volc-auth.js";

const ACTION_GET_AFP_USAGE = "GetAFPUsage";
const ACTION_GET_PERSONAL_PLAN = "GetPersonalPlan";

/** 构造请求超时信号，并与外部生命周期信号合并（dispose 时立刻中断在途 fetch）。 */
function combineTimeoutSignal(timeoutMs, signal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function classifyOpenApiError(status, code, message) {
  const codeStr = String(code ?? "");
  const msgStr = String(message ?? "");
  if (
    /SecurityTokenExpired|TokenExpired|ExpiredToken|InvalidSecurityToken|InvalidSessionToken/i.test(codeStr)
    || /security token.*expired|token.*expired/i.test(msgStr)
  ) {
    return "AUTH_EXPIRED";
  }
  if (
    status === 401
    || /InvalidAccessKey|SignatureDoesNotMatch|Unauthorized|InvalidCredential|AccessKeyIdNotFound/i.test(codeStr)
  ) {
    return "AUTH_INVALID";
  }
  return "API_ERROR";
}

/**
 * 调用火山方舟官方 OpenAPI（Volcengine Signature V4）。
 * 支持永久 AK/SK 或 OAuth 临时 STS（自动附带 X-Security-Token）。
 */
export async function callArkOpenApi({
  fetchImpl = globalThis.fetch,
  creds,
  action,
  body = {},
  host = VOLC_ARK_OPENAPI_HOST,
  region = VOLC_ARK_REGION,
  timeoutMs = 20_000,
  signal,
}) {
  const bodyJson = typeof body === "string" ? body : JSON.stringify(body ?? {});
  const signed = signVolcRequest({
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
    sessionToken: creds.sessionToken || "",
    method: "POST",
    host,
    pathname: "/",
    query: { Action: action, Version: VOLC_ARK_VERSION },
    body: bodyJson,
    region,
    service: VOLC_ARK_SERVICE,
  });

  const response = await fetchImpl(signed.url, {
    method: "POST",
    redirect: "error",
    headers: signed.headers,
    body: bodyJson,
    signal: combineTimeoutSignal(timeoutMs, signal),
  });
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    const err = new Error(`方舟 OpenAPI ${action} 返回非 JSON（HTTP ${response.status}）`);
    err.kind = response.status === 401 ? "AUTH_INVALID" : "API_ERROR";
    throw err;
  }

  const metaErr = payload?.ResponseMetadata?.Error;
  if (metaErr) {
    const code = String(metaErr.Code ?? "");
    const message = String(metaErr.Message ?? "").trim();
    const err = new Error(`方舟 OpenAPI ${action} 错误：${code}${message ? ` ${message}` : ""}`.trim());
    err.apiCode = code;
    err.kind = classifyOpenApiError(response.status, code, message);
    throw err;
  }
  if (!response.ok) {
    const err = new Error(`方舟 OpenAPI ${action} 失败（HTTP ${response.status}）`);
    err.kind = classifyOpenApiError(response.status, "", text);
    throw err;
  }
  if (!payload?.Result) {
    const err = new Error(`方舟 OpenAPI ${action} 未返回 Result`);
    err.kind = "API_ERROR";
    throw err;
  }
  return payload.Result;
}

/**
 * 通过官方 OpenAPI `GetAFPUsage` 拉取 Agent Plan 额度。
 * 若结果缺少 PlanType，尽力再查一次 `GetPersonalPlan` 补齐档位名称。
 */
export async function fetchUsageOpenApi({
  fetchImpl = globalThis.fetch,
  creds,
  host = VOLC_ARK_OPENAPI_HOST,
  region = VOLC_ARK_REGION,
  timeoutMs = 20_000,
  signal,
}) {
  const result = await callArkOpenApi({
    fetchImpl,
    creds,
    action: ACTION_GET_AFP_USAGE,
    body: {},
    host,
    region,
    timeoutMs,
    signal,
  });
  if (!result?.PlanType) {
    try {
      const plan = await callArkOpenApi({
        fetchImpl,
        creds,
        action: ACTION_GET_PERSONAL_PLAN,
        body: { Plan: "AgentPlan" },
        host,
        region,
        timeoutMs: Math.min(timeoutMs, 10_000),
        signal,
      });
      if (plan?.PlanType) {
        return { ...result, PlanType: plan.PlanType };
      }
    } catch { /* 补齐档位失败不影响 AFP 窗口展示 */ }
  }
  return result;
}

const WINDOWS = Object.freeze([
  { key: "fiveHour", field: "AFPFiveHour", label: "近 5 小时", short: "5小时", spanMs: 5 * 3600_000 },
  { key: "weekly", field: "AFPWeekly", label: "近一周", short: "周", spanMs: 7 * 86400_000 },
  { key: "monthly", field: "AFPMonthly", label: "近一月", short: "月", spanMs: 30 * 86400_000 },
]);

/** 把网关返回的 AFP 用量归一化成 UI 直接可用的结构。 */
export function normalizeUsage(result) {
  const planType = String(result?.PlanType ?? "");
  const windows = [];
  for (const spec of WINDOWS) {
    const bucket = result?.[spec.field];
    if (!bucket) continue;
    const quota = Number(bucket.Quota) || 0;
    const used = Number(bucket.Used) || 0;
    const rawReset = Number(bucket.ResetTime);
    const resetMs = rawReset >= 1e9 && rawReset < 1e11 ? rawReset * 1000 : rawReset;
    const resetAt = resetMs > 0 && Number.isFinite(new Date(resetMs).getTime()) ? resetMs : undefined;
    windows.push({
      key: spec.key,
      label: spec.label,
      short: spec.short,
      quota,
      used,
      remaining: Math.max(0, quota - used),
      percentUsed: quota > 0 ? Math.min(100, (used / quota) * 100) : 0,
      resetAt: resetAt || undefined,
    });
  }
  return { planType, windows, fetchedAt: Date.now(), hasReward: Boolean(result?.HasReward) };
}

/** 把剩余毫秒格式化成「3小时25分钟」这种中文短格式。 */
export function formatRemaining(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "已重置";
  const totalMinutes = Math.floor(ms / 60_000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}天${hours}小时` : `${days}天`;
  if (hours > 0) return minutes > 0 ? `${hours}小时${minutes}分钟` : `${hours}小时`;
  if (minutes > 0) return `${minutes}分钟`;
  return "不到1分钟";
}

/** 人类可读数字：1,199 / 1万 / 3.5万。 */
export function formatCredits(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  if (number >= 10_000) {
    const wan = number / 10_000;
    const text = wan >= 10 ? Math.round(wan).toString() : (Math.round(wan * 100) / 100).toString();
    return `${text}万`;
  }
  if (number >= 1_000) return Math.round(number).toLocaleString("zh-CN");
  return String(Math.round(number * 1000) / 1000);
}

/**
 * 额度服务：持有最近一次成功抓取的结果，供 UI 与工具调用。
 * 任何失败都不抛出，返回带 error 的对象，保证插件主体不受影响。
 */
export class ArkQuota {
  #ctx;
  #fetch;
  #logger;
  #oauth;
  #ownsOAuth = false;
  #accessKeyIdEnv;
  #accessKeySecretEnv;
  #openApiHost;
  #region;
  #cache = null;
  #lastError = null;
  #lastAuthMode = "none";
  #inflight = null;
  #ttlMs;
  /**
   * 本地 AFP 记账账本：在两次服务端同步之间，用每次推理的 token 消耗估算 AFP。
   * 服务端同步成功时用真实值覆盖（消除估算漂移）；窗口过期自动清零。
   */
  #ledger = null;
  /** 失败退避：连续失败后暂缓后台自动轮询，手动刷新可绕过。 */
  #failures = 0;
  #nextAttemptAt = 0;
  /** A4：刷新任务单调序号，晚到的旧响应不得覆盖新缓存/回滚账本。 */
  #seq = 0;
  #afpPricing = null;
  #afpPerCny = 1;
  #abortController = new AbortController();
  #externalSignal = null;
  #onExternalAbort = null;
  #disposed = false;

  constructor({
    ctx = null,
    fetchImpl = globalThis.fetch,
    logger,
    ttlMs = 60_000,
    afpPricing,
    afpPerCny,
    signal,
    oauth = null,
    accessKeyIdEnv = "VOLCENGINE_ACCESS_KEY_ID",
    accessKeySecretEnv = "VOLCENGINE_SECRET_ACCESS_KEY",
    openApiHost = VOLC_ARK_OPENAPI_HOST,
    region = VOLC_ARK_REGION,
    onAuthorized = null,
  } = {}) {
    this.#ctx = ctx;
    this.#fetch = fetchImpl;
    this.#logger = logger;
    this.#ttlMs = ttlMs;
    this.#accessKeyIdEnv = accessKeyIdEnv;
    this.#accessKeySecretEnv = accessKeySecretEnv;
    this.#openApiHost = openApiHost;
    this.#region = region;
    if (oauth) {
      this.#oauth = oauth;
    } else {
      this.#ownsOAuth = true;
      this.#oauth = new VolcOAuthAuth({
        fetchImpl,
        logger,
        onSuccess: async () => {
          if (this.#disposed) return;
          const res = await this.refresh({ force: true, bypassBackoff: true });
          if (typeof onAuthorized === "function") {
            Promise.resolve(onAuthorized(res)).catch(() => {});
          }
        },
      });
    }
    if (afpPricing && typeof afpPricing === "object") this.#afpPricing = afpPricing;
    if (Number.isFinite(afpPerCny) && afpPerCny > 0) this.#afpPerCny = afpPerCny;
    if (signal) {
      this.#externalSignal = signal;
      if (signal.aborted) {
        this.dispose();
      } else {
        this.#onExternalAbort = () => {
          this.dispose();
        };
        signal.addEventListener("abort", this.#onExternalAbort, { once: true });
      }
    }
  }

  /** 停止额度服务：中止所有在途请求并关闭 OAuth 回环服务器。 */
  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#ownsOAuth) this.#oauth.dispose();
    if (this.#externalSignal && this.#onExternalAbort) {
      this.#externalSignal.removeEventListener("abort", this.#onExternalAbort);
      this.#onExternalAbort = null;
    }
    this.#abortController.abort(
      this.#externalSignal?.aborted ? this.#externalSignal.reason : new DOMException("Disposed", "AbortError"),
    );
  }

  get #signal() {
    return this.#abortController.signal;
  }

  get oauth() {
    return this.#oauth;
  }

  #fresh(age) {
    return age >= 0 && age < this.#ttlMs;
  }

  /** 最近一次结果（可能为空）。stale=true 表示已过期但仍在展示。 */
  peek() {
    if (!this.#cache) return { ok: false, error: this.#lastError ?? "尚未获取", stale: true };
    const age = Date.now() - this.#cache.fetchedAt;
    return { ...this.#applyLedger(this.#cache), ok: true, stale: !this.#fresh(age), age };
  }

  /** 当前套餐等级（small/medium/large/max），未同步时返回 null。 */
  get planType() {
    return this.#cache?.planType ?? null;
  }

  /** 是否已具备任意一种无 Cookie 额度鉴权（静态 AK/SK 或 OAuth 会话）。 */
  async hasCredentials() {
    const staticAk = await resolveStaticVolcAccessKey(this.#ctx, {
      accessKeyIdEnv: this.#accessKeyIdEnv,
      accessKeySecretEnv: this.#accessKeySecretEnv,
    });
    if (staticAk) return true;
    return this.#oauth.hasSession();
  }

  /** 供前端展示当前鉴权方式与 OAuth 授权进度。 */
  async authState() {
    const staticAk = await resolveStaticVolcAccessKey(this.#ctx, {
      accessKeyIdEnv: this.#accessKeyIdEnv,
      accessKeySecretEnv: this.#accessKeySecretEnv,
    });
    const login = this.#oauth.state();
    const mode = staticAk ? "aksk" : (this.#oauth.hasSession() ? "oauth" : "none");
    return {
      mode,
      lastUsedMode: this.#lastAuthMode,
      login,
      akEnv: this.#accessKeyIdEnv,
      skEnv: this.#accessKeySecretEnv,
    };
  }

  /** 发起火山官方 OAuth 2.0 PKCE 授权（打开系统默认浏览器，不依赖任何 Chrome 扩展或 Cookie）。 */
  async startOAuthLogin({ openBrowser = true } = {}) {
    return this.#oauth.start({ openBrowser });
  }

  cancelOAuthLogin(reason) {
    this.#oauth.cancel(reason);
  }

  /** 凭据变更/清除时失效旧缓存与账本，并作废所有在途刷新。 */
  invalidateCredentials() {
    this.#seq += 1;
    this.#cache = null;
    this.#ledger = null;
    this.#lastAuthMode = "none";
    this.#lastError = null;
    this.#failures = 0;
    this.#nextAttemptAt = 0;
  }

  logoutOAuth() {
    this.#oauth.logout();
    this.#seq += 1;
    this.#failures = 0;
    this.#nextAttemptAt = 0;
    if (this.#lastAuthMode === "oauth") {
      this.#lastAuthMode = "none";
      this.#cache = null;
      this.#ledger = null;
      this.#lastError = "已退出火山 OAuth 授权";
    }
  }

  /**
   * 拉取额度。force=false 时命中缓存直接返回。
   * 返回 {ok:true, data} 或 {ok:false, error}，永不 throw。
   */
  async refresh({ force = false, bypassBackoff = false } = {}) {
    if (!force && this.#cache && this.#fresh(Date.now() - this.#cache.fetchedAt)) {
      return { ok: true, data: this.#applyLedger(this.#cache) };
    }
    if (this.#inflight && this.#inflight.seq === this.#seq && (!bypassBackoff || this.#inflight.bypassBackoff)) {
      return this.#inflight.promise;
    }
    const seq = ++this.#seq;
    const task = this.#doRefresh({ bypassBackoff, seq }).finally(() => {
      if (this.#inflight?.promise === task) this.#inflight = null;
    });
    this.#inflight = { promise: task, bypassBackoff, seq };
    return task;
  }

  async #resolveCreds({ forceRefreshOAuth = false } = {}) {
    const staticAk = await resolveStaticVolcAccessKey(this.#ctx, {
      accessKeyIdEnv: this.#accessKeyIdEnv,
      accessKeySecretEnv: this.#accessKeySecretEnv,
    });
    if (staticAk) return staticAk;
    return this.#oauth.getValidCredentials({ forceRefresh: forceRefreshOAuth, signal: this.#signal });
  }

  async #doRefresh({ bypassBackoff = false, seq = this.#seq } = {}) {
    try {
      if (this.#signal.aborted) {
        return this.#fail("额度服务已停止", { count: false, seq });
      }
      if (!bypassBackoff && Date.now() < this.#nextAttemptAt) {
        return this.#fail(this.#lastError ?? "额度获取暂时不可用", { count: false });
      }

      let creds;
      try {
        creds = await this.#resolveCreds();
      } catch (error) {
        if (this.#signal.aborted) return this.#fail("额度服务已停止", { count: false, seq });
        return this.#failRequest(error, seq);
      }

      if (!creds) {
        if (seq === this.#seq) {
          this.#cache = null;
          this.#ledger = null;
          this.#lastAuthMode = "none";
        }
        return this.#fail(
          "尚未授权额度查询：请点面板「授权登录」（火山官方 OAuth，免 Cookie），或在插件页配置火山 AccessKey（AK/SK）",
          { seq },
        );
      }

      try {
        const result = await fetchUsageOpenApi({
          fetchImpl: this.#fetch,
          creds,
          host: this.#openApiHost,
          region: this.#region,
          timeoutMs: 20_000,
          signal: this.#signal,
        });
        if (this.#signal.aborted) return this.#fail("额度服务已停止", { count: false, seq });
        return this.#succeed(result, seq, creds.source);
      } catch (error) {
        if (this.#signal.aborted) return this.#fail("额度服务已停止", { count: false, seq });
        // OAuth 临时 STS 过期：自动用 refresh_token 静默续期并重试一次。
        if (creds.source === "oauth" && (error?.kind === "AUTH_EXPIRED" || error?.kind === "AUTH_INVALID")) {
          try {
            const refreshed = await this.#oauth.getValidCredentials({ forceRefresh: true, signal: this.#signal });
            if (refreshed) {
              const retryResult = await fetchUsageOpenApi({
                fetchImpl: this.#fetch,
                creds: refreshed,
                host: this.#openApiHost,
                region: this.#region,
                timeoutMs: 20_000,
                signal: this.#signal,
              });
              if (this.#signal.aborted) return this.#fail("额度服务已停止", { count: false, seq });
              return this.#succeed(retryResult, seq, refreshed.source);
            }
          } catch (retryError) {
            if (this.#signal.aborted) return this.#fail("额度服务已停止", { count: false, seq });
            return this.#failRequest(retryError, seq);
          }
        }
        throw error;
      }
    } catch (error) {
      if (this.#signal.aborted) return this.#fail("额度服务已停止", { count: false, seq });
      return this.#failRequest(error, seq);
    }
  }

  #failRequest(error, seq) {
    // 静默续期仍然失败或服务端明确拒绝凭据时清空旧余额。临时断网保留缓存。
    if (seq === this.#seq && (error?.kind === "AUTH_INVALID" || error?.kind === "AUTH_EXPIRED" || error?.code === "OAUTH_EXPIRED")) {
      this.#cache = null;
      this.#ledger = null;
      this.#lastAuthMode = "none";
    }
    return this.#fail(error instanceof Error ? error.message : String(error), { seq });
  }

  #succeed(result, seq = this.#seq, authMode = this.#lastAuthMode) {
    // 旧请求只能返回被新请求确认的缓存，凭据失效时不得返回旧账号数据。
    if (seq !== this.#seq) {
      const current = this.peek();
      return current.ok ? { ok: true, data: current } : { ok: false, error: "额度请求已失效" };
    }
    const data = normalizeUsage(result);
    this.#lastAuthMode = authMode;
    this.#cache = data;
    this.#lastError = null;
    this.#resetLedgerFrom(data);
    this.#failures = 0;
    this.#nextAttemptAt = 0;
    this.#logger?.info?.(`dsh-ark-agent-plan: 额度已同步（${data.planType || "AgentPlan"}，鉴权=${this.#lastAuthMode}）`);
    return { ok: true, data };
  }

  /**
   * 记一笔推理消耗（token → AFP 估算）。
   * 由适配器在每次流结束后调用；服务端下次同步时以真实值覆盖，消除漂移。
   */
  recordUsage({ model, inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0, reasoningTokens = 0 } = {}) {
    if (!this.#ledger) return;
    const rawModel = typeof model === "string" ? model.trim().toLowerCase() : "";
    const stripped = rawModel
      .replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8}|\d{6}|\d{4})$/, "")
      .replace(/-ga$/, "");
    const dotted = stripped.replace(/(?<=\d)-(?=\d)/g, ".");
    const pricing = this.#afpPricing?.[model]
      ?? this.#afpPricing?.[rawModel]
      ?? this.#afpPricing?.[stripped]
      ?? this.#afpPricing?.[dotted]
      ?? this.#afpPricing?._default;
    if (!pricing) return;
    const M = 1_000_000;
    const inRate = pricing.input ?? 0;
    const outRate = pricing.output ?? inRate;
    const cacheRate = pricing.cacheRead ?? inRate * 0.2;
    const cacheWriteRate = pricing.cacheWrite ?? inRate;
    const reasoningRate = pricing.reasoning ?? 0;
    const cost =
      (inputTokens / M) * inRate
      + (outputTokens / M) * outRate
      + (cacheReadTokens / M) * cacheRate
      + (cacheWriteTokens / M) * cacheWriteRate
      + (reasoningRate ? (reasoningTokens / M) * reasoningRate : 0);
    const afp = cost * this.#afpPerCny;
    if (!Number.isFinite(afp) || afp <= 0) return;
    const now = Date.now();
    for (const spec of WINDOWS) {
      const bucket = this.#ledger[spec.key];
      if (!bucket) continue;
      if (Number.isFinite(bucket.resetAt) && bucket.resetAt > 0 && now >= bucket.resetAt) {
        bucket.used = 0;
        const steps = Math.floor((now - bucket.resetAt) / spec.spanMs) + 1;
        bucket.resetAt += steps * spec.spanMs;
      }
      bucket.used += afp;
    }
    this.#ledger.tokens = (this.#ledger.tokens ?? 0) + inputTokens + outputTokens;
  }

  /** 把账本投影到快照：used/remaining/percent 在两次同步之间实时滚动。 */
  #applyLedger(data) {
    if (!this.#ledger || !data?.windows?.length) return data;
    const now = Date.now();
    const windows = data.windows.map((w) => {
      const bucket = this.#ledger[w.key];
      if (!bucket) return w;
      const expired = bucket.resetAt && now >= bucket.resetAt;
      const rolled = bucket.resetAt > (w.resetAt ?? 0);
      const used = expired ? 0 : rolled ? bucket.used : Math.max(w.used, bucket.used);
      const quota = w.quota || bucket.quota || 0;
      return {
        ...w,
        used,
        remaining: Math.max(0, quota - used),
        percentUsed: quota > 0 ? Math.min(100, (used / quota) * 100) : 0,
        resetAt: bucket.resetAt || w.resetAt,
        estimated: !expired && (rolled || bucket.used > w.used + 0.01),
      };
    });
    return { ...data, windows };
  }

  /** 服务端同步成功后，用真实值重建账本基准。 */
  #resetLedgerFrom(data) {
    if (!data?.windows?.length) { this.#ledger = null; return; }
    this.#ledger = {};
    for (const w of data.windows) {
      this.#ledger[w.key] = { used: w.used, quota: w.quota, resetAt: w.resetAt ?? 0 };
    }
  }

  #fail(message, { count = true, seq = this.#seq } = {}) {
    if (seq !== this.#seq) return { ok: false, error: message };
    this.#lastError = message;
    if (!count) return { ok: false, error: message };
    this.#failures = Math.min(this.#failures + 1, 6);
    this.#nextAttemptAt = Date.now() + Math.min(30 * 60_000, 60_000 * 2 ** (this.#failures - 1));
    return { ok: false, error: message };
  }
}
