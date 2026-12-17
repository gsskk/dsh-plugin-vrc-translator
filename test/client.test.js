import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
const defaultPrompt = '用于 VRChat 实时聊天。使用自然、平辈之间交流的口吻，不刻意使用敬语、撒娇语气、卖萌或角色扮演。自称人称代词保持中性：需要出现自称时，一律使用目标语言中最常用且不区分性别的第一人称（如中文“我”、日语“私”、英语“I”），不要从头像、声音、昵称或上下文猜测说话者的性别、年龄或角色，也不要使用“人家”“俺”“僕”“あたし”等带性别、年龄或角色色彩的自称；即使原文用了这类自称，也不复制其色彩。VRChat 里多是口语短句，常有省略、错字、缺标点和重复：按最可能的意思自然翻译，不逐字照搬错字，不补充原文没有的信息；保留换行、颜文字、表情和重复。忠实保留原意和语气，不自行增加亲昵、情绪、敬称、爱称或语气词，不扩写。只输出译文，不添加解释。';
const defaults = { sourceLanguage: 'zh-CN', targetLanguage: 'en', prompt: defaultPrompt, port: 9000, previewBeforeSend: true };
const clone = value => JSON.parse(JSON.stringify(value));
const ok = value => ({ ok: true, value });
const fail = message => ({ ok: false, error: { message } });
function deferred() { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; }
const tick = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
const model = { provider: 'fake', model: 'reasoner' };
const catalog = { default: { provider: 'native', model: 'untouched' }, groups: [{ id: 'fake', name: 'Fake', models: [{ id: 'reasoner', name: 'Reasoner', reasoning: { defaultEffort: 'low', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } }, { id: 'other', name: 'Other' }] }], failures: [] };
function session(id, messages = []) { return { id, title: id, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', model: clone(model), messages, context: { start: 0, signature: null, reason: 'initial' } }; }
function host(initial = [session('translation-a')]) {
  return { sessions: clone(initial), activeSessionId: initial[0]?.id || null, settings: { ...defaults }, previews: new Map(), generations: new Map(), serial: 0 };
}

// Isolated VM and keyed function-component hooks; no Host/test internals or sockets.
async function mount(t, { state = host(), rpcReply, catalogReply, legacyCatalog = false, webFetch, transport, monotonic, capabilities } = {}) {
  const calls = [], registrations = [], injectedSlots = [], effects = [], styles = [], selectedPanels = [];
  const timers = new Map(); let timerSerial = 0;
  const setTimeout = (callback, delay) => { const id = ++timerSerial; timers.set(id, { callback, delay }); return id; };
  const clearTimeout = id => { timers.delete(id); };
  let plugin, tree, root, cursor = 0, currentHooks, disposed = false;
  const components = new Map();
  const React = {
    createElement(type, props, ...children) { return { type, props: { ...props, children: children.flat(Infinity) } }; },
    useState(initial) { const record = currentHooks, i = cursor++; if (!(i in record.values)) record.values[i] = typeof initial === 'function' ? initial() : initial; return [record.values[i], value => { if (!record.mounted) return; record.values[i] = typeof value === 'function' ? value(record.values[i]) : value; }]; },
    useRef(initial) { const i = cursor++; if (!(i in currentHooks.values)) currentHooks.values[i] = { current: initial }; return currentHooks.values[i]; },
    useEffect(effect, deps) { const record = currentHooks, i = cursor++, previous = record.values[i]; if (!previous || deps.some((value, index) => !Object.is(value, previous[index]))) { record.values[i] = deps; effects.push(() => { record.cleanups[i]?.(); record.cleanups[i] = effect(); }); } },
  };
  function resolve(node, path = 'root', seen = new Set()) {
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') {
      const key = path + '/' + node.type.name + ':' + (node.props.key ?? node.props.id ?? ''); seen.add(key);
      let record = components.get(key); if (!record) { record = { values: [], cleanups: [], mounted: true }; components.set(key, record); }
      currentHooks = record; cursor = 0;
      return resolve(node.type(node.props), key, seen);
    }
    return { ...node, props: { ...node.props, children: node.props.children.map((child, index) => resolve(child, path + '/' + (child?.props?.key ?? index), seen)) } };
  }
  function render(runEffects = true) {
    if (disposed) return;
    const seen = new Set(); tree = resolve(React.createElement(root.component, root.options.inject()), 'root', seen);
    for (const [key, record] of components) if (!seen.has(key)) { record.mounted = false; record.cleanups.forEach(fn => fn?.()); components.delete(key); }
    if (runEffects) effects.splice(0).forEach(fn => fn());
  }
  function unmount() { for (const record of components.values()) { record.mounted = false; record.cleanups.forEach(fn => fn?.()); } components.clear(); disposed = true; }
  // Flush a render-triggered discovery effect as React would on its next turn.
  async function flush() { await tick(); render(); await tick(); render(); }
  const slots = {
    inject(name, callback) { injectedSlots.push(name); callback(); },
    register(options, component) { registrations.push({ options, component }); return () => {}; },
  };
  async function handler(endpoint, payload) {
    const selected = () => { const item = state.sessions.find(item => item.id === payload.sessionId); assert.ok(item, 'plugin session exists'); return item; };
    switch (endpoint) {
      case 'settings-get': return { settings: clone(state.settings), ...(capabilities ? { capabilities } : {}) };
      case 'settings-save': {
        const changed = ['sourceLanguage', 'targetLanguage', 'prompt'].some(key => state.settings[key] !== payload.settings[key]);
        state.settings = clone(payload.settings); state.previews.clear();
        if (changed) for (const item of state.sessions) item.context = { start: item.messages.length, signature: null, reason: 'configuration' };
        return { settings: clone(state.settings) };
      }
      case 'sessions-list': return { sessions: state.sessions.map(item => ({ ...clone(item), messages: undefined, messageCount: item.messages.length })), activeSessionId: state.activeSessionId };
      case 'session-create': { const item = session('translation-new-' + ++state.serial); state.sessions.push(item); state.activeSessionId = item.id; return { session: clone(item) }; }
      case 'session-delete': {
        assert.equal(payload.confirmed, true); selected();
        state.sessions = state.sessions.filter(item => item.id !== payload.sessionId);
        if (state.activeSessionId === payload.sessionId) state.activeSessionId = null;
        state.previews.delete(payload.sessionId);
        return { deletedSessionId: payload.sessionId };
      }
      case 'session-get': return { session: clone(selected()) };
      case 'session-select': state.activeSessionId = selected().id; state.previews.clear(); return { session: clone(selected()) };
      case 'session-model': selected().model = clone(payload.selection); state.previews.delete(payload.sessionId); return { session: clone(selected()) };
      case 'session-context-reset': {
        const item = selected();
        item.context = { start: item.messages.length, signature: null, reason: 'manual' };
        item.metrics = null;
        state.previews.delete(item.id);
        return { session: clone(item) };
      }
      case 'preview-clear': state.generations.set(payload.sessionId, (state.generations.get(payload.sessionId) || 0) + 1); state.previews.delete(payload.sessionId); return {};
      case 'translate': {
        const item = selected(), id = 'message-' + ++state.serial;
        const message = { id, original: payload.text, translation: '**Hello** <script>not executed</script>', route: clone(item.model), createdAt: new Date().toISOString(), valid: true, error: null };
        item.messages.push(message);
        const preview = { ...message, id: 'preview-' + state.serial, message: payload.text + '\nHello', port: state.settings.port, expiresAt: Date.now() + 60000 };
        state.previews.set(item.id, preview);
        return { session: clone(item), preview };
      }
      case 'message-timing': {
        const item = selected().messages.find(item => item.id === payload.messageId); assert.ok(item?.timing?.host);
        item.timing.client = clone(payload.client);
        return { sessionId: payload.sessionId, messageId: payload.messageId, timing: clone(item.timing) };
      }
      case 'send': assert.equal(state.previews.get(payload.sessionId)?.id, payload.previewId); state.previews.delete(payload.sessionId); return { message: '已提交到本机 OSC；UDP 无法确认收到。' };
      default: assert.fail('Unknown RPC ' + endpoint);
    }
  }
  const connection = { rpc: { async call(channel, method, payload, signal) {
    assert.equal(channel, '/api'); assert.ok(method.startsWith('dsh-vrc-translate/'));
    const endpoint = method.slice('dsh-vrc-translate/'.length);
    const call = { endpoint, payload: clone(payload), signal }; calls.push(call);
    const generation = state.generations.get(payload.sessionId) || 0;
    const custom = rpcReply?.(call, handler);
    const result = custom === undefined ? ok(await handler(endpoint, payload)) : await custom;
    // Match public Host semantics: clear invalidates in-flight preview creation,
    // but the completed translation still becomes durable session history.
    if (endpoint === 'translate' && result.ok && generation !== (state.generations.get(payload.sessionId) || 0)) {
      result.value.preview = null; state.previews.delete(payload.sessionId);
    }
    return result;
  } } };
  const nativeCalls = [];
  const forbidden = name => (...args) => { nativeCalls.push({ name, args }); throw new Error('Forbidden native mutation: ' + name); };
  function readCatalog(...args) {
    assert.deepEqual(args, [], 'catalog has no SID');
    calls.push({ endpoint: 'catalog' });
    return Promise.resolve(catalogReply ? catalogReply() : ok(clone(catalog)));
  }
  const remote = {
    session: new Proxy(legacyCatalog ? { modelCatalog: readCatalog } : {}, { get(target, key) { return key in target ? target[key] : forbidden('session.' + String(key)); } }),
    models: legacyCatalog ? undefined : { catalog: readCatalog },
    commands: { execute: forbidden('commands.execute') },
  };
  const primitives = { MarkdownText: props => React.createElement('MarkdownText', props) };
  const fetch = webFetch ? async (url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(url, 'api/dsh-vrc-translate/translate');
    assert.equal(options.method, 'POST'); assert.equal(options.headers.accept, 'application/x-ndjson');
    const call = { endpoint: 'translate', payload: clone(body.payload), signal: options.signal, stream: true }; calls.push(call);
    return webFetch({ url, options, body, call, handler });
  } : undefined;
  const transportValue = transport === 'fetch' ? { fetch } : transport;
  runInNewContext(source, { AbortController, TextDecoder, Uint8Array, crypto: globalThis.crypto, ...(fetch ? { fetch } : {}), ...(transportValue === undefined ? {} : { __DSH_TRANSPORT__: transportValue }), ...(monotonic ? { performance: { now: monotonic } } : {}), setTimeout, clearTimeout, window: { __ModuleLoader__: { load(definition) { plugin = definition.factory(id => { if (id === 'react') return React; assert.equal(id, '@deepseek-ai/dsh-client-ui-primitives'); return primitives; }); } } }, document: { addEventListener() {}, removeEventListener() {}, createElement: () => ({ dataset: {}, remove() {} }), head: { appendChild(style) { styles.push(style); } } } }, { filename: 'lib/client.js' });
  const nativeSelection = { sessionId: 'native-a', model: { provider: 'native', model: 'untouched' } };
  plugin.apply({ slots, connection, remote, inject(keys, apply) {
    assert.deepEqual(Array.from(keys), ['remote.models']);
    if (remote.models) apply(this);
  }, layout: { selectPanel(panel) { selectedPanels.push(panel); } }, effect(fn) { const cleanup = fn(); if (cleanup) t.after(cleanup); }, uiWorkspace: { selection: nativeSelection, startSession: forbidden('startSession') }, modelDirectories: { directoryFor: forbidden('directoryFor') } });
  root = registrations.find(item => item.options.name === 'main'); assert.ok(root); render(); await tick(); render();
  const nodes = (node = tree) => node && typeof node === 'object' ? [node, ...node.props.children.flatMap(child => nodes(child))] : [];
  const text = node => node == null || typeof node === 'boolean' ? '' : typeof node !== 'object' ? String(node) : node.props.children.map(text).join('');
  const one = predicate => { const found = nodes().filter(predicate); assert.equal(found.length, 1); return found[0]; };
  const button = action => one(node => node.type === 'button' && node.props['data-action'] === action);
  const api = {
    state, calls, registrations, injectedSlots, styles, selectedPanels, nativeCalls, nativeSelection, plugin, render, unmount, nodes, button, text,
    content: () => text(tree), field: id => one(node => node.props.id === id), has: action => nodes().some(node => node.props['data-action'] === action),
    preview: () => nodes().filter(node => node.props.className === 'vrc-preview-text').map(text).join(''),
    async settle() { await flush(); },
    timerCount: () => timers.size,
    timerIds: () => Array.from(timers.keys()),
    async pollOnce() { const pending = Array.from(timers.values()); timers.clear(); for (const timer of pending) { assert.equal(timer.delay, 1000); timer.callback(); } await flush(); },
    check(id, checked) { this.field(id).props.onChange({ target: { checked } }); render(); },
    start(action) { const promise = button(action).props.onClick(); render(); return async () => { await promise; await flush(); }; },
    async click(action) { await this.start(action)(); },
    async select(id) { await one(node => node.props['data-session-id'] === id).props.onClick(); await tick(); render(); },
    async requestDelete(id) { await one(node => node.props['data-delete-session-id'] === id).props.onClick(); await tick(); render(); },
    change(id, value) { const field = this.field(id); if (field.props.role === 'combobox') { field.props.onClick(); render(); one(node => node.props.role === 'option' && node.props['data-value'] === value).props.onClick(); } else field.props.onChange({ target: { value } }); render(); },
    languageKey(id, key) { this.field(id).props.onKeyDown({ key, preventDefault() {} }); render(); },
    key(event = {}) { const value = { key: 'Enter', preventDefault() { this.prevented = true; }, ...event }; this.field('vrc-text').props.onKeyDown(value); render(); return value; },
    async reopen() { unmount(); disposed = false; render(); await tick(); render(); },
  };
  t.after(unmount);
  return api;
}

function mockOcr({ candidates = [], history = [], config = {} } = {}) {
  const backend = { snapshot: null, serial: 0, modelCalls: 0, setupSerial: 0, setupPreferences: null, config: { pythonPath: '', runtimeRoot: '', readingLanguage: 'zh-CN', inputGuard: false, drawBorder: false, ...config }, candidates: clone(candidates), history: clone(history) };
  backend.completeSetup = (overrides = {}) => {
    backend.config = { ...backend.config, pythonPath: 'C:\\PrivateOCR\\python.exe', runtimeRoot: 'C:\\PrivateOCR\\runtime', ...backend.setupPreferences, ...overrides };
    backend.snapshot.config = clone(backend.config);
    backend.snapshot.setup = { ...backend.snapshot.setup, state: 'ready', stage: 'complete', message: '本地环境已就绪，尚未开始采集。', progress: 1 };
  };
  backend.reply = async call => {
    const { endpoint, payload } = call;
    if (!endpoint.startsWith('ocr-')) return undefined;
    if (endpoint === 'ocr-enable') {
      backend.snapshot = { enabled: true, sessionId: payload.sessionId, leaseId: 'owner-' + ++backend.serial, config: clone(backend.config), state: 'idle', message: '', candidates: clone(backend.candidates), history: clone(backend.history), setup: { state: 'idle', stage: '', message: '', progress: null, jobId: null } };
      return ok(clone(backend.snapshot));
    }
    const value = backend.snapshot;
    assert.ok(value, 'only enable creates OCR owner');
    assert.equal(payload.sessionId, value.sessionId); assert.equal(payload.leaseId, value.leaseId);
    if (endpoint === 'ocr-disable') {
      value.enabled = false;
      if (value.setup?.state === 'running') value.setup = { ...value.setup, state: 'cancelled', stage: 'cancelled', message: 'OCR 关闭，初始化已取消。', progress: null };
      return ok({ enabled: false });
    }
    assert.equal(value.enabled, true);
    if (endpoint === 'ocr-initialize') {
      assert.equal(typeof payload.readingLanguage, 'string'); assert.equal(typeof payload.inputGuard, 'boolean');
      backend.setupPreferences = { readingLanguage: payload.readingLanguage, inputGuard: payload.inputGuard, drawBorder: payload.drawBorder };
      value.setup = { state: 'running', stage: 'detect', message: '正在检测并复用本地环境。', progress: null, jobId: 'setup-' + ++backend.setupSerial };
    }
    else if (endpoint === 'ocr-cancel-initialize') value.setup = { ...value.setup, state: 'cancelled', stage: 'cancelled', message: '初始化已取消。', progress: null };
    else if (endpoint === 'ocr-config-save') { backend.config = clone(payload.config); value.config = clone(payload.config); }
    else if (endpoint === 'ocr-windows') return ok({ windows: [{ hwnd: 100, pid: 200, title: 'VRChat', width: 1280, height: 720, minimized: false }] });
    else if (endpoint === 'ocr-start') { assert.equal(payload.hwnd, 100); assert.equal(payload.pid, 200); value.state = 'running'; }
    else if (endpoint === 'ocr-stop') value.state = 'idle';
    else if (endpoint === 'ocr-pause') value.state = payload.paused ? 'paused' : 'running';
    else if (endpoint === 'ocr-candidate-ignore') value.candidates = value.candidates.filter(item => item.id !== payload.candidateId || item.revision !== payload.revision);
    else if (endpoint === 'ocr-receive') {
      const candidate = value.candidates.find(item => item.id === payload.candidateId && item.revision === payload.revision);
      assert.ok(candidate, 'a particular candidate version must exist');
      const entry = { id: 'received-' + ++backend.serial, original: candidate.text, translation: payload.translate ? '译文：' + candidate.text : null, route: payload.translate ? clone(model) : null, createdAt: '2026-01-01T00:00:00.000Z', action: payload.translate ? 'translate' : 'context' };
      backend.modelCalls += payload.translate ? 1 : 0;
      value.candidates = value.candidates.filter(item => item !== candidate); value.history.push(entry);
      return ok({ entry: clone(entry), state: clone(value) });
    } else assert.equal(endpoint, 'ocr-state');
    return ok(clone(value));
  };
  return backend;
}

const ocrWindow = (overrides = {}) => ({ hwnd: 100, pid: 200, title: 'VRChat', width: 1280, height: 720, minimized: false, ...overrides });
const readyOcrConfig = { pythonPath: 'C:\\PrivateOCR\\python.exe', runtimeRoot: 'C:\\PrivateOCR\\runtime' };
const ocrCandidate = (id = 'candidate-a', text = 'Are you joining us later?', extras = {}) => ({ id, revision: 1, text, selfEcho: false, status: 'pending', ...extras });

function withOcr(backend, custom) {
  return (call, handler) => call.endpoint.startsWith('ocr-') ? (custom?.(call, backend) ?? backend.reply(call)) : undefined;
}

function detailsSummary(details) {
  assert.equal(details.type, 'details');
  const summaries = details.props.children.filter(child => child?.type === 'summary');
  assert.equal(summaries.length, 1, 'details has one direct summary');
  return summaries[0];
}

function toggleOcrOptions(page, open) {
  const details = page.field('vrc-ocr-options');
  assert.equal(details.type, 'details');
  assert.equal(typeof details.props.onToggle, 'function', 'receive settings use controlled details state');
  details.props.onToggle({ currentTarget: { open } });
  page.render();
  assert.equal(page.field('vrc-ocr-options').props.open, open);
}

function assertOutsideDetails(page, node, message) {
  assert.ok(node, message);
  assert.equal(page.nodes().some(details => details.type === 'details' && page.nodes(details).includes(node)), false, message);
}

function contextDetails(page) {
  const matches = page.nodes().filter(node => node.props['aria-label'] === '当前模型上下文');
  assert.equal(matches.length, 1);
  assert.equal(matches[0].type, 'details');
  assert.equal(matches[0].props.className, 'vrc-feedback vrc-help vrc-context');
  return matches[0];
}

test('OCR initialization is absent while off and never begins merely by enabling the optional area', async t => {
  const backend = mockOcr(), page = await mount(t, { rpcReply: withOcr(backend) });
  assert.equal(page.has('ocr-initialize'), false); assert.equal(page.timerCount(), 0);
  assert.equal(page.calls.some(call => call.endpoint.startsWith('ocr-')), false);
  await page.click('ocr-toggle'); await page.pollOnce();
  assert.equal(page.has('ocr-initialize'), true);
  assert.equal(page.calls.some(call => ['ocr-initialize', 'ocr-windows', 'ocr-start'].includes(call.endpoint)), false);
  assert.match(page.content(), /Python 官网／PyPI/); assert.match(page.content(), /插件私有目录/); assert.match(page.content(), /不修改全局 Python/);
  assert.match(page.content(), /不会开始采集或调用翻译模型/);
  const options = page.field('vrc-ocr-options');
  assert.equal(options.props.className, 'vrc-ocr-options'); assert.equal(options.props.open, true, 'first activation without an environment opens receive settings');
  assert.match(page.text(detailsSummary(options)), /接收设置/);
  const details = page.nodes(options).find(node => node.type === 'details' && node !== options && page.text(detailsSummary(node)) === '高级设置／手动配置');
  assert.ok(details); assert.equal(!!details.props.open, false);
  assert.ok(page.nodes(details).some(node => node.props.id === 'vrc-ocr-python'));
  assert.ok(page.nodes(details).some(node => node.props.id === 'vrc-ocr-runtime'));
  assert.equal(page.nodes(details).some(node => ['vrc-ocr-language', 'vrc-ocr-input-guard'].includes(node.props.id)), false);
  assert.ok(page.nodes(options).includes(page.field('vrc-ocr-language')));
  assert.ok(page.nodes(options).includes(page.field('vrc-ocr-input-guard')));
  const installationHelp = page.nodes(options).find(node => node.type === 'details' && node !== options && node !== details && /Python 官网／PyPI/.test(page.text(node)));
  assert.ok(installationHelp, 'long installation explanation has its own nested disclosure'); assert.equal(!!installationHelp.props.open, false);
  assert.match(page.text(installationHelp), /插件私有目录/); assert.match(page.text(installationHelp), /不修改全局 Python/);
  const shortHints = page.nodes(options).filter(node => ['p', 'span'].includes(node.type) && !page.nodes(installationHelp).includes(node)).map(page.text).join('');
  assert.match(shortHints, /联网|Python 官网|PyPI/); assert.match(shortHints, /下载/); assert.match(shortHints, /安装/);
  assert.equal(page.field('vrc-ocr-language').props['aria-label'], 'OCR 接收语言');
  assert.equal(page.field('vrc-ocr-input-guard').props.checked, false);
});

test('saved OCR receive settings start collapsed while status, capture controls and received text stay outside disclosures', async t => {
  const backend = mockOcr({ config: readyOcrConfig, candidates: [ocrCandidate()], history: [{ id: 'received-a', original: '已接收原文', translation: 'Received text', action: 'translate', route: model }] });
  const page = await mount(t, { rpcReply: withOcr(backend) });
  await page.click('ocr-toggle');
  const options = page.field('vrc-ocr-options');
  assert.equal(options.props.open, false); assert.equal(options.props.className, 'vrc-ocr-options');
  assert.match(page.text(detailsSummary(options)), /接收设置/);
  const section = page.nodes().find(node => node.props['aria-label'] === 'OCR 可选接收区');
  const header = section.props.children.find(node => node?.props?.className?.split(' ').includes('vrc-head'));
  assert.ok(header, 'OCR has a compact persistent header');
  assert.match(page.text(header), /尚未开始采集/);
  for (const action of ['ocr-start', 'ocr-pause', 'ocr-stop']) {
    assert.ok(page.nodes(header).includes(page.button(action)), action + ' is available in the OCR header');
    assertOutsideDetails(page, page.button(action), action + ' cannot be hidden by receive settings');
  }
  assertOutsideDetails(page, page.nodes().find(node => node.props['aria-label'] === 'OCR 待接收候选'), 'candidate review stays outside settings');
  assertOutsideDetails(page, page.nodes().find(node => node.props['aria-label'] === 'OCR 已接收历史'), 'received history stays outside settings');
  assert.match(page.content(), /Are you joining us later\?/); assert.match(page.content(), /Received text/);
  await page.click('ocr-start');
  assert.equal(page.field('vrc-ocr-options').props.open, false);
  assert.match(page.text(page.nodes().find(node => node.props['aria-label'] === 'OCR 可选接收区').props.children[0]), /识别中/);
  await page.click('ocr-pause'); assert.equal(backend.snapshot.state, 'paused');
  await page.click('ocr-stop'); assert.equal(backend.snapshot.state, 'idle');
  assert.equal(backend.modelCalls, 0);
});

for (const configured of [false, true]) test(`toggling ${configured ? 'saved' : 'first-use'} receive settings is local and preserves draft, preview, lease and heartbeat`, async t => {
  const backend = mockOcr({ config: configured ? readyOcrConfig : {}, candidates: [ocrCandidate()] });
  const page = await mount(t, { rpcReply: withOcr(backend) });
  page.change('vrc-text', '折叠前保留原文'); await page.click('translate');
  const preview = page.preview(); assert.ok(preview);
  await page.click('ocr-toggle');
  assert.equal(page.field('vrc-ocr-options').props.open, !configured);
  const calls = page.calls.slice(), timers = page.timerIds(), lease = backend.snapshot.leaseId;
  const draft = page.field('vrc-text').props.value;
  const history = clone(page.state.sessions[0].messages), savedConfig = clone(backend.config);
  for (const open of [true, false, true, false]) {
    toggleOcrOptions(page, open); await page.settle();
    assert.equal(page.field('vrc-ocr-options').props.open, open);
    assert.deepEqual(page.calls, calls, 'disclosure changes cannot issue any RPC');
    assert.deepEqual(page.timerIds(), timers, 'the same heartbeat timer remains scheduled');
    assert.equal(page.field('vrc-text').props.value, draft); assert.equal(page.preview(), preview);
    assert.equal(page.has('send'), true); assert.equal(backend.snapshot.leaseId, lease);
    assert.deepEqual(page.state.sessions[0].messages, history); assert.deepEqual(backend.config, savedConfig);
  }
  await page.pollOnce();
  assert.equal(page.field('vrc-ocr-options').props.open, false, 'a routine state poll respects manual collapse even without an environment');
  assert.equal(page.calls.length, calls.length + 1); assert.equal(page.calls.at(-1).endpoint, 'ocr-state');
  assert.equal(page.timerCount(), 1); assert.equal(page.preview(), preview); assert.equal(backend.modelCalls, 0);
  assert.equal(page.calls.some(call => ['ocr-initialize', 'ocr-start', 'ocr-receive', 'send'].includes(call.endpoint)), false);
  page.change('vrc-text', '折叠时继续保留的非空草稿'); await page.settle();
  const draftCalls = page.calls.slice(), draftTimers = page.timerIds();
  assert.equal(page.preview(), '', 'editing the outgoing draft retains the existing preview-clear behavior');
  toggleOcrOptions(page, true); toggleOcrOptions(page, false); await page.settle();
  assert.equal(page.field('vrc-text').props.value, '折叠时继续保留的非空草稿'); assert.equal(page.preview(), '');
  assert.deepEqual(page.calls, draftCalls); assert.deepEqual(page.timerIds(), draftTimers);
});

test('dirty receive settings retain edits and an unsaved summary when collapsed, then a successful explicit save collapses them', async t => {
  const backend = mockOcr({ config: readyOcrConfig }), page = await mount(t, { rpcReply: withOcr(backend) });
  await page.click('ocr-toggle'); toggleOcrOptions(page, true);
  page.change('vrc-ocr-language', 'ja'); page.change('vrc-ocr-python', 'D:\\manual-python.exe'); page.check('vrc-ocr-input-guard', true);
  toggleOcrOptions(page, false);
  assert.match(page.text(detailsSummary(page.field('vrc-ocr-options'))), /未保存/);
  const calls = page.calls.slice(), timers = page.timerIds();
  toggleOcrOptions(page, true); toggleOcrOptions(page, false); await page.settle();
  assert.deepEqual(page.calls, calls); assert.deepEqual(page.timerIds(), timers);
  await page.pollOnce();
  assert.equal(page.field('vrc-ocr-options').props.open, false);
  assert.equal(page.field('vrc-ocr-python').props.value, 'D:\\manual-python.exe');
  assert.equal(page.field('vrc-ocr-input-guard').props.checked, true);
  assert.match(page.text(detailsSummary(page.field('vrc-ocr-options'))), /未保存/);
  assert.equal(page.button('ocr-start').props.disabled, true);
  toggleOcrOptions(page, true); await page.click('ocr-save-options');
  assert.equal(page.field('vrc-ocr-options').props.open, false);
  assert.doesNotMatch(page.text(detailsSummary(page.field('vrc-ocr-options'))), /未保存/);
  assert.equal(backend.config.readingLanguage, 'ja'); assert.equal(backend.config.pythonPath, 'D:\\manual-python.exe'); assert.equal(backend.config.inputGuard, true);
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-config-save').length, 1);
  assert.equal(page.calls.some(call => ['ocr-initialize', 'ocr-start'].includes(call.endpoint)), false);
  toggleOcrOptions(page, true); await page.pollOnce();
  assert.equal(page.field('vrc-ocr-options').props.open, true, 'clean polls do not repeatedly fold settings reopened by the user');
});

test('first-use manual save folds receive settings only after successful persistence', async t => {
  let rejectSave = true;
  const backend = mockOcr(), page = await mount(t, { rpcReply: withOcr(backend, call => call.endpoint === 'ocr-config-save' && rejectSave ? fail('手动配置保存失败') : undefined) });
  await page.click('ocr-toggle'); page.change('vrc-ocr-python', 'D:\\manual-python.exe');
  await page.click('ocr-save-config');
  assert.equal(page.field('vrc-ocr-options').props.open, true);
  assert.match(page.text(detailsSummary(page.field('vrc-ocr-options'))), /未保存/);
  const alert = page.nodes().find(node => node.props.role === 'alert' && /手动配置保存失败/.test(page.text(node)));
  assertOutsideDetails(page, alert, 'save failures cannot be hidden in settings');
  rejectSave = false; await page.click('ocr-save-config');
  assert.equal(page.field('vrc-ocr-options').props.open, false);
  assert.doesNotMatch(page.text(detailsSummary(page.field('vrc-ocr-options'))), /未保存/);
  assert.equal(backend.config.pythonPath, 'D:\\manual-python.exe');
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-config-save').length, 2);
});

test('OCR takes its own side column on wide panels and keeps one scroll owner', async t => {
  const page = await mount(t), css = page.styles[0].textContent;
  const receiverRules = [...css.matchAll(/\.vrc-ocr\s*\{([^}]*)\}/g)].map(match => match[1]).join(';');
  const maximum = receiverRules.match(/max-height\s*:[^;{}]*?([\d.]+)%/);
  assert.ok(maximum, 'the in-flow fallback still caps the OCR share of panel height');
  assert.ok(Number(maximum[1]) > 0 && Number(maximum[1]) < 48, 'OCR leaves more space for conversation than before');
  const side = css.match(/\.vrc-main\.vrc-with-side>\.vrc-ocr\{([^}]*)\}/);
  assert.ok(side, 'wide panels move OCR out of the conversation column');
  assert.match(side[1], /position:absolute/);
  assert.match(side[1], /max-height:none/);
  assert.match(side[1], /overflow:auto/, 'the side column owns scrolling for everything it shows');
  assert.match(css, /\.vrc-main\.vrc-with-side>\*:not\(\.vrc-ocr\)\{margin-right:360px\}/, 'the conversation column reserves the side width');
  assert.ok(!/\.vrc-ocr-options-body\{[^}]*(?:max-height|overflow)/.test(css), 'receive settings no longer scroll inside the column');
  assert.ok(!/\.vrc-ocr-setup-status\{[^}]*max-height/.test(css), 'setup status no longer scrolls inside the column');
  assert.match(css, /@media\(max-width:980px\)/, 'narrow panels fall back to the bounded in-flow layout');
});

