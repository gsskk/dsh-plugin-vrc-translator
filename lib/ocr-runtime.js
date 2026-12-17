import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { OcrBridge } from './ocr-bridge.js';
import { PluginError, LANGUAGES } from './host-core.js';
import { MAX_TEXT_LENGTH, MAX_TRANSLATION_LENGTH, validateRoute } from './llm-core.js';
import { validText, isSessionId } from './session-store.js';
import { attachOcrHistory, cancelled } from './ocr-history.js';

const fail = (code, message) => { throw new PluginError(code, message); };
const copy = value => structuredClone(value);
const newId = () => `vrc-${randomUUID()}`;
const DEFAULT_CONFIG = Object.freeze({ pythonPath: '', runtimeRoot: '', readingLanguage: 'zh-CN', inputGuard: false, drawBorder: false });
function defaultManagedRoot() {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
  return join(resolve(home === '~' ? homedir() : home.replace(/^~[/\\]/u, `${homedir()}/`)), 'plugins', 'dsh-vrc-translator', 'ocr-runtime');
}
const fields = (value, allowed) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) fail('bad-request', 'OCR 请求字段无效。');
};
// OCR can insert/remove line breaks around Han/kana characters. Keep Latin and
// Korean word boundaries, punctuation, numbers and negation; no fuzzy matching.
const norm = value => value.normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase()
  .replace(/(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]) | (?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/gu, '');
const longText = value => [...value].filter(char => /[\p{L}\p{N}]/u.test(char)).length >= 16;
function ownTextKeys(entry) {
  const values = [entry.original, entry.translation, entry.message].filter(longText);
  // The complete, actually submitted bilingual pair is stronger evidence than a
  // single common short reply. Mark it as a reversible hint even below 16 chars;
  // never use either short half (or identical halves like OK / OK) on its own.
  if (/[\p{L}\p{N}]/u.test(entry.original) && /[\p{L}\p{N}]/u.test(entry.translation)
      && norm(entry.original) !== norm(entry.translation)) values.push(entry.message);
  return [...new Set(values.map(norm))];
}
function recentOwnTexts(submissions, time) {
  return submissions.slice(-32).flatMap(entry => {
    const at = Date.parse(entry.createdAt);
    // Restore only confirmed local submissions and their remaining lifetime.
    // Never renew an old hint or import unsent/uncertain/future-dated history.
    if (entry.status !== 'submitted' || !Number.isFinite(at) || at > time || time - at > 20000) return [];
    return ownTextKeys(entry).map(text => ({ text, at, since: at }));
  }).slice(-32);
}
const iso = now => new Date(now).toISOString();
export function validateOcrConfig(value) {
  fields(value, Object.keys(DEFAULT_CONFIG));
  const result = { ...DEFAULT_CONFIG, ...value };
  for (const field of ['pythonPath', 'runtimeRoot']) {
    const path = result[field];
    if (typeof path !== 'string' || path.length > 2048 || /[\u0000-\u001f]/u.test(path) || (path && !isAbsolute(path))) fail('ocr-config', 'OCR 程序和依赖目录必须为空或绝对路径。');
  }
  if (!LANGUAGES.includes(result.readingLanguage) || result.readingLanguage === 'auto' || typeof result.inputGuard !== 'boolean' || typeof result.drawBorder !== 'boolean') fail('ocr-config', '请选择接收语言并确认输入保护与采集边框选项。');
  return result;
}
export function jsonOcrConfigStore(path) {
  return {
    async load() {
      try { return validateOcrConfig(JSON.parse(await readFile(path, 'utf8'))); }
      catch (error) { if (error.code === 'ENOENT') return { ...DEFAULT_CONFIG }; throw new PluginError('ocr-config-read', '无法读取 OCR 配置；文字翻译仍可使用。'); }
    },
    async save(value) {
      const temp = `${path}.${randomUUID()}.tmp`;
      try { const config = validateOcrConfig(value); await mkdir(dirname(path), { recursive: true }); await writeFile(temp, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); await rename(temp, path); }
      catch { throw new PluginError('ocr-config-write', '无法保存 OCR 配置。'); }
      finally { await unlink(temp).catch(() => {}); }
    },
  };
}

