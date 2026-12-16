import assert from "node:assert/strict";

/**
 * 额度退避回归脚本（#5）：退避窗口内的重复调用不得把退避自我放大。
 *
 * 判定方式：注入静态 AK/SK（免 Cookie、免浏览器）并冻结时钟，在退避窗口内连续轮询 10 次，
 * 然后把时钟只推进到「首次失败后 61 秒」——应立刻恢复一次真实重试，不被轮询推到 30 分钟上限。
 */
const { ArkQuota } = await import("../lib/quota.js");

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
  console.log("quota.test.mjs: 全部断言通过（#5 退避不会被轮询放大）");
} finally {
  Date.now = realNow;
}