test('one-click initialization sends only explicit preferences once and does not touch outgoing draft or preview', async t => {
  const backend = mockOcr(), page = await mount(t, { rpcReply: withOcr(backend) });
  page.change('vrc-text', '我的原文'); await page.click('translate'); const preview = page.preview();
  await page.click('ocr-toggle');
  page.change('vrc-ocr-language', 'ja');
  const callback = page.button('ocr-initialize').props.onClick;
  const first = callback(); callback(); await first; await page.settle();
  const requests = page.calls.filter(call => call.endpoint === 'ocr-initialize');
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].payload, { sessionId: 'translation-a', leaseId: 'owner-1', readingLanguage: 'ja', inputGuard: false, drawBorder: false });
  assert.equal(page.preview(), preview); assert.equal(backend.modelCalls, 0);
  assert.equal(page.calls.some(call => ['ocr-windows', 'ocr-start'].includes(call.endpoint)), false);
  assert.equal(page.calls.filter(call => call.endpoint === 'translate').length, 1);
  assert.equal(backend.config.pythonPath, '');
  assert.equal(page.timerCount(), 1);
  assert.match(page.content(), /正在初始化/);
  page.change('vrc-text', '初始化时继续写的草稿');
  await page.pollOnce(); assert.equal(page.field('vrc-text').props.value, '初始化时继续写的草稿');
});

test('initialization progress keeps polling but locks environment/window controls even while capture state is idle', async t => {
  const backend = mockOcr(), page = await mount(t, { rpcReply: withOcr(backend) });
  await page.click('ocr-toggle'); await page.click('ocr-initialize'); toggleOcrOptions(page, false);
  backend.snapshot.setup = { ...backend.snapshot.setup, stage: 'download-dependencies', message: '正在下载本地依赖。', progress: .25 };
  await page.pollOnce();
  assert.match(page.content(), /download-dependencies/); assert.match(page.content(), /25%/);
  assert.equal(page.field('vrc-ocr-python').props.disabled, true);
  assert.equal(page.field('vrc-ocr-runtime').props.disabled, true);
  assert.equal(page.field('vrc-ocr-language').props.disabled, true);
  assert.equal(page.field('vrc-ocr-input-guard').props.disabled, true);
  for (const name of ['ocr-initialize', 'ocr-save-config', 'ocr-windows', 'ocr-start', 'ocr-stop']) assert.equal(page.button(name).props.disabled, true, name);
  assert.equal(page.button('ocr-cancel-initialize').props.disabled, false);
  const progress = page.nodes().find(node => node.type === 'progress');
  assert.equal(progress.props.max, 1); assert.equal(progress.props.value, .25);
  assert.equal(page.field('vrc-ocr-options').props.open, false);
  const status = page.nodes().find(node => node.props['aria-label'] === 'OCR 初始化状态');
  assertOutsideDetails(page, status, 'initialization progress remains visible with all receive settings collapsed');
  assertOutsideDetails(page, progress, 'the progress meter is not nested in any details');
  assertOutsideDetails(page, page.button('ocr-cancel-initialize'), 'cancel remains reachable outside settings');
  assert.match(page.text(status), /正在下载本地依赖/);
  const oldConfig = clone(backend.config);
  page.change('vrc-ocr-python', 'D:\\should-not-change.exe');
  await page.click('ocr-windows'); await page.click('ocr-save-config');
  assert.equal(page.calls.some(call => ['ocr-windows', 'ocr-config-save'].includes(call.endpoint)), false);
  assert.equal(page.field('vrc-ocr-python').props.value, oldConfig.pythonPath);
  assert.ok(page.calls.some(call => call.endpoint === 'ocr-state')); assert.equal(page.timerCount(), 1);
});

test('ready automatically adopts the one-click config without a separate save or automatic capture', async t => {
  const backend = mockOcr(), page = await mount(t, { rpcReply: withOcr(backend) });
  await page.click('ocr-toggle'); await page.click('ocr-initialize');
  assert.equal(page.field('vrc-ocr-options').props.open, true);
  backend.completeSetup(); await page.pollOnce();
  assert.equal(page.field('vrc-ocr-options').props.open, false, 'successful clean initialization folds receive settings');
  assert.doesNotMatch(page.text(detailsSummary(page.field('vrc-ocr-options'))), /未保存/);
  assertOutsideDetails(page, page.nodes().find(node => node.props['aria-label'] === 'OCR 初始化状态'), 'ready status remains visible after automatic folding');
  assert.match(page.content(), /环境已就绪/);
  assert.equal(page.field('vrc-ocr-python').props.value, 'C:\\PrivateOCR\\python.exe');
  assert.equal(page.field('vrc-ocr-runtime').props.value, 'C:\\PrivateOCR\\runtime');
  assert.equal(page.field('vrc-ocr-input-guard').props.checked, false);
  assert.equal(page.button('ocr-windows').props.disabled, false);
  assert.equal(page.calls.some(call => ['ocr-config-save', 'ocr-start'].includes(call.endpoint)), false);
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-windows').length, 1);
  assert.equal(page.field('vrc-ocr-window').props.value, '100:200');
  assert.equal(page.button('ocr-start').props.disabled, false);
  await page.click('ocr-start'); assert.equal(backend.snapshot.state, 'running');
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-initialize').length, 1);
});

