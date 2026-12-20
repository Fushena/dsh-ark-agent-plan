import assert from "node:assert/strict";

/**
 * 额度退避回归脚本（#5）：退避窗口内的重复调用不得把退避自我放大。
 *
 * 判定方式：注入静态 AK/SK（免 Cookie、免浏览器）并冻结时钟，在退避窗口内连续轮询 10 次，
 * 然后把时钟只推进到「首次失败后 61 秒」——应立刻恢复一次真实重试，不被轮询推到 30 分钟上限。
 */
const { ArkQuota, normalizeUsage } = await import("../lib/quota.js");

const fakeCtx = {
  credentials: {
    resolve: async (ref) => {
      if (String(ref).includes("VOLCENGINE_ACCESS_KEY_ID")) return { value: "AKLT-test-backoff" };
      if (String(ref).includes("VOLCENGINE_SECRET_ACCESS_KEY")) return { value: "SK-test-backoff" };
      return null;
    },
  },
};

const realNow = Date.now;
let fakeNow = realNow();
Date.now = () => fakeNow;

try {
  let requests = 0;
  const quota = new ArkQuota({
    ctx: fakeCtx,
    logger: { info() {}, warn() {}, debug() {} },
    ttlMs: 60_000,
    fetchImpl: async () => {
      requests += 1;
      throw new Error("network down");
    },
  });

  // 首次失败 → 进入退避（1 分钟）。
  const first = await quota.refresh({ force: true });
  assert.equal(first.ok, false, "首次失败应返回 ok:false");
  const requestsAfterFirst = requests;
  assert.ok(requestsAfterFirst >= 1, "首次失败应真的尝试过一次取数");

  // 时钟冻结在窗口内，模拟面板 30 秒轮询 × 10 次。
  for (let i = 0; i < 10; i += 1) {
    const result = await quota.refresh({ force: true });
    assert.equal(result.ok, false, "退避窗口内应继续返回失败");
  }
  assert.equal(requests, requestsAfterFirst, "退避窗口内不得发起任何真实请求");

  // 推进到「首次失败后 61 秒」，应恢复一次真实重试。
  fakeNow += 61_000;
  const afterWindow = await quota.refresh({ force: true });
  assert.equal(requests, requestsAfterFirst + 1, "首次退避窗口结束后应恢复一次真实重试");
  assert.equal(afterWindow.ok, false, "网关仍不可用时应继续返回失败");

  quota.dispose();

  // ── TTL 恰好到期 + 时钟回拨回归 ──────────────────────────────────────────
  {
    let fetchCount = 0;
    const ttlMs = 60_000;
    const okQuota = new ArkQuota({
      ctx: fakeCtx,
      logger: { info() {}, warn() {}, debug() {} },
      ttlMs,
      fetchImpl: async () => {
        fetchCount += 1;
        return new Response(JSON.stringify({
          Result: {
            PlanType: "large",
            AFPFiveHour: { Quota: 100, Used: fetchCount, ResetTime: 1_760_000_000 },
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });

    const initial = await okQuota.refresh();
    assert.equal(initial.ok, true);
    assert.equal(fetchCount, 1);
    assert.equal(okQuota.peek().stale, false);

    // 差 1ms 到期：仍在 TTL 内，peek 不 stale，refresh 命中缓存不发请求。
    fakeNow += ttlMs - 1;
    assert.equal(okQuota.peek().stale, false, "age === ttlMs - 1 应仍视为新鲜");
    const hit = await okQuota.refresh();
    assert.equal(hit.ok, true);
    assert.equal(fetchCount, 1, "TTL 内非强制刷新应命中缓存");

    // 恰好到期（age === ttlMs）：视为过期，peek.stale=true，refresh 必须重新拉取。
    fakeNow += 1;
    assert.equal(okQuota.peek().stale, true, "age === ttlMs 恰好到期时应标记 stale");
    const expired = await okQuota.refresh();
    assert.equal(expired.ok, true);
    assert.equal(fetchCount, 2, "TTL 恰好到期时应触发新一轮真实拉取");
    assert.equal(expired.data.windows[0].used, 2);

    // 时钟回拨（age < 0）：不得把未来缓存永久当新鲜，peek.stale=true 且 refresh 必须重拉。
    fakeNow -= 5_000;
    const rolledPeek = okQuota.peek();
    assert.equal(rolledPeek.stale, true, "时钟回拨导致 age < 0 时必须判为 stale");
    assert.ok(rolledPeek.age < 0);
    const afterRollback = await okQuota.refresh();
    assert.equal(afterRollback.ok, true);
    assert.equal(fetchCount, 3, "时钟回拨后非强制刷新必须重新拉取而非复用旧缓存");
    assert.equal(afterRollback.data.fetchedAt, fakeNow);

    okQuota.dispose();
  }

  // ── 秒 / 毫秒 ResetTime 归一化回归 ───────────────────────────────────────
  {
    const secTs = 1_760_000_123;
    const msTs = 1_760_000_123_456;
    const normalized = normalizeUsage({
      PlanType: "large",
      AFPFiveHour: { Quota: 100, Used: 10, ResetTime: secTs },
      AFPWeekly: { Quota: 500, Used: 50, ResetTime: msTs },
      AFPMonthly: { Quota: 2000, Used: 100, ResetTime: 0 },
    });
    const byKey = Object.fromEntries(normalized.windows.map((w) => [w.key, w]));
    assert.equal(byKey.fiveHour.resetAt, secTs * 1000, "10 位秒级 ResetTime 必须转成毫秒");
    assert.equal(byKey.weekly.resetAt, msTs, "13 位毫秒级 ResetTime 必须原样保留");
    assert.equal(byKey.monthly.resetAt, undefined, "0/无效 ResetTime 必须归一化为 undefined");

    const invalid = normalizeUsage({
      PlanType: "small",
      AFPFiveHour: { Quota: 100, Used: 0, ResetTime: -100 },
      AFPWeekly: { Quota: 500, Used: 0, ResetTime: "not-a-number" },
      AFPMonthly: { Quota: 2000, Used: 0, ResetTime: 1e20 },
    });
    for (const w of invalid.windows) {
      assert.equal(w.resetAt, undefined, `${w.key} 非法 ResetTime 不得产出有效 resetAt`);
    }
  }

  console.log("quota.test.mjs: 全部断言通过（退避、TTL 边界、时钟回拨与 ResetTime 归一化）");
} finally {
  Date.now = realNow;
}
