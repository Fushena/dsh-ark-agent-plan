/**
 * 2026-12-17 全量深度审计（P0 / P1 / P2）回归测试。
 * 全部离线、零网络、零个人凭据，完整覆盖本次修复的 21 项缺陷与优化。
 */
import test from "node:test";
import { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ark-audit-20261217-"));
const HOME = path.join(TMP, "home");
fs.mkdirSync(HOME, { mode: 0o700 });
process.env.DSH_HOME = HOME;

after(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

const { validateApiKeyValue } = await import("../lib/credential-route.js");
const {
  VolcOAuthAuth,
  resolveStaticVolcAccessKey,
  parseDotEnv,
  openSystemBrowser,
  loadOAuthSession,
  saveOAuthSession,
} = await import("../lib/volc-auth.js");
const { ArkQuota } = await import("../lib/quota.js");
const { buildInput, buildRequestBody, wrapSystemReminder } = await import("../lib/content.js");
const { buildChatRequestBody, chatToDshChunks } = await import("../lib/chat.js");
const { waitVideoTask } = await import("../lib/ark-api.js");
const { runMultimodal } = await import("../lib/multimodal.js");
const { DynamicCatalog } = await import("../lib/catalog.js");
const { formatHarnessActivity } = await import("../lib/harness.js");
const { ArkAgentPlanAdapter } = await import("../lib/adapter.js");
const { requestDeadline, classifyFetchError } = await import("../lib/timeout.js");
const { downloadMedia } = await import("../lib/media-io.js");
const { shouldBypassProxy } = await import("../lib/proxy.js");
const { trustedRouteRequest } = await import("../lib/route-guard.js");
const { resolveApiKey } = await import("../lib/apikey.js");
const { prepareRequestImages } = await import("../lib/image-policy.js");
const { default: applyPlugin } = await import("../index.js");

const enc = new TextEncoder();
const sseStream = (chunks) => new ReadableStream({
  start(c) {
    for (const chunk of chunks) {
      c.enqueue(enc.encode(typeof chunk === "string" ? chunk : `data: ${JSON.stringify(chunk)}\n\n`));
    }
    c.close();
  },
});

function makeReq({ method = "GET", url = "/ark-agent-plan/credentials", headers = {}, body } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === "string" ? body : JSON.stringify(body))];
  const stream = Readable.from(chunks);
  stream.method = method;
  stream.url = url;
  stream.headers = headers;
  return stream;
}

function makeRes() {
  let status = 0;
  let headers = {};
  let raw = "";
  return {
    writeHead(s, h) { status = s; headers = h; },
    end(chunk = "") { raw += String(chunk); },
    get status() { return status; },
    get headers() { return headers; },
    get raw() { return raw; },
    json() { return JSON.parse(raw); },
  };
}

// ── P0: Base64 Secret Access Key ending in = / == ──────────────────────────
test("P0: validateApiKeyValue and client validator accept Base64 secrets ending in = / == while rejecting ENV=VAL", async () => {
  const b64OneEq = "ZTA0NDRiMzAwZGU5YTQ5ZWQxYzAyNDAzNTljM2E2NmY=";
  const b64TwoEq = "YWJjZGVmZ2hpamtsbW5vcA==";
  assert.deepEqual(validateApiKeyValue(b64OneEq), { ok: true, value: b64OneEq });
  assert.deepEqual(validateApiKeyValue(b64TwoEq), { ok: true, value: b64TwoEq });

  for (const bad of [
    "VOLCENGINE_SECRET_ACCESS_KEY=abc",
    "VOLCENGINE_SECRET_ACCESS_KEY=ZTA0NDRiMzAwZGU5YTQ5ZWQxYzAyNDAzNTljM2E2NmY=",
    "ARK_AGENT_PLAN_CN_API_KEY=ark-token",
    "KEY=val=",
  ]) {
    const res = validateApiKeyValue(bad);
    assert.equal(res.ok, false, `应拒绝 ${bad}`);
    assert.equal(res.code, "env_assignment");
  }

  // 验证 client.js 前端校验同步放行 Base64 SK 并拦截 ENV=VAL
  const source = fs.readFileSync(path.join(ROOT, "lib/client.js"), "utf8");
  const noop = () => {};
  const hookStates = [];
  const hookRefs = [];
  let si = 0;
  let ri = 0;
  let effects = [];
  const stubReact = {
    createElement(type, props, ...children) {
      if (typeof type === "function") return type({ ...(props ?? {}), children: children.flat(Infinity) });
      return { type, props: props ?? {}, children: children.flat(Infinity) };
    },
    Fragment: Symbol("Fragment"),
    useState(init) {
      const i = si++;
      if (!(i in hookStates)) hookStates[i] = typeof init === "function" ? init() : init;
      return [hookStates[i], (v) => { hookStates[i] = typeof v === "function" ? v(hookStates[i]) : v; }];
    },
    useEffect(fn) { effects.push(fn); },
    useLayoutEffect: noop,
    useCallback(fn) { return fn; },
    useRef(v) { const i = ri++; if (!(i in hookRefs)) hookRefs[i] = { current: v }; return hookRefs[i]; },
  };
  const posted = [];
  const items = [
    { id: "volc-sk", ref: "VOLCENGINE_SECRET_ACCESS_KEY", kind: "volc-sk", required: false, configured: false, writable: true, canClear: false, source: null, masked: null },
  ];
  let captured = null;
  const sandbox = {
    window: { __ModuleLoader__: { load: ({ factory }) => { captured = factory((n) => (n === "react" ? stubReact : {})); } }, addEventListener: noop, removeEventListener: noop },
    document: { documentElement: { getAttribute: () => "zh" }, body: {}, createElement: () => ({ setAttribute: noop, textContent: "" }), head: { appendChild: noop }, querySelector: () => null },
    navigator: { language: "zh-CN" },
    fetch: async (_url, init = {}) => {
      if (init.method === "POST") posted.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ ok: true, items }) };
    },
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: noop, AbortSignal,
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "client.js" });
  let cfgComp = null;
  captured.apply({
    get: (k) => (k === "slots" ? {
      inject: (_n, fn) => { fn(); return () => {}; },
      register: (spec, comp) => { if (spec.name === "plugins.bundle.config") cfgComp = comp; return () => {}; },
    } : undefined),
    effect: (fn) => fn(),
    logger: { warn: noop },
  });
  const render = () => { si = 0; ri = 0; effects = []; return cfgComp({}); };
  const walk = (n, fn) => { if (!n || typeof n !== "object") return; fn(n); for (const c of n.children ?? []) walk(c, fn); };
  render();
  for (const fx of effects) fx();
  await new Promise((r) => setTimeout(r, 0));

  // 1) 输入 ENV=VAL 被拦截，不发 POST
  let tree = render();
  let input = null; let form = null;
  walk(tree, (n) => { if (n.type === "input") input = n; if (n.type === "form") form = n; });
  input.props.onChange({ target: { value: "VOLCENGINE_SECRET_ACCESS_KEY=abc" } });
  tree = render();
  walk(tree, (n) => { if (n.type === "form") form = n; });
  await form.props.onSubmit({ preventDefault: noop });
  assert.equal(posted.length, 0, "前端应拒绝 ENV=VAL");

  // 2) 输入 Base64 SK（单 = 结尾）放行并发 POST
  tree = render();
  walk(tree, (n) => { if (n.type === "input") input = n; });
  input.props.onChange({ target: { value: b64OneEq } });
  tree = render();
  walk(tree, (n) => { if (n.type === "form") form = n; });
  await form.props.onSubmit({ preventDefault: noop });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].value, b64OneEq);
});