test('initializer respects this activation keyboard choice and ready polls do not repeatedly overwrite advanced edits', async t => {
  const backend = mockOcr({ config: { inputGuard: true } }), page = await mount(t, { rpcReply: withOcr(backend) });
  await page.click('ocr-toggle'); assert.equal(page.field('vrc-ocr-input-guard').props.checked, false);
  page.change('vrc-ocr-language', 'ja'); page.check('vrc-ocr-input-guard', true);
  await page.click('ocr-initialize'); backend.completeSetup(); await page.pollOnce();
  const init = page.calls.find(call => call.endpoint === 'ocr-initialize');
  assert.equal(init.payload.inputGuard, true); assert.equal(init.payload.readingLanguage, 'ja');
  assert.equal(page.field('vrc-ocr-input-guard').props.checked, true);
  page.change('vrc-ocr-python', 'D:\\manual-python.exe'); page.change('vrc-ocr-language', 'en');
  await page.pollOnce(); await page.pollOnce();
  assert.equal(page.field('vrc-ocr-python').props.value, 'D:\\manual-python.exe');
  assert.match(page.content(), /英语/); assert.equal(page.button('ocr-windows').props.disabled, true);
  await page.click('ocr-save-config'); await page.pollOnce();
  assert.equal(backend.config.pythonPath, 'D:\\manual-python.exe'); assert.equal(backend.config.readingLanguage, 'en');
  assert.equal(page.field('vrc-ocr-python').props.value, 'D:\\manual-python.exe');
});

test('an initializer cannot silently enable input protection contrary to the explicit button preferences', async t => {
  const backend = mockOcr(), page = await mount(t, { rpcReply: withOcr(backend) });
  await page.click('ocr-toggle'); await page.click('ocr-initialize');
  backend.completeSetup({ inputGuard: true }); await page.pollOnce();
  assert.equal(page.field('vrc-ocr-input-guard').props.checked, false);
  assert.equal(page.button('ocr-windows').props.disabled, true, 'mismatched backend config remains dirty until explicitly corrected');
  assert.equal(page.field('vrc-ocr-options').props.open, true, 'a ready result cannot hide unsaved safety preferences');
  assert.match(page.text(detailsSummary(page.field('vrc-ocr-options'))), /未保存/);
  assert.equal(page.calls.some(call => call.endpoint === 'ocr-start'), false);
});

test('setup failure preserves the old config and exposes explicit retry/manual configuration, never automatic retry', async t => {
  const backend = mockOcr({ config: { pythonPath: 'D:\\old-python.exe', runtimeRoot: 'D:\\old-runtime' } });
  const page = await mount(t, { rpcReply: withOcr(backend) });
  await page.click('ocr-toggle'); await page.click('ocr-initialize');
  backend.snapshot.state = 'error'; backend.snapshot.setup = { ...backend.snapshot.setup, state: 'error', stage: 'download', message: '下载失败，请检查网络。', progress: null };
  await page.pollOnce(); await page.pollOnce();
  assert.match(page.content(), /初始化失败/); assert.match(page.content(), /下载失败/);
  assert.equal(page.field('vrc-ocr-options').props.open, false);
  const status = page.nodes().find(node => node.props['aria-label'] === 'OCR 初始化状态');
  assertOutsideDetails(page, status, 'initialization errors stay visible outside collapsed settings');
  assert.match(page.text(status), /初始化失败/); assert.match(page.text(status), /下载失败/);
  assert.equal(page.field('vrc-ocr-python').props.value, 'D:\\old-python.exe');
  assert.equal(page.field('vrc-ocr-runtime').props.value, 'D:\\old-runtime');
  assert.equal(page.field('vrc-ocr-python').props.disabled, false);
  assert.equal(page.button('ocr-initialize').props.disabled, false);
  assert.equal(page.button('ocr-stop').props.disabled, false, 'an error may still own a capture run, so explicit stop remains reachable');
  await page.click('ocr-stop'); assert.equal(backend.snapshot.state, 'idle');
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-initialize').length, 1);
  await page.click('ocr-initialize'); assert.equal(page.calls.filter(call => call.endpoint === 'ocr-initialize').length, 2);
});

test('cancel invalidates old ready polls and ignores the same job even when a fresh poll repeats its late ready result', async t => {
  const gate = deferred(); let intercept = true, lateReady;
  const backend = mockOcr();
  const page = await mount(t, { rpcReply: withOcr(backend, call => {
    if (call.endpoint === 'ocr-state' && intercept) {
      intercept = false;
      lateReady = clone(backend.snapshot); lateReady.setup = { ...lateReady.setup, state: 'ready', stage: 'complete', progress: 1 };
      lateReady.config = { ...lateReady.config, pythonPath: 'D:\\late.exe', runtimeRoot: 'D:\\late-runtime', inputGuard: true };
      return gate.promise.then(() => ok(lateReady));
    }
  }) });
  t.after(() => gate.resolve());
  await page.click('ocr-toggle'); await page.click('ocr-initialize'); await page.pollOnce();
  await page.click('ocr-cancel-initialize'); gate.resolve(); await page.settle();
  assert.match(page.content(), /初始化已取消/);
  assert.equal(page.field('vrc-ocr-python').props.value, ''); assert.equal(page.field('vrc-ocr-input-guard').props.checked, false);
  backend.snapshot = clone(lateReady); await page.pollOnce();
  assert.doesNotMatch(page.content(), /环境已就绪/);
  assert.equal(page.field('vrc-ocr-python').props.value, '');
  assert.equal(page.button('ocr-windows').props.disabled, true);
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-cancel-initialize').length, 1);
});

test('a superseded ready job cannot unlock controls or overwrite the newer initialization epoch', async t => {
  const backend = mockOcr(), page = await mount(t, { rpcReply: withOcr(backend) });
  await page.click('ocr-toggle'); await page.click('ocr-initialize');
  const oldJob = backend.snapshot.setup.jobId;
  backend.completeSetup(); await page.pollOnce();
  page.change('vrc-ocr-language', 'ja'); await page.click('ocr-initialize');
  const newer = clone(backend.snapshot); assert.notEqual(newer.setup.jobId, oldJob);
  backend.snapshot.setup = { state: 'ready', stage: 'old', message: '旧任务', progress: 1, jobId: oldJob };
  backend.snapshot.config = { ...backend.snapshot.config, pythonPath: 'D:\\old-ready.exe' };
  await page.pollOnce();
  assert.match(page.content(), /正在初始化/); assert.equal(page.button('ocr-windows').props.disabled, true);
  assert.equal(page.field('vrc-ocr-python').props.value, 'C:\\PrivateOCR\\python.exe');
  backend.snapshot = newer; backend.completeSetup({ pythonPath: 'D:\\new-ready.exe' }); await page.pollOnce();
  assert.equal(page.field('vrc-ocr-python').props.value, 'D:\\new-ready.exe');
  assert.equal(page.button('ocr-windows').props.disabled, false);
});

test('ready configuration can arrive in the immediate initialize reply when the environment is reused', async t => {
  const backend = mockOcr();
  const page = await mount(t, { rpcReply: withOcr(backend, call => {
    if (call.endpoint === 'ocr-initialize') return backend.reply(call).then(() => {
      backend.completeSetup(); backend.snapshot.setup.reused = true; backend.snapshot.setup.message = '已复用本地环境。';
      return ok(clone(backend.snapshot));
    });
  }) });
  await page.click('ocr-toggle'); await page.click('ocr-initialize');
  assert.match(page.content(), /环境已就绪/);
  assert.equal(page.field('vrc-ocr-options').props.open, false, 'an immediate ready reply also folds clean receive settings');
  assert.equal(page.field('vrc-ocr-python').props.value, 'C:\\PrivateOCR\\python.exe');
  assert.equal(page.button('ocr-windows').props.disabled, false);
  assert.equal(page.calls.some(call => call.endpoint === 'ocr-config-save'), false);
});

test('initialization ready from an old lease cannot overwrite the next activation or trigger discovery', async t => {
  const gate = deferred(); let once = true;
  const backend = mockOcr();
  const page = await mount(t, { rpcReply: withOcr(backend, call => {
    if (call.endpoint === 'ocr-state' && once) {
      once = false; const stale = clone(backend.snapshot);
      stale.setup = { ...stale.setup, state: 'ready', stage: 'complete', progress: 1 };
      stale.config = { ...stale.config, pythonPath: 'D:\\old-owner.exe', inputGuard: true };
      return gate.promise.then(() => ok(stale));
    }
  }) });
  t.after(() => gate.resolve());
  await page.click('ocr-toggle'); await page.click('ocr-initialize'); await page.pollOnce();
  await page.click('ocr-toggle'); await page.click('ocr-toggle'); gate.resolve(); await page.settle();
  assert.equal(page.field('vrc-ocr-python').props.value, ''); assert.equal(page.field('vrc-ocr-input-guard').props.checked, false);
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-enable').length, 2);
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-initialize').length, 1);
  assert.equal(page.calls.some(call => ['ocr-windows', 'ocr-start'].includes(call.endpoint)), false);
});

test('ordinary receive preferences remain editable after ready without reopening advanced environment settings', async t => {
  const backend = mockOcr(), page = await mount(t, { rpcReply: withOcr(backend) });
  await page.click('ocr-toggle'); await page.click('ocr-initialize'); backend.completeSetup(); await page.pollOnce();
  page.change('vrc-ocr-language', 'en'); page.check('vrc-ocr-input-guard', true);
  assert.equal(page.has('ocr-save-options'), true);
  await page.click('ocr-save-options');
  assert.equal(backend.config.readingLanguage, 'en'); assert.equal(backend.config.inputGuard, true);
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-initialize').length, 1);
  assert.equal(page.button('ocr-windows').props.disabled, false);
});

test('heartbeat continues during the initial short initialize RPC and its in-flight poll cannot overwrite the reply', async t => {
  const initGate = deferred(), pollGate = deferred(); let holdPoll = true;
  const backend = mockOcr();
  const page = await mount(t, { rpcReply: withOcr(backend, call => {
    if (call.endpoint === 'ocr-initialize') return backend.reply(call).then(() => initGate.promise.then(() => {
      backend.completeSetup(); return ok(clone(backend.snapshot));
    }));
    if (call.endpoint === 'ocr-state' && holdPoll) {
      holdPoll = false; const old = clone(backend.snapshot); return pollGate.promise.then(() => ok(old));
    }
  }) });
  t.after(() => { initGate.resolve(); pollGate.resolve(); });
  await page.click('ocr-toggle'); const finishInit = page.start('ocr-initialize'); await page.settle();
  assert.match(page.content(), /初始化中/);
  await page.pollOnce(); assert.equal(page.calls.filter(call => call.endpoint === 'ocr-state').length, 1);
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-initialize').length, 1);
  initGate.resolve(); await finishInit();
  assert.equal(page.field('vrc-ocr-python').props.value, 'C:\\PrivateOCR\\python.exe');
  pollGate.resolve(); await page.settle();
  assert.match(page.content(), /环境已就绪/); assert.equal(page.button('ocr-windows').props.disabled, false);
  assert.equal(page.timerCount(), 1);
});

test('closing the optional area cancels initialization through disable and ignores a late ready RPC', async t => {
  const gate = deferred(), backend = mockOcr();
  const page = await mount(t, { rpcReply: withOcr(backend, call => {
    if (call.endpoint === 'ocr-initialize') return backend.reply(call).then(() => {
      const late = clone(backend.snapshot);
      late.setup = { ...late.setup, state: 'ready', stage: 'complete', progress: 1 };
      late.config = { ...late.config, pythonPath: 'D:\\late-task.exe', inputGuard: true };
      return gate.promise.then(() => ok(late));
    });
  }) });
  t.after(() => gate.resolve());
  page.change('vrc-text', '保留这份草稿'); await page.click('ocr-toggle');
  const finishInit = page.start('ocr-initialize'); await page.settle();
  await page.click('ocr-toggle');
  assert.equal(backend.snapshot.setup.state, 'cancelled');
  assert.equal(page.has('ocr-initialize'), false); assert.equal(page.timerCount(), 0);
  gate.resolve(); await finishInit();
  assert.equal(page.has('ocr-initialize'), false); assert.equal(page.field('vrc-text').props.value, '保留这份草稿');
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-disable').length, 1);
  assert.equal(page.calls.some(call => ['ocr-windows', 'ocr-start'].includes(call.endpoint)), false);
});

test('failed initialize request is visible and explicitly retryable without changing or automatically saving config', async t => {
  let first = true;
  const backend = mockOcr({ config: { pythonPath: 'D:\\existing.exe', runtimeRoot: 'D:\\existing-runtime' } });
  const page = await mount(t, { rpcReply: withOcr(backend, call => {
    if (call.endpoint === 'ocr-initialize' && first) { first = false; return Promise.resolve(fail('初始化任务未能启动。')); }
  }) });
  await page.click('ocr-toggle'); await page.click('ocr-initialize'); await page.pollOnce();
  assert.match(page.content(), /初始化任务未能启动/);
  assert.equal(page.field('vrc-ocr-options').props.open, false);
  assertOutsideDetails(page, page.nodes().find(node => node.props.role === 'alert' && /初始化任务未能启动/.test(page.text(node))), 'initialize RPC failures remain visible without opening settings');
  assert.equal(page.field('vrc-ocr-python').props.value, 'D:\\existing.exe');
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-initialize').length, 1);
  assert.equal(page.calls.some(call => call.endpoint === 'ocr-config-save'), false);
  await page.click('ocr-initialize'); backend.completeSetup(); await page.pollOnce();
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-initialize').length, 2);
  assert.equal(page.field('vrc-ocr-python').props.value, 'C:\\PrivateOCR\\python.exe');
});

test('malformed setup progress cannot unlock capture or trigger an environment action', async t => {
  const backend = mockOcr(), page = await mount(t, { rpcReply: withOcr(backend) });
  await page.click('ocr-toggle'); await page.click('ocr-initialize');
  backend.snapshot.setup.progress = 1.5; await page.pollOnce();
  assert.match(page.content(), /初始化状态响应无效/);
  assert.equal(page.button('ocr-windows').props.disabled, true);
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-initialize').length, 1);
  assert.equal(page.calls.some(call => ['ocr-windows', 'ocr-start', 'ocr-config-save'].includes(call.endpoint)), false);
});

test('saved OCR environment discovers once on activation and stop never auto-starts or redetects', async t => {
  const backend = mockOcr({ config: readyOcrConfig }), page = await mount(t, { rpcReply: withOcr(backend) });
  await page.click('ocr-toggle');
  assert.equal(page.field('vrc-ocr-window').props.value, '100:200');
  assert.equal(page.button('ocr-start').props.disabled, false);
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-windows').length, 1);
  assert.equal(page.calls.some(call => ['ocr-initialize', 'ocr-start'].includes(call.endpoint)), false);
  await page.pollOnce(); await page.pollOnce();
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-windows').length, 1);
  await page.click('ocr-start'); await page.click('ocr-stop'); await page.pollOnce();
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-start').length, 1);
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-windows').length, 1);
});

test('multiple usable windows require a choice, while minimized and empty windows cannot be chosen', async t => {
  const backend = mockOcr({ config: readyOcrConfig });
  const page = await mount(t, { rpcReply: withOcr(backend, call => call.endpoint === 'ocr-windows' ? ok({ windows: [ocrWindow(), ocrWindow({ hwnd: 101, pid: 201 }), ocrWindow({ hwnd: 102, minimized: true }), ocrWindow({ hwnd: 103, width: 0 })] }) : undefined) });
  await page.click('ocr-toggle');
  assert.equal(page.field('vrc-ocr-window').props.value, ''); assert.equal(page.button('ocr-start').props.disabled, true);
  const options = page.field('vrc-ocr-window').props.children;
  assert.equal(options.find(node => node.props.value === '102:200').props.disabled, true);
  assert.equal(options.find(node => node.props.value === '103:200').props.disabled, true);
  page.change('vrc-ocr-window', '103:200'); await page.click('ocr-start');
  assert.equal(page.calls.some(call => call.endpoint === 'ocr-start'), false);
  page.change('vrc-ocr-window', '100:200'); await page.click('ocr-start');
  assert.equal(backend.snapshot.state, 'running');
});

test('one usable window is selected even alongside minimized or zero-sized windows', async t => {
  const backend = mockOcr({ config: readyOcrConfig });
  const page = await mount(t, { rpcReply: withOcr(backend, call => call.endpoint === 'ocr-windows' ? ok({ windows: [ocrWindow({ hwnd: 101, minimized: true }), ocrWindow(), ocrWindow({ hwnd: 102, height: 0 })] }) : undefined) });
  await page.click('ocr-toggle');
  assert.equal(page.field('vrc-ocr-window').props.value, '100:200'); assert.equal(page.button('ocr-start').props.disabled, false);
  assert.equal(page.calls.some(call => call.endpoint === 'ocr-start'), false);
});

for (const [name, response, message] of [
  ['no window', ok({ windows: [] }), /未找到 VRChat 窗口/],
  ['minimized', ok({ windows: [ocrWindow({ minimized: true })] }), /最小化/],
  ['discovery error', fail('列窗失败'), /列窗失败/],
]) test(`automatic discovery handles ${name} once and only explicit refresh retries`, async t => {
  const backend = mockOcr({ config: readyOcrConfig }); let missing = true;
  const page = await mount(t, { rpcReply: withOcr(backend, call => call.endpoint === 'ocr-windows' && missing ? response : undefined) });
  await page.click('ocr-toggle'); await page.pollOnce(); await page.pollOnce();
  assert.match(page.content(), message); assert.equal(page.field('vrc-ocr-window').props.value, '');
  assert.equal(page.button('ocr-start').props.disabled, true);
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-windows').length, 1);
  missing = false; await page.click('ocr-windows');
  assert.equal(page.field('vrc-ocr-window').props.value, '100:200'); assert.equal(page.button('ocr-start').props.disabled, false);
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-windows').length, 2);
  assert.equal(page.calls.some(call => call.endpoint === 'ocr-start'), false);
});

