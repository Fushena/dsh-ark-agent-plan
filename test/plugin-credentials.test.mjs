import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { handleCredentialRoute, validateApiKeyValue, MASKED_PLACEHOLDER } from '../lib/credential-route.js';
import applyPlugin from '../index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeReq({ method = 'GET', url = '/ark-agent-plan/credentials', headers = {}, body } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))];
  const stream = Readable.from(chunks);
  stream.method = method;
  stream.url = url;
  stream.headers = headers;
  return stream;
}

function makeRes() {
  let status = 0;
  let headers = {};
  let raw = '';
  return {
    writeHead(s, h) { status = s; headers = h; },
    end(chunk = '') { raw += String(chunk); },
    get status() { return status; },
    get headers() { return headers; },
    get raw() { return raw; },
    json() { return JSON.parse(raw); },
  };
}

test('DSH 插件页简介已精简为纯功能描述，且 locale detail 文档与 package.json 一致', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const zh = JSON.parse(fs.readFileSync(path.join(ROOT, 'locale/zh.json'), 'utf8'));
  const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'locale/en.json'), 'utf8'));

  assert.ok(pkg.files.includes('locale/*.md'), 'package.json files 应包含 locale/*.md');
  for (const [label, desc] of [['pkg', pkg.description], ['zh', zh.meta.description], ['en', en.meta.description]]) {
    assert.ok(typeof desc === 'string' && desc.trim().length > 0, `${label} description 不能为空`);
    assert.doesNotMatch(desc, /0\.2\.x|0\.3\.x|DSH\s*0\./i, `${label} description 不应夹带版本号噪音`);
    assert.ok(desc.length <= 200, `${label} description 应保持精简（当前 ${desc.length} 字符）`);
  }
  assert.equal(zh.meta.detail, 'locale/detail.zh.md');
  assert.equal(en.meta.detail, 'locale/detail.en.md');
  const zhDetail = fs.readFileSync(path.join(ROOT, zh.meta.detail), 'utf8').trim();
  const enDetail = fs.readFileSync(path.join(ROOT, en.meta.detail), 'utf8').trim();
  assert.ok(zhDetail.length > 0 && zhDetail.length < 600, '中文详情文档应精简只写核心功能');
  assert.ok(enDetail.length > 0 && enDetail.length < 800, '英文详情文档应精简只写核心功能');
});

test('validateApiKeyValue 严格拦截非法输入且错误文案绝不回显密钥', () => {
  const secret = 'ark-secret-key-1234567890-abcdef';
  assert.deepEqual(validateApiKeyValue(`  ${secret}  `), { ok: true, value: secret });
  for (const [input, code] of [
    ['', 'empty'],
    ['   ', 'empty'],
    ['"ark-quoted"', 'wrapped_quotes'],
    ["'ark-quoted'", 'wrapped_quotes'],
    ['Bearer ark-token', 'bearer_prefix'],
    ['ARK_AGENT_PLAN_CN_API_KEY=ark-token', 'env_assignment'],
    ['ark with space', 'illegal_characters'],
    ['ark-中文密钥', 'illegal_characters'],
    ['a'.repeat(513), 'too_long'],
  ]) {
    const res = validateApiKeyValue(input);
    assert.equal(res.ok, false, `应拒绝 ${code}`);
    assert.equal(res.code, code);
    if (input.trim()) assert.ok(!res.error.includes(input.trim()), '错误消息不得回显用户输入');
  }
});

