/**
 * 免 dsh-chrome-bridge / 免 Cookie / 浏览器触发纪律源码钉。
 *
 * 1) 源码中绝不依赖 dsh-chrome-bridge、CDP 或浏览器 Cookie；
 * 2) 系统浏览器 OAuth 授权仅允许在用户显式点击 POST quota/login 时触发，
 *    GET /quota 与 POST /quota/refresh 不得自动弹浏览器。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const quotaSrc = fs.readFileSync(path.join(here, "../lib/quota.js"), "utf8");
const authSrc = fs.readFileSync(path.join(here, "../lib/volc-auth.js"), "utf8");
const indexSrc = fs.readFileSync(path.join(here, "../index.js"), "utf8");
const clientSrc = fs.readFileSync(path.join(here, "../lib/client.js"), "utf8");

test("plugin contains zero dsh-chrome-bridge socket/CDP or cookie-harvest dependencies", () => {
  for (const [name, src] of [["quota.js", quotaSrc], ["volc-auth.js", authSrc], ["index.js", indexSrc], ["client.js", clientSrc]]) {
    assert.ok(!src.includes("dsh-bridge.sock"), `${name} 不得引用 dsh-bridge.sock`);
    assert.ok(!src.includes("Network.getCookies"), `${name} 不得调用 CDP Network.getCookies`);
    assert.ok(!src.includes("Storage.getCookies"), `${name} 不得调用 CDP Storage.getCookies`);
    assert.ok(!src.includes("harvestConsoleCookie"), `${name} 不得包含 Cookie 收割代码`);
    assert.ok(!src.includes(".ark-plan-console-cookie.json"), `${name} 不得读写控制台 Cookie 文件`);
  }
});

test("index.js launches OAuth browser flow only inside POST quota/login", () => {
  const launches = indexSrc.match(/quota\.startOAuthLogin\(/g) ?? [];
  assert.equal(launches.length, 1, "只允许一个路由分支发起 OAuth 浏览器授权");
  const loginBranch = indexSrc.indexOf('sub === "quota/login"');
  const launchIdx = indexSrc.indexOf("quota.startOAuthLogin(");
  assert.ok(loginBranch > 0 && launchIdx > loginBranch, "startOAuthLogin 必须落在 quota/login 分支内");
  const getBranch = indexSrc.slice(indexSrc.indexOf('sub === "quota"'), loginBranch);
  assert.ok(!getBranch.includes("startOAuthLogin"), "GET /quota 分支不得触发浏览器授权");
});