test('closing during automatic discovery ignores its late result and releases only the owned lease', async t => {
  const gate = deferred(), backend = mockOcr({ config: readyOcrConfig });
  const page = await mount(t, { rpcReply: withOcr(backend, call => call.endpoint === 'ocr-windows' ? gate.promise.then(() => ok({ windows: [ocrWindow()] })) : undefined) });
  t.after(() => gate.resolve());
  await page.click('ocr-toggle'); assert.equal(page.button('ocr-start').props.disabled, true);
  await page.click('ocr-toggle'); gate.resolve(); await page.settle();
  assert.equal(page.has('ocr-start'), false); assert.equal(page.timerCount(), 0);
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-disable').length, 1);
  assert.equal(page.calls.some(call => call.endpoint === 'ocr-start'), false);
});

test('capture border defaults off and explicit choice is saved, initialized and restored without starting capture', async t => {
  const backend = mockOcr(), page = await mount(t, { rpcReply: withOcr(backend) });
  await page.click('ocr-toggle'); assert.equal(page.field('vrc-ocr-draw-border').props.checked, false);
  page.check('vrc-ocr-draw-border', true); await page.click('ocr-initialize');
  assert.equal(page.calls.find(call => call.endpoint === 'ocr-initialize').payload.drawBorder, true);
  backend.completeSetup(); await page.pollOnce();
  assert.equal(page.field('vrc-ocr-draw-border').props.checked, true); assert.equal(backend.config.drawBorder, true);
  await page.click('ocr-toggle'); await page.click('ocr-toggle');
  assert.equal(page.field('vrc-ocr-draw-border').props.checked, true);
  page.check('vrc-ocr-draw-border', false); assert.equal(page.button('ocr-start').props.disabled, true);
  await page.click('ocr-save-config');
  assert.equal(backend.config.drawBorder, false); assert.equal(page.field('vrc-ocr-window').props.value, '100:200');
  assert.equal(page.calls.some(call => call.endpoint === 'ocr-start'), false);
});

for (const legacyCatalog of [false, true]) {
  test(`load model catalog via ${legacyCatalog ? 'session.modelCatalog' : 'models.catalog'}`, async t => {
    const page = await mount(t, { legacyCatalog });
    assert.equal(page.calls.filter(call => call.endpoint === 'catalog').length, 1);
    assert.deepEqual(page.nativeCalls, []);
  });
}

