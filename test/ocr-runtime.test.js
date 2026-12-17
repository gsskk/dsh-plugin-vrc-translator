import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntime } from '../lib/host-runtime.js';
import { emptySessions, validateSessions } from '../lib/session-store.js';
import { DEFAULT_SETTINGS } from '../lib/llm-core.js';
import { validateOcrConfig } from '../lib/ocr-runtime.js';

// Every dependency is in memory. No child process, screen capture, model API,
// socket, filesystem settings store, or real UDP transport is used in this file.
const clone = value => structuredClone(value);
const configDefaults = { pythonPath: '', runtimeRoot: '', readingLanguage: 'zh-CN', inputGuard: false, drawBorder: false };
const route = { provider: 'fake', model: 'local-test-model' };
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
async function turns() { for (let index = 0; index < 80; index++) await Promise.resolve(); }
async function until(predicate, label = 'expected asynchronous checkpoint') {
  for (let index = 0; index < 500; index++) { if (predicate()) return; await Promise.resolve(); }
  assert.ok(predicate(), label);
}
function memoryStore(initial) {
  let saved = clone(initial);
  const store = {
    loads: 0, saves: 0, beforeLoad: null, beforeSave: null,
    async load() { store.loads++; await store.beforeLoad?.(); return clone(saved); },
    async save(value) { store.saves++; await store.beforeSave?.(clone(value), store.saves); saved = clone(value); },
    value: () => clone(saved),
  };
  return store;
}
class FakeBridge {
  constructor(config, options = {}) {
    this.config = clone(config); this.options = options; this.closed = false; this.opened = false;
    this.calls = []; this.stops = 0; this.sequence = 0; this.runId = null; this.onEvent = () => {};
  }
  async open(callback) {
    this.onEvent = callback;
    await this.options.open?.(this);
    if (this.closed) throw new Error('fake bridge was cancelled before readiness');
    this.opened = true;
  }
  async request(type, payload = {}) {
    if (!this.opened || this.closed) throw new Error('fake bridge not ready');
    this.calls.push({ type, payload: clone(payload) });
    if (type === 'start') { this.runId = payload.runId; this.sequence = 0; }
    const override = await this.options.request?.(type, payload, this);
    if (override !== undefined) return override;
    if (type === 'list') return { windows: [{ hwnd: 100, pid: 200, title: 'VRChat', width: 1280, height: 720, minimized: false }] };
    if (type === 'start') this.emit({ type: 'status', runId: this.runId, state: 'running' });
    else if (type === 'pause' || type === 'resume') this.emit({ type: 'status', runId: this.runId, state: type === 'pause' ? 'paused' : 'running' });
    else assert.ok(['ping', 'remember', 'stop'].includes(type), `known fake command: ${type}`);
    return {};
  }
  async stop() { this.stops++; this.closed = true; await this.options.stop?.(this); this.emit({ type: 'closed' }); }
  emit(event) { this.onEvent({ v: 1, ...event }); }
  candidate(text = 'A visible incoming sentence.', extra = {}) {
    this.emit({ type: 'candidate', runId: this.runId, seq: ++this.sequence, trackId: 1, revision: 1,
      text, confidence: 0.98, selfEcho: false, ...extra });
  }
}
function setup(t, { translate, send, bridge, timerMs = 3600000, leaseMs = 30000, now, initialSessions = emptySessions() } = {}) {
  const sessions = memoryStore(initialSessions), settings = memoryStore({ ...DEFAULT_SETTINGS }), config = memoryStore({ ...configDefaults });
  const calls = [], sent = [], bridges = [], cleanupGates = [];
  let clock = Date.parse('2026-01-01T00:00:00.000Z');
  const runtime = createRuntime({ llm: {}, agentDefaultModel: { currentSelection: () => clone(route) } }, {
    sessionStore: sessions, store: settings, now: now ?? (() => clock),
    translateImpl: async (_llm, request, options) => {
      calls.push({ request: clone(request), signal: options?.signal });
      return translate ? translate(request, options, calls.length) : 'Hello';
    },
    sendOscImpl: async (message, port, options) => { sent.push({ message, port, signal: options?.signal }); await send?.(message, port, options); },
    ocrOptions: { configStore: config, timerMs, leaseMs, bridgeFactory: value => { const item = new FakeBridge(value, bridge); bridges.push(item); return item; } },
  });
  t.after(async () => { for (const gate of cleanupGates) gate.resolve(); await runtime.dispose(); });
  const raw = (endpoint, payload = {}, signal) => runtime.rpc(endpoint, payload, signal);
  const rpc = async (endpoint, payload = {}, signal) => { const result = await raw(endpoint, payload, signal); assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
  const create = async () => (await rpc('session-create')).session;
  const enable = async sessionId => {
    const snapshot = await rpc('ocr-enable', { sessionId });
    return { sessionId, leaseId: snapshot.leaseId };
  };
  const start = async owner => { await rpc('ocr-windows', owner); await rpc('ocr-start', { ...owner, hwnd: 100, pid: 200 }); return bridges.at(-1); };
  const state = owner => rpc('ocr-state', owner);
  const receive = async (owner, candidate, translate = true) => rpc('ocr-receive', { ...owner, candidateId: candidate.id, revision: candidate.revision, translate });
  const outgoing = (sessionId, text = '自己输入的一句话') => rpc('translate', { sessionId, text });
  return { runtime, raw, rpc, create, enable, start, state, receive, outgoing, sessions, settings, config, calls, sent, bridges,
    releaseOnCleanup(...gates) { cleanupGates.push(...gates); },
    advance(milliseconds) { clock += milliseconds; }, saved: id => sessions.value().sessions.find(item => item.id === id) };
}
async function oneCandidate(f, owner, text = 'A visible incoming sentence.', extra = {}) {
  f.bridges.at(-1).candidate(text, extra);
  const value = await f.state(owner);
  const candidate = value.candidates.find(item => item.id.endsWith(`:${extra.trackId ?? 1}`)
    && item.text === text && item.revision === (extra.revision ?? 1));
  assert.ok(candidate, 'newly emitted fake candidate is visible');
  return candidate;
}

test('OCR off never reads configuration or creates a helper; v2 storage and exact model request shape stay original', async t => {
  const f = setup(t), session = await f.create();
  const first = await f.outgoing(session.id, '第一句');
  await f.outgoing(session.id, '第二句');
  assert.equal(f.config.loads, 0); assert.equal(f.config.saves, 0); assert.equal(f.bridges.length, 0);
  assert.equal(f.sessions.value().version, 2); assert.equal(Object.hasOwn(f.saved(session.id), 'ocr'), false);
  assert.deepEqual(Object.keys(f.calls[0].request).sort(), ['history', 'messageId', 'prompt', 'route', 'sessionId', 'sourceLanguage', 'targetLanguage', 'text']);
  assert.equal(Object.hasOwn(f.calls[1].request, 'conversation'), false);
  assert.deepEqual(f.calls[1].request.history, [{ id: first.session.messages[0].id, original: '第一句', translation: 'Hello', route }]);
  for (const endpoint of ['ocr-state', 'ocr-windows', 'ocr-start']) assert.equal((await f.raw(endpoint, { sessionId: session.id, leaseId: 'fake' })).ok, false);
  assert.equal(f.config.loads, 0); assert.equal(f.bridges.length, 0);
});

test('explicit enable is process-free; only window discovery opens helper, and candidates never invoke model automatically', async t => {
  const f = setup(t), session = await f.create(), owner = await f.enable(session.id);
  assert.equal(f.config.loads, 1); assert.equal(f.bridges.length, 0); assert.equal(f.sessions.value().version, 2);
  const windows = await f.rpc('ocr-windows', owner);
  assert.equal(f.bridges.length, 1); assert.equal(windows.windows[0].title, 'VRChat');
  assert.equal(f.bridges[0].calls.some(call => call.type === 'start'), false);
  await f.rpc('ocr-start', { ...owner, hwnd: 100, pid: 200 });
  const candidate = await oneCandidate(f, owner, 'World sign that might not be a real chat bubble');
  assert.match(candidate.text, /World sign/); assert.equal(f.calls.length, 0); assert.equal(f.sent.length, 0);
  assert.equal(f.sessions.value().version, 2); assert.equal(Object.hasOwn(f.saved(session.id), 'ocr'), false);
});

test('omitted capture border defaults off and non-boolean border values are rejected', () => {
  const { drawBorder, ...options } = configDefaults;
  assert.equal(validateOcrConfig(options).drawBorder, false);
  assert.equal(validateOcrConfig({ ...options, drawBorder: true }).drawBorder, true);
  for (const value of [null, 0, 1, 'false', [], {}]) assert.throws(() => validateOcrConfig({ ...options, drawBorder: value }));
});

test('capture starts borderless by default and forwards an explicitly saved border choice on the next run', async t => {
  const f = setup(t), owner = await f.enable((await f.create()).id);
  assert.equal((await f.state(owner)).config.drawBorder, false);
  let bridge = await f.start(owner);
  assert.equal(bridge.calls.find(call => call.type === 'start').payload.drawBorder, false);
  await f.rpc('ocr-stop', owner);
  await f.rpc('ocr-config-save', { ...owner, config: { ...configDefaults, drawBorder: true } });
  bridge = await f.start(owner);
  assert.equal(bridge.calls.find(call => call.type === 'start').payload.drawBorder, true);
  assert.equal(f.config.value().drawBorder, true);
  assert.equal(f.calls.length, 0); assert.equal(f.sent.length, 0);
});

test('manual long receive translates once; duplicate concurrent and completed RPCs reuse one durable result, never OSC', async t => {
  const gate = deferred(), f = setup(t, { translate: async () => { await gate.promise; return '长译文'.repeat(100); } }); f.releaseOnCleanup(gate);
  const session = await f.create(), owner = await f.enable(session.id); await f.start(owner);
  const text = 'A long incoming paragraph. '.repeat(60), candidate = await oneCandidate(f, owner, text);
  const payload = { ...owner, candidateId: candidate.id, revision: candidate.revision, translate: true };
  const first = f.raw('ocr-receive', payload), second = f.raw('ocr-receive', payload);
  await until(() => f.calls.length === 1, 'one fake model invocation');
  assert.equal(f.sessions.value().version, 3); assert.equal(f.saved(session.id).ocr.received[0].status, 'pending');
  gate.resolve(); const [a, b] = await Promise.all([first, second]);
  assert.equal(a.ok, true); assert.equal(b.ok, true); assert.equal(a.value.entry.id, b.value.entry.id);
  assert.equal(a.value.entry.original, text); assert.ok(a.value.entry.translation.length > 144);
  assert.equal(f.calls[0].request.sourceLanguage, 'auto'); assert.equal(f.calls[0].request.targetLanguage, 'zh-CN');
  assert.deepEqual(f.calls[0].request.history, []); assert.deepEqual(f.calls[0].request.conversation, []);
  assert.equal((await f.rpc('ocr-receive', payload)).entry.id, a.value.entry.id);
  assert.equal(f.calls.length, 1); assert.equal(f.sent.length, 0); assert.equal(f.saved(session.id).messages.length, 0);
  assert.equal(f.saved(session.id).ocr.received.length, 1); assert.equal(f.saved(session.id).ocr.received[0].status, 'complete');
  assert.equal((await f.state(owner)).candidates.length, 0);
});

test('only accepted reference and actual local submission enter OCR context; off restores exact ordinary history path', async t => {
  const f = setup(t), session = await f.create();
  await f.outgoing(session.id, '未发送试译');
  const owner = await f.enable(session.id); await f.start(owner);
  const rejected = await oneCandidate(f, owner, 'Unconfirmed world label');
  await f.outgoing(session.id, '开启后但仍未发送的试译');
  assert.deepEqual(f.calls.at(-1).request.conversation, []);
  const accepted = await oneCandidate(f, owner, 'Accepted reference sentence', { trackId: 2 });
  await f.receive(owner, accepted, false);
  assert.equal(f.calls.length, 2, 'context-only admission has zero model calls');
  const own = await f.outgoing(session.id, '这是之后实际要发送的话');
  assert.deepEqual(f.calls.at(-1).request.conversation, [{ kind: 'received', text: accepted.text }]);
  assert.deepEqual(f.calls.at(-1).request.history, []);
  await f.rpc('send', { sessionId: session.id, previewId: own.preview.id });
  const third = await oneCandidate(f, owner, 'Another accepted incoming message', { trackId: 3 });
  await f.receive(owner, third, true);
  assert.deepEqual(f.calls.at(-1).request.conversation, [
    { kind: 'received', text: accepted.text }, { kind: 'self-submitted', text: own.preview.message },
  ]);
  assert.equal(JSON.stringify(f.calls.at(-1).request.conversation).includes(rejected.text), false);
  const originalHistory = f.saved(session.id).messages.map(({ id, original, translation, route }) => ({ id, original, translation, route }));
  await f.rpc('ocr-disable', owner); await f.outgoing(session.id, '回到原文字翻译流程');
  const request = f.calls.at(-1).request;
  assert.equal(Object.hasOwn(request, 'conversation'), false); assert.deepEqual(request.history, originalHistory);
});

test('confirmed send has durable attempting/submitted ledger and automatic long-text replay hints, never resend', async t => {
  const f = setup(t), session = await f.create(), owner = await f.enable(session.id), bridge = await f.start(owner);
  let sawAttempt = false;
  f.sessions.beforeSave = async next => { if (next.sessions[0].ocr?.submissions.at(-1)?.status === 'attempting') sawAttempt = true; };
  const own = await f.outgoing(session.id, 'This is my sufficiently long original message.');
  await f.rpc('send', { sessionId: session.id, previewId: own.preview.id });
  assert.equal(sawAttempt, true); assert.equal(f.sent.length, 1);
  const ledger = f.saved(session.id).ocr.submissions[0];
  assert.equal(ledger.status, 'submitted'); assert.equal(ledger.message, own.preview.message); assert.equal(ledger.messageId, own.session.messages[0].id);
  const remembered = bridge.calls.filter(call => call.type === 'remember').map(call => call.payload.text);
  assert.ok(remembered.includes(own.preview.original)); assert.ok(remembered.includes(own.preview.message));
  const echo = await oneCandidate(f, owner, own.preview.message);
  assert.equal(echo.selfEcho, true); assert.equal(f.calls.length, 1, 'echo stays a manual candidate');
  assert.equal((await f.raw('send', { sessionId: session.id, previewId: own.preview.id })).ok, false);
  assert.equal(f.sent.length, 1);
});

test('submitted short CJK bilingual pair is an echo hint despite OCR spaces; short halves and changed content stay normal', async t => {
  const original = '这是另一句话', translation = 'これは別の文です。';
  const f = setup(t, { translate: async () => translation }), session = await f.create(), owner = await f.enable(session.id);
  await f.start(owner);
  const own = await f.outgoing(session.id, original);
  assert.ok([...own.preview.message].filter(char => /[\p{L}\p{N}]/u.test(char)).length < 16, 'exact reported regression is below the old threshold');
  await f.rpc('send', { sessionId: session.id, previewId: own.preview.id });
  let trackId = 0;
  for (const text of [own.preview.message, `${original} ${translation}`, `${original}${translation}`, '这 是 另 一 句 话\nこ れ は 別 の 文 で す。']) {
    assert.equal((await oneCandidate(f, owner, text, { trackId: ++trackId })).selfEcho, true, text);
  }
  for (const text of [original, translation, '这不是另一句话 これは別の文です。', '这是另一句话 これは別の文です！', '这是另一句话2 これは別の文です。']) {
    assert.equal((await oneCandidate(f, owner, text, { trackId: ++trackId })).selfEcho, false, text);
  }
  assert.equal(f.calls.length, 1); assert.equal(f.sent.length, 1);
  assert.equal(f.saved(session.id).ocr.received.length, 0, 'echo detection neither accepts nor translates text');
});

test('short bilingual echo hints require an actual send, distinct halves and an unexpired registration', async t => {
  const f = setup(t, { translate: async request => request.text === 'OK' ? 'OK' : 'Hello' });
  const session = await f.create(), owner = await f.enable(session.id); await f.start(owner);
  const draft = await f.outgoing(session.id, '你好');
  assert.equal((await oneCandidate(f, owner, draft.preview.message, { trackId: 1 })).selfEcho, false, 'unsent preview is not registered');
  await f.rpc('send', { sessionId: session.id, previewId: draft.preview.id });
  assert.equal((await f.state(owner)).candidates.find(item => item.text === draft.preview.message).selfEcho, false, 'preexisting bubble in the same millisecond is not retroactively claimed');
  assert.equal((await oneCandidate(f, owner, '你好\nHello', { trackId: 2 })).selfEcho, true);
  for (const [index, text] of ['你好', 'Hello', 'OK\nOK'].entries()) {
    assert.equal((await oneCandidate(f, owner, text, { trackId: index + 3 })).selfEcho, false);
  }
  const identical = await f.outgoing(session.id, 'OK');
  await f.rpc('send', { sessionId: session.id, previewId: identical.preview.id });
  assert.equal((await oneCandidate(f, owner, identical.preview.message, { trackId: 6 })).selfEcho, false, 'duplicated common short reply is insufficient evidence');
  f.advance(20001);
  assert.equal((await oneCandidate(f, owner, draft.preview.message, { trackId: 7 })).selfEcho, false, 'echo matching is time bounded');
});

test('echo normalization preserves Latin word boundaries, punctuation, numbers and negation', async t => {
  const original = 'I cannot go 10', translation = 'Je ne peux pas';
  const f = setup(t, { translate: async () => translation }), session = await f.create(), owner = await f.enable(session.id); await f.start(owner);
  const own = await f.outgoing(session.id, original);
  await f.rpc('send', { sessionId: session.id, previewId: own.preview.id });
  assert.equal((await oneCandidate(f, owner, 'I CANNOT GO 10\r\n Je ne peux\n pas', { trackId: 1 })).selfEcho, true);
  for (const [index, text] of ['I can not go 10', 'I cannot go 11', 'I can go 10', 'I cannot go 10!'].entries()) {
    assert.equal((await oneCandidate(f, owner, `${text}\n${translation}`, { trackId: index + 2 })).selfEcho, false);
  }
});

test('echo normalization does not erase meaningful Korean word boundaries', async t => {
  const f = setup(t, { translate: async () => 'Father is in the room.' }), session = await f.create(), owner = await f.enable(session.id); await f.start(owner);
  const own = await f.outgoing(session.id, '아버지가 방에');
  await f.rpc('send', { sessionId: session.id, previewId: own.preview.id });
  assert.equal((await oneCandidate(f, owner, own.preview.message)).selfEcho, true);
  assert.equal((await oneCandidate(f, owner, `아버지 가방에\n${own.preview.translation}`, { trackId: 2 })).selfEcho, false);
});

test('echo arriving during UDP completion is reclassified before the submitted ledger write completes', async t => {
  const sendGate = deferred(), saveGate = deferred();
  const f = setup(t, { translate: async () => 'これは別の文です。', send: async () => sendGate.promise }); f.releaseOnCleanup(sendGate, saveGate);
  const session = await f.create(), owner = await f.enable(session.id); await f.start(owner);
  let savingSubmitted = false;
  f.sessions.beforeSave = async next => { if (next.sessions[0].ocr?.submissions.at(-1)?.status === 'submitted') { savingSubmitted = true; await saveGate.promise; } };
  const own = await f.outgoing(session.id, '这是另一句话');
  const sending = f.raw('send', { sessionId: session.id, previewId: own.preview.id });
  await until(() => f.sent.length === 1);
  const early = await oneCandidate(f, owner, own.preview.message);
  assert.equal(early.selfEcho, false, 'unconfirmed transport is not assumed successful');
  sendGate.resolve();
  await until(() => savingSubmitted, 'status save is waiting');
  assert.equal((await f.state(owner)).candidates.find(item => item.id === early.id).selfEcho, true, 'pending race candidate is folded immediately');
  assert.equal((await oneCandidate(f, owner, own.preview.message, { trackId: 2 })).selfEcho, true, 'new events match during the blocked status write');
  saveGate.resolve(); assert.equal((await sending).ok, true);
  assert.equal(f.sent.length, 1); assert.equal(f.calls.length, 1);
});

test('successful UDP still registers echoes when the submitted ledger write fails, without permitting a resend', async t => {
  const f = setup(t, { translate: async () => 'これは別の文です。' }), session = await f.create(), owner = await f.enable(session.id); await f.start(owner);
  f.sessions.beforeSave = async next => { if (next.sessions[0].ocr?.submissions.at(-1)?.status === 'submitted') throw new Error('fake status write failure'); };
  const own = await f.outgoing(session.id, '这是另一句话'), payload = { sessionId: session.id, previewId: own.preview.id };
  assert.equal((await f.raw('send', payload)).ok, false);
  assert.equal((await oneCandidate(f, owner, own.preview.message)).selfEcho, true);
  assert.equal((await f.raw('send', payload)).ok, false); assert.equal(f.sent.length, 1);
  assert.equal(f.saved(session.id).ocr.submissions[0].status, 'attempting');
});

test('host echo matching survives helper restart and remains manually reviewable', async t => {
  const f = setup(t, { translate: async () => 'これは別の文です。' }), session = await f.create(), owner = await f.enable(session.id);
  const own = await f.outgoing(session.id, '这是另一句话');
  await f.rpc('send', { sessionId: session.id, previewId: own.preview.id });
  await f.start(owner);
  assert.equal((await oneCandidate(f, owner, own.preview.message)).selfEcho, true, 'send while helper is stopped is retained by host');
  await f.rpc('ocr-stop', owner); await f.start(owner);
  const echo = await oneCandidate(f, owner, own.preview.message);
  assert.equal(echo.selfEcho, true, 'helper does not need to recognize the short pair');
  const received = await f.receive(owner, echo, false);
  assert.equal(received.entry.original, own.preview.message, 'hint is reversible, not permanent content suppression');
  assert.equal(f.calls.length, 1); assert.equal(f.sent.length, 1);
});

test('caller cancellation after successful local UDP cannot skip echo registration or the submitted outcome', async t => {
  const controller = new AbortController();
  const f = setup(t, { translate: async () => 'これは別の文です。', send: async () => controller.abort() });
  const session = await f.create(), owner = await f.enable(session.id); await f.start(owner);
  const own = await f.outgoing(session.id, '这是另一句话'), payload = { sessionId: session.id, previewId: own.preview.id };
  assert.equal((await f.raw('send', payload, controller.signal)).ok, false, 'cancelled caller still sees cancellation');
  assert.equal(f.saved(session.id).ocr.submissions[0].status, 'submitted', 'actual transport result is durably finalized');
  assert.equal((await oneCandidate(f, owner, own.preview.message)).selfEcho, true);
  assert.equal((await f.raw('send', payload)).ok, false); assert.equal(f.sent.length, 1);
});

test('re-enabling OCR restores only the remaining lifetime of a recent submitted echo, not prior conversation context', async t => {
  const f = setup(t, { translate: async () => 'これは別の文です。' }), session = await f.create();
  const firstOwner = await f.enable(session.id), own = await f.outgoing(session.id, '这是另一句话');
  await f.rpc('send', { sessionId: session.id, previewId: own.preview.id });
  await f.rpc('ocr-disable', firstOwner); f.advance(15000);
  const nextOwner = await f.enable(session.id); await f.start(nextOwner);
  assert.equal((await oneCandidate(f, nextOwner, own.preview.message)).selfEcho, true);
  await f.outgoing(session.id, '新一轮试译'); assert.deepEqual(f.calls.at(-1).request.conversation, [], 'echo restoration is not context restoration');
  f.advance(5001);
  assert.equal((await oneCandidate(f, nextOwner, own.preview.message, { trackId: 2 })).selfEcho, false, 'enable does not renew the old 20 second lifetime');
});

test('new runtime restores only same-session recent submitted records, excluding uncertain, expired and future sends', async t => {
  const source = setup(t, { translate: async () => 'これは別の文です。' }), session = await source.create(), other = await source.create();
  await source.enable(session.id);
  const own = await source.outgoing(session.id, '这是另一句话');
  await source.rpc('send', { sessionId: session.id, previewId: own.preview.id });
  for (const [status, offset, expected] of [
    ['submitted', 0, true], ['submitted', 20000, true], ['submitted', 20001, false],
    ['submitted', -1, false], ['attempting', 0, false], ['failed-or-unknown', 0, false],
  ]) {
    const data = source.sessions.value(), saved = data.sessions.find(item => item.id === session.id).ocr.submissions[0];
    saved.status = status;
    const f = setup(t, { initialSessions: data }); f.advance(offset);
    const owner = await f.enable(session.id); await f.start(owner);
    assert.equal((await oneCandidate(f, owner, own.preview.message)).selfEcho, expected, `${status} with clock offset ${offset}`);
    assert.equal(f.calls.length, 0); assert.equal(f.sent.length, 0);
    await f.rpc('ocr-disable', owner);
    const otherOwner = await f.enable(other.id); await f.start(otherOwner);
    assert.equal((await oneCandidate(f, otherOwner, own.preview.message)).selfEcho, false, 'no cross-session history import');
  }
});

test('pending original preview survives enable and disable transitions with no additional model request', async t => {
  const f = setup(t), session = await f.create();
  const original = await f.outgoing(session.id, '开启前的预览');
  const owner = await f.enable(session.id);
  await f.rpc('send', { sessionId: session.id, previewId: original.preview.id });
  assert.equal(f.sent.length, 1); assert.equal(f.calls.length, 1); assert.equal(f.saved(session.id).ocr.submissions.length, 1);
  const enabled = await f.outgoing(session.id, '关闭前的预览');
  await f.rpc('ocr-disable', owner);
  await f.rpc('send', { sessionId: session.id, previewId: enabled.preview.id });
  assert.equal(f.sent.length, 2); assert.equal(f.calls.length, 2);
  assert.equal(f.saved(session.id).ocr.submissions.length, 1, 'off send uses original path, not OCR ledger');
  assert.equal((await f.raw('send', { sessionId: session.id, previewId: enabled.preview.id })).ok, false); assert.equal(f.sent.length, 2);
});

test('new OCR revision cannot mutate the accepted in-flight text or automatically run another translation', async t => {
  const gate = deferred(), f = setup(t, { translate: async () => { await gate.promise; return 'Received'; } }); f.releaseOnCleanup(gate);
  const session = await f.create(), owner = await f.enable(session.id), bridge = await f.start(owner);
  const original = await oneCandidate(f, owner, 'Original frozen words');
  const receiving = f.receive(owner, original, true); await until(() => f.calls.length === 1);
  bridge.candidate('A newer OCR revision or another sentence', { revision: 2 });
  gate.resolve(); const result = await receiving;
  assert.equal(result.entry.original, original.text); assert.equal(f.calls[0].request.text, original.text);
  const latest = (await f.state(owner)).candidates[0]; assert.equal(latest.revision, 2);
  assert.equal(f.calls.length, 1); assert.equal(f.saved(session.id).ocr.received.length, 1);
  assert.equal((await f.receive(owner, original, true)).entry.id, result.entry.id); assert.equal(f.calls.length, 1);
});

test('wrong session/owner, old sequence, old run and expired candidate never enter another context', async t => {
  const f = setup(t), a = await f.create(), b = await f.create();
  const owner = await f.enable(a.id), firstBridge = await f.start(owner);
  const first = await oneCandidate(f, owner, 'The valid first message');
  firstBridge.candidate('Replayed old sequence', { seq: 1, revision: 9 });
  assert.equal((await f.state(owner)).candidates[0].text, first.text);
  const cross = await f.raw('ocr-state', { sessionId: b.id, leaseId: owner.leaseId }); assert.equal(cross.ok, false);
  await f.outgoing(b.id, '另一个会话'); assert.equal(Object.hasOwn(f.calls.at(-1).request, 'conversation'), false);
  const oldRun = firstBridge.runId; await f.rpc('ocr-stop', owner); const secondBridge = await f.start(owner);
  firstBridge.candidate('Old bridge late event'); secondBridge.candidate('Old run late event', { runId: oldRun });
  assert.equal((await f.state(owner)).candidates.length, 0);
  const candidate = await oneCandidate(f, owner, 'Fresh candidate in new run');
  f.advance(60001); assert.equal((await f.state(owner)).candidates.length, 0);
  assert.equal((await f.raw('ocr-receive', { ...owner, candidateId: candidate.id, revision: candidate.revision, translate: true })).ok, false);
  assert.equal(f.calls.length, 1);
});

test('concurrent enables admit one owner; helper open completion after disable cannot start capture', async t => {
  const loadGate = deferred(), openGate = deferred(), f = setup(t, { bridge: { open: async () => openGate.promise } }); f.releaseOnCleanup(loadGate, openGate);
  const session = await f.create(); f.config.beforeLoad = async () => loadGate.promise;
  const first = f.raw('ocr-enable', { sessionId: session.id }), second = f.raw('ocr-enable', { sessionId: session.id });
  await until(() => f.config.loads === 1); loadGate.resolve();
  const enabled = await Promise.all([first, second]); assert.equal(enabled.filter(item => item.ok).length, 1); assert.equal(f.bridges.length, 0);
  const snapshot = enabled.find(item => item.ok).value, owner = { sessionId: session.id, leaseId: snapshot.leaseId };
  const opening = f.raw('ocr-windows', owner); await until(() => f.bridges.length === 1);
  await f.rpc('ocr-disable', owner); openGate.resolve(); const result = await opening;
  assert.equal(result.ok, false); assert.equal(f.bridges[0].closed, true);
  assert.equal(f.bridges[0].calls.some(call => call.type === 'start'), false); assert.equal(f.calls.length, 0);
});

test('old bridge close notifications cannot detach a newly opened bridge in the same owner activation', async t => {
  const f = setup(t), session = await f.create(), owner = await f.enable(session.id);
  await f.rpc('ocr-windows', owner); const old = f.bridges[0]; await f.rpc('ocr-stop', owner);
  await f.rpc('ocr-windows', owner); const current = f.bridges[1]; old.emit({ type: 'closed' });
  const running = await f.rpc('ocr-start', { ...owner, hwnd: 100, pid: 200 });
  assert.equal(running.state, 'running'); assert.equal(current.closed, false); assert.equal(f.bridges.length, 2);
});

test('expired owner can disable safely after another owner enables, without stopping that owner', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = setup(t, { timerMs: 1000, leaseMs: 30000 }), a = await f.create(), b = await f.create();
  const old = await f.enable(a.id); f.advance(31000); t.mock.timers.tick(1000); await turns();
  const current = await f.enable(b.id);
  assert.deepEqual(await f.rpc('ocr-disable', old), { enabled: false });
  const snapshot = await f.state(current); assert.equal(snapshot.enabled, true); assert.equal(snapshot.leaseId, current.leaseId);
});

