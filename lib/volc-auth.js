/**
 * 火山方舟管控面无 Cookie 鉴权与签名（完全脱离 dsh-chrome-bridge 与浏览器 Cookie）。
 *
 * 支持两条官方免 Cookie 通道（共用同一套 Volcengine Signature V4 HMAC-SHA256 签名）：
 *   1. 静态 AccessKey（AK/SK）：从 DSH 凭据库 / 环境变量 / ~/.dsh/.env 读取
 *      VOLCENGINE_ACCESS_KEY_ID + VOLCENGINE_SECRET_ACCESS_KEY（兼容 VOLC_ACCESSKEY/VOLC_SECRETKEY），
 *      全程无浏览器、永久直连官方 OpenAPI。
 *   2. 官方火山引擎控制台 OAuth 2.0 PKCE（same-device 回环回调，与 volcengine-cli / ark-cli 同源）：
 *      - 授权页：https://signin.volcengine.com/authorize/oauth/authorize
 *      - 换取/续期：https://signin.volcengine.com/authorize/oauth/token
 *      - 回调监听本插件临时 127.0.0.1:<随机端口>/oauth/callback，直接用系统默认浏览器打开，
 *        不依赖 Chrome、不依赖任何浏览器扩展、不读任何 Cookie。
 *      - 拿到的 access_token 内含临时 STS（access_key_id / secret_access_key / session_token），
 *        并带 refresh_token 长期静默自动续期；持久化至 ~/.dsh/.ark-plan-oauth.json（0600 原子写）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { credentialRef } from "@deepseek-ai/dsh-credentials";

export const VOLC_OAUTH_ORIGIN = "https://signin.volcengine.com";
export const VOLC_OAUTH_AUTHORIZE_PATH = "/authorize/oauth/authorize";
export const VOLC_OAUTH_TOKEN_PATH = "/authorize/oauth/token";
export const VOLC_OAUTH_CLIENT_ID = "trn:signin:::devtools/same-device";
export const VOLC_OAUTH_SCOPE = "Console:All:All";
export const VOLC_ARK_OPENAPI_HOST = "ark.cn-beijing.volcengineapi.com";
export const VOLC_ARK_REGION = "cn-beijing";
export const VOLC_ARK_SERVICE = "ark";
export const VOLC_ARK_VERSION = "2024-01-01";

const DEFAULT_AK_REFS = Object.freeze(["VOLCENGINE_ACCESS_KEY_ID", "VOLC_ACCESSKEY"]);
const DEFAULT_SK_REFS = Object.freeze(["VOLCENGINE_SECRET_ACCESS_KEY", "VOLC_SECRETKEY"]);
const OAUTH_LOGIN_TIMEOUT_MS = 10 * 60_000;
const EXPIRY_SKEW_MS = 60_000;

/** OAuth 会话本地持久化路径（尊重 DSH_HOME，仅当前用户 0600 可读）。 */
export function oauthStorePath() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  return path.join(home, ".ark-plan-oauth.json");
}

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function hmacSha256(key, input) {
  return crypto.createHmac("sha256", key).update(input, "utf8").digest();
}

