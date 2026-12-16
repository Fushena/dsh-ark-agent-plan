import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { Context } from '@deepseek-ai/cordis';
import { LlmRuntime } from '@deepseek-ai/dsh-llm';
import { ArkAgentPlanAdapter } from '../lib/adapter.js';
import { buildInput, buildRequestBody } from '../lib/content.js';
import { buildChatRequestBody, chatToDshChunks } from '../lib/chat.js';
import { responsesToDshChunks } from '../lib/responses-sse.js';
import {
  formatHarnessActivity,
  resolveReasoningEffort,
  shouldSuppressToolsForPurpose,
  derivePromptCacheKey,
} from '../lib/harness.js';
import { computeImageRequestTarget, buildImageRequestPricing } from '../lib/image-policy.js';
import { DynamicCatalog } from '../lib/catalog.js';
import { createArkTools } from '../lib/ark-tools.js';

const enc = new TextEncoder();
const sse = (events) => new ReadableStream({
  start(c) {
    c.enqueue(enc.encode(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')));
    c.close();
  },
});

const FLASH_MODEL = {
  id: 'deepseek-v4.1-flash',
  name: 'DeepSeek-V4.1 Flash 1214',
  servedModel: 'deepseek-v4-1-flash-1214-261214',
  transport: 'responses',
  reasoning: true,
  reasoningEfforts: ['off', 'low', 'high', 'max'],
  defaultReasoningEffort: 'high',
  explicitThinkingToggle: true,
  input: ['text', 'image'],
  contextWindow: 1048576,
  maxTokens: 384000,
  harnessTools: ['web_search', 'code_interpreter', 'web_extractor'],
  tier: 'standard',
};

const ECONOMY_MODEL = {
  ...FLASH_MODEL,
  id: 'deepseek-v4.1-flash-economy',
  name: 'DeepSeek-V4.1 Flash Economy',
  tier: 'economy',
};

const GLM_MODEL = {
  id: 'glm-5.3',
  name: 'GLM-5.3',
  transport: 'responses',
  reasoning: true,
  reasoningEfforts: ['low', 'high', 'max'],
  rejectedReasoningEfforts: ['off'],
  defaultReasoningEffort: 'high',
  input: ['text'],
  contextWindow: 1048576,
  maxTokens: 128000,
  harnessTools: ['web_search'],
};

const VISION_CHAT_MODEL = {
  id: 'vision-chat-model',
  name: 'Vision Chat',
  transport: 'chat',
  reasoning: true,
  reasoningEfforts: ['off', 'low', 'high'],
  defaultReasoningEffort: 'high',
  input: ['text', 'image'],
  contextWindow: 262144,
  maxTokens: 32768,
  harnessTools: [],
};

const IMAGE_MODEL = {
  id: 'doubao-seedream-5.0',
  name: 'Seedream 5.0',
  transport: 'images',
  reasoning: false,
  input: ['text'],
  output: ['image'],
  harnessTools: [],
};

test('image policy: readImageRequest resizing, Chat vision support, pricing, and IMAGE_OFFLOAD_REQUIRED', async () => {
  const target = computeImageRequestTarget({ width: 3840, height: 2160, bytes: 4_000_000 });
  assert.equal(target.width, 2000);
  assert.equal(target.height, 1125);
  assert.equal(target.maxImageBytes, 1024 * 1024);

  let resizeCalls = 0;
  const ref = { attachmentId: 'sha256:' + 'b'.repeat(64), mediaType: 'image/png', width: 3840, height: 2160, bytes: 4_000_000 };
  const att03 = {
    async readImageRequest(r, t) {
      resizeCalls += 1;
      assert.equal(r.attachmentId, ref.attachmentId);
      assert.equal(t.width, 2000);
      return { mediaType: 'image/jpeg', data: Buffer.from('resized'), bytes: 7, width: 2000, height: 1125 };
    },
    async readImage() { throw new Error('DSH 0.3 不应直接读原图'); },
    imageHostPath: () => '/tmp/b.png',
  };

  // Responses 路线
  const respInput = await buildInput({
    messages: [{ role: 'user', content: [{ type: 'image', attachment: ref }] }],
  }, FLASH_MODEL, att03);
  assert.equal(resizeCalls, 1);
  assert.ok(respInput[0].content.some((p) => p.type === 'input_image' && p.image_url.startsWith('data:image/jpeg;base64,')));

  // Chat 路线视觉模型支持 image_url
  const chatBody = await buildChatRequestBody({
    messages: [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', attachment: ref }] }],
  }, VISION_CHAT_MODEL, 'high', att03);
  assert.equal(resizeCalls, 2);
  assert.ok(Array.isArray(chatBody.messages[0].content));
  assert.ok(chatBody.messages[0].content.some((p) => p.type === 'image_url'));

  // Chat 路线纯文本模型仍然拒收未卸载图片
  await assert.rejects(
    () => buildChatRequestBody({
      messages: [{ role: 'user', content: [{ type: 'image', attachment: ref }] }],
    }, { ...VISION_CHAT_MODEL, input: ['text'] }, 'high', att03),
    (err) => err.code === 'UNSUPPORTED_CONTENT',
  );

  // 超限抛 IMAGE_OFFLOAD_REQUIRED
  const bigAtt = {
    async readImageRequest() {
      return { mediaType: 'image/jpeg', data: Buffer.alloc(1024), bytes: 1024, width: 1000, height: 1000 };
    },
  };
  await assert.rejects(
    () => buildInput({
      messages: [
        { role: 'user', content: [{ type: 'image', attachment: { ...ref, attachmentId: 'i1' } }] },
        { role: 'user', content: [{ type: 'image', attachment: { ...ref, attachmentId: 'i2' } }] },
      ],
    }, FLASH_MODEL, bigAtt, undefined, { maxRequestImages: 1, countQuantum: 1 }),
    (err) => err.code === 'IMAGE_OFFLOAD_REQUIRED' && err.failure?.offloadImages >= 1,
  );

  const pricing = buildImageRequestPricing({ model: FLASH_MODEL, attachments: att03 });
  const priced = pricing.priceImages([{ type: 'image', attachment: ref }, { type: 'image', offloaded: true, attachment: ref }]);
  assert.ok(priced[0].visualTokens > 0);
  assert.equal(priced[1].visualTokens, 0);
});

test('systemPromptUpdate: in-history, mid-convo <system-reminder>, native badges, and Chat reasoning pruning', async () => {
  const catalog = {
    snapshot: () => ({ models: [FLASH_MODEL, ECONOMY_MODEL, IMAGE_MODEL] }),
    find: (id) => [FLASH_MODEL, ECONOMY_MODEL, IMAGE_MODEL].find((m) => m.id === id),
  };
  const adapter = new ArkAgentPlanAdapter({
    ctx: { get: () => undefined },
    catalog,
    providerId: 'ark-agent-plan',
    displayName: 'Ark',
    apiKeyCandidates: ['K'],
    endpoint: 'https://ark.example.invalid/api/plan/v3/responses',
    harnessMode: { mode: 'auto' },
    pluginName: 'test',
    defaultReasoning: 'high',
  });

  const listed = await adapter.listModels();
  const eco = listed.find((m) => m.id === 'deepseek-v4.1-flash-economy');
  assert.equal(eco?.badge?.tone, 'success');
  assert.equal(eco?.badge?.text?.zh, '省额');
  const flash = listed.find((m) => m.id === 'deepseek-v4.1-flash');
  assert.ok(flash?.badge?.text?.en);
  assert.ok(flash?.description.includes('deepseek-v4-1-flash-1214-261214'));
  assert.ok(flash?.description.includes('1M') && flash?.description.includes('视觉'));

  const resolvedFlash = await adapter.resolveModel('ark-agent-plan', 'deepseek-v4.1-flash');
  assert.equal(resolvedFlash.systemPromptUpdate, 'in-history');
  assert.equal(resolvedFlash.badge, undefined, 'resolveModel 不得携带 badge');
  const resolvedImg = await adapter.resolveModel('ark-agent-plan', 'doubao-seedream-5.0');
  assert.equal(resolvedImg.systemPromptUpdate, undefined, '纯多模态模型不声明 systemPromptUpdate');

  // Responses 中段 system/developer → <system-reminder>
  const respInput = await buildInput({
    system: 'SYS',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'system', content: [{ type: 'text', text: 'UPDATE' }] },
    ],
  }, FLASH_MODEL);
  assert.equal(respInput[0].role, 'system');
  assert.equal(respInput[2].role, 'user');
  assert.ok(respInput[2].content[0].text.includes('<system-reminder>\nUPDATE\n</system-reminder>'));

  // Chat 历史 reasoning_content 裁剪 + 中段 system-reminder
  const chatBody = await buildChatRequestBody({
    system: 'SYS',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'u1' }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'STALE' }, { type: 'text', text: 'a1' }] },
      { role: 'developer', content: [{ type: 'text', text: 'DEV_UPDATE' }] },
      { role: 'user', content: [{ type: 'text', text: 'u2' }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'KEEP' }, { type: 'tool-call', id: 'c1', name: 'ls', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'done' }] },
    ],
  }, VISION_CHAT_MODEL, 'high');
  assert.equal(chatBody.messages[2].reasoning_content, undefined);
  assert.ok(chatBody.messages[3].content.includes('<system-reminder>\nDEV_UPDATE\n</system-reminder>'));
  assert.equal(chatBody.messages[5].reasoning_content, 'KEEP');
});