test('old-owner config write is drained before new activation, and keyboard opt-in never leaks across owners', async t => {
  const writeGate = deferred(), f = setup(t), a = await f.create(), b = await f.create(); f.releaseOnCleanup(writeGate);
  const old = await f.enable(a.id); f.config.beforeSave = async () => writeGate.promise;
  const oldWrite = f.raw('ocr-config-save', { ...old, config: { ...configDefaults, readingLanguage: 'ja', inputGuard: true } });
  await until(() => f.config.saves === 1);
  await f.rpc('ocr-disable', old);
  let resolved = false; const enabling = f.enable(b.id).then(value => { resolved = true; return value; }); await turns();
  assert.equal(resolved, false, 'new owner waits for the previous atomic config write');
  writeGate.resolve(); assert.equal((await oldWrite).ok, false);
  const current = await enabling, initial = await f.state(current);
  assert.equal(initial.config.inputGuard, false); assert.equal(initial.config.readingLanguage, 'ja');
  f.config.beforeSave = null;
  await f.rpc('ocr-config-save', { ...current, config: { ...configDefaults, readingLanguage: 'en', inputGuard: false } });
  const bridge = await f.start(current);
  assert.equal(bridge.config.inputGuard, false); assert.equal(bridge.config.readingLanguage, 'en');
  assert.equal(bridge.calls.find(call => call.type === 'start').payload.inputGuard, false);
  assert.equal(f.config.value().readingLanguage, 'en'); assert.equal((await f.state(current)).config.inputGuard, false);
});

