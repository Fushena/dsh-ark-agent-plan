/**
 * quota.js 审计回归（#4 退避挡手动 / #5 并发刷新去重 / #9 窗口过期清零 / A3 滚窗 / A4 单调序号）。
 * 全注入：静态 AK/SK + 假 fetch + 临时 DSH_HOME，零 Cookie、零浏览器桥。
 */
import test from "node:test";
import { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const TMP = fs.mkdtempSync("/tmp/ark-quota-audit-");
const HOME = path.join(TMP, "home");
fs.mkdirSync(HOME, { mode: 0o700 });
process.env.DSH_HOME = HOME;

const { ArkQuota } = await import("../lib/quota.js");

const fakeCtx = {
  credentials: {
    resolve: async (ref) => {
      if (String(ref).includes("VOLCENGINE_ACCESS_KEY_ID")) return { value: "AKLT-audit-id" };
      if (String(ref).includes("VOLCENGINE_SECRET_ACCESS_KEY")) return { value: "SK-audit-secret" };
      return null;
    },
  },
};

let currentUsage = { PlanType: "pro", AFPFiveHour: { Quota: 100, Used: 1, ResetTime: Date.now() + 3600_000 } };
const fetchImpl = async () => new Response(JSON.stringify({ Result: currentUsage }), { status: 200 });
const logger = { info() {}, warn() {}, debug() {} };

after(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

// 审计#4：连续失败进入退避后，用户手动点「刷新」(bypassBackoff=true) 必须绕过退避直接回源。
test("审计#4：退避窗口内 bypassBackoff=true 仍触发 OpenAPI 回源并成功", async () => {
  let attempt = 0;
  const flakyFetch = async () => {
    attempt += 1;
    if (attempt === 1) throw new Error("transient network error");
    return new Response(JSON.stringify({ Result: currentUsage }), { status: 200 });
  };
  const quota = new ArkQuota({ ctx: fakeCtx, fetchImpl: flakyFetch, logger, ttlMs: 60_000 });
  const realNow = Date.now; let fake = realNow(); Date.now = () => fake;
  try {
    const first = await quota.refresh({ force: true });
    assert.equal(first.ok, false);
    const manual = await quota.refresh({ force: true, bypassBackoff: true });
    assert.equal(manual.ok, true, `退避不应挡住手动刷新，实际 error=${manual.error}`);
    assert.equal(attempt, 2);
  } finally {
    Date.now = realNow;
    quota.dispose();
  }
});

// 审计#5：并发两次刷新去重为一次真实 OpenAPI 请求。
test("审计#5：并发两次刷新去重为一次 OpenAPI 请求且双方均成功", async () => {
  let calls = 0;
  const slowFetch = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 120));
    return new Response(JSON.stringify({ Result: currentUsage }), { status: 200 });
  };
  const quota = new ArkQuota({ ctx: fakeCtx, fetchImpl: slowFetch, logger, ttlMs: 60_000 });
  try {
    const pA = quota.refresh({ force: true, bypassBackoff: true });
    await new Promise((r) => setTimeout(r, 20));
    const pB = quota.refresh({ force: true, bypassBackoff: true });
    const [a, b] = await Promise.all([pA, pB]);
    assert.equal(a.ok, true, `A 应成功，error=${a.error}`);
    assert.equal(b.ok, true, `B 应成功，error=${b.error}`);
    assert.equal(calls, 1, `并发刷新应去重为 1 次请求，实际 ${calls}`);
  } finally {
    quota.dispose();
  }
});

// 审计#9：窗口过期后 remaining 恢复满额、used 归零。
test("审计#9：窗口过期后 peek 的 remaining 恢复满额、used 归零", async () => {
  const realNow = Date.now; let fake = realNow(); Date.now = () => fake;
  try {
    currentUsage = { PlanType: "pro", AFPFiveHour: { Quota: 100, Used: 100, ResetTime: fake + 3600_000 } };
    const quota = new ArkQuota({ ctx: fakeCtx, fetchImpl, logger, ttlMs: 60_000 });
    const synced = await quota.refresh({ force: true });
    assert.equal(synced.ok, true);
    assert.equal(quota.peek().windows.find((w) => w.key === "fiveHour").remaining, 0);
    fake += 3600_001;
    const afterWin = quota.peek().windows.find((w) => w.key === "fiveHour");
    assert.equal(afterWin.used, 0);
    assert.equal(afterWin.remaining, 100);
    quota.dispose();
  } finally {
    Date.now = realNow;
    currentUsage = { PlanType: "pro", AFPFiveHour: { Quota: 100, Used: 1, ResetTime: Date.now() + 3600_000 } };
  }
});