test('handleCredentialRoute 仅允许白名单凭据、禁止明文回传并正确调用 set/unset', async () => {
  const secretPrimary = 'ark-agent-plan-live-secret-11223344';
  const secretV3 = 'ark-v3-media-secret-55667788';
  const store = new Map();
  let resolveCalls = 0;
  const changed = [];
  const logs = [];
  const creds = {
    async describe(ref) {
      const k = String(ref);
      if (store.has(k)) {
        return { configured: true, source: 'file', writable: true, masked: 'ark-agent-••••3344' };
      }
      if (k === 'ARK_API_KEY') {
        return { configured: true, source: 'env', writable: true };
      }
      return { configured: false, writable: true };
    },
    async resolve() {
      resolveCalls += 1;
      throw new Error('describe 存在时不得调用 resolve');
    },
    async set(ref, value) { store.set(String(ref), value); },
    async unset(ref) { store.delete(String(ref)); },
  };
  const ctx = { get: (k) => (k === 'credentials' ? creds : undefined) };
  const entries = [
    { id: 'primary', ref: 'ARK_AGENT_PLAN_CN_API_KEY', required: true, kind: 'agent-plan' },
    { id: 'ark-v3', ref: 'ARK_API_KEY', required: false, kind: 'ark-v3' },
  ];

  // 1) GET 初始状态
  {
    const res = makeRes();
    await handleCredentialRoute({
      req: makeReq({ method: 'GET' }),
      res, url: new URL('http://localhost/ark-agent-plan/credentials'),
      ctx, entries, pluginName: 'test', logger: { warn: (m) => logs.push(m) },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    const body = res.json();
    assert.equal(body.items.length, 2);
    assert.equal(body.items[0].configured, false);
    assert.equal(body.items[1].configured, true);
    assert.equal(body.items[1].source, 'env');
    assert.equal(body.items[1].canClear, false);
    assert.equal(body.items[1].masked, MASKED_PLACEHOLDER);
    assert.equal(resolveCalls, 0);
  }

  // 2) POST 非 JSON → 415；越权 ref → 400；超大体 → 413
  {
    const r415 = makeRes();
    await handleCredentialRoute({
      req: makeReq({ method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }),
      res: r415, url: new URL('http://localhost/ark-agent-plan/credentials'), ctx, entries, pluginName: 'test',
    });
    assert.equal(r415.status, 415);

    const r400 = makeRes();
    await handleCredentialRoute({
      req: makeReq({ method: 'POST', headers: { 'content-type': 'application/json' }, body: { ref: 'ANTHROPIC_API_KEY', value: secretPrimary } }),
      res: r400, url: new URL('http://localhost/ark-agent-plan/credentials'), ctx, entries, pluginName: 'test',
    });
    assert.equal(r400.status, 400);
    assert.equal(r400.json().code, 'invalid_ref');

    const r413 = makeRes();
    await handleCredentialRoute({
      req: makeReq({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ref: 'ARK_AGENT_PLAN_CN_API_KEY', value: 'x'.repeat(10_000) }) }),
      res: r413, url: new URL('http://localhost/ark-agent-plan/credentials'), ctx, entries, pluginName: 'test',
    });
    assert.equal(r413.status, 413);
  }

  // 3) POST 合法保存：不回传任何明文或片段
  {
    const res = makeRes();
    await handleCredentialRoute({
      req: makeReq({ method: 'POST', headers: { 'content-type': 'application/json' }, body: { ref: 'ARK_AGENT_PLAN_CN_API_KEY', value: ` ${secretPrimary} ` } }),
      res, url: new URL('http://localhost/ark-agent-plan/credentials'),
      ctx, entries, pluginName: 'test',
      onChanged: (ref, op) => changed.push([ref, op]),
    });
    assert.equal(res.status, 200);
    assert.equal(store.get('ARK_AGENT_PLAN_CN_API_KEY'), secretPrimary);
    assert.ok(!res.raw.includes(secretPrimary), '响应绝不能包含完整明文密钥');
    assert.ok(!res.raw.includes('ark-agent'), '响应绝不能泄露密钥前缀');
    assert.ok(!res.raw.includes('3344'), '响应绝不能泄露密钥尾号');
    assert.equal(res.json().item.masked, MASKED_PLACEHOLDER);
    assert.deepEqual(changed, [['ARK_AGENT_PLAN_CN_API_KEY', 'set']]);
  }

  // 4) DELETE 清除
  {
    const res = makeRes();
    await handleCredentialRoute({
      req: makeReq({ method: 'DELETE', url: '/ark-agent-plan/credentials?ref=ARK_AGENT_PLAN_CN_API_KEY' }),
      res, url: new URL('http://localhost/ark-agent-plan/credentials?ref=ARK_AGENT_PLAN_CN_API_KEY'),
      ctx, entries, pluginName: 'test',
      onChanged: (ref, op) => changed.push([ref, op]),
    });
    assert.equal(res.status, 200);
    assert.equal(store.has('ARK_AGENT_PLAN_CN_API_KEY'), false);
    assert.deepEqual(changed.at(-1), ['ARK_AGENT_PLAN_CN_API_KEY', 'unset']);
  }

  // 5) 底层抛错时不泄露密钥
  {
    const failingCreds = {
      describe: creds.describe,
      async set(_ref, v) { throw new Error(`store err: ${v}`); },
      async unset() {},
    };
    const res = makeRes();
    await handleCredentialRoute({
      req: makeReq({ method: 'POST', headers: { 'content-type': 'application/json' }, body: { ref: 'ARK_API_KEY', value: secretV3 } }),
      res, url: new URL('http://localhost/ark-agent-plan/credentials'),
      ctx: { get: (k) => (k === 'credentials' ? failingCreds : undefined) },
      entries, pluginName: 'test', logger: { warn: (m) => logs.push(m) },
    });
    assert.equal(res.status, 500);
    assert.ok(!res.raw.includes(secretV3));
    assert.ok(logs.every((m) => !String(m).includes(secretV3)));
  }
});