test('only plugin panel/sidebar register; native New Session and command history are structurally untouched', async t => {
  const page = await mount(t);
  assert.deepEqual(Array.from(page.plugin.inject), ['slots', 'connection', 'remote', 'remote.session', 'layout']);
  assert.equal(page.registrations.some(item => item.options.name === 'conversation.composer'), false);
  assert.equal(page.injectedSlots.includes('conversation.composer'), false);
  assert.equal(page.registrations.find(item => item.options.name === 'main').options.key, 'vrc-translator');
  assert.equal(page.registrations.find(item => item.options.name === 'sidebar.panellist').options.id, 'vrc-translator');
  await page.click('new-session'); await page.click('close');
  assert.deepEqual(page.selectedPanels, [null]); assert.deepEqual(page.nativeCalls, []);
  assert.deepEqual(page.nativeSelection, { sessionId: 'native-a', model: { provider: 'native', model: 'untouched' } });
  assert.doesNotMatch(source, /uiWorkspace|modelDirectories|commands\.execute|modes-get|conversation\.composer|conversation\.chat\.commandview|uiConversation|VRC_TRANSLATION_V1|TextShimmer|:has\(/);
  assert.match(page.styles[0].textContent, /@media\(max-width:600px\)/);
});

test('empty first open never creates a native or plugin session until explicit create', async t => {
  const page = await mount(t, { state: host([]) });
  assert.match(page.content(), /尚无翻译会话/); assert.equal(page.calls.some(call => call.endpoint === 'session-create'), false);
  const onClick = page.button('new-session').props.onClick; const first = onClick(); onClick(); await first; await page.settle();
  assert.equal(page.calls.filter(call => call.endpoint === 'session-create').length, 1);
  assert.equal(page.field('vrc-text').props.value, ''); assert.equal(page.state.activeSessionId, 'translation-new-1');
});

test('delete requires confirmation; cancel preserves history and draft, confirmed delete clears only selected session', async t => {
  const page = await mount(t, { state: host([session('translation-a'), session('translation-b')]) });
  page.change('vrc-text', '你好'); await page.click('translate'); page.change('vrc-text', '草稿');
  await page.requestDelete('translation-a');
  assert.match(page.content(), /无法撤销/);
  assert.equal(page.calls.some(call => call.endpoint === 'session-delete'), false);
  await page.click('cancel-delete-session');
  assert.equal(page.state.sessions[0].messages.length, 1);
  assert.equal(page.field('vrc-text').props.value, '草稿');
  await page.requestDelete('translation-a'); await page.click('confirm-delete-session');
  assert.equal(page.state.sessions.length, 1); assert.equal(page.state.sessions[0].id, 'translation-b');
  assert.equal(page.state.activeSessionId, null); assert.equal(page.has('delete-session'), true);
  assert.equal(page.nodes().some(node => node.props['data-delete-session-id'] === 'translation-a'), false);
  assert.equal(page.preview(), ''); assert.deepEqual(page.nativeCalls, []);
  await page.reopen(); assert.equal(page.has('delete-session'), true);
  await page.select('translation-b'); await page.click('delete-session'); await page.click('confirm-delete-session');
  assert.match(page.content(), /尚无翻译会话/);
  assert.equal(page.calls.filter(call => call.endpoint === 'session-create').length, 0);
});

test('tab deletion targets inactive sessions without selection and preserves the current draft and history', async t => {
  const page = await mount(t, { state: host([session('translation-a'), session('translation-b')]) });
  page.change('vrc-text', '当前历史'); await page.click('translate'); page.change('vrc-text', '当前草稿');
  await page.requestDelete('translation-b');
  assert.match(page.content(), /永久删除“translation-b”/);
  assert.equal(page.state.activeSessionId, 'translation-a');
  await page.click('confirm-delete-session');
  assert.equal(page.state.sessions.length, 1); assert.equal(page.state.sessions[0].id, 'translation-a');
  assert.equal(page.state.sessions[0].messages.length, 1);
  assert.equal(page.state.activeSessionId, 'translation-a');
  assert.equal(page.field('vrc-text').props.value, '当前草稿');
  assert.equal(page.calls.some(call => call.endpoint === 'session-select'), false);
  const tab = page.nodes().find(node => node.props.className === 'vrc-session-tab');
  assert.equal(tab.props.children.filter(child => child.type === 'button').length, 2, 'sibling buttons, no nested button or bubbling selection');
  assert.match(page.styles[0].textContent, /vrc-session-tab:hover \.vrc-session-delete/);
  assert.match(page.styles[0].textContent, /vrc-session-tab:focus-within/);
  assert.match(page.styles[0].textContent, /@media\(hover:none\),\(pointer:coarse\)/);
});

test('failed delete retains session history and draft and permits retry', async t => {
  let failDelete = true;
  const page = await mount(t, { rpcReply: (call) => call.endpoint === 'session-delete' && failDelete ? fail('无法保存翻译会话') : undefined });
  page.change('vrc-text', '你好'); await page.click('translate'); page.change('vrc-text', '保留草稿');
  await page.click('delete-session'); await page.click('confirm-delete-session');
  assert.match(page.content(), /无法保存翻译会话/);
  assert.equal(page.state.sessions[0].messages.length, 1); assert.equal(page.field('vrc-text').props.value, '保留草稿');
  failDelete = false; await page.click('delete-session'); await page.click('confirm-delete-session');
  assert.match(page.content(), /尚无翻译会话/);
});

test('pending deletion locks navigation, duplicate submissions and draft edits', async t => {
  const gate = deferred();
  const page = await mount(t, { rpcReply: async (call, handler) => {
    if (call.endpoint === 'session-delete') await gate.promise;
    return ok(await handler(call.endpoint, call.payload));
  } });
  page.change('vrc-text', '草稿'); await page.click('delete-session');
  const finish = page.start('confirm-delete-session'); await page.settle();
  assert.equal(page.button('new-session').props.disabled, true);
  assert.equal(page.field('vrc-text').props.disabled, true);
  await page.click('new-session'); page.change('vrc-text', '不能更改');
  assert.equal(page.field('vrc-text').props.value, '草稿');
  gate.resolve(); await finish();
  assert.match(page.content(), /尚无翻译会话/);
  assert.equal(page.calls.filter(call => call.endpoint === 'session-delete').length, 1);
});

test('unchanged textarea notifications cannot cancel a translation or its freshly created preview', async t => {
  const gate = deferred();
  const page = await mount(t, { rpcReply: async (call, handler) => {
    if (call.endpoint !== 'translate') return ok(await handler(call.endpoint, call.payload));
    await gate.promise; return ok(await handler(call.endpoint, call.payload));
  } });
  page.change('vrc-text', '你好');
  const finish = page.start('translate'); await page.settle();
  const clears = page.calls.filter(call => call.endpoint === 'preview-clear').length;
  page.change('vrc-text', '你好');
  assert.equal(page.calls.filter(call => call.endpoint === 'preview-clear').length, clears);
  gate.resolve(); await finish();
  assert.equal(page.preview(), '你好\nHello');
  page.change('vrc-text', '');
  assert.equal(page.preview(), '你好\nHello');
});

test('translate RPC persists Markdown history, clears draft, and only explicit one-shot preview-id send sends', async t => {
  const page = await mount(t); page.change('vrc-text', '  你好  '); await page.click('translate');
  assert.equal(page.preview(), '你好\nHello'); assert.equal(page.field('vrc-text').props.value, '');
  assert.equal(page.state.sessions[0].messages.length, 1); assert.equal(page.nodes().find(node => node.type === 'MarkdownText').props.text, '**Hello** <script>not executed</script>');
  assert.equal(page.nodes().some(node => node.type === 'script'), false);
  assert.equal(page.calls.some(call => call.endpoint === 'send'), false);
  const translate = page.calls.find(call => call.endpoint === 'translate'); assert.deepEqual(translate.payload, { text: '你好', sessionId: 'translation-a' });
  const callback = page.button('send').props.onClick; const first = callback(); callback(); await first; await page.settle();
  assert.equal(page.calls.filter(call => call.endpoint === 'send').length, 1);
  assert.deepEqual(Object.keys(page.calls.find(call => call.endpoint === 'send').payload).sort(), ['previewId', 'sessionId']);
  assert.equal(page.has('send'), false); assert.match(page.content(), /UDP/);
});

test('preview setting defaults on for legacy settings and persists explicit off/on choices across reload', async t => {
  const state = host(); delete state.settings.previewBeforeSend;
  const page = await mount(t, { state });
  assert.equal(page.text(page.button('translate')), '翻译并预览');
  await page.click('settings');
  assert.equal(page.field('vrc-preview-before-send').props.checked, true);
  assert.equal(page.button('save').props.disabled, true, 'missing legacy field does not create unsaved edits');
  page.check('vrc-preview-before-send', false);
  assert.equal(state.settings.previewBeforeSend, undefined, 'checkbox alone does not persist');
  await page.click('settings'); page.change('vrc-text', '保留草稿');
  assert.equal(page.button('translate').props.disabled, true);
  await page.click('translate'); assert.equal(page.calls.some(call => call.endpoint === 'translate'), false);
  await page.click('save-and-continue');
  assert.equal(state.settings.previewBeforeSend, false); assert.equal(page.field('vrc-text').props.value, '保留草稿');
  assert.equal(page.text(page.button('translate')), '翻译并发送'); assert.match(page.content(), /不预览，翻译后立即发送/);
  assert.equal(page.calls.some(call => call.endpoint === 'send'), false, 'saving off does not send an existing draft');
  await page.reopen(); await page.click('settings'); assert.equal(page.field('vrc-preview-before-send').props.checked, false);
  const reloaded = await mount(t, { state }); await reloaded.click('settings');
  assert.equal(reloaded.field('vrc-preview-before-send').props.checked, false);
  reloaded.check('vrc-preview-before-send', true); await reloaded.click('save'); await reloaded.click('settings');
  reloaded.change('vrc-text', '恢复预览'); await reloaded.click('translate');
  assert.equal(reloaded.has('send'), true); assert.equal(reloaded.calls.some(call => call.endpoint === 'send'), false);
});

for (const trigger of ['button', 'Enter']) test(`preview off ${trigger} translates and sends exactly once without confirmation UI`, async t => {
  const state = host(); state.settings.previewBeforeSend = false;
  const page = await mount(t, { state }); page.change('vrc-text', '  直接发送  ');
  if (trigger === 'button') {
    const callback = page.button('translate').props.onClick, first = callback(); callback(); await first; await page.settle();
  } else {
    for (const event of [{ isComposing: true }, { nativeEvent: { isComposing: true } }, { keyCode: 229 }, { shiftKey: true }]) page.key(event);
    assert.equal(page.calls.some(call => call.endpoint === 'translate'), false);
    page.key(); page.key(); await page.settle();
  }
  const translations = page.calls.filter(call => call.endpoint === 'translate'), sends = page.calls.filter(call => call.endpoint === 'send');
  assert.equal(translations.length, 1); assert.equal(sends.length, 1);
  assert.deepEqual(sends[0].payload, { sessionId: 'translation-a', previewId: 'preview-1' });
  assert.ok(page.calls.indexOf(sends[0]) > page.calls.indexOf(translations[0]));
  assert.equal(page.state.sessions[0].messages.length, 1); assert.equal(page.field('vrc-text').props.value, '');
  assert.equal(page.preview(), ''); assert.equal(page.has('send'), false); assert.equal(page.has('cancel-preview'), false);
  assert.equal(state.previews.size, 0); assert.match(page.content(), /已提交到本机 OSC/);
});

for (const variant of [{ valid: false, error: 'Too long' }, { expiresAt: 1 }, null]) test(`preview off rejects ${variant === null ? 'cancelled' : variant.valid === false ? 'invalid' : 'expired'} translation tickets`, async t => {
  const state = host(); state.settings.previewBeforeSend = false;
  const page = await mount(t, { state, rpcReply: (call, handler) => call.endpoint === 'translate'
    ? handler(call.endpoint, call.payload).then(value => ok({ ...value, preview: variant === null ? null : { ...value.preview, ...variant } })) : undefined });
  page.change('vrc-text', 'hi'); await page.click('translate');
  assert.equal(page.calls.some(call => call.endpoint === 'send'), false);
  assert.equal(state.sessions[0].messages.length, 1); assert.equal(state.previews.size, 0);
  assert.equal(page.has('send'), false); assert.equal(page.preview(), '');
  assert.match(page.content(), variant === null ? /发送已取消/ : variant.valid === false ? /Too long/ : /已过期/);
});

for (const error of ['model offline', 'history save failed']) test(`preview off ${error} preserves draft and never sends or retries`, async t => {
  const state = host(); state.settings.previewBeforeSend = false;
  const page = await mount(t, { state, rpcReply: call => call.endpoint === 'translate' ? fail(error) : undefined });
  page.change('vrc-text', 'keep'); await page.click('translate'); await page.settle();
  assert.equal(page.calls.filter(call => call.endpoint === 'translate').length, 1);
  assert.equal(page.calls.some(call => call.endpoint === 'send'), false);
  assert.equal(page.field('vrc-text').props.value, 'keep'); assert.match(page.content(), new RegExp(error));
});

test('preview off send uncertainty consumes the ticket with no retry and retains saved translation', async t => {
  const state = host(); state.settings.previewBeforeSend = false;
  const page = await mount(t, { state, rpcReply: call => call.endpoint === 'send' ? fail('send ambiguous') : undefined });
  page.change('vrc-text', 'hi'); await page.click('translate'); await page.settle();
  assert.equal(page.calls.filter(call => call.endpoint === 'send').length, 1);
  assert.equal(state.sessions[0].messages.length, 1); assert.equal(state.previews.size, 0);
  assert.equal(page.has('send'), false); assert.equal(page.preview(), ''); assert.match(page.content(), /send ambiguous/);
});

for (const action of ['edit', 'switch', 'settings', 'close', 'unmount']) test(`preview off ${action} during translation prevents a late send`, async t => {
  const gate = deferred(), state = host([session('translation-a'), session('translation-b')]); state.settings.previewBeforeSend = false;
  t.after(() => gate.resolve());
  const page = await mount(t, { state, rpcReply: (call, handler) => call.endpoint === 'translate' ? gate.promise.then(() => handler(call.endpoint, call.payload)).then(ok) : undefined });
  page.change('vrc-text', 'old'); const done = page.start('translate'); await page.settle();
  if (action === 'edit') page.change('vrc-text', 'new');
  else if (action === 'switch') await page.select('translation-b');
  else if (action === 'unmount') page.unmount();
  else await page.click(action);
  gate.resolve(); await done();
  assert.equal(page.calls.some(call => call.endpoint === 'send'), false); assert.equal(state.previews.size, 0);
  assert.equal(state.sessions.find(item => item.id === 'translation-a').messages.length, 1);
  if (action === 'edit') assert.equal(page.field('vrc-text').props.value, 'new');
});

test('direct transport keeps one operation, blocks navigation and duplicate submissions, and preserves a new draft', async t => {
  const gate = deferred(), state = host([session('translation-a'), session('translation-b')]); state.settings.previewBeforeSend = false;
  t.after(() => gate.resolve());
  const page = await mount(t, { state, rpcReply: (call, handler) => call.endpoint === 'send'
    ? handler(call.endpoint, call.payload).then(result => gate.promise.then(() => ok(result))) : undefined });
  page.change('vrc-text', 'first'); const done = page.start('translate'); await page.settle();
  assert.equal(page.text(page.button('translate')), '发送中…'); assert.equal(page.button('translate').props.disabled, true);
  assert.equal(page.button('settings').props.disabled, true); assert.equal(page.has('send'), false);
  await page.select('translation-b'); assert.equal(state.activeSessionId, 'translation-a');
  await page.click('translate'); page.key();
  page.change('vrc-text', 'next draft'); gate.resolve(); await done();
  assert.equal(page.calls.filter(call => call.endpoint === 'translate').length, 1);
  assert.equal(page.calls.filter(call => call.endpoint === 'send').length, 1);
  assert.equal(page.field('vrc-text').props.value, 'next draft'); assert.match(page.content(), /已提交/);
});

for (const failClose of [false, true]) test(`OCR ${failClose ? 'failed' : 'pending'} close cancels a direct send before translation resolves`, async t => {
  const translateGate = deferred(), closeGate = deferred(), backend = mockOcr(), state = host(); state.settings.previewBeforeSend = false;
  t.after(() => { translateGate.resolve(); closeGate.resolve(); });
  const page = await mount(t, { state, rpcReply: (call, handler) => {
    if (call.endpoint === 'translate') return translateGate.promise.then(() => handler(call.endpoint, call.payload)).then(ok);
    if (call.endpoint === 'ocr-disable') return closeGate.promise.then(() => failClose ? fail('cannot stop') : backend.reply(call));
    return withOcr(backend)(call, handler);
  } });
  await page.click('ocr-toggle'); page.change('vrc-text', 'old'); const translated = page.start('translate'); await page.settle();
  const closed = page.start('close'); await page.settle();
  if (failClose) { closeGate.resolve(); await closed(); }
  translateGate.resolve(); await translated();
  assert.equal(page.calls.some(call => call.endpoint === 'send'), false); assert.equal(state.previews.size, 0);
  if (!failClose) { closeGate.resolve(); await closed(); }
});

test('reopen and fresh plugin reload restore Host active session/history, never ephemeral previews or drafts on reload', async t => {
  const state = host([session('translation-a'), session('translation-b')]); const page = await mount(t, { state });
  await page.select('translation-b'); page.change('vrc-text', 'hi'); await page.click('translate'); page.change('vrc-text', 'memory-only');
  await page.click('close'); await page.reopen();
  assert.equal(page.field('vrc-text').props.value, 'memory-only'); assert.equal(page.has('send'), false);
  assert.equal(page.nodes().filter(node => node.props['data-message-id']).length, 1);
  const reloaded = await mount(t, { state }); assert.equal(reloaded.field('vrc-text').props.value, '');
  assert.equal(reloaded.nodes().filter(node => node.props['data-message-id']).length, 1); assert.equal(reloaded.has('send'), false);
  assert.equal(state.activeSessionId, 'translation-b'); assert.equal(reloaded.calls.some(call => call.endpoint === 'session-create'), false);
});

test('drafts are isolated per plugin session; editing and switching clear confirmation', async t => {
  const page = await mount(t, { state: host([session('translation-a'), session('translation-b')]) });
  page.change('vrc-text', 'draft-a'); await page.select('translation-b'); page.change('vrc-text', 'draft-b'); await page.select('translation-a');
  assert.equal(page.field('vrc-text').props.value, 'draft-a'); await page.click('translate');
  assert.equal(page.has('send'), true); page.change('vrc-text', 'edited'); await page.settle(); assert.equal(page.has('send'), false);
  assert.equal(page.state.previews.size, 0); await page.select('translation-b'); assert.equal(page.field('vrc-text').props.value, 'draft-b');
});

test('IME Enter, keyCode229 and Shift+Enter are safe; bare Enter translates only once before render', async t => {
  const page = await mount(t); page.change('vrc-text', '你好');
  for (const event of [{ isComposing: true }, { nativeEvent: { isComposing: true } }, { keyCode: 229 }, { shiftKey: true }]) assert.equal(page.key(event).prevented, undefined);
  assert.equal(page.calls.some(call => call.endpoint === 'translate'), false);
  const key = page.field('vrc-text').props.onKeyDown; const event = { key: 'Enter', preventDefault() {} }; key(event); key(event); await page.settle();
  assert.equal(page.calls.filter(call => call.endpoint === 'translate').length, 1); assert.equal(page.has('send'), true); assert.equal(page.calls.some(call => call.endpoint === 'send'), false);
});

test('settings are same-panel, dirty, explicit-save with validation, defaults and keyboard language controls', async t => {
  const state = host(); state.settings.prompt = ''; const page = await mount(t, { state });
  await page.click('settings'); assert.equal(page.field('vrc-prompt').props.value, defaultPrompt); assert.equal(page.button('save').props.disabled, true);
  page.languageKey('vrc-targetLanguage', 'ArrowDown'); page.languageKey('vrc-targetLanguage', 'ArrowDown'); page.languageKey('vrc-targetLanguage', 'Enter');
  assert.equal(page.field('vrc-targetLanguage').props['aria-expanded'], false);
  page.change('vrc-port', '0'); await page.click('save'); assert.match(page.content(), /1–65535/);
  page.change('vrc-port', '12345'); page.change('vrc-prompt', 'custom'); assert.equal(page.calls.some(call => call.endpoint === 'settings-save'), false);
  await page.click('settings'); page.change('vrc-text', 'blocked'); assert.equal(page.button('translate').props.disabled, true);
  await page.click('settings'); await page.click('save'); assert.equal(state.settings.port, 12345); assert.equal(state.settings.targetLanguage, 'ja'); assert.equal(state.settings.prompt, 'custom');
  await page.click('reset-prompt'); assert.equal(page.field('vrc-prompt').props.value, defaultPrompt); assert.equal(state.settings.prompt, 'custom');
  await page.reopen(); await page.click('settings'); assert.equal(page.field('vrc-prompt').props.value, defaultPrompt); assert.equal(page.button('save').props.disabled, false);
});

test('returning from edited Prompt shows a save action and saving restores translation without losing the draft', async t => {
  const page = await mount(t); page.change('vrc-text', '原文草稿');
  await page.click('settings'); page.change('vrc-prompt', '自然简洁，只输出译文'); await page.click('settings');
  assert.match(page.content(), /翻译设置尚未保存/);
  assert.match(page.content(), /请先保存设置/);
  assert.equal(page.has('save-and-continue'), true); assert.equal(page.button('translate').props.disabled, true);
  page.key(); await page.settle(); assert.equal(page.calls.some(call => call.endpoint === 'translate'), false);
  await page.click('save-and-continue');
  assert.equal(page.state.settings.prompt, '自然简洁，只输出译文'); assert.equal(page.has('save-and-continue'), false);
  assert.equal(page.field('vrc-text').props.value, '原文草稿'); assert.equal(page.button('translate').props.disabled, false);
  assert.equal(page.calls.some(call => call.endpoint === 'translate'), false, 'saving never starts a model call');
  await page.click('translate'); assert.equal(page.preview(), '原文草稿\nHello');
});

test('discarding unsaved settings restores the last committed Prompt without a write or draft loss', async t => {
  const state = host(); state.settings.prompt = '已保存的语气'; const page = await mount(t, { state });
  page.change('vrc-text', 'keep'); await page.click('settings'); page.change('vrc-prompt', '未保存的语气'); await page.click('settings');
  await page.click('discard-settings');
  assert.equal(state.settings.prompt, '已保存的语气'); assert.equal(page.calls.some(call => call.endpoint === 'settings-save'), false);
  assert.equal(page.field('vrc-text').props.value, 'keep'); assert.equal(page.button('translate').props.disabled, false); assert.equal(page.has('save-and-continue'), false);
  await page.click('settings'); assert.equal(page.field('vrc-prompt').props.value, '已保存的语气');
});

test('save failure from translation page stays visible and blocked until explicit retry succeeds', async t => {
  let failure = true; const page = await mount(t, { rpcReply: call => call.endpoint === 'settings-save' && failure ? fail('设置写入失败') : undefined });
  await page.click('settings'); page.change('vrc-prompt', '新 Prompt'); await page.click('settings'); page.change('vrc-text', 'keep');
  await page.click('save-and-continue');
  assert.match(page.content(), /设置写入失败/); assert.equal(page.button('translate').props.disabled, true);
  assert.equal(page.has('save-and-continue'), true); assert.equal(page.field('vrc-text').props.value, 'keep');
  assert.equal(page.state.settings.prompt, defaultPrompt);
  failure = false; await page.click('save-and-continue');
  assert.equal(page.state.settings.prompt, '新 Prompt'); assert.equal(page.button('translate').props.disabled, false);
});

test('invalid settings can be corrected from the translation-page notice without submitting a translation', async t => {
  const page = await mount(t); await page.click('settings'); page.change('vrc-port', '0'); await page.click('settings');
  page.change('vrc-text', 'keep'); await page.click('save-and-continue');
  assert.match(page.content(), /1–65535/); assert.equal(page.calls.some(call => call.endpoint === 'settings-save'), false);
  await page.click('edit-settings'); page.change('vrc-port', '12345'); await page.click('save'); await page.click('settings');
  assert.equal(page.state.settings.port, 12345); assert.equal(page.button('translate').props.disabled, false);
  assert.equal(page.field('vrc-text').props.value, 'keep'); assert.equal(page.calls.some(call => call.endpoint === 'translate'), false);
});

test('draft editing and duplicate clicks during save cannot strand the saved settings state', async t => {
  const pending = deferred(); const page = await mount(t, { rpcReply: (call, handler) => call.endpoint === 'settings-save' ? pending.promise.then(() => handler(call.endpoint, call.payload)).then(ok) : undefined });
  await page.click('settings'); page.change('vrc-prompt', '新语气'); await page.click('settings'); page.change('vrc-text', 'old draft');
  const finish = page.start('save-and-continue'); await tick(); await page.click('save-and-continue');
  page.change('vrc-text', 'new draft'); assert.equal(page.button('translate').props.disabled, true);
  pending.resolve(); await finish();
  assert.equal(page.calls.filter(call => call.endpoint === 'settings-save').length, 1);
  assert.equal(page.field('vrc-text').props.value, 'new draft'); assert.equal(page.button('translate').props.disabled, false);
  assert.equal(page.calls.some(call => call.endpoint === 'translate'), false);
});

test('reopening with an unsaved Prompt still offers save or discard on the translation page', async t => {
  const page = await mount(t); await page.click('settings'); page.change('vrc-prompt', '未提交的 Prompt'); await page.reopen();
  assert.equal(page.has('save-and-continue'), true); assert.equal(page.has('discard-settings'), true);
  await page.click('discard-settings'); page.change('vrc-text', '继续');
  assert.equal(page.button('translate').props.disabled, false); assert.equal(page.state.settings.prompt, defaultPrompt);
});

test('catalog is public read-only without SID; model and reasoning save only plugin-owned route', async t => {
  const page = await mount(t); page.change('vrc-text', 'hello'); await page.click('translate');
  page.change('vrc-effort', 'high'); await page.settle();
  assert.deepEqual(page.state.sessions[0].model, { provider: 'fake', model: 'reasoner', reasoningEffort: 'high' }); assert.equal(page.has('send'), false);
  page.change('vrc-model', JSON.stringify(['fake', 'other'])); await page.settle();
  assert.deepEqual(page.state.sessions[0].model, { provider: 'fake', model: 'other' }); assert.deepEqual(page.nativeCalls, []);
  assert.equal(page.calls.filter(call => call.endpoint === 'catalog').length, 1); assert.equal(page.calls.filter(call => call.endpoint === 'session-model').length, 2);
  assert.deepEqual(catalog.default, { provider: 'native', model: 'untouched' });
});

test('unknown stored model stays visible without fallback, catalog failures visible with explicit retry', async t => {
  const state = host(); state.sessions[0].model = { provider: 'missing', model: 'unavailable' }; let failure = true;
  const page = await mount(t, { state, catalogReply: () => failure ? fail('catalog offline') : ok(clone(catalog)) });
  assert.match(page.content(), /catalog offline/); assert.equal(page.field('vrc-model').props.disabled, true);
  failure = false; await page.click('retry-catalog'); assert.equal(page.field('vrc-model').props.disabled, false);
  assert.match(page.content(), /missing\/unavailable/); assert.equal(page.calls.some(call => call.endpoint === 'session-model'), false);
});

test('older loaded backend gives restart guidance without creating sessions or clearing saved data', async t => {
  const state = host(), original = clone(state.sessions);
  let olderBackend = true;
  const page = await mount(t, { state, rpcReply: call => call.endpoint === 'sessions-list' && olderBackend ? { ok: false, error: { code: 'vrc-translate/unknown-endpoint', message: '不支持的插件操作。' } } : undefined });
  assert.match(page.content(), /后台尚不支持 sessions-list/);
  assert.match(page.content(), /完全退出 DSH/);
  assert.match(page.content(), /仅刷新页面无效/);
  assert.match(page.content(), /无需删除插件数据/);
  assert.equal(page.button('new-session').props.disabled, true);
  assert.equal(page.calls.some(call => ['session-create', 'session-model', 'translate', 'send'].includes(call.endpoint)), false);
  assert.deepEqual(state.sessions, original);
  olderBackend = false;
  await page.click('retry-load');
  assert.equal(page.field('vrc-text').props.disabled, false);
  assert.deepEqual(state.sessions, original);
});

test('unknown active session and read failures never silently create/drop; explicit retry restores', async t => {
  let failure = true; const page = await mount(t, { rpcReply: call => call.endpoint === 'sessions-list' && failure ? ok({ sessions: [], activeSessionId: 'missing' }) : undefined });
  assert.match(page.content(), /当前翻译会话不在列表/); assert.equal(page.button('new-session').props.disabled, true);
  assert.equal(page.calls.some(call => call.endpoint === 'session-create'), false); failure = false; await page.click('retry-load'); assert.equal(page.field('vrc-text').props.disabled, false);
});

test('unary translation wait uses simple progress copy without exposing transport mode', async t => {
  const gate = deferred();
  const page = await mount(t, { rpcReply: (call, handler) => call.endpoint === 'translate' ? gate.promise.then(() => handler(call.endpoint, call.payload)).then(ok) : undefined });
  page.change('vrc-text', 'test'); const done = page.start('translate'); await page.settle();
  const progress = page.nodes().find(node => node.props.className === 'vrc-preview vrc-streaming');
  assert.ok(progress); assert.equal(page.text(progress), '翻译中…');
  assert.doesNotMatch(page.content(), /非流式|未启用流式|等待完整译文/);
  gate.resolve(); await done(); assert.equal(page.has('send'), true);
});

test('translation failure retains draft and is not automatically retried; send ambiguity consumes preview', async t => {
  let failTranslation = true; const page = await mount(t, { rpcReply: call => call.endpoint === 'translate' && failTranslation ? fail('model offline') : call.endpoint === 'send' ? fail('send ambiguous') : undefined });
  page.change('vrc-text', 'keep'); await page.click('translate'); assert.match(page.content(), /model offline/); assert.equal(page.field('vrc-text').props.value, 'keep');
  assert.equal(page.calls.filter(call => call.endpoint === 'translate').length, 1); failTranslation = false; await page.click('translate'); await page.click('send');
  assert.match(page.content(), /send ambiguous/); assert.equal(page.has('send'), false); assert.equal(page.state.previews.size, 0);
});

test('invalid and expired previews cannot send, null previews still persist history', async t => {
  for (const variant of [{ valid: false, error: 'Too long' }, { expiresAt: 1 }, null]) {
    const page = await mount(t, { rpcReply: (call, handler) => call.endpoint === 'translate' ? handler(call.endpoint, call.payload).then(value => ok({ ...value, preview: variant === null ? null : { ...value.preview, ...variant } })) : undefined });
    page.change('vrc-text', 'hi'); await page.click('translate'); if (page.has('send')) await page.click('send');
    assert.equal(page.calls.some(call => call.endpoint === 'send'), false); assert.equal(page.state.sessions[0].messages.length, 1);
  }
});

test('busy refs guard duplicate translation and edits reject late previews without clearing newer drafts', async t => {
  const pending = deferred(); const page = await mount(t, { rpcReply: (call, handler) => call.endpoint === 'translate' ? pending.promise.then(() => handler(call.endpoint, call.payload)).then(ok) : undefined });
  page.change('vrc-text', 'old'); const callback = page.button('translate').props.onClick; const first = callback(); callback(); await tick();
  page.change('vrc-text', 'new'); assert.equal(page.button('translate').props.disabled, true);
  pending.resolve(); await first; await page.settle();
  assert.equal(page.field('vrc-text').props.value, 'new'); assert.equal(page.has('send'), false); assert.equal(page.state.previews.size, 0);
  assert.equal(page.calls.filter(call => call.endpoint === 'translate').length, 1); assert.equal(page.button('translate').props.disabled, false);
});

test('switch while translating clears Host immediately, without waiting for old model response', async t => {
  const pending = deferred(); const page = await mount(t, { state: host([session('translation-a'), session('translation-b')]), rpcReply: (call, handler) => call.endpoint === 'translate' ? pending.promise.then(() => handler(call.endpoint, call.payload)).then(ok) : undefined });
  page.change('vrc-text', 'old'); const finish = page.start('translate'); await tick();
  const clears = page.calls.filter(call => call.endpoint === 'preview-clear').length;
  const switching = page.select('translation-b'); await page.settle();
  assert.ok(page.calls.filter(call => call.endpoint === 'preview-clear').length > clears, 'clear dispatched while model is still pending');
  assert.equal(page.state.activeSessionId, 'translation-b', 'switch does not wait for model');
  pending.resolve(); await finish(); await switching;
  assert.equal(page.state.activeSessionId, 'translation-b'); assert.equal(page.has('send'), false); assert.equal(page.field('vrc-text').props.value, ''); assert.equal(page.state.previews.size, 0);
  await page.select('translation-a'); assert.equal(page.nodes().filter(node => node.props['data-message-id']).length, 1);
});

test('unmount/remount during translation never resurrects previews, never blocks reads, and reload sees durable history', async t => {
  const pending = deferred(); const page = await mount(t, { rpcReply: (call, handler) => call.endpoint === 'translate' ? pending.promise.then(() => handler(call.endpoint, call.payload)).then(ok) : undefined });
  page.change('vrc-text', 'old'); const finish = page.start('translate'); await tick(); page.unmount(); await page.reopen();
  assert.equal(page.field('vrc-text').props.disabled, false, 'reads do not wait behind old model request');
  pending.resolve(); await finish(); await page.reopen(); await page.settle();
  assert.equal(page.has('send'), false); assert.equal(page.state.previews.size, 0); assert.equal(page.nodes().filter(node => node.props['data-message-id']).length, 1);
});

test('close is only panel deselection even during a translation; late response never reopens confirmation', async t => {
  const pending = deferred(); const page = await mount(t, { rpcReply: (call, handler) => call.endpoint === 'translate' ? pending.promise.then(() => handler(call.endpoint, call.payload)).then(ok) : undefined });
  page.change('vrc-text', 'old'); const finish = page.start('translate'); await tick();
  const clears = page.calls.filter(call => call.endpoint === 'preview-clear').length;
  await page.click('close');
  assert.ok(page.calls.filter(call => call.endpoint === 'preview-clear').length > clears, 'close clears before model settles');
  assert.deepEqual(page.selectedPanels, [null]);
  pending.resolve(); await finish();
  assert.deepEqual(page.selectedPanels, [null]); assert.equal(page.has('send'), false); assert.deepEqual(page.nativeCalls, []); assert.equal(page.state.previews.size, 0);
});

test('model save error/race never revives previews or loses edited draft; explicit retry only', async t => {
  const pending = deferred(); let failure = true;
  const page = await mount(t, { rpcReply: call => call.endpoint === 'session-model' && failure ? pending.promise : undefined });
  page.change('vrc-text', 'hi'); await page.click('translate'); page.change('vrc-model', JSON.stringify(['fake', 'other'])); await tick();
  assert.equal(page.has('send'), false); assert.equal(page.field('vrc-model').props.disabled, true); page.change('vrc-text', 'keep new');
  pending.resolve(fail('model denied')); await page.settle(); assert.equal(page.field('vrc-text').props.value, 'keep new'); assert.equal(page.has('send'), false); assert.match(page.content(), /model denied/);
  failure = false; page.change('vrc-model', JSON.stringify(['fake', 'other'])); await page.settle(); assert.equal(page.state.sessions[0].model.model, 'other');
});

test('model-save completion remains authoritative after a concurrent draft edit, without losing the draft', async t => {
  const pending = deferred();
  const page = await mount(t, { rpcReply: (call, handler) => call.endpoint === 'session-model' ? pending.promise.then(() => handler(call.endpoint, call.payload)).then(ok) : undefined });
  page.change('vrc-model', JSON.stringify(['fake', 'other'])); await tick(); page.change('vrc-text', 'new draft');
  pending.resolve(); await page.settle();
  assert.equal(page.state.sessions[0].model.model, 'other'); assert.equal(page.field('vrc-text').props.value, 'new draft');
  assert.match(page.content(), /Other/); assert.equal(page.has('send'), false);
});

test('settings-save failure stays dirty, late save after unmount has no visible updates', async t => {
  const pending = deferred(); const page = await mount(t, { rpcReply: call => call.endpoint === 'settings-save' ? pending.promise : undefined });
  await page.click('settings'); page.change('vrc-prompt', 'custom'); const finish = page.start('save'); await tick();
  assert.equal(page.button('save').props.disabled, true); pending.resolve(fail('settings denied')); await finish(); assert.match(page.content(), /settings denied/); assert.equal(page.button('save').props.disabled, false);
  const late = deferred(); const other = await mount(t, { rpcReply: call => call.endpoint === 'settings-save' ? late.promise : undefined }); await other.click('settings'); other.change('vrc-port', '12345'); const done = other.start('save'); await tick(); other.unmount(); late.resolve(ok({ settings: { ...defaults, port: 12345 } })); await done();
  assert.deepEqual(other.selectedPanels, []);
});

test('preview clear failure is visible and prevents new translate until explicit retry', async t => {
  let failure = false; const page = await mount(t, { rpcReply: call => call.endpoint === 'preview-clear' && failure ? fail('clear offline') : undefined });
  page.change('vrc-text', 'hi'); await page.click('translate'); failure = true; page.change('vrc-text', 'next'); await page.settle(); assert.match(page.content(), /clear offline/);
  await page.click('translate'); assert.equal(page.calls.filter(call => call.endpoint === 'translate').length, 1);
  failure = false; await page.click('translate'); assert.equal(page.calls.filter(call => call.endpoint === 'translate').length, 2);
});

test('model context defaults to a compact disclosure with rounds and latest metrics in its summary and the full explanation in its body', async t => {
  const item = session('translation-a', [{ id: 'history-a', original: '旧原文', translation: 'Old translation', valid: true }]);
  item.metrics = { durationMs: 80, cacheReadTokens: 1024 };
  const page = await mount(t, { state: host([item]) });
  const details = contextDetails(page), summary = detailsSummary(details);
  assert.equal(!!details.props.open, false);
  assert.match(page.text(summary), /当前上下文 1 轮 · 原因：初始上下文/);
  assert.match(page.text(summary), /上次翻译耗时 80 ms · 缓存读取 1024 token/);
  assert.ok(page.nodes(summary).some(node => node.props['aria-label'] === '最近翻译指标'), 'metrics remain accessible while collapsed');
  const explanation = '每次向模型提交固定 system 指令、当前上下文历史和本次原文，以利用前缀缓存；是否命中由提供商决定，不保证缓存命中。配置改变会重置上下文，下一次翻译使用新段。重置仅隔离后续模型上下文，保留全部历史和草稿，清除发送预览。';
  assert.equal(details.props.children.filter(child => child !== summary).map(page.text).join(''), explanation);
  assert.doesNotMatch(page.text(summary), /每次向模型提交固定 system 指令/);
  const calls = page.calls.slice(); page.render();
  assert.deepEqual(page.calls, calls); assert.equal(page.timerCount(), 0);
  assert.equal(!!contextDetails(page).props.open, false);
});

test('context reset preserves history and drafts, clears previews and uses only the plugin RPC', async t => {
  const page = await mount(t);
  page.change('vrc-text', '历史'); await page.click('translate');
  assert.match(page.content(), /当前上下文 1 轮 · 原因：初始上下文/);
  assert.match(page.content(), /不保证缓存命中/);
  assert.equal(page.has('send'), true);
  await page.click('reset-context');
  assert.equal(page.has('send'), false); assert.equal(page.state.previews.size, 0);
  assert.equal(page.state.sessions[0].messages.length, 1);
  assert.equal(page.nodes().filter(node => node.props['data-message-id']).length, 1);
  assert.match(page.content(), /当前上下文 0 轮 · 原因：手动重置/);
  page.change('vrc-text', '保留草稿'); await page.click('reset-context');
  assert.equal(page.field('vrc-text').props.value, '保留草稿');
  assert.deepEqual(page.calls.find(call => call.endpoint === 'session-context-reset').payload, { sessionId: 'translation-a' });
  assert.deepEqual(page.nativeCalls, []);
});

test('context reasons and segment rounds come from Host, independent of optional metrics', async t => {
  for (const [reason, label] of [['configuration', '配置改变'], ['budget', '预算分段'], ['legacy', '历史边界']]) {
    const item = session('translation-a', [{ id: 'old', original: '旧原文', translation: 'old', valid: true }]);
    item.context = { start: 1, signature: null, reason };
    const page = await mount(t, { state: host([item]) });
    assert.match(page.text(detailsSummary(contextDetails(page))), new RegExp(`当前上下文 0 轮 · 原因：${label}`));
    assert.equal(page.nodes().filter(node => node.props['data-message-id']).length, 1);
    assert.doesNotMatch(page.content(), /缓存已命中|已建立缓存/);
  }
  const item = session('old'); delete item.context;
  const page = await mount(t, { state: host([item]) });
  assert.match(page.text(detailsSummary(contextDetails(page))), /当前上下文状态不可用/);
});

test('context reset rejects duplicate actions and navigation while pending but preserves concurrently edited draft', async t => {
  const pending = deferred();
  const page = await mount(t, { rpcReply: (call, handler) => call.endpoint === 'session-context-reset' ? pending.promise.then(() => handler(call.endpoint, call.payload)).then(ok) : undefined });
  page.change('vrc-text', 'draft'); const finish = page.start('reset-context'); await page.settle();
  assert.equal(page.button('reset-context').props.disabled, true);
  assert.equal(page.button('new-session').props.disabled, true);
  await page.click('reset-context'); await page.click('new-session'); page.change('vrc-text', 'new draft');
  pending.resolve(); await finish();
  assert.equal(page.calls.filter(call => call.endpoint === 'session-context-reset').length, 1);
  assert.equal(page.calls.filter(call => call.endpoint === 'session-create').length, 0);
  assert.equal(page.field('vrc-text').props.value, 'new draft');
  assert.match(page.content(), /原因：手动重置/);
});

test('context reset is blocked during translation and failure leaves history and draft available for retry', async t => {
  const pending = deferred(); let rejectReset = true;
  const page = await mount(t, { rpcReply: (call, handler) => call.endpoint === 'translate' ? pending.promise.then(() => handler(call.endpoint, call.payload)).then(ok) : call.endpoint === 'session-context-reset' && rejectReset ? fail('会话忙，请稍后重试') : undefined });
  page.change('vrc-text', 'hi'); const finish = page.start('translate'); await page.settle();
  assert.equal(page.button('reset-context').props.disabled, true); await page.click('reset-context');
  assert.equal(page.calls.some(call => call.endpoint === 'session-context-reset'), false);
  pending.resolve(); await finish(); page.change('vrc-text', 'keep'); await page.click('reset-context');
  assert.match(page.content(), /会话忙，请稍后重试/);
  assert.equal(page.field('vrc-text').props.value, 'keep'); assert.equal(page.state.sessions[0].messages.length, 1);
  rejectReset = false; await page.click('reset-context'); assert.match(page.content(), /当前上下文 0 轮/);
});

test('configuration saves describe next-translation segmentation without claiming an existing cache', async t => {
  const page = await mount(t);
  await page.click('settings'); page.change('vrc-prompt', 'new'); await page.click('save');
  assert.match(page.content(), /下一次翻译使用新上下文段/);
  assert.match(page.content(), /原因：配置改变/);
  assert.doesNotMatch(page.content(), /缓存已命中|已建立缓存/);
});

test('optional metrics distinguish missing reports, zero reads and positive cache reads without estimating a hit rate', async t => {
  for (const [metrics, expected] of [
    [undefined, /尚无翻译耗时报告 · 缓存数据未报告/],
    [null, /尚无翻译耗时报告 · 缓存数据未报告/],
    [{ durationMs: 125 }, /上次翻译耗时 125 ms · 缓存数据未报告/],
    [{ durationMs: 0, cacheReadTokens: 0 }, /上次翻译耗时 0 ms · 缓存读取 0 token/],
    [{ durationMs: 80, cacheReadTokens: 1024, uncachedInputTokens: 20, totalTokens: 1100 }, /上次翻译耗时 80 ms · 缓存读取 1024 token/],
  ]) {
    const item = session('translation-a'); item.metrics = metrics;
    const page = await mount(t, { state: host([item]) });
    const details = contextDetails(page);
    assert.equal(!!details.props.open, false);
    assert.match(page.text(detailsSummary(details)), expected, 'missing, zero and positive metrics are visible without expanding the explanation');
    assert.doesNotMatch(page.content(), /命中率|不支持缓存|缓存已命中|已建立缓存/);
  }
});

test('metrics returned by translation render read-only and reset removes the old report', async t => {
  const page = await mount(t, { rpcReply: async (call, handler) => {
    const result = await handler(call.endpoint, call.payload);
    if (call.endpoint === 'translate') result.session.metrics = { durationMs: 42, cacheReadTokens: 300 };
    return ok(result);
  } });
  page.change('vrc-text', 'hi'); await page.click('translate');
  assert.match(page.text(detailsSummary(contextDetails(page))), /上次翻译耗时 42 ms · 缓存读取 300 token/);
  assert.deepEqual(page.calls.find(call => call.endpoint === 'translate').payload, { sessionId: 'translation-a', text: 'hi' });
  await page.click('reset-context');
  assert.match(page.content(), /尚无翻译耗时报告 · 缓存数据未报告/);
  assert.doesNotMatch(page.content(), /缓存读取 300 token/);
});

test('OCR defaults off: only optional header entry, no OCR RPC/config/timer through original flows', async t => {
  const page = await mount(t);
  assert.equal(page.button('ocr-toggle').props.children[0], 'OCR（可选）');
  assert.equal(page.nodes().some(node => node.props['aria-label'] === 'OCR 可选接收区'), false);
  assert.equal(page.timerCount(), 0);
  page.change('vrc-text', '原流程'); await page.click('translate'); await page.click('send');
  await page.click('settings'); await page.click('settings'); await page.click('reset-context');
  await page.click('new-session'); await page.click('close'); await page.reopen(); await page.pollOnce();
  assert.equal(page.calls.some(call => call.endpoint.startsWith('ocr-')), false);
  assert.equal(page.timerCount(), 0);
});

test('OCR opt-in explicitly enables, saves full settings, discovers/selects window, starts and pauses without auto capture', async t => {
  const backend = mockOcr(); const page = await mount(t, { rpcReply: withOcr(backend) });
  await page.click('ocr-toggle');
  assert.deepEqual(page.calls.filter(call => call.endpoint.startsWith('ocr-')).map(call => call.endpoint), ['ocr-enable']);
  assert.deepEqual(page.calls.find(call => call.endpoint === 'ocr-enable').payload, { sessionId: 'translation-a' });
  assert.equal(page.field('vrc-ocr-input-guard').props.checked, false);
  assert.equal(page.button('ocr-windows').props.disabled, true); assert.equal(page.timerCount(), 1);
  await page.click('ocr-save-config');
  assert.match(page.content(), /需要填写 Python/);
  assert.equal(page.calls.some(call => call.endpoint === 'ocr-config-save'), false);
  page.change('vrc-ocr-python', 'relative.exe'); await page.click('ocr-save-config');
  assert.match(page.content(), /必须是 Windows 绝对路径/);
  assert.equal(page.calls.some(call => call.endpoint === 'ocr-config-save'), false);
  page.change('vrc-ocr-python', 'C:\\Python311\\python.exe');
  page.change('vrc-ocr-runtime', 'D:\\vrc\\.preview');
  page.change('vrc-ocr-language', 'ja'); page.check('vrc-ocr-input-guard', true);
  await page.click('ocr-save-config');
  assert.deepEqual(backend.config, { pythonPath: 'C:\\Python311\\python.exe', runtimeRoot: 'D:\\vrc\\.preview', readingLanguage: 'ja', inputGuard: true, drawBorder: false });
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-windows').length, 1);
  assert.equal(page.field('vrc-ocr-window').props.value, '100:200');
  assert.equal(page.button('ocr-start').props.disabled, false);
  await page.click('ocr-start');
  assert.equal(backend.snapshot.state, 'running'); assert.equal(page.field('vrc-ocr-python').props.disabled, true);
  await page.click('ocr-pause'); assert.equal(backend.snapshot.state, 'paused');
  await page.click('ocr-pause'); assert.equal(backend.snapshot.state, 'running');
  await page.click('ocr-stop'); assert.equal(backend.snapshot.state, 'idle'); assert.equal(page.has('ocr-start'), true);
  for (const call of page.calls.filter(call => call.endpoint.startsWith('ocr-') && call.endpoint !== 'ocr-enable')) {
    assert.equal(call.payload.sessionId, 'translation-a'); assert.equal(call.payload.leaseId, 'owner-1');
  }
  assert.match(page.content(), /Y \/ Esc \/ Enter/);
  assert.equal(page.calls.some(call => ['translate', 'send'].includes(call.endpoint)), false);
});

test('OCR remembered input guard is not silently opted in, and polling cannot overwrite unsaved config', async t => {
  const backend = mockOcr({ config: { ...readyOcrConfig, inputGuard: true } }); const page = await mount(t, { rpcReply: withOcr(backend) });
  await page.click('ocr-toggle');
  assert.equal(page.field('vrc-ocr-input-guard').props.checked, false);
  assert.equal(page.field('vrc-ocr-options').props.open, true, 'resetting a remembered opt-in reveals the dirty receive preferences');
  assert.match(page.text(detailsSummary(page.field('vrc-ocr-options'))), /未保存/);
  page.change('vrc-ocr-python', 'D:\\python.exe'); await page.pollOnce();
  assert.equal(page.field('vrc-ocr-python').props.value, 'D:\\python.exe');
  assert.equal(page.field('vrc-ocr-input-guard').props.checked, false);
  await page.click('ocr-save-config'); assert.equal(backend.config.inputGuard, false);
  assert.equal(page.calls.some(call => call.endpoint === 'ocr-start'), false);
});

test('OCR manual receive displays long text, preserves outgoing preview/draft and never uses original translate/send RPC', async t => {
  const longText = 'A lengthy incoming chat message. '.repeat(14);
  const backend = mockOcr({ candidates: [ocrCandidate('long', longText), ocrCandidate('context', 'This is context only.')] });
  const page = await mount(t, { rpcReply: withOcr(backend) });
  page.change('vrc-text', '自己的话'); await page.click('translate'); const before = page.preview();
  const clearCount = page.calls.filter(call => call.endpoint === 'preview-clear').length;
  await page.click('ocr-toggle'); await page.click('ocr-receive-long');
  assert.equal(page.preview(), before); assert.equal(page.has('send'), true);
  assert.equal(page.calls.filter(call => call.endpoint === 'preview-clear').length, clearCount);
  assert.equal(page.state.sessions[0].messages.length, 1);
  assert.match(page.content(), /来源 OCR/); assert.ok(page.content().includes(longText));
  assert.equal(page.nodes().filter(node => node.props['data-ocr-entry-id']).length, 1);
  const entryNode = page.nodes().find(node => node.props['data-ocr-entry-id']);
  assert.equal(page.nodes(entryNode).some(node => node.type === 'button'), false, 'received history has no OSC action');
  page.change('vrc-text', '保留自己的新草稿'); await page.settle();
  const clears = page.calls.filter(call => call.endpoint === 'preview-clear').length;
  await page.click('ocr-context-context');
  assert.equal(page.field('vrc-text').props.value, '保留自己的新草稿');
  assert.equal(page.calls.filter(call => call.endpoint === 'preview-clear').length, clears);
  assert.equal(backend.modelCalls, 1); assert.equal(backend.snapshot.history[1].translation, null);
  assert.equal(page.calls.filter(call => call.endpoint === 'translate').length, 1);
  assert.equal(page.calls.some(call => call.endpoint === 'send'), false);
});

test('OCR suspected self echoes require explicit expansion; ignore sends only exact candidate revision', async t => {
  const backend = mockOcr({ candidates: [ocrCandidate('self', 'My recently submitted words', { selfEcho: true }), ocrCandidate('noise', 'world label', { revision: 4 })] });
  const page = await mount(t, { rpcReply: withOcr(backend) }); await page.click('ocr-toggle');
  assert.match(page.content(), /疑似自身/); assert.equal(page.has('ocr-receive-self'), false);
  assert.equal(page.content().includes('My recently submitted words'), false);
  await page.click('ocr-expand-self'); assert.equal(page.has('ocr-receive-self'), true);
  await page.click('ocr-ignore-noise');
  assert.deepEqual(page.calls.find(call => call.endpoint === 'ocr-candidate-ignore').payload, { sessionId: 'translation-a', leaseId: 'owner-1', candidateId: 'noise', revision: 4 });
  assert.equal(backend.modelCalls, 0); assert.equal(backend.snapshot.candidates.length, 1);
});

test('reported short bilingual candidate folds when the host resolves a send race, without losing manual review', async t => {
  const text = '这是另一句话 これは別の文です。';
  const backend = mockOcr({ candidates: [ocrCandidate('short-self', text)] });
  const page = await mount(t, { rpcReply: withOcr(backend) }); await page.click('ocr-toggle');
  assert.equal(page.content().includes(text), true); assert.equal(page.has('ocr-receive-short-self'), true);
  backend.snapshot.candidates[0].selfEcho = true;
  await page.pollOnce();
  assert.match(page.content(), /疑似自身/);
  assert.equal(page.content().includes(text), false); assert.equal(page.has('ocr-receive-short-self'), false);
  assert.equal(page.has('ocr-context-short-self'), false);
  await page.click('ocr-expand-short-self');
  assert.equal(page.content().includes(text), true); assert.equal(page.has('ocr-receive-short-self'), true);
  assert.equal(backend.modelCalls, 0); assert.equal(page.calls.some(call => call.endpoint === 'send'), false);
});

test('OCR disable waits for success; failure retains area/owner for retry without clearing draft or preview', async t => {
  let failDisable = true;
  const backend = mockOcr(); const page = await mount(t, { rpcReply: withOcr(backend, call => call.endpoint === 'ocr-disable' && failDisable ? fail('stop denied') : undefined) });
  page.change('vrc-text', 'hello'); await page.click('translate'); const before = page.preview();
  await page.click('ocr-toggle'); await page.click('ocr-toggle');
  assert.match(page.content(), /关闭 OCR 失败：stop denied/);
  assert.equal(page.has('ocr-start'), true); assert.equal(page.preview(), before); assert.equal(page.timerCount(), 1);
  failDisable = false; await page.click('ocr-toggle');
  assert.equal(page.has('ocr-start'), false); assert.equal(page.timerCount(), 0);
  assert.equal(page.preview(), before); assert.equal(page.button('ocr-toggle').props.children[0], 'OCR（可选）');
  const count = page.calls.filter(call => call.endpoint.startsWith('ocr-')).length;
  await page.pollOnce(); assert.equal(page.calls.filter(call => call.endpoint.startsWith('ocr-')).length, count);
});

test('OCR session switch/new/current delete disable owned lease first; deleting inactive session leaves OCR alone', async t => {
  const backend = mockOcr(); const page = await mount(t, { state: host([session('translation-a'), session('translation-b')]), rpcReply: withOcr(backend) });
  page.change('vrc-text', 'draft-a'); await page.click('ocr-toggle');
  await page.requestDelete('translation-b'); await page.click('confirm-delete-session');
  assert.equal(page.calls.some(call => call.endpoint === 'ocr-disable'), false); assert.equal(page.has('ocr-start'), true);
  await page.click('new-session');
  const disable = page.calls.findIndex(call => call.endpoint === 'ocr-disable'), create = page.calls.findIndex(call => call.endpoint === 'session-create');
  assert.ok(disable >= 0 && disable < create); assert.equal(page.has('ocr-start'), false); assert.equal(page.timerCount(), 0);
  await page.select('translation-a'); assert.equal(page.field('vrc-text').props.value, 'draft-a');
  await page.click('ocr-toggle'); await page.select('translation-new-1');
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-disable').length, 2); assert.equal(page.has('ocr-start'), false);
  await page.click('ocr-toggle'); await page.requestDelete('translation-new-1'); await page.click('confirm-delete-session');
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-disable').length, 3); assert.equal(page.has('ocr-start'), false); assert.equal(page.timerCount(), 0);
});

test('OCR close waits for disable; failure keeps panel open and retry closes without clearing draft', async t => {
  const gate = deferred(); let failure = true;
  const backend = mockOcr(); const page = await mount(t, { rpcReply: withOcr(backend, call => call.endpoint === 'ocr-disable' ? gate.promise.then(() => failure ? fail('cannot stop') : backend.reply(call)) : undefined) });
  page.change('vrc-text', 'draft'); await page.click('ocr-toggle');
  const close = page.start('close'); await page.settle(); assert.deepEqual(page.selectedPanels, []);
  gate.resolve(); await close();
  assert.deepEqual(page.selectedPanels, []); assert.match(page.content(), /cannot stop/); assert.equal(page.field('vrc-text').props.value, 'draft');
  failure = false; await page.click('close'); assert.deepEqual(page.selectedPanels, [null]);
  assert.equal(page.timerCount(), 0);
});

test('OCR unmount stops timers and releases only its owner, including a late enable response', async t => {
  const gate = deferred(), backend = mockOcr();
  const page = await mount(t, { rpcReply: withOcr(backend, call => call.endpoint === 'ocr-enable' ? gate.promise.then(() => backend.reply(call)) : undefined) });
  const enabled = page.start('ocr-toggle'); await page.settle(); page.unmount();
  assert.equal(page.calls.some(call => call.endpoint === 'ocr-disable'), false);
  gate.resolve(); await enabled(); await page.settle();
  const disable = page.calls.find(call => call.endpoint === 'ocr-disable');
  assert.deepEqual(disable.payload, { sessionId: 'translation-a', leaseId: 'owner-1' }); assert.equal(page.timerCount(), 0);
  const other = mockOcr(), mounted = await mount(t, { rpcReply: withOcr(other) });
  await mounted.click('ocr-toggle'); assert.equal(mounted.timerCount(), 1); mounted.unmount(); await mounted.settle();
  assert.equal(mounted.calls.filter(call => call.endpoint === 'ocr-disable').length, 1); assert.equal(mounted.timerCount(), 0);
});

test('OCR stale poll cannot restore consumed candidate or roll back receive history', async t => {
  const gate = deferred(), backend = mockOcr({ candidates: [ocrCandidate()] });
  const page = await mount(t, { rpcReply: withOcr(backend, call => {
    if (call.endpoint !== 'ocr-state') return undefined;
    const stale = clone(backend.snapshot); return gate.promise.then(() => ok(stale));
  }) });
  await page.click('ocr-toggle'); await page.pollOnce();
  await page.click('ocr-receive-candidate-a');
  assert.equal(page.nodes().filter(node => node.props['data-ocr-entry-id']).length, 1); assert.equal(page.has('ocr-receive-candidate-a'), false);
  gate.resolve(); await page.settle();
  assert.equal(page.nodes().filter(node => node.props['data-ocr-entry-id']).length, 1); assert.equal(page.has('ocr-receive-candidate-a'), false);
  assert.equal(page.timerCount(), 1); assert.equal(backend.modelCalls, 1);
});

test('OCR receive is independently busy, duplicate-safe, keeps heartbeat and never auto-translates later versions', async t => {
  const gate = deferred(), backend = mockOcr({ candidates: [ocrCandidate()] });
  const page = await mount(t, { rpcReply: withOcr(backend, call => call.endpoint === 'ocr-receive' ? gate.promise.then(() => backend.reply(call)) : undefined) });
  await page.click('ocr-toggle'); const callback = page.button('ocr-receive-candidate-a').props.onClick;
  const first = callback(); callback(); await page.settle();
  await page.pollOnce(); assert.equal(page.calls.filter(call => call.endpoint === 'ocr-state').length, 1, 'lease heartbeat continues');
  page.change('vrc-text', 'typing while receiving'); gate.resolve(); await first; await page.settle();
  assert.equal(page.field('vrc-text').props.value, 'typing while receiving');
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-receive').length, 1);
  backend.snapshot.candidates.push(ocrCandidate('candidate-a', 'A changed later sentence', { revision: 2 }));
  await page.pollOnce(); assert.equal(page.has('ocr-receive-candidate-a'), true);
  assert.equal(page.calls.filter(call => call.endpoint === 'ocr-receive').length, 1); assert.equal(backend.modelCalls, 1);
});

test('OCR heartbeat begun during receive is also invalidated when receive commits', async t => {
  const receiveGate = deferred(), pollGate = deferred(), backend = mockOcr({ candidates: [ocrCandidate()] });
  const page = await mount(t, { rpcReply: withOcr(backend, call => {
    if (call.endpoint === 'ocr-receive') return receiveGate.promise.then(() => backend.reply(call));
    if (call.endpoint === 'ocr-state') { const stale = clone(backend.snapshot); return pollGate.promise.then(() => ok(stale)); }
  }) });
  await page.click('ocr-toggle'); const done = page.start('ocr-receive-candidate-a'); await page.settle();
  await page.pollOnce(); receiveGate.resolve(); await done();
  assert.equal(page.has('ocr-receive-candidate-a'), false);
  pollGate.resolve(); await page.settle();
  assert.equal(page.has('ocr-receive-candidate-a'), false);
  assert.equal(page.nodes().filter(node => node.props['data-ocr-entry-id']).length, 1);
});

test('OCR failed receive is explicit/retryable and does not clear outgoing state or silently retry', async t => {
  let failure = true; const backend = mockOcr({ candidates: [ocrCandidate()] });
  const page = await mount(t, { rpcReply: withOcr(backend, call => call.endpoint === 'ocr-receive' && failure ? fail('receive denied') : undefined) });
  page.change('vrc-text', 'keep'); await page.click('ocr-toggle'); await page.click('ocr-receive-candidate-a');
  assert.match(page.content(), /receive denied/); assert.equal(page.field('vrc-text').props.value, 'keep');
  await page.pollOnce(); assert.equal(page.calls.filter(call => call.endpoint === 'ocr-receive').length, 1);
  assert.equal(page.has('ocr-receive-candidate-a'), true);
  failure = false; await page.click('ocr-receive-candidate-a'); assert.equal(backend.modelCalls, 1);
});

test('OCR failed enable can be dismissed without disable/state RPC or fallback capture', async t => {
  const page = await mount(t, { rpcReply: call => call.endpoint === 'ocr-enable' ? fail('OCR unavailable') : undefined });
  await page.click('ocr-toggle'); assert.match(page.content(), /OCR unavailable/);
  assert.equal(page.has('ocr-retry-enable'), true); assert.equal(page.timerCount(), 0);
  await page.click('ocr-toggle'); assert.equal(page.has('ocr-retry-enable'), false);
  assert.deepEqual(page.calls.filter(call => call.endpoint.startsWith('ocr-')).map(call => call.endpoint), ['ocr-enable']);
});

test('OCR keeps backend newest-first order and limits the displayed candidate list', async t => {
  const candidates = Array.from({ length: 25 }, (_, index) => ocrCandidate(`rank-${index}`, `Candidate ${index}`));
  const backend = mockOcr({ candidates }); const page = await mount(t, { rpcReply: withOcr(backend) });
  await page.click('ocr-toggle');
  assert.deepEqual(page.nodes().filter(node => node.props['data-ocr-candidate-id']).map(node => node.props['data-ocr-candidate-id']), candidates.slice(0, 20).map(item => item.id));
  assert.equal(page.calls.some(call => call.endpoint === 'ocr-receive'), false);
});

test('OCR context wording is conditional on successful activation and restores the exact original explanation when off', async t => {
  const backend = mockOcr(); const page = await mount(t, { rpcReply: withOcr(backend) });
  const original = page.content();
  assert.equal(!!contextDetails(page).props.open, false);
  assert.match(original, /当前上下文 0 轮/); assert.match(original, /每次向模型提交固定 system 指令、当前上下文历史和本次原文/);
  await page.click('ocr-toggle');
  assert.equal(!!contextDetails(page).props.open, false);
  assert.match(page.text(detailsSummary(contextDetails(page))), /原文字翻译上下文（关闭 OCR 时使用）0 轮/);
  assert.match(page.text(detailsSummary(contextDetails(page))), /尚无翻译耗时报告 · 缓存数据未报告/);
  assert.match(page.content(), /OCR 成功启用期间/);
  assert.match(page.content(), /本次开启后已确认接收与本机实际提交/);
  assert.match(page.content(), /未确认候选不发送给模型/);
  assert.doesNotMatch(page.content(), /每次向模型提交固定 system 指令、当前上下文历史和本次原文/);
  await page.click('ocr-toggle'); assert.equal(page.content(), original);
  const failed = await mount(t, { rpcReply: call => call.endpoint === 'ocr-enable' ? fail('enable failed') : undefined });
  await failed.click('ocr-toggle');
  assert.match(failed.content(), /enable failed/); assert.match(failed.content(), /OCR 成功启用期间/);
  assert.doesNotMatch(failed.content(), /上下文已切换|已启用 OCR 交流上下文/);
});

test('OCR uncertain attempts are shown explicitly and cannot be mistaken for an automatic retry', async t => {
  const backend = mockOcr({
    candidates: [{ id: 'attempted', revision: 1, text: 'Already attempted text', status: 'failed', selfEcho: false, error: '不会重复调用模型' }],
    history: [{ id: 'failed-entry', action: 'translate', original: 'Accepted text', translation: null, route: { provider: 'fake', model: 'model' }, status: 'failed', error: '接收原文仍保留，未自动重试' },
      { id: 'pending-entry', action: 'translate', original: 'Pending text', translation: null, route: { provider: 'fake', model: 'model' }, status: 'pending', error: '' }],
  });
  const page = await mount(t, { rpcReply: withOcr(backend) }); await page.click('ocr-toggle');
  assert.equal(page.button('ocr-receive-attempted').props.disabled, true);
  assert.equal(page.button('ocr-context-attempted').props.disabled, true);
  assert.match(page.content(), /处理尚未完成/); assert.match(page.content(), /接收原文仍保留，未自动重试/);
  assert.equal(backend.modelCalls, 0);
});

test('OCR receiving is blocked during original outgoing operation without modifying original send flow', async t => {
  const gate = deferred(), backend = mockOcr({ candidates: [ocrCandidate()] });
  const page = await mount(t, { rpcReply: (call, handler) => call.endpoint === 'translate' ? gate.promise.then(() => handler(call.endpoint, call.payload)).then(ok) : withOcr(backend)(call, handler) });
  await page.click('ocr-toggle'); page.change('vrc-text', 'outgoing'); const done = page.start('translate'); await page.settle();
  assert.equal(page.button('ocr-receive-candidate-a').props.disabled, true); await page.click('ocr-receive-candidate-a');
  assert.equal(page.calls.some(call => call.endpoint === 'ocr-receive'), false);
  gate.resolve(); await done(); assert.equal(page.has('send'), true); assert.equal(page.button('ocr-receive-candidate-a').props.disabled, false);
});

test('the panel names the bundle it loaded and flags a stale or silent backend', async t => {
  const packageVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  assert.equal(source.match(/const VERSION = "([^"]+)";/)?.[1], packageVersion, 'bundle version tracks package.json');
  const withVersion = version => async (call, handler) => call.endpoint === 'settings-get' ? ok({ ...(await handler('settings-get', {})), version }) : undefined;

  const same = await mount(t, { rpcReply: withVersion(packageVersion) });
  const badge = same.nodes().find(node => node.props['data-version'] === packageVersion);
  assert.ok(badge, 'the sidebar carries the bundle version');
  assert.equal(badge.props['data-host-version'], packageVersion);
  assert.equal(badge.props['data-mismatch'], false);
  assert.equal(same.text(badge), 'v' + packageVersion, 'an upgraded pair needs no warning');

  const older = await mount(t, { rpcReply: withVersion('0.6.0') });
  const stale = older.nodes().find(node => node.props['data-version'] === packageVersion);
  assert.equal(stale.props['data-host-version'], '0.6.0');
  assert.equal(stale.props['data-mismatch'], true);
  assert.equal(older.text(stale), 'v' + packageVersion + ' · 后台待重启', 'the sidebar names the action, not an internal field');
  older.button('settings').props.onClick(); older.render();
  assert.match(older.content(), new RegExp('插件版本：界面 v' + packageVersion.replace(/\./g, '\\.') + ' · 后台 v0\\.6\\.0'), 'the settings view still names the exact backend version');
  assert.match(older.content(), /完全退出 DSH/, 'the settings view says how to fix the mismatch');

  const silent = await mount(t);
  const unknown = silent.nodes().find(node => node.props['data-version'] === packageVersion);
  assert.equal(unknown.props['data-host-version'], '');
  assert.equal(unknown.props['data-mismatch'], true, 'a backend that reports no version is an old backend');
  assert.equal(silent.text(unknown), 'v' + packageVersion + ' · 后台待重启');
  silent.button('settings').props.onClick(); silent.render();
  assert.match(silent.content(), /后台 旧版/, 'the settings view calls an unreporting backend old');
});


const streamCapabilities = ['translation-stream-v1'];
function streamingBackend() {
  let controller, body, request, handler;
  const backend = {
    cancelled: false,
    fetch(args) {
      ({ body, handler } = args); request = args;
      return new Response(new ReadableStream({ start(value) { controller = value; }, cancel() { backend.cancelled = true; } }), { headers: { 'content-type': 'application/x-ndjson' } });
    },
    get signal() { return request?.options.signal; },
    emit(value, split = false) {
      const bytes = new TextEncoder().encode(JSON.stringify({ rpcId: body.rpcId, ...value }) + '\n');
      if (split) { for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7)); }
      else controller.enqueue(bytes);
    },
    text(text, split) { this.emit({ type: 'translation-text', text }, split); },
    async finish(timings = {}) {
      const value = await handler('translate', body.payload);
      this.emit({ type: 'server-response', result: ok({ ...value, timings }) }); controller.close();
    },
    fail(message) { this.emit({ type: 'server-response', result: fail(message) }); controller.close(); },
    close() { controller.close(); },
  };
  return backend;
}