// ── P1 #2: ArkQuota external signal abort disposes owned OAuth server ──────
test("P1 #2: ArkQuota external signal.abort() and pre-aborted signal dispose owned VolcOAuthAuth server", async () => {
  const ac = new AbortController();
  const quota = new ArkQuota({
    signal: ac.signal,
    fetchImpl: async () => new Response("{}"),
  });
  const started = await quota.startOAuthLogin({ openBrowser: false });
  assert.equal(started.ok, true);
  assert.equal(quota.oauth.state().state, "waiting");
  const redirectUri = new URL(started.authorizeUrl).searchParams.get("redirect_uri");
  assert.ok(redirectUri);

  ac.abort(new Error("plugin unload"));
  assert.notEqual(quota.oauth.state().state, "waiting", "外部 signal 中止必须同步 dispose OAuth 回环服务");
  await assert.rejects(() => fetch(redirectUri), "回环回调端口应已关闭");

  // 构造时信号已 aborted
  const preAborted = new AbortController();
  preAborted.abort();
  const quota2 = new ArkQuota({ signal: preAborted.signal, fetchImpl: async () => new Response("{}") });
  const r2 = await quota2.startOAuthLogin({ openBrowser: false });
  assert.equal(r2.ok, false, "预中止的 ArkQuota 应立刻 dispose 其拥有的 OAuth");
});