test('prompt_cache_key fallback, auxiliary purpose tool/MCP suppression, totalTokens, and LlmRuntime.prepareCall', async () => {
  const key = derivePromptCacheKey('ark-sess-001');
  assert.ok(key.startsWith('dsh-ark-') && key.length <= 48 && !key.includes('ark-sess-001'));
  assert.equal(shouldSuppressToolsForPurpose({ purpose: 'session-title' }), true);
  assert.equal(shouldSuppressToolsForPurpose({ purpose: 'compaction' }), true, '无工具的独立 compaction 跳过内置工具');
  assert.equal(shouldSuppressToolsForPurpose({ purpose: 'compaction', tools: [{ name: 'read' }] }), false, '复用对话前缀的 compaction 保留原 tools 以命中 KV 缓存');
  assert.equal(resolveReasoningEffort({ purpose: 'session-title' }, FLASH_MODEL, 'high'), 'off');
  assert.equal(resolveReasoningEffort({ purpose: 'session-title', reasoningEffort: 'high' }, FLASH_MODEL, 'high'), 'off', 'LlmRuntime 物化默认高档位时 session-title 仍应关闭思考');
  assert.equal(resolveReasoningEffort({ purpose: 'session-title' }, GLM_MODEL, 'high'), 'low', 'GLM 拒收 off 应安全降到 low');
  assert.equal(resolveReasoningEffort({ purpose: 'compaction' }, FLASH_MODEL, 'high'), 'high', 'compaction 保留原对话思考档位以复用 KV 缓存');

  const sentBodies = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    sentBodies.push(body);
    if (body.prompt_cache_key) {
      return new Response(JSON.stringify({ error: { message: 'unsupported field prompt_cache_key' } }), { status: 400 });
    }
    return new Response(sse([
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'hi' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', content: [{ type: 'output_text', text: 'hi' }] } },
      { type: 'response.completed', response: { usage: { input_tokens: 8, output_tokens: 2, total_tokens: 10 } } },
    ]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const ctx = new Context();
  const llm = new LlmRuntime(ctx);
  const catalog = { snapshot: () => ({ models: [FLASH_MODEL] }), find: () => FLASH_MODEL };
  const adapter = new ArkAgentPlanAdapter({
    ctx: { get: (n) => (n === 'credentials' ? { resolve: async () => ({ value: 'ark-key' }) } : undefined), logger: { debug() {}, warn() {} } },
    catalog,
    providerId: 'ark-test',
    displayName: 'Ark Test',
    apiKeyCandidates: ['K'],
    endpoint: 'https://ark.example.invalid/api/plan/v3/responses',
    harnessMode: { mode: 'auto' },
    pluginName: 'test',
    defaultReasoning: 'high',
    mcpServers: [{ server_url: 'https://mcp.example.com/sse' }],
    fetchImpl,
  });
  const dispose = llm.registerAdapter(['ark-test'], adapter);
  try {
    const chunks = [];
    for await (const c of llm.stream({
      provider: 'ark-test',
      model: 'deepseek-v4.1-flash',
      sessionId: 'ark-sess-001',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    })) chunks.push(c);
    assert.equal(sentBodies.length, 2);
    assert.ok(sentBodies[0].prompt_cache_key);
    assert.equal(sentBodies[1].prompt_cache_key, undefined);
    assert.equal(chunks.find((c) => c.type === 'usage')?.usage?.totalTokens, 10);

    // 辅助 purpose: 同时抑制 harness built-ins 与 MCP tools，且关闭思考
    sentBodies.length = 0;
    for await (const _ of llm.stream({
      provider: 'ark-test',
      model: 'deepseek-v4.1-flash',
      sessionId: 'ark-sess-001',
      purpose: 'session-title',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'title' }] }],
    })) { /* drain */ }
    assert.equal(sentBodies.length, 1);
    assert.equal(sentBodies[0].prompt_cache_key, undefined);
    assert.equal(sentBodies[0].tools, undefined, 'session-title 不得注入内置工具或 MCP 工具');
    assert.deepEqual(sentBodies[0].thinking, { type: 'disabled' });
  } finally {
    dispose();
  }
});