for (const previewBeforeSend of [true, false]) test(`stream text is provisional and cannot send before the final durable result (preview ${previewBeforeSend})`, async t => {
  let time = 100;
  const backend = streamingBackend(), state = host(); state.settings.previewBeforeSend = previewBeforeSend;
  const page = await mount(t, { state, capabilities: streamCapabilities, webFetch: args => backend.fetch(args), monotonic: () => time });
  page.change('vrc-text', '测试'); const done = page.start('translate'); await page.settle();
  assert.match(page.content(), /翻译中…/);
  assert.doesNotMatch(page.content(), /非流式|未启用流式|等待首字/);
  time = 150; backend.text('こん😀<script>bad</script>', true); await page.settle();
  assert.match(page.content(), /こん😀<script>bad<\/script>/); assert.match(page.content(), /仅供查看/);
  assert.equal(page.has('send'), false); assert.equal(state.sessions[0].messages.length, 0);
  assert.equal(page.calls.some(c => c.endpoint === 'send'), false);
  assert.equal(page.nodes().some(n => n.type === 'script'), false);
  backend.text('最終'); await page.settle(); assert.doesNotMatch(page.content(), /こん/);
  time = 300; await backend.finish({ preflightMs: 2, prepareMs: 10, firstTextMs: 40, modelMs: 180, saveMs: 3, hostTotalMs: 185 }); await done();
  assert.equal(state.sessions[0].messages.length, 1); assert.doesNotMatch(page.content(), /临时译文/);
  assert.equal(page.calls.filter(c => c.endpoint === 'translate').length, 1);
  assert.equal(page.calls.filter(c => c.endpoint === 'send').length, previewBeforeSend ? 0 : 1);
  await page.click('timing-' + state.sessions[0].messages[0].id);
  assert.match(page.content(), /页面就绪（客户端上报）：200 ms · 首字到达（客户端上报）：50 ms/);
  assert.match(page.content(), /模型准备10 ms/); assert.match(page.content(), /历史保存（含排队）3 ms/);
  assert.equal(state.sessions[0].timings, undefined, 'client timing never enters persisted session data');
});