// ── P1 #3 & #4: VolcOAuthAuth concurrency, epoch, save error, redirect, openSystemBrowser ──
test("P1 #3 & #4: VolcOAuthAuth coalesces concurrent start, prevents logout resurrection, checks saveOAuthSession, and rejects control chars in openSystemBrowser", async () => {
  // 1) openSystemBrowser 控制字符与协议拒收
  assert.equal(await openSystemBrowser("https://signin.volcengine.com/\r\nfoo"), false);
  assert.equal(await openSystemBrowser("https://signin.volcengine.com/\tfoo"), false);
  assert.equal(await openSystemBrowser("https://signin.volcengine.com/\0foo"), false);
  assert.equal(await openSystemBrowser("http://signin.volcengine.com/oauth"), false);
  assert.equal(await openSystemBrowser("javascript:alert(1)"), false);

  // 2) 并发 start() 合并到同一个回调服务
  const store1 = path.join(TMP, "oauth-coalesce.json");
  let openCalls = 0;
  const oauth1 = new VolcOAuthAuth({
    storeFile: store1,
    openBrowser: async () => { openCalls += 1; return true; },
  });
  try {
    const [a, b] = await Promise.all([
      oauth1.start({ openBrowser: true }),
      oauth1.start({ openBrowser: true }),
    ]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(a.authorizeUrl, b.authorizeUrl, "并发 start() 必须共享同一个回环端口与 state");
    assert.equal(openCalls, 1);
  } finally {
    oauth1.dispose();
  }

  // 3) start() 进行中被 dispose() 关闭新建服务器且不挂起
  const oauthDisp = new VolcOAuthAuth({
    storeFile: path.join(TMP, "oauth-disp.json"),
    openBrowser: async () => true,
  });
  const startP = oauthDisp.start({ openBrowser: false });
  oauthDisp.dispose();
  const dispRes = await startP;
  assert.equal(dispRes.ok, false);

  // 4) logout() 在 exchangeCode 途中：中止换票、返回 409/500、绝不复活会话落盘，且校验 redirect:"error" 与 Connection: close
  const storeEpoch = path.join(TMP, "oauth-epoch.json");
  let releaseExchange;
  let exchangeFetchInit = null;
  const exchangeGate = new Promise((r) => { releaseExchange = r; });
  const oauthEpoch = new VolcOAuthAuth({
    storeFile: storeEpoch,
    openBrowser: async () => true,
    fetchImpl: async (_url, init) => {
      exchangeFetchInit = init;
      await exchangeGate;
      return new Response(JSON.stringify({
        access_token: JSON.stringify({ access_key_id: "AK-late", secret_access_key: "SK-late", session_token: "STS-late" }),
        refresh_token: "RT-late",
        expires_in: 3600,
      }), { status: 200 });
    },
  });
  try {
    const started = await oauthEpoch.start({ openBrowser: false });
    const parsed = new URL(started.authorizeUrl);
    const redirectUri = parsed.searchParams.get("redirect_uri");
    const state = parsed.searchParams.get("state");
    const cbPromise = fetch(`${redirectUri}?code=abc&state=${encodeURIComponent(state)}`);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(exchangeFetchInit?.redirect, "error", "token 换取必须声明 redirect: error");
    oauthEpoch.logout();
    assert.equal(exchangeFetchInit?.signal?.aborted, true, "logout 应中止在途 exchangeCode");
    releaseExchange();
    const cbRes = await cbPromise;
    assert.equal(cbRes.headers.get("connection")?.toLowerCase(), "close");
    assert.notEqual(cbRes.status, 200);
    assert.equal(loadOAuthSession(storeEpoch), null, "logout 后晚到的 exchangeCode 绝不得复活会话文件");
    assert.equal(oauthEpoch.state().state, "idle", "晚到的回调不得覆写 logout 的 idle 状态");
  } finally {
    oauthEpoch.dispose();
  }

  // 5) logout() 在 refreshSession 途中：绝不把刷新结果落盘复活
  const storeRef = path.join(TMP, "oauth-ref-epoch.json");
  saveOAuthSession({
    accessKeyId: "AK-old", secretAccessKey: "SK-old", sessionToken: "STS-old",
    refreshToken: "RT-old", expiresAt: Date.now() - 1000,
  }, storeRef);
  let releaseRefresh;
  let refreshInit = null;
  const refreshGate = new Promise((r) => { releaseRefresh = r; });
  const oauthRef = new VolcOAuthAuth({
    storeFile: storeRef,
    fetchImpl: async (_url, init) => {
      refreshInit = init;
      await refreshGate;
      return new Response(JSON.stringify({
        access_token: JSON.stringify({ access_key_id: "AK-new", secret_access_key: "SK-new", session_token: "STS-new" }),
        refresh_token: "RT-new",
        expires_in: 3600,
      }), { status: 200 });
    },
  });
  try {
    const p = oauthRef.getValidCredentials();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(refreshInit?.redirect, "error", "refresh POST 必须声明 redirect: error");
    oauthRef.logout();
    releaseRefresh();
    await assert.rejects(() => p, /OAUTH_CANCELLED|退出/);
    assert.equal(loadOAuthSession(storeRef), null, "logout 后在途 refresh 绝不得落盘复活会话");
  } finally {
    oauthRef.dispose();
  }

  // 6) saveOAuthSession 落盘失败时回调必须返回 500 而非 200「授权成功」
  const blockerFile = path.join(TMP, "not-a-dir");
  fs.writeFileSync(blockerFile, "file");
  const badStore = path.join(blockerFile, "nested", "oauth.json");
  const oauthBadSave = new VolcOAuthAuth({
    storeFile: badStore,
    openBrowser: async () => true,
    fetchImpl: async () => new Response(JSON.stringify({
      access_token: JSON.stringify({ access_key_id: "AK-1", secret_access_key: "SK-1", session_token: "STS-1" }),
      refresh_token: "RT-1",
      expires_in: 3600,
    }), { status: 200 }),
  });
  try {
    const started = await oauthBadSave.start({ openBrowser: false });
    const parsed = new URL(started.authorizeUrl);
    const cbRes = await fetch(`${parsed.searchParams.get("redirect_uri")}?code=ok&state=${encodeURIComponent(parsed.searchParams.get("state"))}`);
    assert.equal(cbRes.status, 500, "落盘失败绝不可返回 HTTP 200 授权成功");
    assert.equal(oauthBadSave.state().state, "failed");
  } finally {
    oauthBadSave.dispose();
  }
});

// ── P1 #5: Paired AK/SK resolution & .env parsing/caching ──────────────────
test("P1 #5: Paired AK/SK never mixes across accounts and .env strips comments, applies last-win, and caches by mtime/size", async () => {
  // 1) 主组半配（只有 AK，无 SK）+ 兜底组全配 → 返回 null，绝不混拼
  const mixedCtx = {
    credentials: {
      resolve: async (ref) => {
        const k = String(ref);
        if (k === "VOLCENGINE_ACCESS_KEY_ID") return { value: "AK-acct-A" };
        if (k === "VOLC_ACCESSKEY") return { value: "AK-acct-B" };
        if (k === "VOLC_SECRETKEY") return { value: "SK-acct-B" };
        return null;
      },
    },
  };
  assert.equal(await resolveStaticVolcAccessKey(mixedCtx), null, "高优先级半配时绝不可与低优先级 SK 混拼");

  // 2) 主组全空 + 兜底组全配 → 正常命中兜底组
  const fallbackCtx = {
    credentials: {
      resolve: async (ref) => {
        const k = String(ref);
        if (k === "VOLC_ACCESSKEY") return { value: "AK-acct-B" };
        if (k === "VOLC_SECRETKEY") return { value: "SK-acct-B" };
        return null;
      },
    },
  };
  const resolvedFallback = await resolveStaticVolcAccessKey(fallbackCtx);
  assert.equal(resolvedFallback?.accessKeyId, "AK-acct-B");
  assert.equal(resolvedFallback?.secretAccessKey, "SK-acct-B");

  // 3) parseDotEnv：行内注释、引号保留 #、重复键后者胜出
  const parsed = parseDotEnv([
    "# comment",
    "VOLC_ACCESSKEY=AK-old # trailing comment",
    "VOLC_ACCESSKEY=AK-new # wins",
    "VOLC_SECRETKEY=\"SK#keep#hash\" # comment after quote",
    "export SINGLE='val#1'",
  ].join("\n"));
  assert.equal(parsed.get("VOLC_ACCESSKEY"), "AK-new");
  assert.equal(parsed.get("VOLC_SECRETKEY"), "SK#keep#hash");
  assert.equal(parsed.get("SINGLE"), "val#1");

  // 4) .env mtime/size 缓存命中 & 文件更新后自动失效
  const envFile = path.join(HOME, ".env");
  fs.writeFileSync(envFile, "VOLC_ACCESSKEY=AK-file-1 # c\nVOLC_SECRETKEY=SK-file-1\n", { mode: 0o600 });
  try {
    const r1 = await resolveStaticVolcAccessKey(null);
    assert.equal(r1?.accessKeyId, "AK-file-1");
    const r2 = await resolveStaticVolcAccessKey(null);
    assert.equal(r2?.accessKeyId, "AK-file-1");
    fs.writeFileSync(envFile, "VOLC_ACCESSKEY=AK-file-22\nVOLC_SECRETKEY=SK-file-22\n", { mode: 0o600 });
    const r3 = await resolveStaticVolcAccessKey(null);
    assert.equal(r3?.accessKeyId, "AK-file-22");
  } finally {
    fs.rmSync(envFile, { force: true });
  }
});

// ── P1 #6: ArkQuota invalidateCredentials, !creds clear, logoutOAuth seq, index.js dedupe ──
test("P1 #6: ArkQuota clears cache on invalidateCredentials/!creds, guards logoutOAuth seq, and index.js deduplicates credential-triggered refresh", async () => {
  let hasAk = true;
  const ctx = {
    credentials: {
      resolve: async (ref) => {
        if (!hasAk) return null;
        if (String(ref) === "VOLCENGINE_ACCESS_KEY_ID") return { value: "AK-1" };
        if (String(ref) === "VOLCENGINE_SECRET_ACCESS_KEY") return { value: "SK-1" };
        return null;
      },
    },
  };
  const usageFetch = async () => new Response(JSON.stringify({
    Result: { PlanType: "Large", AFPFiveHour: { Quota: 1000, Used: 200, ResetTime: Date.now() + 3600_000 } },
  }), { status: 200 });

  const q = new ArkQuota({ ctx, fetchImpl: usageFetch, ttlMs: 60_000 });
  try {
    assert.equal((await q.refresh({ force: true })).ok, true);
    assert.equal(q.peek().ok, true);
    assert.equal((await q.authState()).lastUsedMode, "aksk");

    // 1) invalidateCredentials 立刻清空缓存与账本并重置 lastUsedMode
    q.invalidateCredentials();
    assert.equal(q.peek().ok, false);
    assert.equal((await q.authState()).lastUsedMode, "none");

    // 2) 重新拉取后清除凭据再 refresh → !creds 必须清空旧缓存
    assert.equal((await q.refresh({ force: true })).ok, true);
    assert.equal(q.peek().ok, true);
    hasAk = false;
    const noCredRes = await q.refresh({ force: true, bypassBackoff: true });
    assert.equal(noCredRes.ok, false);
    assert.equal(q.peek().ok, false, "清除 AK/SK 后不得继续展示旧账号缓存额度");
  } finally {
    q.dispose();
  }

  // 3) logoutOAuth() 在 refresh 途中 bump seq，防止晚到响应复活缓存与 lastUsedMode
  const storeLogout = path.join(TMP, "quota-logout-seq.json");
  saveOAuthSession({
    accessKeyId: "AK-o", secretAccessKey: "SK-o", sessionToken: "STS-o",
    refreshToken: "RT-o", expiresAt: Date.now() + 3600_000,
  }, storeLogout);
  let releaseUsage;
  const usageGate = new Promise((r) => { releaseUsage = r; });
  const oauth = new VolcOAuthAuth({ storeFile: storeLogout });
  const qLogout = new ArkQuota({
    oauth,
    fetchImpl: async () => {
      await usageGate;
      return new Response(JSON.stringify({
        Result: { PlanType: "Max", AFPFiveHour: { Quota: 5000, Used: 100, ResetTime: Date.now() + 3600_000 } },
      }), { status: 200 });
    },
  });
  try {
    const inflight = qLogout.refresh({ force: true });
    await new Promise((r) => setTimeout(r, 20));
    qLogout.logoutOAuth();
    releaseUsage();
    await inflight;
    assert.equal(qLogout.peek().ok, false, "logoutOAuth 之后晚到的刷新不得复活 #cache");
    assert.equal((await qLogout.authState()).lastUsedMode, "none", "logoutOAuth 之后晚到的刷新不得复活 #lastAuthMode");
  } finally {
    qLogout.dispose();
    oauth.dispose();
  }

  // 4) index.js: creds.set 既触发 credentials/reference-updated 又走 onChanged 时不发重复 GetAFPUsage
  const disposers = [];
  let routeHandler = null;
  let credListener = null;
  const store = new Map([["VOLCENGINE_ACCESS_KEY_ID", "AK-init"]]);
  const realFetch = globalThis.fetch;
  let afpCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("GetAFPUsage")) {
      afpCalls += 1;
      return new Response(JSON.stringify({
        Result: { PlanType: "Medium", AFPFiveHour: { Quota: 100, Used: 10, ResetTime: Date.now() + 3600_000 } },
      }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };
  try {
    const credentials = {
      async describe(ref) {
        const k = String(ref);
        return store.has(k) ? { configured: true, source: "file", writable: true } : { configured: false, writable: true };
      },
      async resolve(ref) {
        const k = String(ref);
        return store.has(k) ? { value: store.get(k), source: "file" } : undefined;
      },
      async set(ref, val) {
        const k = String(ref);
        store.set(k, val);
        credListener?.(k);
      },
      async unset(ref) {
        const k = String(ref);
        store.delete(k);
        credListener?.(k);
      },
    };
    const webServer = { host: "127.0.0.1", protocol: "http", register(spec) { routeHandler = spec.handler; return () => {}; } };
    const pluginCtx = {
      fiber: { entry: { options: { id: "ark-dedupe" } } },
      llm: { registerConfigurableProviders() {}, registerAdapter: () => () => {}, emitAdaptersUpdated() {} },
      credentials,
      get: (k) => (k === "credentials" ? credentials : k === "webServer" ? webServer : undefined),
      inject: (deps, fn) => { if (deps.includes("webServer")) fn(pluginCtx); return () => {}; },
      effect: (fn) => { const d = fn(); if (typeof d === "function") disposers.push(d); return () => {}; },
      on: (ev, fn) => { if (ev === "credentials/reference-updated") credListener = fn; return () => {}; },
      interval: () => () => {},
      logger: { info() {}, warn() {}, debug() {} },
    };
    applyPlugin(pluginCtx, { proxy: "none" });
    const res = makeRes();
    await routeHandler(makeReq({
      method: "POST",
      url: "/ark-agent-plan/credentials",
      headers: { host: "127.0.0.1:49419", origin: "http://127.0.0.1:49419", "sec-fetch-site": "same-origin", "content-type": "application/json" },
      body: { ref: "VOLCENGINE_SECRET_ACCESS_KEY", value: "ZTA0NDRiMzAwZGU5YTQ5ZWQxYzAyNDAzNTljM2E2NmY=" },
    }), res);
    assert.equal(res.status, 200);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(afpCalls, 1, `同一次保存凭据只能发 1 次 GetAFPUsage，实际 ${afpCalls}`);
  } finally {
    for (const d of disposers) { try { d(); } catch { /* ignore */ } }
    globalThis.fetch = realFetch;
  }
});

// ── P1 #7: content.js off-thinking, system-reminder escaping, assistant offloaded image ──
test("P1 #7: content.js emits thinking:disabled for off without explicitThinkingToggle, escapes </system-reminder>, and projects assistant offloaded image", async () => {
  const modelNoToggle = {
    id: "deepseek-v4-pro",
    transport: "responses",
    reasoning: true,
    reasoningEfforts: ["off", "low", "high"],
    defaultReasoningEffort: "high",
    explicitThinkingToggle: false,
    input: ["text", "image"],
    maxTokens: 16384,
  };
  const body = await buildRequestBody(
    { reasoningEffort: "off", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] },
    modelNoToggle,
  );
  assert.deepEqual(body.thinking, { type: "disabled" });
  assert.equal(body.reasoning, undefined);

  // </system-reminder> 转义
  const wrapped = wrapSystemReminder("foo </system-reminder> bar </SYSTEM-REMINDER>");
  assert.ok(wrapped.startsWith("<system-reminder>\n") && wrapped.endsWith("\n</system-reminder>"));
  assert.equal((wrapped.match(/<\/system-reminder>/gi) ?? []).length, 1, "正文中的闭合标签必须被转义");

  // assistant offloaded image 投影
  const input = await buildInput({
    messages: [
      { role: "user", content: [{ type: "text", text: "draw" }] },
      { role: "system", content: [{ type: "text", text: "inject </system-reminder> test" }] },
      { role: "assistant", content: [{ type: "image", offloaded: true, attachment: { attachmentId: "sha256:" + "a".repeat(64), mediaType: "image/png" } }] },
    ],
  }, modelNoToggle, { imageHostPath: () => "/host/a.png" }, (p) => p.replace("/host", "/sandbox"));
  assert.ok(input[1].content[0].text.includes("<\\/system-reminder>"));
  assert.ok(input[2].content[0].text.includes("/sandbox/a.png"));
});

// ── P1 #8: chat.js parallel index:0 collision guard, metadata-only user msg, system-reminder escape, cache_creation ──
test("P1 #8: chat.js guards index:0 tool call collisions, skips empty metadata-only user turns, escapes </system-reminder>, and maps cache_creation_input_tokens", async () => {
  // 1) 并行 tool_calls 复用 index:0 但 id 不同 → 拆成两个独立完整块
  const chunks = [];
  for await (const c of chatToDshChunks(sseStream([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_A", function: { name: "read", arguments: '{"path":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "", function: { arguments: '"a.txt"}' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_B", function: { name: "write", arguments: '{"path":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "", function: { arguments: '"b.txt"}' } }] } }] },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 100, completion_tokens: 20, cache_creation_input_tokens: 40, prompt_tokens_details: { cached_tokens: 10 } } },
    "data: [DONE]\n\n",
  ]))) {
    chunks.push(c);
  }
  const toolEnds = chunks.filter((c) => c.type === "block-end" && c.block.type === "tool-call").map((c) => c.block);
  assert.equal(toolEnds.length, 2);
  assert.equal(toolEnds[0].id, "call_A");
  assert.equal(toolEnds[0].name, "read");
  assert.equal(toolEnds[0].arguments, '{"path":"a.txt"}');
  assert.equal(toolEnds[1].id, "call_B");
  assert.equal(toolEnds[1].name, "write");
  assert.equal(toolEnds[1].arguments, '{"path":"b.txt"}');
  const usageChunk = chunks.find((c) => c.type === "usage");
  assert.equal(usageChunk?.usage?.cacheWriteTokens, 40);
  assert.equal(usageChunk?.usage?.cacheReadTokens, 10);

  // 2) metadata-only user message（tool-addition/tool-removal）不发空 user 轮，也不裁掉当前轮 reasoning_content
  const chatModel = { id: "kimi-k2.7-code", transport: "chat", reasoning: true, reasoningEfforts: ["high"], input: ["text"], maxTokens: 8192 };
  const body = await buildChatRequestBody({
    messages: [
      { role: "user", content: [{ type: "text", text: "real question" }] },
      { role: "assistant", content: [{ type: "reasoning", text: "ACTIVE_COT" }, { type: "tool-call", id: "c1", name: "ls", arguments: "{}" }] },
      { role: "tool", toolCallId: "c1", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: [{ type: "tool-addition", toolName: "extra" }] },
      { role: "developer", content: [{ type: "text", text: "break </system-reminder> tag" }] },
    ],
  }, chatModel, "high");
  assert.equal(body.messages.find((m) => m.role === "assistant")?.reasoning_content, "ACTIVE_COT", "tool-addition 不得被误判为新用户轮而裁掉当前思维链");
  assert.equal(body.messages.some((m) => m.role === "user" && m.content === ""), false, "纯 tool-addition 用户消息不得生成空 user 轮");
  const reminder = body.messages.find((m) => m.role === "user" && String(m.content).includes("<system-reminder>"));
  assert.ok(reminder?.content.includes("<\\/system-reminder>"));
});

// ── P1 #9: ark-api.js & multimodal.js per-poll timeout & readJson retry ────
test("P1 #9: video polling retries transient corrupt/empty poll JSON inside videoFromTask and applies per-poll timeout", async () => {
  let pollAttempt = 0;
  let sawAbortSignal = false;
  const gen = runMultimodal({
    model: { id: "doubao-seedance-2.0", transport: "video" },
    options: { messages: [{ role: "user", content: [{ type: "text", text: "cat" }] }] },
    baseUrl: "https://ark.example.invalid/api/plan/v3",
    apiKey: "k",
    routeName: "Ark",
    video: { pollIntervalMs: 5, maxWaitMs: 5000 },
    fetchImpl: async (url, init) => {
      if (init.method === "POST") return new Response(JSON.stringify({ id: "t-retry" }), { status: 200 });
      if (String(url).includes("/contents/generations/tasks/")) {
        pollAttempt += 1;
        sawAbortSignal = Boolean(init.signal);
        if (pollAttempt === 1) return new Response("", { status: 200 }); // 空体 → readJson 抛 STREAM_CLOSED，应重试
        if (pollAttempt === 2) return new Response("not-json", { status: 200 }); // 坏 JSON → 重试
        return new Response(JSON.stringify({
          id: "t-retry", status: "succeeded", duration: 5,
          content: { video_url: "https://media.example.invalid/v.mp4" },
        }), { status: 200 });
      }
      // 跳过下载（无附件存储，安全降级给链接）
      throw new Error("download skipped");
    },
  });
  const out = [];
  for await (const c of gen) out.push(c);
  assert.equal(pollAttempt, 3);
  assert.equal(sawAbortSignal, true);
  assert.ok(out.some((c) => c.type === "finish" && c.reason.kind === "stop"));

  // waitVideoTask 每次 poll 都传入有效 AbortSignal
  let waitSignal = null;
  const done = await waitVideoTask({
    apiKey: "k", taskId: "t-ok", pollIntervalMs: 5, maxWaitMs: 5000,
    fetchImpl: async (_u, init) => {
      waitSignal = init.signal;
      return new Response(JSON.stringify({ id: "t-ok", status: "succeeded" }), { status: 200 });
    },
  });
  assert.equal(done.status, "succeeded");
  assert.ok(waitSignal instanceof AbortSignal);
});

// ── P1 #10: catalog.js per-doc timeout, 5 MiB bound, 6h memory cache ───────
test("P1 #10: DynamicCatalog enforces per-doc timeout, max doc bytes, and 6h in-memory doc cache", async () => {
  let doc1Calls = 0;
  let doc2Calls = 0;
  let doc3Calls = 0;
  const ctx = { get: (n) => (n === "credentials" ? { resolve: async () => ({ value: "K" }) } : undefined) };
  const catalog = new DynamicCatalog({
    ctx,
    probeUrl: "https://ark.example.invalid/api/plan/v3/responses",
    apiKeyCandidates: ["K"],
    pluginName: "test",
    docSources: [
      "https://doc1.invalid/hang",
      "https://doc2.invalid/huge",
      "https://doc3.invalid/ok",
    ],
    docTimeoutMs: 60,
    docMaxBytes: 128,
    docCacheTtlMs: 60_000,
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      if (u.includes("doc1.invalid")) {
        doc1Calls += 1;
        return new Promise((_res, rej) => {
          init.signal?.addEventListener("abort", () => rej(new DOMException("Timeout", "TimeoutError")));
        });
      }
      if (u.includes("doc2.invalid")) {
        doc2Calls += 1;
        return new Response("x".repeat(512), { status: 200, headers: { "content-length": "512" } });
      }
      if (u.includes("doc3.invalid")) {
        doc3Calls += 1;
        return new Response("doubao-seed-2.1-lite\n", { status: 200 });
      }
      const body = JSON.parse(init.body);
      if (body.input === "hi") return new Response(JSON.stringify({ model: body.model }), { status: 200 });
      return new Response("MissingParameter", { status: 400 });
    },
  });

  await catalog.refresh();
  assert.equal(doc1Calls, 1, "挂起的首个文档应在单文档超时后中止");
  assert.equal(doc2Calls, 1, "超限文档应被拦截并继续尝试下一个来源");
  assert.equal(doc3Calls, 1);
  assert.ok(catalog.find("doubao-seed-2.1-lite"));

  // 第二次刷新命中 6 小时内存缓存，不再请求任何文档源
  await catalog.refresh();
  assert.equal(doc1Calls, 1);
  assert.equal(doc2Calls, 1);
  assert.equal(doc3Calls, 1);

  // forceDocRefresh=true 可显式绕过缓存
  await catalog.refresh(undefined, { forceDocRefresh: true });
  assert.equal(doc3Calls, 2);
});