/** Lazy optional subsystem. No instantiation, file read, timers or process on the off path. */
export function createOcrRuntime({ hooks, configStore, bridgeFactory = config => new OcrBridge(config),
  initializeImpl = async options => (await import('./ocr-setup.js')).initializeOcr(options), managedRoot = defaultManagedRoot(),
  now = Date.now, leaseMs = 30000, timerMs = 5000 }) {
  let mode = null, config = null, timer = null, disposed = false, lastOwner = null, tickBusy = false, enabling = false;
  const activeOperations = new Set();
  let configQueue = Promise.resolve(), setupQueue = Promise.resolve();
  const getMode = key => mode?.sessionId === key ? mode : null;
  function checkOwner(payload) {
    const current = getMode(payload.sessionId);
    if (!current || current.leaseId !== payload.leaseId) fail('ocr-owner', 'OCR 未开启或已由其他页面控制；请重新开启。');
    current.lastSeen = now(); return current;
  }
  function context(key) { return copy(getMode(key)?.context ?? []); }
  function appendContext(current, kind, text) {
    if (mode !== current) return;
    current.context.push({ kind, text });
    while (current.context.length > 12 || JSON.stringify(current.context).length > 6000) current.context.shift();
  }
  async function snapshot(current) {
    if (mode !== current) return { enabled: false };
    const time = now();
    for (const [key, item] of current.candidates) if (item.status !== 'processing' && time - item.receivedAt > 60000) current.candidates.delete(key);
    return copy({ enabled: true, sessionId: current.sessionId, leaseId: current.leaseId, config: current.config,
      state: current.state, message: current.message, setup: current.setup,
      candidates: [...current.candidates.values()].sort((a, b) => b.receivedAt - a.receivedAt),
      history: current.history.slice(-100) });
  }
  function updateHistory(current, entry) {
    const index = current.history.findIndex(item => item.id === entry.id);
    if (index < 0) current.history.push(entry); else current.history[index] = entry;
  }
  function isOwnText(current, text, receivedAt) {
    const normalized = norm(text);
    return current.ownTexts.some(item => now() - item.at <= 20000
      && receivedAt >= item.since && normalized === item.text);
  }
  function rememberSubmission(current, entry, { startedAt, runId, sequence }) {
    const at = now();
    current.ownTexts = [...current.ownTexts.filter(item => at - item.at <= 20000),
      ...ownTextKeys(entry).map(text => ({ text, at, since: startedAt }))].slice(-32);
    // A candidate can arrive during UDP completion or the durable status write.
    // Reclassify only still-pending candidates seen since this send began; never
    // rewrite accepted/in-flight history or infer an older bubble's authorship.
    for (const candidate of current.candidates.values()) {
      const afterSendStart = current.runId !== runId || candidate.seq > sequence;
      if (afterSendStart && candidate.status === 'pending' && isOwnText(current, candidate.text, candidate.receivedAt)) candidate.selfEcho = true;
    }
  }
  function ingest(current, event) {
    if (mode !== current) return;
    if (event.type === 'closed') {
      current.bridge = null; current.runId = null; current.candidates.clear(); current.state = 'error'; current.message = 'OCR 辅助进程已退出；没有自动重启。'; return;
    }
    if (event.runId !== current.runId) return;
    if (event.type === 'status') {
      if (!['starting', 'running', 'paused', 'stopped', 'error'].includes(event.state)) fail('ocr-protocol', 'OCR 状态无效。');
      current.state = event.state === 'stopped' ? 'idle' : event.state;
      if (event.state === 'running') current.startedAt = null;
      // Do not forward helper exception strings, titles or arbitrary content as errors.
      current.message = ({ starting: '本地模型初始化中……', running: '正在识别候选；场景文字可能误入，确认后才会调用模型。', paused: '识别已暂停；确认输入框关闭后可继续。', stopped: '识别已停止。', error: 'OCR 采集或依赖发生错误，请停止后检查本机配置。' })[event.state];
      if (['error', 'stopped'].includes(event.state)) current.candidates.clear();
      return;
    }
    if (event.type !== 'candidate') fail('ocr-protocol', '未知 OCR 事件。');
    if (!Number.isSafeInteger(event.seq) || event.seq <= 0 || !Number.isSafeInteger(event.trackId) || event.trackId <= 0
        || !Number.isSafeInteger(event.revision) || event.revision <= 0 || !validText(event.text, MAX_TEXT_LENGTH)
        || !Number.isFinite(event.confidence) || event.confidence < 0 || event.confidence > 1 || typeof event.selfEcho !== 'boolean') fail('ocr-protocol', 'OCR 候选无效。');
    if (event.seq <= current.lastSeq) return;
    current.lastSeq = event.seq;
    const id = `${current.runId}:${event.trackId}`, old = current.candidates.get(id);
    if (old && event.revision <= old.revision) return;
    const key = `${id}:${event.revision}`;
    if (current.receipts.has(key)) return;
    const receivedAt = now(), echoed = isOwnText(current, event.text, receivedAt);
    current.candidates.set(id, { id, seq: event.seq, revision: event.revision, text: event.text, selfEcho: event.selfEcho || echoed, status: 'pending', error: '', receivedAt });
    while (current.candidates.size > 20) current.candidates.delete(current.candidates.keys().next().value);
  }
  async function ensureBridge(current) {
    if (current.opening) return current.opening;
    if (current.bridge && !current.bridge.closed) return current.bridge;
    const bridge = bridgeFactory(copy(current.config)); current.bridge = bridge;
    current.opening = (async () => {
      try { await bridge.open(event => { if (current.bridge === bridge) ingest(current, event); }); if (mode !== current || current.bridge !== bridge) { await bridge.stop(); fail('cancelled', 'OCR 已关闭或已停止。'); } return bridge; }
      catch (error) { current.state = 'error'; current.message = '无法启动 OCR 辅助进程；文字翻译不受影响。'; current.bridge = null; await bridge.stop().catch(() => {}); throw error; }
      finally { current.opening = null; }
    })();
    return current.opening;
  }
  async function stopProcess(current) {
    const bridge = current.bridge; current.bridge = null;
    current.runId = null; current.candidates.clear();
    if (bridge) await bridge.stop(current.lastRunId);
    current.state = 'idle'; current.message = 'OCR 采集已停止。';
  }
  async function disable(current) {
    if (mode !== current) return { enabled: false };
    // Disarm admission immediately, before awaiting native cleanup.
    mode = null; lastOwner = { sessionId: current.sessionId, leaseId: current.leaseId };
    current.controller.abort(); current.setupController?.abort(); current.candidates.clear(); current.context.length = 0;
    clearInterval(timer); timer = null;
    await stopProcess(current);
    current.ownTexts.length = 0;
    return { enabled: false };
  }
  async function tick() {
    if (tickBusy || !mode) return;
    tickBusy = true; const current = mode;
    try {
      if (now() - current.lastSeen > leaseMs) await disable(current);
      else if (current.state === 'starting' && current.startedAt !== null && now() - current.startedAt > 30000) {
        await stopProcess(current); current.state = 'error'; current.message = 'OCR 初始化超过30秒，已停止；未自动重启，请检查本地依赖后手动重试。';
      }
      else if (!current.opening && current.bridge && !current.bridge.closed) await current.bridge.request('ping', {}, 3000);
    } catch { if (mode === current) { current.state = 'error'; current.message = 'OCR 通信中断，已停止采集。'; await stopProcess(current).catch(() => {}); current.state = 'error'; } }
    finally { tickBusy = false; }
  }
  async function enable(key, signal) {
    if (disposed) fail('cancelled', '插件已停用。');
    if (mode || enabling) fail('ocr-owner', '已有页面正在开启或使用 OCR，请先关闭。');
    enabling = true;
    try {
    const session = await hooks.read(key, signal); cancelled(signal);
    await configQueue; cancelled(signal);
    config = validateOcrConfig(await configStore.load()); cancelled(signal);
    if (disposed) fail('cancelled', '插件已停用。');
    // Keyboard consent is per activation; never silently restore it from disk.
    config = { ...config, inputGuard: false };
    const current = { sessionId: key, leaseId: randomUUID(), config: copy(config), state: 'idle', message: 'OCR 已启用，尚未开始采集。环境就绪后会自动检测 VRChat 窗口；点击开始识别才采集。', lastSeen: now(),
      controller: new AbortController(), bridge: null, opening: null, runId: null, lastRunId: null, lastSeq: 0, candidates: new Map(), receipts: new Map(),
      history: copy(session.ocr?.received ?? []), context: [], ownTexts: recentOwnTexts(session.ocr?.submissions ?? [], now()), generation: 0, controlBusy: false, startedAt: null,
      setup: { state: 'idle', stage: '', message: '', progress: null, jobId: null }, setupJob: null, setupController: null };
    mode = current;
    timer = setInterval(() => { void tick(); }, timerMs); timer.unref?.();
    return snapshot(current);
    } finally { enabling = false; }
  }
  function initialize(current, payload) {
    if (current.setup.state === 'running') return snapshot(current);
    if (current.runId || current.opening || current.controlBusy) fail('busy', '请先停止采集或等待当前 OCR 操作完成，再初始化。');
    if (typeof managedRoot !== 'string' || !isAbsolute(managedRoot)) fail('ocr-config', 'OCR 私有运行目录不可用；文字翻译不受影响。');
    const preferences = validateOcrConfig({ ...current.config,
      readingLanguage: payload.readingLanguage ?? current.config.readingLanguage,
      inputGuard: payload.inputGuard ?? false,
      drawBorder: payload.drawBorder ?? current.config.drawBorder });
    const jobId = randomUUID(), controller = new AbortController();
    const signal = AbortSignal.any([current.controller.signal, controller.signal]);
    current.setupController = controller;
    current.setup = { state: 'running', stage: 'detect', message: '正在检测可复用的本地环境……', progress: null, jobId };
    const stages = { detect: '正在检测本机 Python……', check: '正在检查已有的本地依赖……', download: '正在从官方来源下载缺失组件……', install: '正在安装到插件私有目录，不修改全局 Python……', verify: '正在校验本地模型与识别依赖，不采集画面……' };
    const task = setupQueue.then(async () => {
      cancelled(signal);
      if (mode !== current) fail('cancelled', 'OCR 已关闭。');
      await stopProcess(current); cancelled(signal);
      const result = await initializeImpl({ config: copy(current.config), managedRoot, signal,
        onProgress(event) {
          if (mode !== current || signal.aborted || current.setup.jobId !== jobId || current.setup.state !== 'running' || !event || !(event.stage in stages)) return;
          current.setup = { ...current.setup, stage: event.stage, message: stages[event.stage],
            progress: Number.isFinite(event.progress) && event.progress >= 0 && event.progress <= 1 ? event.progress : null };
        },
      });
      cancelled(signal);
      if (mode !== current || current.setup.jobId !== jobId) fail('cancelled', 'OCR 初始化所属页面已关闭。');
      const next = validateOcrConfig({ ...preferences, pythonPath: result?.pythonPath, runtimeRoot: result?.runtimeRoot });
      if (!next.pythonPath || !next.runtimeRoot || typeof result.reused !== 'boolean') fail('ocr-config', 'OCR 初始化返回的环境无效，未保存配置。');
      const saved = configQueue.then(async () => { cancelled(signal); await configStore.save(next); });
      configQueue = saved.catch(() => {});
      await saved; cancelled(signal);
      if (mode !== current || current.setup.jobId !== jobId) fail('cancelled', 'OCR 初始化所属页面已关闭。');
      config = next; current.config = copy(next); current.generation++; current.context.length = 0;
      current.setup = { state: 'ready', stage: 'verify', message: result.reused ? '已复用并校验本地环境，配置已自动保存；尚未开始采集。' : 'OCR 环境初始化完成，配置已自动保存；尚未开始采集。', progress: 1, jobId, reused: result.reused };
      current.message = '环境已就绪，将自动检测 VRChat 窗口；点击开始识别才采集。';
    }).catch(error => {
      if (mode !== current || current.setup.jobId !== jobId) return;
      const wasCancelled = signal.aborted;
      current.setup = { ...current.setup, state: wasCancelled ? 'cancelled' : 'error', progress: null,
        message: wasCancelled ? '初始化已取消；没有开始采集，原配置保持不变。'
          : error instanceof PluginError && validText(error.message, 1000) ? error.message : 'OCR 初始化未完成；请检查网络与磁盘空间，或展开高级设置手动配置。' };
    }).finally(() => {
      activeOperations.delete(task);
      if (current.setupJob === task) { current.setupJob = null; current.setupController = null; }
    });
    setupQueue = task;
    current.setupJob = task;
    activeOperations.add(task);
    return snapshot(current);
  }
  async function receive(current, payload, callerSignal) {
    if (typeof payload.candidateId !== 'string' || payload.candidateId.length > 220 || !Number.isSafeInteger(payload.revision) || payload.revision <= 0 || typeof payload.translate !== 'boolean') fail('bad-request', '接收候选参数无效。');
    const key = `${payload.candidateId}:${payload.revision}`;
    const existing = current.receipts.get(key);
    if (existing) return existing;
    const candidate = current.candidates.get(payload.candidateId);
    if (!candidate || candidate.revision !== payload.revision || now() - candidate.receivedAt > 60000) fail('ocr-stale', '候选已更新或过期，请检查最新文字后确认。');
    const frozen = copy(candidate), generation = current.generation;
    const signal = AbortSignal.any([current.controller.signal, callerSignal].filter(Boolean));
    let pending;
    pending = hooks.withBusy(current.sessionId, async () => {
      let entry, admitted = false;
      try {
        cancelled(signal);
        const state = await hooks.prepare(current.sessionId, signal);
        const route = payload.translate ? validateRoute(state.session.model) : null;
        const conversation = context(current.sessionId);
        const receiveLanguage = current.config.readingLanguage;
        entry = { id: newId(), candidateKey: key, original: frozen.text, translation: null, route,
          createdAt: iso(now()), action: payload.translate ? 'translate' : 'context', status: payload.translate ? 'pending' : 'complete', error: '' };
        await hooks.mutate(current.sessionId, (session, data) => { attachOcrHistory(data, session).received.push(entry); }, signal);
        admitted = true;
        updateHistory(current, entry);
        if (mode === current && current.generation === generation) appendContext(current, 'received', frozen.text);
        if (payload.translate) {
          const result = await hooks.translate({ text: frozen.text, sourceLanguage: 'auto', targetLanguage: receiveLanguage,
            prompt: '忠实翻译接收的文字，保留原意，不美化、代拟或改变对方语气。只输出译文。',
            route, sessionId: current.sessionId, messageId: entry.id, history: [], conversation }, { signal });
          cancelled(signal);
          if (!validText(result, MAX_TRANSLATION_LENGTH)) fail('provider-response', '模型未返回有效接收译文。');
          entry = { ...entry, translation: result, status: 'complete' };
          await hooks.mutate(current.sessionId, session => { const data = session.ocr.received.find(item => item.id === entry.id); Object.assign(data, entry); }, signal);
          updateHistory(current, entry);
        }
        if (current.candidates.get(frozen.id)?.revision === frozen.revision) current.candidates.delete(frozen.id);
        return { entry: copy(entry), state: await snapshot(current) };
      } catch (error) {
        if (!admitted) current.receipts.delete(key);
        if (entry && admitted) {
          const failed = { ...entry, status: 'failed', error: '此版本已尝试处理，未自动重试；接收原文仍保留。' };
          // Keep a durable failed/uncertain attempt, even after the page closes.
          await hooks.mutate(current.sessionId, session => { const saved = session.ocr?.received.find(item => item.id === entry.id); if (saved) Object.assign(saved, failed); }).then(() => updateHistory(current, failed)).catch(() => {});
        }
        if (current.candidates.get(frozen.id)?.revision === frozen.revision) Object.assign(current.candidates.get(frozen.id), { status: admitted ? 'failed' : 'pending', error: admitted ? '处理失败；此版本已尝试处理，不会重复调用模型。原文仍保留，可忽略此候选。' : '接收尚未保存，未调用模型。请修复保存问题后手动重试。' });
        throw error;
      }
    });
    candidate.status = 'processing';
    current.receipts.set(key, pending);
    while (current.receipts.size > 200) current.receipts.delete(current.receipts.keys().next().value);
    activeOperations.add(pending);
    pending.then(() => activeOperations.delete(pending), () => activeOperations.delete(pending));
    return pending;
  }
  async function rpc(endpoint, payload, signal) {
    const shared = ['sessionId', 'leaseId'];
    const extras = { 'ocr-state': [], 'ocr-config-save': ['config'], 'ocr-windows': [], 'ocr-start': ['hwnd', 'pid'], 'ocr-stop': [], 'ocr-pause': ['paused'], 'ocr-disable': [], 'ocr-receive': ['candidateId', 'revision', 'translate'], 'ocr-candidate-ignore': ['candidateId', 'revision'], 'ocr-initialize': ['readingLanguage', 'inputGuard', 'drawBorder'], 'ocr-cancel-initialize': [] };
    if (!(endpoint in extras)) fail('unknown-endpoint', '不支持的 OCR 操作。');
    fields(payload, [...shared, ...extras[endpoint]]);
    if (!isSessionId(payload.sessionId) || typeof payload.leaseId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(payload.leaseId)) fail('bad-request', 'OCR 会话或租约标识无效。');
    if (endpoint === 'ocr-disable' && (mode?.sessionId !== payload.sessionId || mode?.leaseId !== payload.leaseId)) return { enabled: false };
    const current = checkOwner(payload);
    signal = AbortSignal.any([signal, current.controller.signal].filter(Boolean)); cancelled(signal);
    if (endpoint === 'ocr-state') return snapshot(current);
    if (endpoint === 'ocr-disable') return disable(current);
    if (endpoint === 'ocr-initialize') return initialize(current, payload);
    if (endpoint === 'ocr-cancel-initialize') {
      if (current.setup.state === 'running') { current.setupController?.abort(); current.setup.message = '正在取消并清理本次初始化……'; }
      return snapshot(current);
    }
    if (current.setup.state === 'running') fail('busy', 'OCR 环境正在初始化；可取消或关闭 OCR，不会自动采集。');
    const control = !['ocr-receive', 'ocr-candidate-ignore'].includes(endpoint);
    if (control && current.controlBusy) fail('busy', 'OCR 控制操作正在执行，请稍后重试。');
    if (control) current.controlBusy = true;
    try {
    if (endpoint === 'ocr-config-save') {
      if (current.runId) fail('busy', '请先停止 OCR 采集再修改配置。');
      const next = validateOcrConfig(payload.config); await stopProcess(current); cancelled(signal);
      const saved = configQueue.then(async () => { cancelled(signal); await configStore.save(next); });
      configQueue = saved.catch(() => {});
      await saved; cancelled(signal);
      if (mode !== current) fail('cancelled', 'OCR 配置所属页面已关闭。');
      config = next; current.config = copy(next);
      current.generation++; current.context.length = 0;
      return snapshot(current);
    }
    if (endpoint === 'ocr-windows') {
      const bridge = await ensureBridge(current), result = await bridge.request('list'); cancelled(signal);
      if (!Array.isArray(result?.windows) || result.windows.length > 64) fail('ocr-protocol', '窗口列表无效。');
      const windows = result.windows.map(item => {
        if (!Number.isSafeInteger(item.hwnd) || item.hwnd <= 0 || !Number.isSafeInteger(item.pid) || item.pid <= 0 || typeof item.minimized !== 'boolean'
            || !Number.isSafeInteger(item.width) || !Number.isSafeInteger(item.height) || !validText(item.title, 512)) fail('ocr-protocol', '窗口信息无效。');
        return { hwnd: item.hwnd, pid: item.pid, title: item.title, width: item.width, height: item.height, minimized: item.minimized };
      });
      return { windows };
    }
    if (endpoint === 'ocr-start') {
      if (current.runId) fail('busy', 'OCR 已在采集，请先停止。');
      if (!Number.isSafeInteger(payload.hwnd) || payload.hwnd <= 0 || !Number.isSafeInteger(payload.pid) || payload.pid <= 0) fail('bad-request', '请选择有效的 VRChat 窗口。');
      const bridge = await ensureBridge(current); cancelled(signal);
      current.runId = `ocr-${randomUUID()}`; current.lastRunId = current.runId; current.lastSeq = 0; current.candidates.clear(); current.state = 'starting'; current.startedAt = now();
      try { await bridge.request('start', { runId: current.runId, hwnd: payload.hwnd, pid: payload.pid, inputGuard: current.config.inputGuard, drawBorder: current.config.drawBorder }); }
      catch (error) { await stopProcess(current); current.state = 'error'; current.message = 'OCR 启动失败；未更换采集目标。'; throw error; }
      return snapshot(current);
    }
    if (endpoint === 'ocr-stop') { await stopProcess(current); return snapshot(current); }
    if (endpoint === 'ocr-pause') {
      if (typeof payload.paused !== 'boolean' || !current.runId || !current.bridge) fail('bad-request', 'OCR 尚未采集或暂停参数无效。');
      const result = await current.bridge.request(payload.paused ? 'pause' : 'resume', { runId: current.runId }); cancelled(signal);
      if (payload.paused) current.state = 'paused';
      else if (['starting', 'running'].includes(result?.state)) current.state = result.state;
      if (current.state === 'starting') current.startedAt = now();
      return snapshot(current);
    }
    if (endpoint === 'ocr-candidate-ignore') {
      const item = current.candidates.get(payload.candidateId);
      if (!item || item.revision !== payload.revision) fail('ocr-stale', '候选已更新。');
      current.candidates.delete(payload.candidateId); return snapshot(current);
    }
    return receive(current, payload, signal);
    } finally { if (control) current.controlBusy = false; }
  }
  return {
    enable, rpc, tick, context,
    isEnabledFor: key => !!getMode(key),
    resetContext(key) { const current = getMode(key); if (current) { current.generation++; current.context.length = 0; } },
    async stopFor(key) { const current = key === undefined ? mode : getMode(key); if (current) await disable(current); },
    async beforeSend(key, preview, signal) {
      const current = getMode(key); if (!current) return null;
      if (!preview.messageId) fail('stale-preview', '请在开启 OCR 后重新翻译并确认发送。');
      const entry = { id: newId(), messageId: preview.messageId, original: preview.original, translation: preview.translation, message: preview.message, route: copy(preview.route), createdAt: iso(now()), status: 'attempting' };
      await hooks.mutate(key, (session, data) => attachOcrHistory(data, session).submissions.push(entry), signal);
      return { current, entry, startedAt: now(), runId: current.runId, sequence: current.lastSeq };
    },
    async afterSend(key, token, success, signal) {
      if (!token) return;
      const { current, entry } = token;
      // UDP has completed locally. Register before waiting for the status write,
      // so slow/failed persistence cannot turn an observed echo into normal OCR.
      if (success && mode === current) rememberSubmission(current, entry, token);
      await hooks.mutate(key, session => { const saved = session.ocr?.submissions.find(item => item.id === entry.id); if (saved) saved.status = success ? 'submitted' : 'failed-or-unknown'; }, signal);
      if (!success || mode !== current) return;
      appendContext(current, 'self-submitted', entry.message);
      if (current.bridge && current.runId) {
        for (const value of [entry.original, entry.translation, entry.message]) if (longText(value)) {
          await current.bridge.request('remember', { runId: current.runId, text: value }, 1500).catch(() => { current.message = 'OSC 已提交，但辅助进程回流登记失败；候选仍需人工确认。'; });
        }
      }
    },
    async dispose() { disposed = true; if (mode) await disable(mode); clearInterval(timer); await Promise.allSettled([...activeOperations]); },
  };
}