for (const reason of ['truncated', 'save-error', 'bad-id', 'reasoning', 'invalid-text', 'network']) test(`stream ${reason} removes provisional UI, preserves draft and never retries/sends`, async t => {
  const backend = streamingBackend(), state = host(); state.settings.previewBeforeSend = false;
  const page = await mount(t, { state, capabilities: streamCapabilities, webFetch: args => { if (reason === 'network') throw Error('offline'); return backend.fetch(args); } });
  page.change('vrc-text', '保留'); const done = page.start('translate'); await page.settle();
  if (reason !== 'network') {
    backend.text('partial'); await page.settle();
    if (reason === 'truncated') backend.close();
    else if (reason === 'save-error') backend.fail('保存失败');
    else if (reason === 'bad-id') backend.emit({ type: 'translation-text', rpcId: 'wrong', text: 'bad' });
    else if (reason === 'reasoning') backend.emit({ type: 'reasoning', text: 'not allowed' });
    else backend.text('\u0000');
  }
  await done();
  assert.equal(page.field('vrc-text').props.value, '保留'); assert.doesNotMatch(page.content(), /partial/);
  assert.equal(page.has('send'), false); assert.equal(page.calls.filter(c => c.endpoint === 'translate').length, 1);
  assert.equal(page.calls.some(c => c.endpoint === 'send'), false); assert.equal(state.sessions[0].messages.length, 0);
  assert.equal(page.has('retry-load'), true);
});