test('failed initial receive persistence is not acknowledged or shown as durable history and invokes no model', async t => {
  const f = setup(t), session = await f.create(), owner = await f.enable(session.id); await f.start(owner);
  const candidate = await oneCandidate(f, owner);
  let failOnce = true; f.sessions.beforeSave = async next => { if (failOnce && next.version === 3) { failOnce = false; throw new Error('save failed'); } };
  const payload = { ...owner, candidateId: candidate.id, revision: candidate.revision, translate: true };
  assert.equal((await f.raw('ocr-receive', payload)).ok, false);
  assert.equal(f.calls.length, 0); assert.equal(f.sessions.value().version, 2);
  assert.equal((await f.state(owner)).history.length, 0);
  await f.rpc('ocr-receive', payload); assert.equal(f.calls.length, 1); assert.equal(f.saved(session.id).ocr.received.length, 1);
});

test('translation save failure retains a failed/uncertain attempt and never repeats model for that candidate version', async t => {
  const f = setup(t), session = await f.create(), owner = await f.enable(session.id); await f.start(owner);
  const candidate = await oneCandidate(f, owner), payload = { ...owner, candidateId: candidate.id, revision: candidate.revision, translate: true };
  let failOnce = true; f.sessions.beforeSave = async next => {
    if (failOnce && next.sessions[0].ocr?.received.at(-1)?.status === 'complete') { failOnce = false; throw new Error('result write failed'); }
  };
  const first = await f.raw('ocr-receive', payload); assert.equal(first.ok, false); assert.equal(f.calls.length, 1);
  const again = await f.raw('ocr-receive', payload); assert.equal(again.ok, false); assert.equal(f.calls.length, 1);
  assert.equal(f.saved(session.id).ocr.received[0].status, 'failed');
  assert.equal((await f.state(owner)).history[0].status, 'failed'); assert.equal(f.sent.length, 0);
});