/** RFC 3986 百分比编码：保留字母数字及 -._~，其余字节编码为大写十六进制。 */
export function encodeRfc3986(value) {
  return encodeURIComponent(String(value ?? "")).replace(/[!'()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Volcengine OpenAPI Signature V4（HMAC-SHA256）。
 * 同时支持永久 AK/SK 与临时 STS（传入 sessionToken 时自动签名 X-Security-Token）。
 */
export function signVolcRequest({
  accessKeyId,
  secretAccessKey,
  sessionToken = "",
  method = "POST",
  host = VOLC_ARK_OPENAPI_HOST,
  pathname = "/",
  query = {},
  body = "",
  region = VOLC_ARK_REGION,
  service = VOLC_ARK_SERVICE,
  contentType = "application/json",
  now = new Date(),
}) {
  if (!accessKeyId || !secretAccessKey) {
    throw new Error("signVolcRequest: 缺少 accessKeyId 或 secretAccessKey");
  }
  const upperMethod = String(method || "POST").toUpperCase();
  const bodyStr = typeof body === "string" ? body : JSON.stringify(body ?? {});
  const xDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const shortDate = xDate.slice(0, 8);
  const payloadHash = sha256Hex(bodyStr);

  const headerMap = {
    "content-type": contentType,
    host,
    "x-content-sha256": payloadHash,
    "x-date": xDate,
  };
  if (sessionToken) {
    headerMap["x-security-token"] = sessionToken;
  }

  const headerNames = Object.keys(headerMap).sort();
  const canonicalHeaders = headerNames.map((k) => `${k}:${String(headerMap[k]).trim()}\n`).join("");
  const signedHeaders = headerNames.join(";");

  const queryString = Object.entries(query ?? {})
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)])
    .sort(([a1, a2], [b1, b2]) => (a1 === b1 ? (a2 < b2 ? -1 : a2 > b2 ? 1 : 0) : (a1 < b1 ? -1 : 1)))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

  const canonicalRequest = [
    upperMethod,
    pathname || "/",
    queryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${shortDate}/${region}/${service}/request`;
  const stringToSign = [
    "HMAC-SHA256",
    xDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  let signingKey = hmacSha256(Buffer.from(secretAccessKey, "utf8"), shortDate);
  signingKey = hmacSha256(signingKey, region);
  signingKey = hmacSha256(signingKey, service);
  signingKey = hmacSha256(signingKey, "request");
  const signature = hmacSha256(signingKey, stringToSign).toString("hex");

  const authorization = `HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const headers = {
    ...headerMap,
    authorization,
  };
  return {
    url: `https://${host}${pathname || "/"}${queryString ? `?${queryString}` : ""}`,
    headers,
    queryString,
    xDate,
    authorization,
  };
}

/** 解析 .env 文本：支持 export、引号值、行内非引号 # 注释；重复键以后者覆盖前者。 */
export function parseDotEnv(text) {
  const entries = new Map();
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1];
    const rhs = match[2].trim();
    let val = "";
    if (rhs.startsWith("\"")) {
      let out = "";
      let closed = false;
      for (let i = 1; i < rhs.length; i += 1) {
        const ch = rhs[i];
        if (ch === "\\" && i + 1 < rhs.length) {
          const next = rhs[i + 1];
          if (next === "\"" || next === "\\") { out += next; i += 1; continue; }
        }
        if (ch === "\"") { closed = true; break; }
        out += ch;
      }
      val = closed ? out : rhs;
    } else if (rhs.startsWith("'")) {
      const end = rhs.indexOf("'", 1);
      val = end >= 1 ? rhs.slice(1, end) : rhs;
    } else {
      val = rhs.replace(/#.*$/, "").trim();
    }
    entries.set(key, val);
  }
  return entries;
}

let envFileCache = null;

function loadDotEnvCached() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  const filePath = path.join(home, ".env");
  try {
    const stat = fs.statSync(filePath);
    if (
      envFileCache
      && envFileCache.filePath === filePath
      && envFileCache.mtimeMs === stat.mtimeMs
      && envFileCache.size === stat.size
    ) {
      return envFileCache.entries;
    }
    const text = fs.readFileSync(filePath, "utf8");
    const entries = parseDotEnv(text);
    envFileCache = { filePath, mtimeMs: stat.mtimeMs, size: stat.size, entries };
    return entries;
  } catch {
    if (envFileCache?.filePath === filePath) envFileCache = null;
    return null;
  }
}

function readEnvFallback(envName) {
  const direct = process.env[envName];
  if (typeof direct === "string" && direct.trim() !== "") return direct.trim();
  const entries = loadDotEnvCached();
  const val = entries?.get(String(envName));
  return typeof val === "string" && val !== "" ? val : "";
}

async function resolveSingleRef(ctx, refName) {
  const name = typeof refName === "string" ? refName.trim() : "";
  if (!name) return "";
  try {
    const credSvc = ctx?.get?.("credentials") ?? ctx?.credentials;
    if (credSvc && typeof credSvc.resolve === "function" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      const resolved = await credSvc.resolve(credentialRef(name));
      if (typeof resolved?.value === "string" && resolved.value.trim() !== "") {
        return resolved.value.trim();
      }
    }
  } catch { /* fall back to env */ }
  return readEnvFallback(name);
}

/**
 * 解析静态火山 AccessKey（AK/SK）：按优先级成对解析，仅同一组内同时命中 AK 与 SK 才返回有效凭据；
 * 若高优先级组只配置了一半（半配），立即停止返回 null，绝不跨账号混拼低优先级组的另一半密钥。
 */