// ── P1 #11 & #12: client.js CSS, English labels, 502 login JSON, failed login, logout, poll guard, double-click ──
test("P1 #11 & #12: client.js CSS tokens, button types, English i18n, 502 login payload, logout wiring, and background poll guard", async () => {
  const source = fs.readFileSync(path.join(ROOT, "lib/client.js"), "utf8");

  // CSS 静态检查
  assert.ok(!source.includes("--dsw-font-mono"), "不得引用未定义的 --dsw-font-mono");
  assert.doesNotMatch(source, /font\s*:[^;]*var\(/, "不得在 font 简写中使用 var()");
  assert.ok(source.includes("--dsw-alias-button-primary-fill"), "primary 按钮应使用 --dsw-alias-button-primary-fill");
  assert.ok(source.includes("--dsw-alias-label-primary-foreground"), "primary 按钮文字应使用 --dsw-alias-label-primary-foreground");
  assert.ok(source.includes("--dsw-alias-bg-overlay"), "panel 背景应优先使用 --dsw-alias-bg-overlay");
  assert.ok(source.includes("max-height:75vh;overflow-y:auto"), "panel 应支持 75vh 滚动");
  assert.ok(source.includes(".arkq-panel a.arkq-btn"), "链接按钮需提高选择器权重抵抗主题覆盖");
  assert.ok(source.includes(".arkq-cfg h4.arkq-cfg-title"), "标题需提高选择器权重");
  assert.ok(source.includes(".arkq-cfg code.arkq-cfg-code"), "代码标签需提高选择器权重");
  assert.ok(source.includes("--ds-font-family-code"), "等宽字体应使用 --ds-font-family-code");
  assert.ok(source.includes("flex-wrap:wrap"), "页脚按钮区应支持换行");

  // 英文环境 + Panel 渲染测试（502 login JSON、failed 状态、logout 按钮、去重 authWaiting、2.5s poll 守卫）
  const noop = () => {};
  const hookStates = [];
  const hookRefs = [];
  const hookCallbacks = [];
  const effectRecords = [];
  let hi = 0; let ri = 0; let ci = 0; let ei = 0;
  let BadgeComp = null;
  const intervals = [];
  const pendingFetches = [];
  const depsChanged = (a, b) => !a || !b || a.length !== b.length || b.some((v, i) => !Object.is(v, a[i]));

  const stubReact = {
    createElement(type, props, ...children) {
      if (type?.name === "Badge") { BadgeComp = type; return null; }
      if (typeof type === "function") return type({ ...(props ?? {}), children: children.flat(Infinity) });
      return { type, props: props ?? {}, children: children.flat(Infinity) };
    },
    Fragment: Symbol("Fragment"),
    useState(init) {
      const i = hi++;
      if (!(i in hookStates)) hookStates[i] = typeof init === "function" ? init() : init;
      return [hookStates[i], (v) => { hookStates[i] = typeof v === "function" ? v(hookStates[i]) : v; }];
    },
    useEffect(fn, deps) {
      const i = ei++;
      const prev = effectRecords[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        prev?.cleanup?.();
        effectRecords[i] = { deps, cleanup: fn() };
      }
    },
    useLayoutEffect: noop,
    useRef(init) { const i = ri++; if (!(i in hookRefs)) hookRefs[i] = { current: init }; return hookRefs[i]; },
    useCallback(fn, deps) {
      const i = ci++;
      const prev = hookCallbacks[i];
      if (!prev || depsChanged(prev.deps, deps)) hookCallbacks[i] = { fn, deps };
      return hookCallbacks[i].fn;
    },
  };

  let fetchHandler = (url, init) => new Promise((resolve) => { pendingFetches.push({ url, init, resolve }); });
  let captured = null;
  const sandbox = {
    window: { __ModuleLoader__: { load: ({ factory }) => { captured = factory((n) => (n === "react" ? stubReact : n === "react-dom" ? { createPortal: (node) => node } : {})); } }, addEventListener: noop, removeEventListener: noop, innerWidth: 1280, innerHeight: 800 },
    document: { documentElement: { getAttribute: () => "en" }, hidden: false, body: {}, createElement: () => ({ setAttribute: noop, textContent: "" }), head: { appendChild: noop }, querySelector: () => null, addEventListener: noop, removeEventListener: noop },
    navigator: { language: "en-US" },
    fetch: (url, init) => fetchHandler(url, init),
    AbortController,
    AbortSignal,
    console, setTimeout, clearTimeout,
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval: noop,
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "client.js" });

  let BadgeRender = null;
  captured.apply({
    get: (k) => (k === "slots" ? {
      inject: (_n, fn) => { fn(); return () => {}; },
      register: (spec, comp) => { if (spec.name === "conversation.input.right") BadgeRender = comp; return () => {}; },
    } : undefined),
    effect: (fn) => fn(),
    logger: { warn: noop },
  });
  BadgeRender();

  const renderBadge = () => { hi = 0; ri = 0; ci = 0; ei = 0; return BadgeComp({}); };
  const walk = (n, fn) => { if (!n || typeof n !== "object") return; fn(n); for (const c of n.children ?? []) walk(c, fn); };

  renderBadge(); // mount GET
  assert.equal(pendingFetches.length, 1);
  pendingFetches.shift().resolve({
    ok: true, status: 200,
    json: async () => ({
      ok: true,
      data: { planType: "medium", fetchedAt: Date.now(), windows: [{ key: "fiveHour", label: "近 5 小时", percentUsed: 12, remaining: 88, quota: 100 }] },
      auth: { mode: "oauth", login: { state: "failed", message: "OAuth callback timed out" } },
    }),
  });
  await new Promise((r) => setTimeout(r, 0));

  // 打开面板并检查：英文窗口名、failed 消息、logout 按钮、全部 button 带 type="button"
  hookStates[0] = true; // open
  hookStates[4] = true; // mine
  const tree = renderBadge();
  const texts = [];
  const buttons = [];
  walk(tree, (n) => {
    if (n.type === "button") buttons.push(n);
    for (const c of n.children ?? []) if (typeof c === "string") texts.push(c);
  });
  assert.ok(texts.includes("5-hour"), `英文模式下窗口标签应渲染为 5-hour，实际：${JSON.stringify(texts)}`);
  assert.ok(!texts.includes("近 5 小时"), "英文模式下不应泄漏服务端中文窗口标签");
  assert.ok(texts.includes("OAuth callback timed out"), "Panel 应展示 auth.login.state=failed 的失败原因");
  assert.ok(buttons.length >= 3 && buttons.every((b) => b.props.type === "button"), "Panel 与 Badge 内所有非 submit 按钮必须声明 type=\"button\"");
  const logoutBtn = buttons.find((b) => b.children.includes("Sign out"));
  assert.ok(logoutBtn, "OAuth 模式下应渲染退出授权按钮");

  // 点击 logout 触发 POST /ark-agent-plan/quota/logout
  const logoutDone = logoutBtn.props.onClick();
  assert.equal(pendingFetches.at(-1)?.url, "/ark-agent-plan/quota/logout");
  assert.equal(pendingFetches.at(-1)?.init?.method, "POST");
  pendingFetches.pop().resolve({ ok: true, status: 200, json: async () => ({ ok: true, auth: { mode: "none", login: { state: "idle" } } }) });
  await logoutDone;
  assert.equal(hookStates[1], null, "退出授权成功后应清空旧额度数据");

  // 502 login 错误 JSON 不被吞成 HTTP 502
  const treeAfterLogout = renderBadge();
  let loginBtn = null;
  walk(treeAfterLogout, (n) => { if (n.type === "button" && n.children.some((c) => typeof c === "string" && c.includes("Sign in"))) loginBtn = n; });
  assert.ok(loginBtn);
  const loginFailP = loginBtn.props.onClick();
  pendingFetches.pop().resolve({
    ok: false, status: 502,
    json: async () => ({ ok: false, error: "callback bind EACCES", auth: { mode: "none", login: { state: "failed", message: "callback bind EACCES" } } }),
  });
  await loginFailP;
  assert.equal(hookStates[2], "callback bind EACCES", "502 登录失败应保留真实 JSON 错误信息而非吞成 HTTP 502");

  // waitingOAuth 且 windows 为空时，不重复显示两次 authWaiting；且 2.5s 轮询不得中止在途请求
  hookStates[1] = null;
  hookStates[2] = null;
  hookStates[5] = { mode: "none", login: { state: "waiting", authorizeUrl: "https://signin.volcengine.com/auth" } };
  const waitingTree = renderBadge();
  const waitingTexts = [];
  walk(waitingTree, (n) => { for (const c of n.children ?? []) if (typeof c === "string") waitingTexts.push(c); });
  const waitMatches = waitingTexts.filter((s) => s.includes("Waiting for Volcengine OAuth"));
  assert.equal(waitMatches.length, 1, `空窗口等待授权时只应显示 1 次等待文案，实际 ${waitMatches.length}`);

  const poll2500 = intervals.find((it) => it.ms === 2_500);
  assert.ok(poll2500, "应启动 2.5s OAuth 等待轮询");
  // 发起一次后台轮询挂起，再触发一次 tick：不得 abort 在途请求也不得新发第二次
  poll2500.fn();
  assert.equal(pendingFetches.length, 1);
  const firstSignal = pendingFetches[0].init.signal;
  poll2500.fn();
  assert.equal(pendingFetches.length, 1, "有在途请求时 2.5s 轮询应跳过");
  assert.equal(firstSignal.aborted, false, "2.5s 轮询绝不得中止在途请求");
  pendingFetches.pop().resolve({ ok: true, status: 200, json: async () => ({ ok: false, error: "wait" }) });
  await new Promise((r) => setTimeout(r, 0));

  // 英文网络异常提示使用英文文案而非硬编码中文
  fetchHandler = async () => { throw new Error("socket closed"); };
  await hookCallbacks[0].fn(false);
  assert.match(String(hookStates[2]), /^Quota endpoint unreachable: socket closed$/);

  hookStates[1] = { planType: "medium", windows: [{ key: "fiveHour", percentUsed: 73 }] };
  await hookCallbacks[0].fn(false);
  assert.match(JSON.stringify(renderBadge()), /73% · Last known/);
  fetchHandler = async () => Response.json({ ok: false, error: "unauthorized", auth: { mode: "none" } });
  await hookCallbacks[0].fn(false);
  assert.equal(hookStates[1], null);
  assert.doesNotMatch(JSON.stringify(renderBadge()), /73%/);

  // ApiKeyConfigSection 同步双击 Save 仅发 1 次 POST
  let cfgComp = null;
  let cfgPostCount = 0;
  let releaseCfgPost;
  const cfgGate = new Promise((r) => { releaseCfgPost = r; });
  const cfgStates = [];
  const cfgRefs = [];
  let csi = 0; let cri = 0; let cEffects = [];
  const cfgReact = {
    createElement(type, props, ...children) {
      if (typeof type === "function") return type({ ...(props ?? {}), children: children.flat(Infinity) });
      return { type, props: props ?? {}, children: children.flat(Infinity) };
    },
    Fragment: Symbol("Fragment"),
    useState(init) {
      const i = csi++;
      if (!(i in cfgStates)) cfgStates[i] = typeof init === "function" ? init() : init;
      return [cfgStates[i], (v) => { cfgStates[i] = typeof v === "function" ? v(cfgStates[i]) : v; }];
    },
    useEffect(fn) { cEffects.push(fn); },
    useLayoutEffect: noop,
    useCallback(fn) { return fn; },
    useRef(v) { const i = cri++; if (!(i in cfgRefs)) cfgRefs[i] = { current: v }; return cfgRefs[i]; },
  };
  let cfgMod = null;
  const cfgItems = [{ id: "primary", ref: "ARK_AGENT_PLAN_CN_API_KEY", kind: "agent-plan", required: true, configured: false, writable: true, canClear: false, source: null, masked: null }];
  const cfgSandbox = {
    window: { __ModuleLoader__: { load: ({ factory }) => { cfgMod = factory((n) => (n === "react" ? cfgReact : {})); } }, addEventListener: noop, removeEventListener: noop },
    document: { documentElement: { getAttribute: () => "en" }, body: {}, createElement: () => ({ setAttribute: noop, textContent: "" }), head: { appendChild: noop }, querySelector: () => null },
    navigator: { language: "en-US" },
    fetch: async (_u, init = {}) => {
      if (init.method === "POST") {
        cfgPostCount += 1;
        await cfgGate;
        return { ok: true, status: 200, json: async () => ({ ok: true, items: cfgItems }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, items: cfgItems }) };
    },
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: noop, AbortSignal,
  };
  vm.createContext(cfgSandbox);
  vm.runInContext(source, cfgSandbox, { filename: "client.js" });
  cfgMod.apply({
    get: (k) => (k === "slots" ? {
      inject: (_n, fn) => { fn(); return () => {}; },
      register: (spec, comp) => { if (spec.name === "plugins.bundle.config") cfgComp = comp; return () => {}; },
    } : undefined),
    effect: (fn) => fn(),
    logger: { warn: noop },
  });
  const renderCfg = () => { csi = 0; cri = 0; cEffects = []; return cfgComp({}); };
  renderCfg();
  for (const fx of cEffects) fx();
  await new Promise((r) => setTimeout(r, 0));
  let cfgTree = renderCfg();
  let cfgInput = null; let cfgForm = null;
  walk(cfgTree, (n) => { if (n.type === "input") cfgInput = n; });
  cfgInput.props.onChange({ target: { value: "ark-valid-key-1234" } });
  cfgTree = renderCfg();
  walk(cfgTree, (n) => { if (n.type === "form") cfgForm = n; });
  const p1 = cfgForm.props.onSubmit({ preventDefault: noop });
  const p2 = cfgForm.props.onSubmit({ preventDefault: noop });
  assert.equal(cfgPostCount, 1, "同步双击保存只应发出 1 次 POST");
  releaseCfgPost();
  await Promise.all([p1, p2]);
});