for (const action of ['edit', 'select', 'settings', 'close', 'unmount']) test(`stream ${action} aborts carrier and cannot revive text, preview or automatic send`, async t => {
  const backend = streamingBackend(), state = host([session('translation-a'), session('translation-b')]); state.settings.previewBeforeSend = false;
  const page = await mount(t, { state, capabilities: streamCapabilities, webFetch: args => backend.fetch(args) });
  page.change('vrc-text', '原文'); const done = page.start('translate'); await page.settle();
  backend.text('partial'); await page.settle();
  if (action === 'edit') page.change('vrc-text', '新的草稿');
  else if (action === 'select') await page.select('translation-b');
  else if (action === 'unmount') page.unmount();
  else await page.click(action);
  assert.equal(backend.signal.aborted, true);
  // Non-cooperative carrier can still complete; epoch + signal reject the late frame.
  backend.text('late'); backend.close(); await done();
  assert.equal(page.calls.some(c => c.endpoint === 'send'), false);
  if (action !== 'unmount') { assert.doesNotMatch(page.content(), /late|partial/); assert.equal(page.has('send'), false); }
});

test('stream negotiation accepts legacy JSON on the same request without resubmitting', async t => {
  const page = await mount(t, { capabilities: streamCapabilities, webFetch: async ({ body, handler }) => Response.json({ type: 'server-response', rpcId: body.rpcId, result: ok(await handler('translate', body.payload)) }) });
  page.change('vrc-text', 'hi'); await page.click('translate');
  assert.equal(page.calls.filter(c => c.endpoint === 'translate').length, 1); assert.equal(page.has('send'), true);
});

test('carrier fetch is used, but a custom RPC transport never falls through to page-local fetch', async t => {
  let count = 0;
  const webFetch = async ({ body, handler }) => { count++; return Response.json({ type: 'server-response', rpcId: body.rpcId, result: ok(await handler('translate', body.payload)) }); };
  const fetchPage = await mount(t, { capabilities: streamCapabilities, transport: 'fetch', webFetch });
  fetchPage.change('vrc-text', 'hi'); await fetchPage.click('translate'); assert.equal(count, 1);
  for (const transport of [{ rpc: {} }, {}]) {
    const page = await mount(t, { capabilities: streamCapabilities, transport, webFetch });
    page.change('vrc-text', 'hi'); await page.click('translate'); assert.equal(count, 1);
    assert.equal(page.calls.filter(c => c.endpoint === 'translate').length, 1); assert.equal(page.has('send'), true);
  }
  const old = await mount(t, { webFetch }); old.change('vrc-text', 'hi'); await old.click('translate'); assert.equal(count, 1);
});

test('continuous draft edits revoke once per translation generation and submit skips redundant serial clear', async t => {
  const page = await mount(t);
  let before = page.calls.filter(c => c.endpoint === 'preview-clear').length;
  for (let i = 0; i < 50; i++) page.change('vrc-text', 'a'.repeat(i + 1));
  await page.settle(); assert.ok(page.calls.filter(c => c.endpoint === 'preview-clear').length - before <= 1);
  before = page.calls.filter(c => c.endpoint === 'preview-clear').length;
  await page.click('translate'); assert.equal(page.calls.filter(c => c.endpoint === 'preview-clear').length, before);
  for (let i = 0; i < 50; i++) page.change('vrc-text', 'b'.repeat(i + 1));
  await page.settle(); assert.equal(page.calls.filter(c => c.endpoint === 'preview-clear').length, before + 1);
  await page.click('translate'); assert.equal(page.calls.filter(c => c.endpoint === 'preview-clear').length, before + 1);
});

test('pending clear is drained before a new generation starts, not duplicated and never allowed to invalidate the new result', async t => {
  const gate = deferred(); let hold = false;
  const page = await mount(t, { rpcReply: (call, handler) => call.endpoint === 'preview-clear' && hold ? gate.promise.then(() => ok(handler(call.endpoint, call.payload))) : undefined });
  page.change('vrc-text', 'one'); await page.click('translate'); hold = true;
  const before = page.calls.filter(c => c.endpoint === 'preview-clear').length;
  page.change('vrc-text', 'two'); page.change('vrc-text', 'three'); const done = page.start('translate'); await page.settle();
  assert.equal(page.calls.filter(c => c.endpoint === 'preview-clear').length, before + 1);
  assert.equal(page.calls.filter(c => c.endpoint === 'translate').length, 1);
  hold = false; gate.resolve(); await done(); assert.equal(page.has('send'), true);
  assert.equal(page.calls.filter(c => c.endpoint === 'translate').length, 2);
});

for (const malformed of ['duplicate-final', 'text-after-final', 'invalid-utf8']) test(`stream ${malformed} never authorizes an automatic send`, async t => {
  const state = host(); state.settings.previewBeforeSend = false;
  const page = await mount(t, { state, capabilities: streamCapabilities, webFetch: async ({ body, handler }) => {
    if (malformed === 'invalid-utf8') return new Response(Uint8Array.of(0xff, 0x0a), { headers: { 'content-type': 'application/x-ndjson' } });
    const value = await handler('translate', body.payload);
    const final = { type: 'server-response', rpcId: body.rpcId, result: ok(value) };
    const extra = malformed === 'duplicate-final' ? final : { type: 'translation-text', rpcId: body.rpcId, text: 'late' };
    return new Response(JSON.stringify(final) + '\n' + JSON.stringify(extra) + '\n', { headers: { 'content-type': 'application/x-ndjson' } });
  } });
  page.change('vrc-text', 'hi'); await page.click('translate');
  assert.equal(page.calls.some(c => c.endpoint === 'send'), false); assert.equal(page.has('send'), false);
  assert.equal(page.calls.filter(c => c.endpoint === 'translate').length, 1);
  assert.equal(page.field('vrc-text').props.value, 'hi'); assert.equal(page.has('retry-load'), true);
});



const persistedTimingHost = { preflightMs: 2, prepareMs: 10, firstTextMs: 40, modelMs: 100, saveMs: 3, hostTotalMs: 105 };
function diagnosticReply(state, intercept) {
  return (call, handler) => {
    const result = intercept?.(call, handler); if (result !== undefined) return result;
    if (call.endpoint !== 'translate') return undefined;
    return handler(call.endpoint, call.payload).then(value => {
      const item = state.sessions.find(item => item.id === call.payload.sessionId).messages.at(-1);
      item.timing = { host: clone(persistedTimingHost) };
      value.session.messages.at(-1).timing = clone(item.timing);
      return ok({ ...value, messageId: item.id, timings: clone(persistedTimingHost) });
    });
  };
}
const timingCapability = ['message-timings-v1'];

test('every historical message has a visible timing entry, including legacy messages and explicit missing values', async t => {
  const old = { id: 'old', original: '原文', translation: 'translation', route: model, createdAt: '2026-01-01T00:00:00.000Z', valid: true };
  const page = await mount(t, { state: host([session('translation-a', [old])]) });
  assert.match(page.text(page.button('timing-old')), /耗时详情 · 未记录/);
  assert.equal(page.button('timing-old').props['aria-expanded'], false);
  await page.click('timing-old'); assert.match(page.content(), /此条翻译未记录分段耗时/); assert.match(page.content(), /不能从历史内容还原/);
  assert.doesNotMatch(page.content(), /模型完整返回.*0 ms/);
  await page.reopen(); assert.equal(page.has('timing-old'), true);
  assert.equal(page.calls.some(c => c.endpoint === 'translate' || c.endpoint === 'message-timing'), false);
});

test('per-message host and reported page timings survive reopening, fresh page reload, context reset and session selection', async t => {
  let time = 100;
  const state = host([session('translation-a'), session('translation-b')]);
  const reply = diagnosticReply(state, (call, handler) => {
    if (call.endpoint === 'message-timing') return handler(call.endpoint, call.payload).then(value => ok(value));
  });
  const page = await mount(t, { state, capabilities: timingCapability, rpcReply: reply, monotonic: () => time });
  for (let n = 0; n < 3; n++) {
    page.change('vrc-text', 'test ' + n); const done = page.start('translate'); time += 200; await done();
  }
  assert.equal(page.calls.filter(c => c.endpoint === 'translate').length, 3);
  assert.equal(page.calls.filter(c => c.endpoint === 'message-timing').length, 3);
  assert.equal(state.sessions[0].messages.length, 3);
  for (const item of state.sessions[0].messages) {
    assert.deepEqual(item.timing.host, persistedTimingHost); assert.equal(item.timing.client.clientTotalMs, 200);
    assert.match(page.text(page.button('timing-' + item.id)), /模型 100 ms · 页面 200 ms/);
  }
  const firstId = state.sessions[0].messages[0].id;
  await page.select('translation-b'); await page.select('translation-a'); await page.click('reset-context'); await page.reopen();
  assert.equal(page.has('timing-' + firstId), true);
  const fresh = await mount(t, { state, capabilities: timingCapability });
  await fresh.click('timing-' + firstId); assert.match(fresh.content(), /模型准备10 ms/); assert.match(fresh.content(), /页面就绪（客户端上报）：200 ms/);
  assert.equal(fresh.calls.some(c => c.endpoint === 'message-timing'), false, 'reading history never invents a new page measurement');
});

test('a failed client report is visible and only explicit timing retry writes metadata, never translates or sends again', async t => {
  const state = host(); let failReport = true;
  const page = await mount(t, { state, capabilities: timingCapability, rpcReply: diagnosticReply(state, call => call.endpoint === 'message-timing' && failReport ? fail('diagnostic disk failure') : undefined) });
  page.change('vrc-text', 'test'); await page.click('translate'); const mid = state.sessions[0].messages[0].id;
  assert.match(page.content(), /页面耗时回传失败/); assert.equal(page.has('send'), true);
  assert.equal(state.sessions[0].messages[0].timing.client, undefined);
  await page.settle(); assert.equal(page.calls.filter(c => c.endpoint === 'message-timing').length, 1);
  failReport = false; await page.click('retry-timing-' + mid); await page.settle();
  assert.ok(state.sessions[0].messages[0].timing.client); assert.doesNotMatch(page.content(), /页面耗时回传失败/);
  assert.equal(page.calls.filter(c => c.endpoint === 'message-timing').length, 2); assert.equal(page.calls.filter(c => c.endpoint === 'translate').length, 1);
  assert.equal(page.calls.some(c => c.endpoint === 'send'), false); assert.equal(page.has('send'), true);
});

test('late timing reply cannot overwrite a new session, draft, context or preview and remount reads its stored result', async t => {
  const state = host([session('translation-a'), session('translation-b')]), gate = deferred();
  const page = await mount(t, { state, capabilities: timingCapability, rpcReply: diagnosticReply(state, (call, handler) => call.endpoint === 'message-timing' ? gate.promise.then(() => handler(call.endpoint, call.payload)).then(ok) : undefined) });
  page.change('vrc-text', 'test'); await page.click('translate'); const mid = state.sessions[0].messages[0].id;
  assert.match(page.content(), /页面耗时保存中/); await page.select('translation-b'); page.change('vrc-text', 'new draft');
  gate.resolve(); await page.settle(); assert.equal(page.field('vrc-text').props.value, 'new draft'); assert.equal(page.has('timing-' + mid), false);
  assert.equal(page.has('send'), false); assert.equal(state.sessions[1].messages.length, 0);
  await page.select('translation-a'); await page.click('timing-' + mid); assert.ok(state.sessions[0].messages[0].timing.client);
});

test('the timing write does not delay automatic send and a report failure cannot convert successful translation into failure', async t => {
  const state = host(), gate = deferred(); state.settings.previewBeforeSend = false;
  const page = await mount(t, { state, capabilities: timingCapability, rpcReply: diagnosticReply(state, call => call.endpoint === 'message-timing' ? gate.promise.then(() => fail('timing only')) : undefined) });
  page.change('vrc-text', 'test'); await page.click('translate');
  assert.equal(page.calls.filter(c => c.endpoint === 'send').length, 1); assert.equal(state.sessions[0].messages.length, 1);
  assert.equal(page.field('vrc-text').props.value, ''); assert.equal(page.button('translate').props.disabled, true, 'empty input, not diagnostic busy');
  page.change('vrc-text', 'next'); assert.equal(page.button('translate').props.disabled, false);
  gate.resolve(); await page.settle(); assert.match(page.content(), /页面耗时回传失败/);
  assert.equal(page.calls.filter(c => c.endpoint === 'translate').length, 1); assert.equal(page.calls.filter(c => c.endpoint === 'send').length, 1);
});

test('stored zero timings are distinguishable from missing client/first-text timings', async t => {
  const item = { id: 'zero', original: 'test', translation: 'Hello', route: model, createdAt: '2026-01-01T00:00:00.000Z', valid: true,
    timing: { host: { preflightMs: 0, modelMs: 0, saveMs: 0, hostTotalMs: 0 } } };
  const page = await mount(t, { state: host([session('translation-a', [item])]) }); await page.click('timing-zero');
  assert.match(page.content(), /模型 0 ms · 页面未记录/); assert.match(page.content(), /模型准备未记录/); assert.match(page.content(), /历史保存（含排队）0 ms/);
});

for (const action of ['cancel-preview', 'send']) test(`preview ${action} before passive timing effect cannot erase measurement or its entry`, async t => {
  const state = host(), page = await mount(t, { state, capabilities: timingCapability, rpcReply: diagnosticReply(state) });
  page.change('vrc-text', 'test'); page.start('translate'); await tick();
  page.render(false); // Commit the message while deferring passive effects.
  const mid = state.sessions[0].messages[0].id;
  assert.equal(page.has('timing-' + mid), true, 'Host data already makes the entry visible');
  await page.click(action); await page.settle();
  assert.equal(page.calls.filter(c => c.endpoint === 'message-timing').length, 1);
  assert.ok(state.sessions[0].messages[0].timing.client);
  assert.equal(page.has('timing-' + mid), true); assert.equal(page.has('send'), false);
  assert.equal(page.calls.filter(c => c.endpoint === 'translate').length, 1);
});