export async function resolveStaticVolcAccessKey(ctx, {
  accessKeyIdEnv = DEFAULT_AK_REFS[0],
  accessKeySecretEnv = DEFAULT_SK_REFS[0],
} = {}) {
  const rawPairs = [
    [accessKeyIdEnv, accessKeySecretEnv],
    [DEFAULT_AK_REFS[0], DEFAULT_SK_REFS[0]],
    [DEFAULT_AK_REFS[1], DEFAULT_SK_REFS[1]],
  ];
  const seenPairs = new Set();
  for (const [rawAk, rawSk] of rawPairs) {
    const akRef = typeof rawAk === "string" ? rawAk.trim() : "";
    const skRef = typeof rawSk === "string" ? rawSk.trim() : "";
    if (!akRef || !skRef) continue;
    const pairKey = `${akRef}\0${skRef}`;
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    const [accessKeyId, secretAccessKey] = await Promise.all([
      resolveSingleRef(ctx, akRef),
      resolveSingleRef(ctx, skRef),
    ]);
    if (accessKeyId && secretAccessKey) {
      return { accessKeyId, secretAccessKey, sessionToken: "", source: "aksk" };
    }
    if (accessKeyId || secretAccessKey) {
      return null;
    }
  }
  return null;
}

/** 读取持久化的 OAuth 会话（缺失或损坏返回 null）。 */
export function loadOAuthSession(storeFile = oauthStorePath()) {
  try {
    const raw = fs.readFileSync(storeFile, "utf8");
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object") return null;
    if (typeof data.accessKeyId !== "string" || !data.accessKeyId) return null;
    if (typeof data.secretAccessKey !== "string" || !data.secretAccessKey) return null;
    return {
      clientId: typeof data.clientId === "string" && data.clientId ? data.clientId : VOLC_OAUTH_CLIENT_ID,
      scope: typeof data.scope === "string" && data.scope ? data.scope : VOLC_OAUTH_SCOPE,
      endpoint: typeof data.endpoint === "string" && data.endpoint ? data.endpoint : VOLC_OAUTH_ORIGIN,
      accessKeyId: data.accessKeyId,
      secretAccessKey: data.secretAccessKey,
      sessionToken: typeof data.sessionToken === "string" ? data.sessionToken : "",
      refreshToken: typeof data.refreshToken === "string" ? data.refreshToken : "",
      expiresAt: Number.isFinite(data.expiresAt) ? data.expiresAt : 0,
      savedAt: Number.isFinite(data.savedAt) ? data.savedAt : 0,
    };
  } catch {
    return null;
  }
}