test('failed fake model call is recorded without private provider error text and is not automatically retried', async t => {
  const f = setup(t, { translate: async () => { throw new Error('PRIVATE_PROVIDER_SECRET'); } });
  const session = await f.create(), owner = await f.enable(session.id); await f.start(owner);
  const candidate = await oneCandidate(f, owner), payload = { ...owner, candidateId: candidate.id, revision: candidate.revision, translate: true };
  const first = await f.raw('ocr-receive', payload); assert.equal(first.ok, false); assert.doesNotMatch(JSON.stringify(first), /PRIVATE_PROVIDER_SECRET/);
  assert.equal((await f.raw('ocr-receive', payload)).ok, false); assert.equal(f.calls.length, 1);
  assert.equal(f.saved(session.id).ocr.received[0].status, 'failed'); assert.equal(f.saved(session.id).ocr.received[0].translation, null);
});

test('submission must be durable before fake UDP, and failed post-UDP status persistence cannot permit resend', async t => {
  const f = setup(t), session = await f.create(), owner = await f.enable(session.id);
  let failAttempt = true;
  f.sessions.beforeSave = async next => { if (failAttempt && next.sessions[0].ocr?.submissions.at(-1)?.status === 'attempting') { failAttempt = false; throw new Error('attempt save failed'); } };
  const before = await f.outgoing(session.id, '不能在登记失败时发送');
  assert.equal((await f.raw('send', { sessionId: session.id, previewId: before.preview.id })).ok, false); assert.equal(f.sent.length, 0);
  assert.equal((await f.raw('send', { sessionId: session.id, previewId: before.preview.id })).ok, false); assert.equal(f.sent.length, 0);
  let failComplete = true;
  f.sessions.beforeSave = async next => { if (failComplete && next.sessions[0].ocr?.submissions.at(-1)?.status === 'submitted') { failComplete = false; throw new Error('status save failed'); } };
  const after = await f.outgoing(session.id, '只允许真正提交一次');
  const result = await f.raw('send', { sessionId: session.id, previewId: after.preview.id });
  assert.equal(result.ok, false); assert.equal(result.error.code, 'vrc-translate/ocr-send-state'); assert.equal(f.sent.length, 1);
  assert.equal(f.saved(session.id).ocr.submissions.at(-1).status, 'attempting');
  assert.equal((await f.raw('send', { sessionId: session.id, previewId: after.preview.id })).ok, false); assert.equal(f.sent.length, 1);
  await f.rpc('ocr-disable', owner);
});

