/**
 * 火山方舟免 Cookie / 免 dsh-chrome-bridge 额度鉴权端到端回归测试：
 *   1) Volcengine Signature V4 签名（永久 AK/SK 与 STS X-Security-Token）；
 *   2) 官方 OAuth 2.0 PKCE 完整回环回调流程（防 state 伪造、换 STS、0600 原子落盘、自动触发刷新）；
 *   3) OAuth STS 过期或接口报 SecurityTokenExpired 时自动用 refresh_token 静默续期并重试；
 *   4) 静态 AK/SK 优先级高于 OAuth，全程零浏览器直连 GetAFPUsage / GetPersonalPlan。
 */
import test from "node:test";
import { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const TMP = fs.mkdtempSync("/tmp/ark-volc-oauth-");
const HOME = path.join(TMP, "home");
fs.mkdirSync(HOME, { mode: 0o700 });
process.env.DSH_HOME = HOME;

const {
  signVolcRequest,
  VolcOAuthAuth,
  loadOAuthSession,
  saveOAuthSession,
  clearOAuthSession,
  oauthStorePath,
  VOLC_OAUTH_CLIENT_ID,
} = await import("../lib/volc-auth.js");
const { ArkQuota } = await import("../lib/quota.js");

after(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

test("signVolcRequest produces deterministic Volcengine V4 HMAC-SHA256 signature with and without STS token", () => {
  const fixedNow = new Date("2026-12-16T12:00:00.000Z");
  const base = signVolcRequest({
    accessKeyId: "AKLT-unit",
    secretAccessKey: "SK-unit",
    method: "POST",
    host: "ark.cn-beijing.volcengineapi.com",
    query: { Version: "2024-01-01", Action: "GetAFPUsage" },
    body: "{}",
    now: fixedNow,
  });
  assert.equal(base.url, "https://ark.cn-beijing.volcengineapi.com/?Action=GetAFPUsage&Version=2024-01-01");
  assert.equal(base.xDate, "20261216T120000Z");
  assert.match(base.authorization, /^HMAC-SHA256 Credential=AKLT-unit\/20261216\/cn-beijing\/ark\/request, SignedHeaders=content-type;host;x-content-sha256;x-date, Signature=[a-f0-9]{64}$/);
  assert.equal(base.headers["x-security-token"], undefined);

  const withSts = signVolcRequest({
    accessKeyId: "AKTP-sts",
    secretAccessKey: "SK-sts",
    sessionToken: "STS-token-123",
    method: "POST",
    host: "ark.cn-beijing.volcengineapi.com",
    query: { Action: "GetAFPUsage", Version: "2024-01-01" },
    body: "{}",
    now: fixedNow,
  });
  assert.equal(withSts.headers["x-security-token"], "STS-token-123");
  assert.match(withSts.authorization, /SignedHeaders=content-type;host;x-content-sha256;x-date;x-security-token/);
});

test("VolcOAuthAuth executes full PKCE loopback flow, rejects wrong state, persists 0600, and syncs quota", async () => {
  const storeFile = path.join(HOME, "oauth-flow.json");
  let openedUrl = null;
  let tokenExchangeBody = null;
  let quotaCalls = 0;

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/authorize/oauth/token")) {
      tokenExchangeBody = new URLSearchParams(String(init.body ?? ""));
      return new Response(JSON.stringify({
        access_token: JSON.stringify({
          access_key_id: "AKTP-oauth-1",
          secret_access_key: "SK-oauth-1",
          session_token: "STS-oauth-1",
        }),
        refresh_token: "RT-oauth-1",
        expires_in: 3600,
        token_type: "Bearer",
      }), { status: 200 });
    }
    if (u.includes("Action=GetAFPUsage")) {
      quotaCalls += 1;
      assert.equal(init.headers["x-security-token"], "STS-oauth-1");
      assert.match(String(init.headers.authorization), /^HMAC-SHA256 Credential=AKTP-oauth-1\//);
      return new Response(JSON.stringify({
        Result: {
          PlanType: "medium",
          AFPFiveHour: { Quota: "10000", Used: "2500", ResetTime: Date.now() + 3600_000 },
        },
      }), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${u}`);
  };

  let authorizedPromiseResolve;
  const authorizedPromise = new Promise((r) => { authorizedPromiseResolve = r; });

  const oauth = new VolcOAuthAuth({
    fetchImpl: mockFetch,
    storeFile,
    openBrowser: async (url) => { openedUrl = url; return true; },
    onSuccess: async () => {
      const res = await quota.refresh({ force: true, bypassBackoff: true });
      authorizedPromiseResolve(res);
    },
  });
  const quota = new ArkQuota({ fetchImpl: mockFetch, oauth, ttlMs: 60_000 });

  try {
    const started = await oauth.start({ openBrowser: true });
    assert.equal(started.ok, true);
    assert.equal(started.state, "waiting");
    assert.ok(openedUrl && openedUrl.startsWith("https://signin.volcengine.com/authorize/oauth/authorize?"));
    const authParsed = new URL(openedUrl);
    assert.equal(authParsed.searchParams.get("client_id"), VOLC_OAUTH_CLIENT_ID);
    assert.equal(authParsed.searchParams.get("code_challenge_method"), "S256");
    const redirectUri = authParsed.searchParams.get("redirect_uri");
    const state = authParsed.searchParams.get("state");
    assert.match(redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/);

    // 伪造 state 必须被 400 拒绝且会话保持等待。
    const badRes = await fetch(`${redirectUri}?code=fake&state=wrong-state`);
    assert.equal(badRes.status, 400);
    assert.equal(oauth.state().state, "waiting");

    // 正确 state + code 完成授权。
    const okRes = await fetch(`${redirectUri}?code=valid-auth-code&state=${encodeURIComponent(state)}`);
    assert.equal(okRes.status, 200);

    const synced = await authorizedPromise;
    assert.equal(synced.ok, true);
    assert.equal(quotaCalls, 1);
    assert.equal(tokenExchangeBody.get("grant_type"), "authorization_code");
    assert.equal(tokenExchangeBody.get("code"), "valid-auth-code");
    assert.ok(tokenExchangeBody.get("code_verifier"));

    // 校验 0600 原子落盘与内容
    const stat = fs.statSync(storeFile);
    assert.equal(stat.mode & 0o777, 0o600);
    const saved = loadOAuthSession(storeFile);
    assert.equal(saved.accessKeyId, "AKTP-oauth-1");
    assert.equal(saved.refreshToken, "RT-oauth-1");
    assert.equal(quota.peek().planType, "medium");
    assert.equal(quota.peek().windows[0].used, 2500);
  } finally {
    quota.dispose();
    oauth.dispose();
  }
});

test("ArkQuota auto-refreshes expired OAuth STS via refresh_token and retries OpenAPI once", async () => {
  const storeFile = path.join(HOME, "oauth-refresh.json");
  clearOAuthSession(storeFile);
  saveOAuthSession({
    clientId: VOLC_OAUTH_CLIENT_ID,
    scope: "Console:All:All",
    endpoint: "https://signin.volcengine.com",
    accessKeyId: "AKTP-old",
    secretAccessKey: "SK-old",
    sessionToken: "STS-old",
    refreshToken: "RT-valid",
    expiresAt: Date.now() + 3600_000, // 本地以为未过期，但服务端提前吊销
  }, storeFile);

  let refreshCount = 0;
  let usageCount = 0;
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/authorize/oauth/token")) {
      refreshCount += 1;
      const body = new URLSearchParams(String(init.body ?? ""));
      assert.equal(body.get("grant_type"), "refresh_token");
      assert.equal(body.get("refresh_token"), "RT-valid");
      return new Response(JSON.stringify({
        access_token: JSON.stringify({
          access_key_id: "AKTP-new",
          secret_access_key: "SK-new",
          session_token: "STS-new",
        }),
        refresh_token: "RT-new",
        expires_in: 7200,
      }), { status: 200 });
    }
    if (u.includes("Action=GetAFPUsage")) {
      usageCount += 1;
      if (init.headers["x-security-token"] === "STS-old") {
        return new Response(JSON.stringify({
          ResponseMetadata: { Error: { Code: "SecurityTokenExpired", Message: "expired" } },
        }), { status: 401 });
      }
      assert.equal(init.headers["x-security-token"], "STS-new");
      return new Response(JSON.stringify({
        Result: {
          AFPFiveHour: { Quota: "5000", Used: "500", ResetTime: Date.now() + 3600_000 },
        },
      }), { status: 200 });
    }
    if (u.includes("Action=GetPersonalPlan")) {
      return new Response(JSON.stringify({ Result: { PlanType: "Large", Status: "Running" } }), { status: 200 });
    }
    throw new Error(`unexpected: ${u}`);
  };

  const oauth = new VolcOAuthAuth({ fetchImpl: mockFetch, storeFile });
  const quota = new ArkQuota({ fetchImpl: mockFetch, oauth, ttlMs: 60_000 });
  try {
    const res = await quota.refresh({ force: true });
    assert.equal(res.ok, true, `应自动续期并重试成功，实际 error=${res.error}`);
    assert.equal(refreshCount, 1);
    assert.equal(usageCount, 2);
    assert.equal(res.data.planType, "Large", "GetAFPUsage 缺 PlanType 时应通过 GetPersonalPlan 补齐");
    assert.equal(loadOAuthSession(storeFile).refreshToken, "RT-new");
  } finally {
    quota.dispose();
    oauth.dispose();
  }
});

test("Static AK/SK takes priority over OAuth and works completely headless without browser or cookies", async () => {
  const storeFile = oauthStorePath();
  clearOAuthSession(storeFile);
  let seenHeaders = null;
  const mockFetch = async (url, init = {}) => {
    seenHeaders = init.headers;
    assert.match(String(url), /ark\.cn-beijing\.volcengineapi\.com\/\?Action=GetAFPUsage&Version=2024-01-01/);
    return new Response(JSON.stringify({
      Result: {
        PlanType: "Max",
        AFPFiveHour: { Quota: "50000", Used: "1200", ResetTime: Date.now() + 3600_000 },
      },
    }), { status: 200 });
  };
  const fakeCtx = {
    credentials: {
      resolve: async (ref) => {
        if (String(ref).includes("VOLCENGINE_ACCESS_KEY_ID")) return { value: "AKLT-static" };
        if (String(ref).includes("VOLCENGINE_SECRET_ACCESS_KEY")) return { value: "SK-static" };
        return null;
      },
    },
  };
  const quota = new ArkQuota({ ctx: fakeCtx, fetchImpl: mockFetch, ttlMs: 60_000 });
  try {
    assert.equal(await quota.hasCredentials(), true);
    const res = await quota.refresh({ force: true });
    assert.equal(res.ok, true);
    assert.equal(res.data.planType, "Max");
    assert.equal(seenHeaders.cookie, undefined, "绝不发送任何 Cookie 请求头");
    assert.equal(seenHeaders["x-security-token"], undefined, "静态 AK/SK 不带 STS 头");
    assert.match(seenHeaders.authorization, /^HMAC-SHA256 Credential=AKLT-static\//);
    const auth = await quota.authState();
    assert.equal(auth.mode, "aksk");
  } finally {
    quota.dispose();
  }
});
