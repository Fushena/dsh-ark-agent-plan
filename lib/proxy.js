import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * 出站 HTTP 代理支持。
 *
 * 为什么需要：Node 的 `fetch` 默认**不读系统代理设置**（macOS 的 `scutil --proxy`
 * 指向 127.0.0.1:7897 之类，Node 完全看不到）。而 volcengine 控制台
 * （`console.volcengine.com`）在没有可用代理的情况下，TLS 握手会被直接重置
 * （实测 2026-11-09：直连与 curl 走系统代理均 `SSL_ERROR_SYSCALL`，
 * 同域 `api.volcengine.com` 却正常）。结果就是额度面板报 `fetch failed`。
 *
 * 所以这里把代理接进 fetch：
 * - 代理地址来自配置项，未配置时读环境变量 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY
 *   （以及同名小写），这是 Node 世界的通行约定；
 * - 走 undici 的 ProxyAgent（DSH 运行时自带 undici，插件自身不额外声明依赖）；
 * - **解析不到 undici、代理协议不支持、地址不合法时都不报错，原样返回原生 fetch**，
 *   绝不因为「代理支持」反而把原本能用的请求弄坏。
 */

/** 环境变量里常见的大写/小写写法，按优先级排列。 */
const PROXY_ENV_KEYS = Object.freeze([
  "DSH_HTTPS_PROXY",
  "HTTPS_PROXY",
  "https_proxy",
  "DSH_HTTP_PROXY",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
]);

/** 「明确要求不走代理」的取值。 */
const DISABLED_VALUES = /^(none|off|false|0|direct|no)$/i;

/**
 * 从环境变量里找可用代理地址。
 * 若高优先级变量是 ProxyAgent 不支持的协议（如 socks5://），记录脱敏告警后继续检查后续变量。
 * @param env - 环境变量表，默认 process.env。
 * @returns 可用代理的原始字符串，或 undefined（未配置 / 显式关闭 / 无可用协议）。
 */
export function proxyFromEnv(env = process.env, { logger, pluginName = "ark-agent-plan" } = {}) {
  for (const key of PROXY_ENV_KEYS) {
    const raw = env?.[key];
    if (typeof raw !== "string") continue;
    const value = raw.trim();
    if (value === "") continue;
    if (DISABLED_VALUES.test(value)) return undefined;
    if (parseProxy(value)) return value;
    const safe = redactProxyUrl(value) ?? "(不支持或无法解析的代理地址)";
    logger?.warn?.(`${pluginName}: 环境变量 ${key}="${safe}" 不可用（仅支持 http/https），已跳过并尝试后续代理配置。`);
  }
  return undefined;
}

/** 判定目标 URL 是否属于回环地址或命中 NO_PROXY/no_proxy，命中时直连不绕经代理。 */
export function shouldBypassProxy(input, env = process.env) {
  const href = typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : typeof input?.url === "string"
        ? input.url
        : "";
  if (!href) return false;
  let parsed;
  try { parsed = new URL(href); } catch { return false; }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host)) {
    return true;
  }
  const rawNoProxy = env?.NO_PROXY || env?.no_proxy || "";
  if (typeof rawNoProxy !== "string" || rawNoProxy.trim() === "") return false;
  const reqPort = parsed.port || (parsed.protocol === "https:" || parsed.protocol === "wss:" ? "443" : "80");
  for (const entry of rawNoProxy.split(",")) {
    const token = entry.trim().toLowerCase();
    if (!token) continue;
    if (token === "*") return true;
    const [rawPattern, patternPort] = token.startsWith("[")
      ? (() => {
          const end = token.indexOf("]");
          if (end < 0) return [token, ""];
          const p = token.slice(end + 1);
          return [token.slice(1, end), p.startsWith(":") ? p.slice(1) : ""];
        })()
      : (() => {
          const colon = token.lastIndexOf(":");
          return colon > 0 && /^\d+$/.test(token.slice(colon + 1))
            ? [token.slice(0, colon), token.slice(colon + 1)]
            : [token, ""];
        })();
    if (patternPort && patternPort !== reqPort) continue;
    const clean = rawPattern.replace(/^\.+/, "");
    if (!clean) continue;
    if (host === clean || host.endsWith(`.${clean}`)) return true;
  }
  return false;
}

/**
 * 校验并规范化代理地址。
 *
 * 只接受 http/https —— undici 的 ProxyAgent 不支持 socks；收到 socks 地址时
 * 必须回退原生 fetch，而不是硬塞给它导致所有请求失败。
 * 允许省略协议写成 host:port（补 http://）。
 *
 * @param raw - 候选地址。
 * @returns {{url: URL, href: string} | null} 可用则返回解析结果，否则 null。
 */
function parseProxy(raw) {
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (value === "" || DISABLED_VALUES.test(value)) return null;
  // 裸 host:port → 补默认协议；其余非 http(s) 一律拒绝。
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    if (/^[^/:\s]+:\d+$/.test(value)) value = `http://${value}`;
    else return null;
  }
  if (!/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    if (!url.hostname) return null;
    return { url, href: url.href };
  } catch {
    return null;
  }
}