/** 原子落盘 OAuth 会话（0600 临时文件 + rename，避免宽松权限窗口）。 */
export function saveOAuthSession(session, storeFile = oauthStorePath()) {
  let tmpPath = null;
  let fd = null;
  try {
    fs.mkdirSync(path.dirname(storeFile), { recursive: true, mode: 0o700 });
    const payload = JSON.stringify({ ...session, savedAt: Date.now() }, null, 2);
    tmpPath = `${storeFile}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, payload, "utf8");
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, storeFile);
    tmpPath = null;
    try { fs.chmodSync(storeFile, 0o600); } catch { /* ignore */ }
    return true;
  } catch {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    if (tmpPath !== null) { try { fs.unlinkSync(tmpPath); } catch { /* ignore */ } }
    return false;
  }
}

export function clearOAuthSession(storeFile = oauthStorePath()) {
  try { fs.unlinkSync(storeFile); } catch { /* ENOENT ignore */ }
}

/** 解析火山 OAuth /authorize/oauth/token 返回的 STS 载荷。 */
export function parseVolcOAuthTokenResponse(payload, {
  nowMs = Date.now(),
  clientId = VOLC_OAUTH_CLIENT_ID,
  scope = VOLC_OAUTH_SCOPE,
  endpoint = VOLC_OAUTH_ORIGIN,
  fallbackRefreshToken = "",
} = {}) {
  const accessTokenRaw = typeof payload?.access_token === "string" ? payload.access_token.trim() : "";
  if (!accessTokenRaw) throw new Error("火山 OAuth 返回缺少 access_token");
  let sts;
  try {
    sts = JSON.parse(accessTokenRaw);
  } catch {
    throw new Error("火山 OAuth access_token 无法解析为 STS 凭据");
  }
  const accessKeyId = typeof sts?.access_key_id === "string" ? sts.access_key_id.trim() : "";
  const secretAccessKey = typeof sts?.secret_access_key === "string" ? sts.secret_access_key.trim() : "";
  const sessionToken = typeof sts?.session_token === "string" ? sts.session_token.trim() : "";
  if (!accessKeyId || !secretAccessKey || !sessionToken) {
    throw new Error("火山 OAuth 返回的 STS 凭据不完整");
  }
  const expiresIn = Number(payload?.expires_in);
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0
    ? nowMs + expiresIn * 1000
    : nowMs + 3600_000;
  const refreshToken = typeof payload?.refresh_token === "string" && payload.refresh_token.trim()
    ? payload.refresh_token.trim()
    : fallbackRefreshToken;
  return {
    clientId,
    scope: typeof payload?.scope === "string" && payload.scope.trim() ? payload.scope.trim() : scope,
    endpoint,
    accessKeyId,
    secretAccessKey,
    sessionToken,
    refreshToken,
    expiresAt,
  };
}

/** 打开系统默认浏览器（不依赖 Chrome 与任何扩展）。 */
export function openSystemBrowser(url) {
  return new Promise((resolve) => {
    if (typeof url !== "string" || /[\r\n\t\0]/.test(url)) return resolve(false);
    let target;
    try {
      target = new URL(url);
      if (target.protocol !== "https:") return resolve(false);
    } catch {
      return resolve(false);
    }
    const href = target.href;
    const platform = process.platform;
    let cmd;
    let args;
    let opts = { timeout: 10_000, windowsHide: true };
    if (platform === "darwin") {
      cmd = "/usr/bin/open";
      args = [href];
    } else if (platform === "win32") {
      cmd = "powershell.exe";
      args = ["-NoProfile", "-NonInteractive", "-Command", "Start-Process -FilePath $env:ARK_OAUTH_URL"];
      opts = { ...opts, env: { ...process.env, ARK_OAUTH_URL: href } };
    } else {
      cmd = "xdg-open";
      args = [href];
    }
    execFile(cmd, args, opts, (err) => resolve(!err));
  });
}

function escapeHtml(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function callbackHtml(ok, title, message) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f7f8fa;color:#1f2329}.card{max-width:420px;padding:28px 32px;border-radius:14px;background:#fff;box-shadow:0 8px 30px rgba(0,0,0,.08);text-align:center}h1{margin:0 0 10px;font-size:18px;color:${ok ? "#1f7a52" : "#c62828"}}p{margin:0;font-size:14px;line-height:1.6;color:#525866}</style></head><body><div class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></div></body></html>`;
}

/**
 * 火山引擎官方 OAuth 2.0 PKCE 授权与 STS 自动续期管理器。
 */
export class VolcOAuthAuth {
  #fetch;
  #logger;
  #storeFile;
  #oauthOrigin;
  #openBrowser;
  #onSuccess;
  #now;
  #pending = null;
  #starting = null;
  #refreshing = null;
  #authEpoch = 0;
  #lastResult = null;
  #disposed = false;

  constructor({
    fetchImpl = globalThis.fetch,
    logger = null,
    storeFile = oauthStorePath(),
    oauthOrigin = VOLC_OAUTH_ORIGIN,
    openBrowser = openSystemBrowser,
    onSuccess = null,
    now = () => Date.now(),
  } = {}) {
    this.#fetch = fetchImpl;
    this.#logger = logger;
    this.#storeFile = storeFile;
    this.#oauthOrigin = String(oauthOrigin || VOLC_OAUTH_ORIGIN).replace(/\/+$/, "");
    this.#openBrowser = openBrowser;
    this.#onSuccess = onSuccess;
    this.#now = now;
  }

  hasSession() {
    return loadOAuthSession(this.#storeFile) !== null;
  }

  state() {
    if (this.#pending) {
      return {
        state: "waiting",
        startedAt: this.#pending.startedAt,
        authorizeUrl: this.#pending.authorizeUrl,
      };
    }
    if (this.#lastResult) return { ...this.#lastResult };
    return { state: this.hasSession() ? "authorized" : "idle" };
  }

  /** 启动 OAuth 2.0 PKCE 回环授权流程（不阻塞 HTTP 请求，打开系统默认浏览器）。 */
  async start({ openBrowser = true } = {}) {
    if (this.#disposed) return { ok: false, state: "failed", message: "插件已停止" };
    if (this.#pending) {
      return {
        ok: true,
        state: "waiting",
        startedAt: this.#pending.startedAt,
        authorizeUrl: this.#pending.authorizeUrl,
      };
    }
    if (this.#starting) return this.#starting;
    const task = this.#doStart({ openBrowser }).finally(() => {
      if (this.#starting === task) this.#starting = null;
    });
    this.#starting = task;
    return task;
  }

  async #doStart({ openBrowser = true } = {}) {
    if (this.#disposed) return { ok: false, state: "failed", message: "插件已停止" };
    const epoch = this.#authEpoch;
    const stateToken = crypto.randomBytes(32).toString("base64url");
    const codeVerifier = crypto.randomBytes(48).toString("base64url");
    const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");

    let server;
    try {
      server = await this.#startCallbackServer({ stateToken, codeVerifier, epoch });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.#lastResult = { state: "failed", message: `本地回调服务启动失败：${msg}`, at: this.#now() };
      return { ok: false, ...this.#lastResult };
    }

    if (this.#disposed || this.#pending || epoch !== this.#authEpoch) {
      try { server.httpServer.closeIdleConnections?.(); } catch { /* ignore */ }
      try { server.httpServer.close(); } catch { /* ignore */ }
      if (this.#pending) {
        return {
          ok: true,
          state: "waiting",
          startedAt: this.#pending.startedAt,
          authorizeUrl: this.#pending.authorizeUrl,
        };
      }
      return { ok: false, state: "failed", message: this.#disposed ? "插件已停止" : "授权已取消" };
    }

    const redirectUri = `http://127.0.0.1:${server.port}/oauth/callback`;
    const query = new URLSearchParams({
      response_type: "code",
      client_id: VOLC_OAUTH_CLIENT_ID,
      redirect_uri: redirectUri,
      scope: VOLC_OAUTH_SCOPE,
      state: stateToken,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });
    const authorizeUrl = `${this.#oauthOrigin}${VOLC_OAUTH_AUTHORIZE_PATH}?${query.toString()}`;
    const startedAt = this.#now();
    const abortController = new AbortController();

    const timer = setTimeout(() => {
      if (this.#pending?.stateToken === stateToken) {
        this.#finishPending({ state: "failed", message: "等待浏览器授权超时（10 分钟）" });
      }
    }, OAUTH_LOGIN_TIMEOUT_MS);
    timer.unref?.();

    this.#pending = {
      stateToken,
      codeVerifier,
      redirectUri,
      authorizeUrl,
      startedAt,
      epoch,
      abortController,
      server: server.httpServer,
      timer,
    };
    this.#lastResult = null;

    let browserOpened = false;
    if (openBrowser && typeof this.#openBrowser === "function") {
      browserOpened = await this.#openBrowser(authorizeUrl).catch(() => false);
    }
    this.#logger?.info?.(`dsh-ark-agent-plan: 已启动火山 OAuth 授权（回环端口 ${server.port}，浏览器${browserOpened ? "已打开" : "请手动点击链接"}）`);
    return { ok: true, state: "waiting", startedAt, authorizeUrl, browserOpened };
  }

  cancel(reason = "用户取消了授权") {
    if (!this.#pending) return;
    this.#finishPending({ state: "cancelled", message: reason });
  }

  logout() {
    this.#authEpoch += 1;
    this.cancel("已退出授权");
    clearOAuthSession(this.#storeFile);
    this.#lastResult = { state: "idle", at: this.#now() };
  }

  dispose() {
    this.#disposed = true;
    this.#authEpoch += 1;
    if (this.#pending) {
      this.#finishPending({ state: "cancelled", message: "插件已停止" });
    }
  }

  /** 获取可用的 OAuth 临时 STS；接近过期或强制刷新时自动使用 refresh_token 静默续期。 */
  async getValidCredentials({ forceRefresh = false, signal } = {}) {
    const session = loadOAuthSession(this.#storeFile);
    if (!session) return null;
    const nowMs = this.#now();
    const stillValid = !forceRefresh
      && session.accessKeyId
      && session.secretAccessKey
      && session.sessionToken
      && session.expiresAt > nowMs + EXPIRY_SKEW_MS;
    if (stillValid) {
      return {
        accessKeyId: session.accessKeyId,
        secretAccessKey: session.secretAccessKey,
        sessionToken: session.sessionToken,
        source: "oauth",
      };
    }
    if (!session.refreshToken) {
      clearOAuthSession(this.#storeFile);
      const err = new Error("OAUTH_EXPIRED: 授权会话已过期，请重新点击「授权登录」");
      err.code = "OAUTH_EXPIRED";
      throw err;
    }
    const refreshed = await this.#refreshSession(session, signal);
    return {
      accessKeyId: refreshed.accessKeyId,
      secretAccessKey: refreshed.secretAccessKey,
      sessionToken: refreshed.sessionToken,
      source: "oauth",
    };
  }

  async #refreshSession(session, signal) {
    const epoch = this.#authEpoch;
    if (this.#refreshing && this.#refreshing.epoch === epoch) return this.#refreshing.promise;
    const task = (async () => {
      const form = new URLSearchParams({
        grant_type: "refresh_token",
        client_id: session.clientId || VOLC_OAUTH_CLIENT_ID,
        refresh_token: session.refreshToken,
        scope: session.scope || VOLC_OAUTH_SCOPE,
      });
      const endpoint = (session.endpoint || this.#oauthOrigin).replace(/\/+$/, "");
      const res = await this.#fetch(`${endpoint}${VOLC_OAUTH_TOKEN_PATH}`, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: form.toString(),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(25_000)]) : AbortSignal.timeout(25_000),
      });
      const text = await res.text();
      let payload = null;
      try { payload = JSON.parse(text); } catch { /* non-json */ }
      if (!res.ok) {
        const errCode = String(payload?.error ?? "");
        const errDesc = String(payload?.error_description ?? text.slice(0, 160));
        if (res.status === 400 || res.status === 401 || /invalid_grant|invalid_token|expired/i.test(errCode)) {
          if (!this.#disposed && epoch === this.#authEpoch) {
            clearOAuthSession(this.#storeFile);
          }
          const err = new Error(`OAUTH_EXPIRED: 火山 OAuth 续期失效（${errCode || res.status}），请重新点击「授权登录」`);
          err.code = "OAUTH_EXPIRED";
          throw err;
        }
        throw new Error(`火山 OAuth 续期失败（HTTP ${res.status}）：${errDesc}`);
      }
      const next = parseVolcOAuthTokenResponse(payload, {
        nowMs: this.#now(),
        clientId: session.clientId || VOLC_OAUTH_CLIENT_ID,
        scope: session.scope || VOLC_OAUTH_SCOPE,
        endpoint,
        fallbackRefreshToken: session.refreshToken,
      });
      if (this.#disposed || epoch !== this.#authEpoch) {
        const err = new Error("OAUTH_CANCELLED: 授权会话已退出或插件已停止");
        err.code = "OAUTH_CANCELLED";
        throw err;
      }
      const saved = saveOAuthSession(next, this.#storeFile);
      if (!saved) {
        this.#logger?.warn?.("dsh-ark-agent-plan: 刷新后的 OAuth 会话落盘失败，请检查 ~/.dsh 目录写权限");
      }
      return next;
    })().finally(() => {
      if (this.#refreshing?.promise === task) this.#refreshing = null;
    });
    this.#refreshing = { epoch, promise: task };
    return task;
  }

  async #exchangeCode({ code, redirectUri, codeVerifier, signal }) {
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: VOLC_OAUTH_CLIENT_ID,
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
      scope: VOLC_OAUTH_SCOPE,
    });
    const res = await this.#fetch(`${this.#oauthOrigin}${VOLC_OAUTH_TOKEN_PATH}`, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: form.toString(),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let payload = null;
    try { payload = JSON.parse(text); } catch { /* non-json */ }
    if (!res.ok) {
      const msg = payload?.error_description || payload?.error || `HTTP ${res.status}`;
      throw new Error(`换取授权令牌失败：${msg}`);
    }
    return parseVolcOAuthTokenResponse(payload, {
      nowMs: this.#now(),
      clientId: VOLC_OAUTH_CLIENT_ID,
      scope: VOLC_OAUTH_SCOPE,
      endpoint: this.#oauthOrigin,
    });
  }

  #startCallbackServer({ stateToken, codeVerifier, epoch }) {
    return new Promise((resolve, reject) => {
      let handled = false;
      const httpServer = http.createServer(async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Connection", "close");
        if (req.method !== "GET") {
          res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8", Allow: "GET" });
          res.end("Method Not Allowed");
          return;
        }
        let parsed;
        try {
          parsed = new URL(req.url ?? "/", "http://127.0.0.1");
        } catch {
          res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Bad Request");
          return;
        }
        if (parsed.pathname !== "/oauth/callback") {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not Found");
          return;
        }
        if (handled || this.#disposed || epoch !== this.#authEpoch || !this.#pending || this.#pending.stateToken !== stateToken) {
          res.writeHead(409, { "Content-Type": "text/html; charset=utf-8" });
          res.end(callbackHtml(false, "授权已结束", "本次授权会话已关闭，请返回 DeepSeek Harness。"));
          return;
        }
        const cbState = parsed.searchParams.get("state");
        const cbError = parsed.searchParams.get("error") || parsed.searchParams.get("Error");
        const cbErrorDesc = parsed.searchParams.get("error_description") || "";
        const cbCode = parsed.searchParams.get("code") || "";

        if (cbState !== stateToken) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(callbackHtml(false, "状态校验失败", "OAuth state 不匹配，已拒绝本次回调。"));
          return;
        }
        handled = true;
        if (cbError) {
          const desc = cbErrorDesc ? `${cbError}: ${cbErrorDesc}` : cbError;
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(callbackHtml(false, "授权未完成", desc));
          if (!this.#disposed && epoch === this.#authEpoch && this.#pending?.stateToken === stateToken) {
            this.#finishPending({ state: "failed", message: `授权被拒绝：${desc}` });
          }
          return;
        }
        if (!cbCode) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(callbackHtml(false, "缺少授权码", "回调参数中缺少 code，请重试。"));
          if (!this.#disposed && epoch === this.#authEpoch && this.#pending?.stateToken === stateToken) {
            this.#finishPending({ state: "failed", message: "OAuth 回调缺少 code" });
          }
          return;
        }

        const redirectUri = this.#pending.redirectUri;
        const exchangeSignal = this.#pending.abortController?.signal;
        try {
          const session = await this.#exchangeCode({ code: cbCode, redirectUri, codeVerifier, signal: exchangeSignal });
          if (this.#disposed || epoch !== this.#authEpoch || this.#pending?.stateToken !== stateToken) {
            res.writeHead(409, { "Content-Type": "text/html; charset=utf-8" });
            res.end(callbackHtml(false, "授权已取消", "本次授权会话已被取消或退出，请返回 DeepSeek Harness。"));
            return;
          }
          const saved = saveOAuthSession(session, this.#storeFile);
          if (!saved) {
            throw new Error("保存 OAuth 会话失败，请检查 ~/.dsh 目录写权限");
          }
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(callbackHtml(true, "火山方舟授权成功", "已获取自动续期授权凭据，可以关闭本页面并返回 DeepSeek Harness。"));
          this.#finishPending({ state: "authorized", message: "授权成功" });
          if (!this.#disposed && epoch === this.#authEpoch && typeof this.#onSuccess === "function") {
            Promise.resolve(this.#onSuccess(session)).catch(() => {});
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
          res.end(callbackHtml(false, "换取令牌失败", msg));
          if (!this.#disposed && epoch === this.#authEpoch && this.#pending?.stateToken === stateToken) {
            this.#finishPending({ state: "failed", message: msg });
          }
        }
      });

      httpServer.once("error", reject);
      httpServer.listen(0, "127.0.0.1", () => {
        httpServer.off("error", reject);
        httpServer.on("error", (err) => {
          this.#logger?.warn?.(`dsh-ark-agent-plan: OAuth 回调服务错误：${err?.message ?? err}`);
        });
        const addr = httpServer.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        resolve({ httpServer, port });
      });
    });
  }

  #finishPending(result) {
    const cur = this.#pending;
    this.#pending = null;
    if (cur) {
      clearTimeout(cur.timer);
      try { cur.abortController?.abort(new DOMException(result?.message || "Aborted", "AbortError")); } catch { /* ignore */ }
      try { cur.server.closeIdleConnections?.(); } catch { /* ignore */ }
      try { cur.server.close(); } catch { /* ignore */ }
    }
    this.#lastResult = { ...result, at: this.#now() };
  }
}