test('index.js 将 /credentials 置于同源守卫之后并支持写入/清除', async () => {
  const disposers = [];
  let routeHandler = null;
  const saved = new Map();
  const credentials = {
    async describe(ref) {
      const k = String(ref);
      return saved.has(k)
        ? { configured: true, source: 'file', writable: true, masked: 'ark-••••9999' }
        : { configured: false, writable: true };
    },
    async resolve() { return undefined; },
    async set(ref, val) { saved.set(String(ref), val); },
    async unset(ref) { saved.delete(String(ref)); },
  };
  const webServer = {
    host: '127.0.0.1',
    protocol: 'http',
    register(spec) { routeHandler = spec.handler; return () => {}; },
  };
  const ctx = {
    fiber: { entry: { options: { id: 'ark-test' } } },
    llm: {
      registerConfigurableProviders: () => {},
      registerAdapter: () => () => {},
      emitAdaptersUpdated: () => {},
    },
    credentials,
    get(key) {
      if (key === 'credentials') return credentials;
      if (key === 'webServer') return webServer;
      return undefined;
    },
    inject(deps, fn) {
      if (deps.includes('webServer')) fn(ctx);
      return () => {};
    },
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
      return () => {};
    },
    on() { return () => {}; },
    interval() { return () => {}; },
    logger: { info() {}, warn() {}, debug() {} },
  };

  applyPlugin(ctx, {});
  try {
    assert.ok(routeHandler, '应注册 webServer prefix 路由');
    // 跨站请求拒绝
    const evilRes = makeRes();
    await routeHandler(makeReq({
      method: 'POST',
      url: '/ark-agent-plan/credentials',
      headers: { host: '127.0.0.1:49419', origin: 'http://evil.example', 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
      body: { ref: 'ARK_AGENT_PLAN_CN_API_KEY', value: 'ark-evil-1234' },
    }), evilRes);
    assert.equal(evilRes.status, 403);
    assert.equal(saved.size, 0);

    // 同源合法写入
    const okRes = makeRes();
    await routeHandler(makeReq({
      method: 'POST',
      url: '/ark-agent-plan/credentials',
      headers: { host: '127.0.0.1:49419', origin: 'http://127.0.0.1:49419', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: { ref: 'ARK_AGENT_PLAN_CN_API_KEY', value: 'ark-real-secret-9999' },
    }), okRes);
    assert.equal(okRes.status, 200);
    assert.equal(saved.get('ARK_AGENT_PLAN_CN_API_KEY'), 'ark-real-secret-9999');
    assert.ok(!okRes.raw.includes('ark-real-secret-9999'));
  } finally {
    for (const d of disposers) { try { d(); } catch {} }
  }
});

test('client.js 注册 plugins.bundle.config 配置窗口：输入时可见明文，保存后收起隔离且更换不回显旧值', async () => {
  const source = fs.readFileSync(path.join(ROOT, 'lib/client.js'), 'utf8');

  const noop = () => {};
  const hookStates = [];
  const hookRefs = [];
  let stateIdx = 0;
  let refIdx = 0;
  let effects = [];

  const stubReact = {
    createElement(type, props, ...children) {
      if (typeof type === 'function') return type({ ...(props ?? {}), children: children.flat(Infinity) });
      return { type, props: props ?? {}, children: children.flat(Infinity) };
    },
    Fragment: Symbol('Fragment'),
    useState(initial) {
      const i = stateIdx++;
      if (!(i in hookStates)) hookStates[i] = typeof initial === 'function' ? initial() : initial;
      return [hookStates[i], (v) => { hookStates[i] = typeof v === 'function' ? v(hookStates[i]) : v; }];
    },
    useEffect(fn) { effects.push(fn); },
    useLayoutEffect: noop,
    useCallback(fn) { return fn; },
    useRef(v) { const i = refIdx++; if (!(i in hookRefs)) hookRefs[i] = { current: v }; return hookRefs[i]; },
  };

  const fetchCalls = [];
  let serverItems = [
    { id: 'primary', ref: 'ARK_AGENT_PLAN_CN_API_KEY', kind: 'agent-plan', required: true, configured: false, writable: true, canClear: false, source: null, masked: null },
    { id: 'ark-v3', ref: 'ARK_API_KEY', kind: 'ark-v3', required: false, configured: true, writable: true, canClear: true, source: 'file', masked: MASKED_PLACEHOLDER },
  ];
  const mockFetch = async (url, init = {}) => {
    fetchCalls.push({ url, init });
    if (init.method === 'POST') {
      const parsed = JSON.parse(init.body);
      serverItems = serverItems.map((it) => (it.ref === parsed.ref
        ? { ...it, configured: true, canClear: true, source: 'file', masked: MASKED_PLACEHOLDER }
        : it));
      return { ok: true, status: 200, json: async () => ({ ok: true, items: serverItems }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, items: serverItems }) };
  };

  let captured = null;
  const sandbox = {
    window: { __ModuleLoader__: { load: ({ factory }) => { captured = factory((n) => (n === 'react' ? stubReact : {})); } }, addEventListener: noop, removeEventListener: noop },
    document: { documentElement: { getAttribute: () => 'zh' }, body: {}, createElement: () => ({ setAttribute: noop, textContent: '' }), head: { appendChild: noop }, querySelector: () => null },
    navigator: { language: 'zh-CN' },
    fetch: mockFetch,
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: noop, AbortSignal,
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'client.js' });

  const registrations = [];
  const slots = {
    inject: (_name, fn) => { fn(); return () => {}; },
    register: (spec, comp) => { registrations.push({ spec, comp }); return () => {}; },
  };
  captured.apply({ get: (k) => (k === 'slots' ? slots : undefined), effect: (fn) => fn(), logger: { warn: noop } });

  const cfgReg = registrations.find((r) => r.spec.name === 'plugins.bundle.config');
  assert.ok(cfgReg, '应注册 plugins.bundle.config 槽位');
  assert.equal(cfgReg.spec.key, 'dsh-ark-agent-plan', '槽位 key 必须与包名精确一致');
  assert.equal(registrations.at(-1).spec.name, 'conversation.input.right', '输入栏徽标注册仍应保留在最后');

  const renderConfig = () => {
    stateIdx = 0; refIdx = 0; effects = [];
    return cfgReg.comp({ view: 'page' });
  };
  const walk = (node, visit) => {
    if (!node || typeof node !== 'object') return;
    visit(node);
    for (const c of node.children ?? []) walk(c, visit);
  };

  renderConfig();
  for (const fx of effects) fx();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(fetchCalls[0].url, '/ark-agent-plan/credentials');
  assert.equal(fetchCalls[0].init.method, 'GET');

  const tree = renderConfig();
  const inputs = [];
  const masks = [];
  walk(tree, (n) => {
    if (n.type === 'input') inputs.push(n);
    if (n.props?.className === 'arkq-cfg-mask') masks.push(n);
  });
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].props.type, 'text', '输入粘贴时应展示明文便于核对');
  assert.equal(inputs[0].props.autoComplete, 'off');
  assert.equal(inputs[0].props['data-isolated-after-save'], 'true');
  assert.equal(masks.length, 1);
  assert.equal(masks[0].children[0], MASKED_PLACEHOLDER);

  inputs[0].props.onChange({ target: { value: 'ark-ui-test-key-4455' } });
  const tree2 = renderConfig();
  let form2 = null;
  walk(tree2, (n) => { if (n.type === 'form') form2 = n; });
  await form2.props.onSubmit({ preventDefault: noop });
  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[1].init.method, 'POST');
  assert.deepEqual(JSON.parse(fetchCalls[1].init.body), { ref: 'ARK_AGENT_PLAN_CN_API_KEY', value: 'ark-ui-test-key-4455' });

  const tree3 = renderConfig();
  const inputs3 = [];
  const masks3 = [];
  const replaceBtns = [];
  walk(tree3, (n) => {
    if (n.type === 'input') inputs3.push(n);
    if (n.props?.className === 'arkq-cfg-mask') masks3.push(n);
    if (n.type === 'button' && n.children?.includes('更换 Key')) replaceBtns.push(n);
  });
  assert.equal(inputs3.length, 0);
  assert.equal(masks3.length, 2);
  assert.ok(!JSON.stringify(tree3).includes('ark-ui-test-key-4455'), '保存后渲染树绝不含明文密钥');

  assert.ok(replaceBtns.length >= 1);
  replaceBtns[0].props.onClick();
  const tree4 = renderConfig();
  const inputs4 = [];
  walk(tree4, (n) => { if (n.type === 'input') inputs4.push(n); });
  assert.equal(inputs4.length, 1);
  assert.equal(inputs4[0].props.value, '', '更换 Key 时输入框必须为空，不得回显旧密钥');
  assert.ok(!JSON.stringify(tree4).includes('ark-ui-test-key-4455'));
});