test('failed OCR config save leaves live settings unchanged and never starts helper or model', async t => {
  const f = setup(t), session = await f.create(), owner = await f.enable(session.id);
  f.config.beforeSave = async () => { throw new Error('configuration write failed'); };
  const result = await f.raw('ocr-config-save', { ...owner, config: { ...configDefaults, readingLanguage: 'ja', inputGuard: true } });
  assert.equal(result.ok, false); assert.deepEqual((await f.state(owner)).config, configDefaults);
  assert.deepEqual(f.config.value(), configDefaults); assert.equal(f.bridges.length, 0); assert.equal(f.calls.length, 0); assert.equal(f.sessions.value().version, 2);
});

test('opening helper is not pinged before ready, concurrent controls are rejected, and late start after disable cannot capture', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const gate = deferred(), f = setup(t, { timerMs: 1000, bridge: { open: async () => gate.promise } }); f.releaseOnCleanup(gate);
  const session = await f.create(), owner = await f.enable(session.id);
  const starting = f.raw('ocr-start', { ...owner, hwnd: 100, pid: 200 }); await until(() => f.bridges.length === 1);
  t.mock.timers.tick(1000); await turns();
  assert.equal(f.bridges[0].calls.length, 0, 'unready bridge does not get a health ping'); assert.equal(f.bridges[0].closed, false);
  const second = await f.raw('ocr-windows', owner); assert.equal(second.ok, false); assert.equal(second.error.code, 'vrc-translate/busy');
  await f.rpc('ocr-disable', owner); gate.resolve(); assert.equal((await starting).ok, false);
  assert.equal(f.bridges[0].closed, true); assert.equal(f.bridges[0].calls.some(item => item.type === 'start'), false);
});