/** 在 profile 作用域下定位 undici；解析不到返回 null。 */
function loadUndici() {
  // 先从 DSH 宿主运行时（@deepseek-ai/dsh-llm 所在目录）解析 undici，兼容 DSH 0.3+
  // 内置运行时与自定义 profile；失败后再回退到 DSH profile 目录。
  // **绝不要**把「当前工作目录」放进候选：避免启动目录劫持（RCE，2026-11-10 审计）。
  // 兜底路径用 os.homedir()（跨平台，Windows 上 HOME 环境变量为空）；
  // 自定义 profile 名的用户由 DSH_PROFILE_DIR 候选命中，desktop 兜底只服务默认 profile。
  try {
    if (typeof import.meta.resolve === "function") {
      const llmUrl = import.meta.resolve("@deepseek-ai/dsh-llm");
      const req = createRequire(llmUrl);
      const undici = req("undici");
      if (undici && typeof undici.ProxyAgent === "function" && typeof undici.fetch === "function") return undici;
    }
  } catch { /* 继续走 profile 目录候选 */ }
  const candidates = [
    process.env.DSH_PROFILE_DIR,
    path.join(process.env.DSH_HOME || path.join(os.homedir(), ".dsh"), "profiles", "desktop"),
  ].filter((dir) => typeof dir === "string" && dir.trim() !== "");
  for (const root of candidates) {
    try {
      const req = createRequire(pathToFileURL(path.join(root, "package.json")));
      const undici = req("undici");
      if (undici && typeof undici.ProxyAgent === "function" && typeof undici.fetch === "function") return undici;
    } catch { /* 换下一个候选目录 */ }
  }
  return null;
}

/**
 * 构造走代理的 fetch。无有效代理配置时返回原生 fetch（行为与改动前完全一致）。
 *
 * @param options.proxy - 配置指定的代理；留空则读环境变量；none/off/direct 强制直连。
 * @param options.logger - 记录降级原因（只记一次，避免刷屏）。
 * @returns 与全局 fetch 同签名的函数；接管代理时带 `proxyUrl` 属性便于诊断。
 */
export function createProxyFetch({ proxy, logger } = {}) {
  const configured = typeof proxy === "string" ? proxy.trim() : "";
  // 显式关闭优先级最高。
  if (configured !== "" && DISABLED_VALUES.test(configured)) return globalThis.fetch;
  // 配置了但地址不可用（写错、或 socks 这类不支持协议）→ 直连并提示，
  // **不能**悄悄去用环境变量里的代理：用户显式写了配置就该以它为准。
  let target;
  if (configured !== "") {
    target = parseProxy(configured);
    if (!target) {
      // 日志里绝不能出现原文：代理地址可能带 user:password（http://user:pass@host:port）。
      // redactProxyUrl 解析不了（就是当前这种情况）时退化成安全文案。
      const safe = redactProxyUrl(configured) ?? "(无法解析的代理地址)";
      logger?.warn?.(`ark-agent-plan: 配置的代理 "${safe}" 不可用（仅支持 http/https，或地址写错），本次请求直连。`);
      return globalThis.fetch;
    }
  } else {
    target = parseProxy(proxyFromEnv(process.env, { logger, pluginName: "ark-agent-plan" }));
  }
  if (!target) return globalThis.fetch;

  const undici = loadUndici();
  if (!undici) {
    // 同上：整个 URL 原文（host 部分）也别打，凭据段必须脱敏。
    const safe = redactProxyUrl(target.href) ?? "(无法解析的代理地址)";
    logger?.warn?.(
      `ark-agent-plan: 检测到代理 ${safe}，但当前运行时解析不到 undici 的 ProxyAgent；请求仍直连。若额度刷新失败，请检查该代理是否可用。`,
    );
    return globalThis.fetch;
  }

  const dispatcher = new undici.ProxyAgent({ uri: target.href });
  const proxyFetch = (input, init = {}) => (
    shouldBypassProxy(input) ? globalThis.fetch(input, init) : undici.fetch(input, { ...init, dispatcher })
  );
  // 暴露给诊断/面板用的地址**先脱敏**：这个属性会被日志和 /quota 响应读到，
  // 存原文等于把账号密码留在任何一处诊断输出里。真正建连用的是 target.href，
  // 不受影响。
  proxyFetch.proxyUrl = redactProxyUrl(target.href) ?? undefined;
  proxyFetch.close = () => dispatcher.close?.()?.catch?.(() => {});
  if (typeof undici.WebSocket === "function") {
    proxyFetch.openWebSocket = (url, headers) => (
      shouldBypassProxy(url)
        ? new undici.WebSocket(url, { headers })
        : new undici.WebSocket(url, { headers, dispatcher })
    );
  }
  return proxyFetch;
}

/**
 * 诊断用：去掉代理 URL 里的账号密码与 query/hash。
 * 仅接受带 `//` 且非空 host 的 http/https URL，拒绝 opaque scheme
 * （如漏写协议头的 `user:secret@proxy.local:8080`，WHATWG URL 会把 `user:`
 * 解析成 opaque scheme 导致明文密码原样返回）。
 * @param url - 代理地址。
 * @returns 可写进面板/日志的字符串，无法解析或不安全则为 null。
 */
export function redactProxyUrl(url) {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  if (trimmed === "" || !/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.host) return null;
    if (parsed.username || parsed.password) {
      parsed.username = "***";
      parsed.password = "";
    }
    parsed.search = "";
    parsed.hash = "";
    return parsed.href;
  } catch {
    return null;
  }
}