// 审计 A3：过期窗口滚入新窗口后，新消耗只算新账，不被旧满额压死。
test("A3：窗口过期后立刻消耗与跨多个窗口边界，账本持续正确滚动", async () => {
  const realNow = Date.now; let fake = realNow(); Date.now = () => fake;
  try {
    currentUsage = { PlanType: "pro", AFPFiveHour: { Quota: 100, Used: 100, ResetTime: fake + 3600_000 } };
    const quota = new ArkQuota({ ctx: fakeCtx, fetchImpl, logger, ttlMs: 60_000, afpPricing: { _default: { input: 1 } }, afpPerCny: 1 });
    assert.equal((await quota.refresh({ force: true })).ok, true);
    fake += 3600_001;
    quota.recordUsage({ model: "anything", inputTokens: 5_000_000 });
    let w = quota.peek().windows.find((x) => x.key === "fiveHour");
    assert.equal(w.used, 5);
    assert.equal(w.remaining, 95);
    quota.recordUsage({ model: "anything", inputTokens: 3_000_000 });
    w = quota.peek().windows.find((x) => x.key === "fiveHour");
    assert.equal(w.used, 8);
    assert.equal(w.remaining, 92);

    fake += 5 * 3600_000 + 1;
    w = quota.peek().windows.find((x) => x.key === "fiveHour");
    assert.equal(w.used, 0);
    assert.equal(w.remaining, 100);
    quota.recordUsage({ model: "anything", inputTokens: 2_000_000 });
    w = quota.peek().windows.find((x) => x.key === "fiveHour");
    assert.equal(w.used, 2);
    quota.dispose();
  } finally {
    Date.now = realNow;
    currentUsage = { PlanType: "pro", AFPFiveHour: { Quota: 100, Used: 1, ResetTime: Date.now() + 3600_000 } };
  }
});

// 审计 A4：手动刷新接管槽位后，晚到的旧自动轮询响应不得覆盖新缓存。
test("A4：手动刷新成功后，晚到的旧自动轮询响应不得覆盖新缓存/回滚账本", async () => {
  const realNow = Date.now; let fake = realNow(); Date.now = () => fake;
  try {
    let calls = 0;
    let releaseOld;
    const oldGate = new Promise((r) => { releaseOld = r; });
    const staleUsage = { PlanType: "pro", AFPFiveHour: { Quota: 100, Used: 90, ResetTime: fake + 3600_000 } };
    const freshUsage = { PlanType: "pro", AFPFiveHour: { Quota: 100, Used: 10, ResetTime: fake + 3600_000 } };
    const gatedFetch = async () => {
      calls += 1;
      if (calls === 1) { await oldGate; return new Response(JSON.stringify({ Result: staleUsage }), { status: 200 }); }
      return new Response(JSON.stringify({ Result: freshUsage }), { status: 200 });
    };
    const quota = new ArkQuota({ ctx: fakeCtx, fetchImpl: gatedFetch, logger, ttlMs: 60_000 });
    const oldTask = quota.refresh({ force: true });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(calls, 1);
    const manual = await quota.refresh({ force: true, bypassBackoff: true });
    assert.equal(manual.ok, true);
    assert.equal(quota.peek().windows.find((w) => w.key === "fiveHour").used, 10);
    releaseOld();
    const oldResult = await oldTask;
    assert.equal(oldResult.ok, true);
    assert.equal(oldResult.data.windows.find((w) => w.key === "fiveHour").used, 10);
    const afterWin = quota.peek().windows.find((w) => w.key === "fiveHour");
    assert.equal(afterWin.used, 10, `晚到的旧响应不得覆盖新缓存（实际 ${afterWin.used}）`);
    assert.equal(afterWin.remaining, 90);
    quota.dispose();
  } finally {
    Date.now = realNow;
  }
});

test("清除凭据后，已经发出的请求不得向调用方返回原套餐", async () => {
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const quota = new ArkQuota({ ctx: fakeCtx, logger, fetchImpl: async () => {
    started.resolve();
    await gate.promise;
    return Response.json({ Result: { PlanType: "medium", AFPFiveHour: { Quota: 100, Used: 73 } } });
  } });
  const pending = quota.refresh({ force: true });
  await started.promise;
  quota.invalidateCredentials();
  gate.resolve();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.data, undefined);
  assert.equal(quota.peek().ok, false);
  quota.dispose();
});

test("网络失败可保留旧额度，明确拒绝凭据后必须清空", async () => {
  let status = 200;
  const quota = new ArkQuota({ ctx: fakeCtx, logger, fetchImpl: async () =>
    Response.json({ Result: { PlanType: "medium", AFPFiveHour: { Quota: 100, Used: 73 } } }, { status }) });
  const refresh = () => quota.refresh({ force: true, bypassBackoff: true });
  assert.equal((await refresh()).ok, true);
  status = 503;
  assert.equal((await refresh()).ok, false);
  assert.equal(quota.peek().ok, true);
  status = 401;
  assert.equal((await refresh()).ok, false);
  assert.equal(quota.peek().ok, false);
  quota.dispose();
});
