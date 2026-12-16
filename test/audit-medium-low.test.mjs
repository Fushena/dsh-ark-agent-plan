/**
 * Ark 插件中/低危审计漏洞回归测试（#4 ~ #15）。
 */
import test from 'node:test';
import { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const TMP = fs.mkdtempSync('/tmp/ark-audit-ml-');
const HOME = path.join(TMP, 'home'); fs.mkdirSync(HOME, { mode: 0o700 });
process.env.DSH_HOME = HOME;

const { isPrivateHostLiteral } = await import('../lib/content.js');
const { resolveReasoningEffort, resolveDefaultReasoningEffort } = await import('../lib/harness.js');
const { downloadMedia } = await import('../lib/media-io.js');
const { familyOf } = await import('../lib/model-display.js');
const { DynamicCatalog } = await import('../lib/catalog.js');
const { createImageGenerationTool, createTtsTool } = await import('../lib/ark-tools.js');
const { ArkQuota } = await import('../lib/quota.js');
const { saveOAuthSession, loadOAuthSession, oauthStorePath } = await import('../lib/volc-auth.js');

const USAGE_NEW = { PlanType: 'large', AFPFiveHour: { Quota: 200, Used: 5, ResetTime: Date.now() + 3600_000 } };
after(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

test('#4: isPrivateHostLiteral blocks trailing-dot localhost and hex IPv4-mapped IPv6', () => {
  assert.equal(isPrivateHostLiteral('localhost.'), true);
  assert.equal(isPrivateHostLiteral('foo.localhost.'), true);
  assert.equal(isPrivateHostLiteral('[::ffff:7f00:1]'), true);
  assert.equal(isPrivateHostLiteral('[::ffff:a9fe:a9fe]'), true);
  assert.equal(isPrivateHostLiteral('[::ffff:c0a8:101]'), true);
  assert.equal(isPrivateHostLiteral('[::ffff:127.0.0.1]'), true);
  assert.equal(isPrivateHostLiteral('api.example.com'), false);
  // 深度审计收紧：::ffff:0:0/96 整体按非公网 IPv6 拦截；真正公网 IPv6 仍放行。
  assert.equal(isPrivateHostLiteral('[::ffff:808:808]'), true);
  assert.equal(isPrivateHostLiteral('[2606:4700:4700::1111]'), false);
});

test('#5 & #6 & #13: OAuth invalid_grant clears stale session and AK/SK refreshes cleanly without cookies', async () => {
  const oauthFile = oauthStorePath();
  saveOAuthSession({
    accessKeyId: 'AKTP-stale',
    secretAccessKey: 'SK-stale',
    sessionToken: 'STS-stale',
    refreshToken: 'RT-bad',
    expiresAt: Date.now() - 10_000,
  }, oauthFile);
  const fetchImpl = async (url) => {
    if (String(url).includes('/authorize/oauth/token')) {
      return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'expired' }), { status: 400 });
    }
    return new Response(JSON.stringify({ Result: USAGE_NEW }), { status: 200 });
  };
  const quota = new ArkQuota({ fetchImpl, logger: { info() {}, warn() {}, debug() {} }, ttlMs: 60_000 });
  const failed = await quota.refresh({ force: true });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /OAUTH_EXPIRED|授权/);
  assert.equal(loadOAuthSession(oauthFile), null, '失效 refresh_token 应清理旧 OAuth 会话');
  quota.dispose();
});

test('#7: ark-tools omits n when unspecified and guards nullish args', async () => {
  let capturedBody = null;
  const creds = { resolve: async () => ({ value: 'sk-test' }) };
  const fakeCtx = { credentials: creds, get: (n) => (n === 'credentials' ? creds : undefined) };
  const fetchImpl = async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    return new Response(JSON.stringify({ data: [{ url: 'https://example.com/a.png' }] }), { status: 200 });
  };
  const imgTool = createImageGenerationTool({ ctx: fakeCtx, config: { enabled: true, model: 'doubao-seedream-5.0-lite' }, fetchImpl });
  await imgTool.execute({ prompt: 'hello' });
  assert.equal('n' in capturedBody, false, '未传 n 时不应默认塞 n:1');
  await imgTool.execute({ prompt: 'hello', n: 2 });
  assert.equal(capturedBody.n, 2, '显式传 n=2 时应正常透传');

  const ttsTool = createTtsTool({ ctx: fakeCtx, config: { enabled: true }, fetchImpl });
  await assert.rejects(() => ttsTool.execute(undefined), /text 不能为空/);
});

test('#8 & #15: empty excludeModels does not wipe catalog and extraModels keeps speech models', async () => {
  const creds = { resolve: async () => ({ value: 'sk-test' }) };
  const cat = new DynamicCatalog({
    ctx: { credentials: creds, get: (n) => (n === 'credentials' ? creds : undefined) },
    probeUrl: 'https://ark.cn-beijing.volces.com/api/v3/responses',
    apiKeyCandidates: ['ARK_API_KEY'],
    pluginName: 'test',
    excludes: ['', '   '],
    extraCandidates: ['doubao-seed-tts-3.0'],
    docSources: [],
    fetchImpl: async () => new Response(JSON.stringify({ error: { code: 'MissingParameter' } }), { status: 400 }),
  });
  assert.ok(cat.snapshot().models.length >= 10, '空字符串 exclude 不应清空初始目录');
  await cat.refresh();
  assert.ok(cat.find('doubao-seed-tts-3.0'), 'extraModels 追加的 TTS 语音模型应被保留');
});

test('#9: config defaultReasoning takes effect on builtin models and degrades safely on GLM', () => {
  const deepseek = {
    id: 'deepseek-v4.1-flash', reasoning: true,
    reasoningEfforts: ['off', 'low', 'high', 'max'], defaultReasoningEffort: 'high',
  };
  const glm = {
    id: 'glm-5.3', reasoning: true,
    reasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'high',
    rejectedReasoningEfforts: ['off'],
  };
  const glmDynamic = {
    id: 'glm-5.4', reasoning: true,
    reasoningEfforts: ['low', 'high', 'max'],
    rejectedReasoningEfforts: ['off'],
  };
  assert.equal(resolveReasoningEffort({}, deepseek, 'low'), 'low');
  assert.equal(resolveDefaultReasoningEffort(deepseek, 'low'), 'low');
  assert.equal(resolveReasoningEffort({}, glm, 'off'), 'high');
  assert.equal(resolveDefaultReasoningEffort(glm, 'off'), 'high');
  assert.equal(resolveReasoningEffort({}, glmDynamic, 'off'), undefined);
  assert.throws(() => resolveReasoningEffort({ reasoningEffort: 'off' }, glm, 'high'), /不支持关闭思考/);
});

test('#10: downloadMedia converts malformed Location header into PROVIDER_ERROR', async () => {
  const fetchImpl = async () => new Response('', { status: 302, headers: { location: 'http://[invalid' } });
  await assert.rejects(
    () => downloadMedia(fetchImpl, 'https://example.com/file.png'),
    (err) => err?.code === 'PROVIDER_ERROR',
  );
});

test('#11: familyOf matches multimodal families before doubao and sorts unknown at order 99', () => {
  assert.equal(familyOf('doubao-seedream-5.0-lite').key, 'seedream');
  assert.equal(familyOf('doubao-seedance-2.0').key, 'seedance');
  assert.equal(familyOf('doubao-seed-tts-2.0').key, 'tts');
  assert.equal(familyOf('doubao-seed-asr-2.0').key, 'asr');
  assert.equal(familyOf('doubao-seed-2.1-pro').key, 'doubao');
  assert.equal(familyOf('acme-custom-1').order, 99);
});