// ── P2: harness, adapter, timeout, media-io, proxy, route-guard, apikey, image-policy, README ──
test("P2: harness, adapter, timeout, media-io, proxy, route-guard, apikey, image-policy, and README fixes", async () => {
  // 1) harness.js: logs 最多 2 条、URL 去 hash 且封顶 140 字符
  const md = formatHarnessActivity([
    {
      type: "code_interpreter_call",
      data: { outputs: [{ type: "logs", logs: "L1" }, { type: "logs", logs: "L2" }, { type: "logs", logs: "L3" }] },
    },
    {
      type: "web_extractor_call",
      data: { urls: [`https://example.com/${"a".repeat(160)}#secret-hash`] },
    },
  ]);
  assert.ok(md.includes("L1") && md.includes("L2") && !md.includes("L3"));
  assert.ok(!md.includes("#secret-hash"));
  const urlLine = md.split("\n").find((l) => l.startsWith("- https://"));
  assert.ok(urlLine && urlLine.length <= 145, `URL 应截断在 140 字符以内，实际 ${urlLine?.length}`);

  // 2) adapter.js: 未知模型回退 reasoning: false
  let sentBody = null;
  const adapter = new ArkAgentPlanAdapter({
    ctx: { credentials: { resolve: async () => ({ value: "K" }) } },
    catalog: { find: () => undefined, snapshot: () => ({ models: [] }) },
    providerId: "ark-agent-plan",
    displayName: "Ark",
    apiKeyCandidates: ["K"],
    endpoint: "https://ark.example.invalid/api/plan/v3/responses",
    harnessMode: { mode: "none" },
    pluginName: "test",
    defaultReasoning: "high",
    fetchImpl: async (_u, init) => {
      sentBody = JSON.parse(init.body);
      return new Response(sseStream([
        { type: "response.output_item.added", output_index: 0, item: { type: "message" } },
        { type: "response.output_text.delta", output_index: 0, delta: "ok" },
        { type: "response.output_item.done", output_index: 0, item: { type: "message", content: [{ type: "output_text", text: "ok" }] } },
        { type: "response.completed", response: {} },
      ]), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });
  for await (const _ of adapter.stream({ model: "unknown-custom-model", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })) { /* drain */ }
  assert.equal(sentBody?.reasoning, undefined, "未知模型回退不应强塞 reasoning");
  assert.equal(sentBody?.thinking, undefined);

  // 3) timeout.js: 格式化 timeoutMs 与单调时钟
  const d = requestDeadline(undefined, 50);
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(d.timedOut(), true);
  assert.match(String(d.signal.reason?.message ?? ""), /50ms/);
  const classified = classifyFetchError(d.signal.reason, { timedOut: true, timeoutMs: 120_000 });
  assert.equal(classified.code, "TIMEOUT");
  assert.match(classified.message, /120s/);
  d.dispose();

  // 4) media-io.js: Content-Length 超限前置拦截（不读响应体）
  let bodyRead = false;
  await assert.rejects(
    () => downloadMedia(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-length": String(100 * 1024 * 1024) }),
      body: {
        cancel: async () => {},
        getReader() { bodyRead = true; throw new Error("should not read oversized body"); },
      },
    }), "https://example.com/big.mp4", { maxBytes: 1024 * 1024 }),
    /超过.*上限/,
  );
  assert.equal(bodyRead, false, "Content-Length 超限时应在读取流前直接拒绝");

  // 5) proxy.js: 空 NO_PROXY="" 不遮蔽 no_proxy
  assert.equal(shouldBypassProxy("https://internal.corp/api", { NO_PROXY: "", no_proxy: ".internal.corp" }), true);

  // 6) route-guard.js: 双向协议一致校验 + 支持不带冒号的 "https"
  assert.equal(trustedRouteRequest({ headers: { host: "127.0.0.1:443", origin: "https://127.0.0.1" } }, undefined, "http:").reason, "origin-protocol-mismatch");
  assert.equal(trustedRouteRequest({ headers: { host: "127.0.0.1:443", origin: "https://127.0.0.1" } }, undefined, "https").ok, true);
  assert.equal(trustedRouteRequest({ headers: { host: "127.0.0.1:443", origin: "http://127.0.0.1:443" } }, undefined, "https").reason, "origin-protocol-mismatch");

  // 7) apikey.js: 支持 ctx.credentials 回退
  const key = await resolveApiKey({ credentials: { resolve: async () => ({ value: "ark-direct-cred" }) } }, ["ARK_KEY"], "test");
  assert.equal(key, "ark-direct-cred");

  // 8) image-policy.js: 并发图片缩放上限 ≤ 6
  let inflight = 0;
  let peak = 0;
  const msgs = Array.from({ length: 15 }, (_, i) => ({
    role: "user",
    content: [{ type: "image", attachment: { attachmentId: `img-${i}`, width: 1000, height: 1000, mediaType: "image/png" } }],
  }));
  await prepareRequestImages(msgs, {
    model: { id: "m", input: ["text", "image"] },
    attachments: {
      async readImageRequest(ref) {
        inflight += 1;
        peak = Math.max(peak, inflight);
        await new Promise((r) => setTimeout(r, 15));
        inflight -= 1;
        return { mediaType: "image/jpeg", data: Buffer.from("x"), bytes: 1, width: 100, height: 100, id: ref.attachmentId };
      },
    },
  });
  assert.ok(peak <= 6 && peak >= 2, `并发缩放峰值应限制在 ≤6，实际 ${peak}`);

  // 9) README.md: 版本号与 package.json 一致
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  assert.ok(readme.includes(`dsh-ark-agent-plan@${pkg.version}`));
  assert.ok(readme.includes(`github:Fushena/dsh-ark-agent-plan#v${pkg.version}`));
});