test('OCR context has bounded recent reference and explicit reset preserves received history without reviving old reference', async t => {
  const f = setup(t), session = await f.create(), owner = await f.enable(session.id), bridge = await f.start(owner);
  for (let index = 0; index < 17; index++) {
    bridge.candidate(`Accepted ${index}: ${'x'.repeat(650)}`, { trackId: index + 1 });
    const candidate = (await f.state(owner)).candidates[0]; await f.receive(owner, candidate, false);
  }
  assert.equal(f.calls.length, 0);
  await f.outgoing(session.id, 'Inspect accepted reference budget');
  const reference = f.calls[0].request.conversation;
  assert.ok(reference.length <= 12); assert.ok(JSON.stringify(reference).length <= 6000);
  assert.match(reference.at(-1).text, /^Accepted 16:/); assert.equal(reference.some(item => item.text.startsWith('Accepted 0:')), false);
  assert.equal(f.saved(session.id).ocr.received.length, 17);
  await f.rpc('session-context-reset', { sessionId: session.id });
  await f.outgoing(session.id, 'After explicit reset'); assert.deepEqual(f.calls[1].request.conversation, []);
  assert.equal(f.saved(session.id).ocr.received.length, 17);
});

test('failed fake UDP submission is durable failed-or-unknown, never registered as self context or automatically resent', async t => {
  const f = setup(t, { send: async () => { throw new Error('fake UDP failure'); } }), session = await f.create(), owner = await f.enable(session.id), bridge = await f.start(owner);
  const own = await f.outgoing(session.id, 'This is a long submitted-message failure example.');
  const payload = { sessionId: session.id, previewId: own.preview.id };
  assert.equal((await f.raw('send', payload)).ok, false); assert.equal(f.sent.length, 1);
  assert.equal(f.saved(session.id).ocr.submissions[0].status, 'failed-or-unknown');
  assert.equal(bridge.calls.some(item => item.type === 'remember'), false);
  assert.equal((await oneCandidate(f, owner, own.preview.message)).selfEcho, false, 'failed transport never registers an echo');
  assert.equal((await f.raw('send', payload)).ok, false); assert.equal(f.sent.length, 1);
  await f.outgoing(session.id, 'A later message'); assert.deepEqual(f.calls.at(-1).request.conversation, []);
});