test('DynamicCatalog saves tokens on restart cache reuse and low-thinking identity probes; compact activity & ark-tools concurrency', async () => {
  const md = formatHarnessActivity([
    { type: 'web_extractor_call', data: { urls: Array.from({ length: 7 }, (_, i) => `https://a.com/${i}?track=${'z'.repeat(80)}`) } },
  ]);
  assert.ok(md.includes('共 7 个链接'));
  assert.ok(!md.includes('z'.repeat(70)));

  const tools = createArkTools({
    ctx: { get: () => undefined },
    config: {
      imageGeneration: { enabled: true, model: 'ep-img' },
      videoGeneration: { enabled: true, model: 'ep-vid' },
      tts: { enabled: true },
    },
    fetchImpl: async () => new Response('{}'),
  });
  for (const t of tools) assert.equal(t.isConcurrencySafe?.(), true, `${t.name} 应声明 isConcurrencySafe`);

  // DynamicCatalog: 1) verifyIdentity 为思考模型关闭/降档思考；2) 重启读 6h 内磁盘快照免重复打付费身份校验
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-opt-cat-'));
  const cacheFile = path.join(tmpDir, 'catalog.json');
  try {
    const identityBodies = [];
    const fetchImpl = async (_url, init = {}) => {
      const body = JSON.parse(init.body);
      if (body.input === 'hi') {
        identityBodies.push(body);
        return new Response(JSON.stringify({ model: body.model }), { status: 200 });
      }
      return new Response('MissingParameter', { status: 400 });
    };
    const ctx = { get: (n) => (n === 'credentials' ? { resolve: async () => ({ value: 'K' }) } : undefined) };
    const cat1 = new DynamicCatalog({
      ctx, probeUrl: 'https://ark.example.invalid/api/plan/v3/responses',
      apiKeyCandidates: ['K'], pluginName: 'test', docSources: [], cacheFile, fetchImpl,
    });
    await cat1.refresh();
    const flashVerify = identityBodies.find((b) => b.model === 'deepseek-v4.1-flash');
    assert.deepEqual(flashVerify?.thinking, { type: 'disabled' }, 'explicitThinkingToggle 模型身份校验应关闭思考');
    const glmVerify = identityBodies.find((b) => b.model === 'glm-5.3');
    assert.deepEqual(glmVerify?.reasoning, { effort: 'low' }, '普通推理模型身份校验应降档至 low');

    // 模拟重启加载同一磁盘快照：6 小时内不得重打已验证模型的付费 verifyIdentity
    identityBodies.length = 0;
    const cat2 = new DynamicCatalog({
      ctx, probeUrl: 'https://ark.example.invalid/api/plan/v3/responses',
      apiKeyCandidates: ['K'], pluginName: 'test', docSources: [], cacheFile, fetchImpl,
    });
    await cat2.refresh();
    assert.equal(identityBodies.length, 0, '重启加载 6 小时内缓存快照后应跳过已验证模型的付费身份校验');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('client.js native DSH --dsw-* theme tokens and useProjection(modelSelection) without MutationObserver', () => {
  const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.ok(!source.includes('--dsh-surface-raised'), '不得残留不存在的 --dsh-surface-raised');
  assert.ok(!source.includes('--dsh-text-primary'), '不得残留不存在的 --dsh-text-primary');
  assert.ok(source.includes('--dsw-specific-menu') && source.includes('--dsw-alias-label-primary'), '应使用 DSH 原生 --dsw-* 主题变量');
  assert.ok(source.includes('body[data-ds-dark-theme]'), '暗色覆盖应绑定 DSH 的 data-ds-dark-theme');

  let observerCreated = 0;
  const hookStates = [];
  const hookRefs = [];
  const effects = [];
  let hi = 0; let ri = 0;
  const stubReact = {
    createElement: (type, props, ...children) => {
      if (typeof type === 'function') { hi = 0; ri = 0; return type({ ...(props ?? {}), children }); }
      return { type, props, children };
    },
    useState: (init) => {
      const i = hi++;
      if (!(i in hookStates)) hookStates[i] = typeof init === 'function' ? init() : init;
      return [hookStates[i], (v) => { hookStates[i] = typeof v === 'function' ? v(hookStates[i]) : v; }];
    },
    useEffect: (fn) => effects.push(fn),
    useLayoutEffect: () => {},
    useRef: (init) => { const i = ri++; if (!(i in hookRefs)) hookRefs[i] = { current: init }; return hookRefs[i]; },
    useCallback: (fn) => fn,
    Fragment: Symbol('Fragment'),
  };
  let captured;
  class FakeObserver { constructor() { observerCreated += 1; } observe() {} disconnect() {} }
  const sandbox = {
    window: { __ModuleLoader__: { load: ({ factory }) => { captured = factory((n) => (n === 'react' ? stubReact : {})); } }, addEventListener() {}, removeEventListener() {} },
    document: { documentElement: { getAttribute: () => 'zh' }, hidden: false, body: {}, createElement: () => ({ setAttribute() {}, textContent: '' }), head: { appendChild() {} }, querySelector: () => null, addEventListener() {}, removeEventListener() {} },
    navigator: { language: 'zh-CN' },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: { windows: [] } }) }),
    MutationObserver: FakeObserver,
    console, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'client.js' });
  let renderFn;
  captured.apply({
    effect: (fn) => fn(),
    get: (k) => (k === 'slots' ? { inject: (_n, fn) => { fn(); return () => {}; }, register: (_s, r) => { renderFn = r; return () => {}; } } : undefined),
    logger: { warn() {} },
  });
  renderFn({
    useProjection: (key) => (key === 'modelSelection' ? { next: { provider: 'ark-agent-plan', model: 'deepseek-v4.1-flash' }, lastUsed: null } : undefined),
  });
  for (const fn of effects) fn();
  assert.equal(hookStates[4], true, '存在匹配的 modelSelection 投影时应立即显示徽标');
  assert.equal(observerCreated, 0, 'DSH 0.3 存在 modelSelection 投影时不应创建 MutationObserver');
});