test('v3 received/submission schema is strict while optional extension keeps unrelated sessions intact', async t => {
  const f = setup(t), a = await f.create(), b = await f.create(), owner = await f.enable(a.id); await f.start(owner);
  const candidate = await oneCandidate(f, owner); await f.receive(owner, candidate, false);
  const own = await f.outgoing(a.id, 'A real user-confirmed local submission.'); await f.rpc('send', { sessionId: a.id, previewId: own.preview.id });
  const data = f.sessions.value(); assert.equal(data.version, 3); assert.equal(Object.hasOwn(f.saved(b.id), 'ocr'), false); validateSessions(data);
  for (const mutate of [
    value => { value.sessions[0].ocr.extra = true; },
    value => { value.sessions[0].ocr.received[0].translation = 'not valid for context-only'; },
    value => { value.sessions[0].ocr.received.push(clone(value.sessions[0].ocr.received[0])); },
    value => { value.sessions[0].ocr.submissions[0].messageId = 'vrc-00000000-0000-0000-0000-000000000000'; },
  ]) { const invalid = clone(data); mutate(invalid); assert.throws(() => validateSessions(invalid)); }
});

test('disable aborts admission: a late fake model response never becomes a complete received entry or new-owner context', async t => {
  const gate = deferred(), f = setup(t, { translate: async () => { await gate.promise; return 'Late result'; } }); f.releaseOnCleanup(gate);
  const session = await f.create(), owner = await f.enable(session.id); await f.start(owner);
  const candidate = await oneCandidate(f, owner), receiving = f.raw('ocr-receive', { ...owner, candidateId: candidate.id, revision: candidate.revision, translate: true });
  await until(() => f.calls.length === 1);
  await f.rpc('ocr-disable', owner); gate.resolve(); assert.equal((await receiving).ok, false);
  const saved = f.saved(session.id).ocr.received[0]; assert.equal(saved.status, 'failed'); assert.equal(saved.translation, null);
  const current = await f.enable(session.id); await f.outgoing(session.id, '新一轮交流');
  assert.deepEqual(f.calls.at(-1).request.conversation, []); assert.equal((await f.state(current)).candidates.length, 0);
});
