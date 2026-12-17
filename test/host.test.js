import test from 'node:test';
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once, EventEmitter } from 'node:events';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PluginError, validateOscMessage, validatePort, encodeOscString, encodeOscChatbox, sendOsc } from '../lib/host-core.js';
import { createRuntime, jsonSettingsStore, settingsPath, sessionsPath } from '../lib/host-runtime.js';
import { emptySessions, jsonSessionStore, validateSessions } from '../lib/session-store.js';
import { DEFAULT_SETTINGS, MAX_TEXT_LENGTH, MAX_TRANSLATION_LENGTH, translateWithLlm } from '../lib/llm-core.js';
import { apply } from '../lib/index.js';
// Timings are a projection from the independent diagnostics file.
const conversationOnly = session => ({ ...session, messages: session.messages.map(({ timing, ...message }) => message) });
const isCode = code => error => error instanceof PluginError && error.code === `vrc-translate/${code}`;
function strings(packet) {
  let offset = 0; const result = [];
  while (offset < packet.length) { const end = packet.indexOf(0, offset); assert.notEqual(end, -1); result.push(packet.toString('utf8', offset, end)); offset = Math.ceil((end + 1) / 4) * 4; }
  return result;
}
class FakeSocket extends EventEmitter {
  constructor(action) { super(); this.action = action; this.closed = false; }
  send(packet, port, host, callback) { this.action?.({ packet, port, host, callback, socket: this }); }
  close(callback) { this.closed = true; callback?.(); }
}
test('OSC lengths, Unicode, control characters and port validation', () => {
  assert.equal(validateOscMessage('😀'.repeat(72)).length, 144);
  assert.equal(validateOscMessage('a\r\nb\rc'), 'a\nb\nc');
  for (const value of ['', ' ', 'x'.repeat(145), '😀'.repeat(73), Array(10).fill('a').join('\n'), 'a\0b', '\ud800']) assert.throws(() => validateOscMessage(value), isCode('bad-request'));
  assert.equal(validatePort(), 9000);
  for (const port of [0, -1, 65536, 1.1, '9000', NaN, null]) assert.throws(() => validatePort(port), isCode('bad-request'));
});
test('OSC wire address, immediate-send bool and padding', () => {
  const packet = encodeOscChatbox('你好 😀');
  assert.equal(packet.length % 4, 0);
  assert.deepEqual(strings(packet), ['/chatbox/input', ',sTF', '你好 😀']);
  assert.deepEqual([...encodeOscString('é')], [0xc3, 0xa9, 0, 0]);
});
test('real UDP integration sends only to ephemeral loopback, never live VRChat', async t => {
  const receiver = createSocket('udp4'); receiver.bind(0, '127.0.0.1'); await once(receiver, 'listening');
  t.after(() => new Promise(resolve => receiver.close(resolve)));
  const port = receiver.address().port; assert.notEqual(port, 9000);
  const incoming = once(receiver, 'message', { signal: AbortSignal.timeout(3000) });
  await sendOsc('测试 😀', port);
  const [packet, remote] = await incoming;
  assert.equal(remote.address, '127.0.0.1'); assert.deepEqual(strings(packet), ['/chatbox/input', ',sTF', '测试 😀']);
});
test('UDP failure, timeout and abort close the local socket without retry', async () => {
  let socket;
  await sendOsc('Hello', 43210, { createSocketImpl: () => socket = new FakeSocket(({ host, callback }) => { assert.equal(host, '127.0.0.1'); callback(); }) });
  assert.ok(socket.closed);
  await assert.rejects(sendOsc('Hello', 43210, { timeoutMs: 5, createSocketImpl: () => socket = new FakeSocket() }), isCode('timeout'));
  assert.ok(socket.closed);
  await assert.rejects(sendOsc('Hello', 43210, { createSocketImpl: () => socket = new FakeSocket(({ callback }) => callback(new Error('private'))) }), isCode('send-failed'));
  assert.ok(socket.closed);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(sendOsc('Hello', 43210, { signal: abort.signal, createSocketImpl: () => { throw new Error('must not create'); } }), isCode('cancelled'));
});
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
function memoryStore() {
  let saved = emptySessions();
  return { load: async () => structuredClone(saved), save: async value => { saved = structuredClone(value); }, value: () => structuredClone(saved) };
}
function setup(t, options = {}, rootOverride) {
  const calls = [], sent = [], sessionStore = memoryStore();
  const root = rootOverride ?? { llm: {}, agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'selected' }) } };
  const runtime = createRuntime(root, {
    store: { load: async () => ({ ...DEFAULT_SETTINGS }), save: async () => {} }, sessionStore,
    translateImpl: async (_llm, request) => { calls.push(request); return 'Hello'; },
    sendOscImpl: async (...args) => { sent.push(args); }, ...options,
  });
  t.after(() => runtime.dispose());
  const rpc = async (endpoint, payload = {}) => { const response = await runtime.rpc(endpoint, payload); assert.equal(response.ok, true, JSON.stringify(response)); return response.value; };
  const create = async () => (await rpc('session-create')).session;
  const translate = async (sessionId, text = '你好') => rpc('translate', { sessionId, text });
  return { runtime, calls, sent, sessionStore, rpc, create, translate };
}
async function tempDirectory(t) { const path = await mkdtemp(join(tmpdir(), 'dsh-vrc-own-')); t.after(() => rm(path, { recursive: true, force: true })); return path; }

test('independent session RPC stores original and translation; selected route and custom settings only, no native services', async t => {
  const f = setup(t), session = await f.create();
  assert.match(session.id, /^vrc-/u); assert.equal(session.title, '翻译会话');
  assert.deepEqual(Object.keys(session).sort(), ['context', 'createdAt', 'id', 'messages', 'metrics', 'model', 'title', 'updatedAt']);
  await f.rpc('settings-save', { settings: { prompt: '自然的口语', targetLanguage: 'ja', port: 43210 } });
  const { session: saved, preview } = await f.translate(session.id, ' 你好 ');
  assert.deepEqual(f.calls[0], { text: ' 你好 ', sourceLanguage: 'zh-CN', targetLanguage: 'ja', prompt: '自然的口语', route: { provider: 'test', model: 'selected' }, sessionId: session.id, messageId: saved.messages[0].id, history: [] });
  assert.equal(Object.hasOwn(f.calls[0], 'messages'), false);
  assert.equal(saved.messages[0].original, ' 你好 '); assert.equal(saved.messages[0].translation, 'Hello');
  assert.equal(saved.title, '你好'); assert.equal(preview.message, ' 你好 \nHello'); assert.equal(preview.port, 43210);
  assert.equal(f.sessionStore.value().sessions[0].messages.length, 1); assert.equal(f.sent.length, 0);
  const list = await f.rpc('sessions-list'); assert.equal(list.activeSessionId, session.id); assert.equal(list.sessions[0].messageCount, 1); assert.equal(list.sessions[0].messages, undefined);
  assert.equal((await f.runtime.rpc('send', { sessionId: session.id, previewId: 'wrong' })).ok, false);
  assert.match((await f.rpc('send', { sessionId: session.id, previewId: preview.id })).message, /UDP/u);
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0][0], preview.message);
  assert.equal((await f.runtime.rpc('send', { sessionId: session.id, previewId: preview.id })).ok, false);
});

test('session model and active selection persist independently across restart', async t => {
  const directory = await tempDirectory(t), path = join(directory, 'sessions.json'), store = jsonSessionStore(path);
  const first = setup(t, { sessionStore: store }); const a = await first.create(), b = await first.create();
  await first.rpc('session-model', { sessionId: a.id, selection: { provider: 'other', model: 'independent', reasoningEffort: 'high' } });
  await first.translate(a.id); await first.translate(b.id, '再见');
  await first.rpc('session-select', { sessionId: a.id }); await first.runtime.dispose();
  const second = setup(t, { sessionStore: jsonSessionStore(path) });
  const list = await second.rpc('sessions-list'); assert.equal(list.activeSessionId, a.id); assert.equal(list.sessions.length, 2);
  const savedA = (await second.rpc('session-get', { sessionId: a.id })).session;
  const savedB = (await second.rpc('session-get', { sessionId: b.id })).session;
  assert.equal(savedA.model.model, 'independent'); assert.equal(savedA.messages[0].original, '你好'); assert.equal(savedA.messages[0].translation, 'Hello');
  assert.equal(savedB.model.model, 'selected'); assert.equal(savedB.messages[0].original, '再见');
  assert.equal((await second.runtime.rpc('send', { sessionId: a.id, previewId: 'old' })).ok, false);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).version, 2);
});

test('session-delete requires explicit confirmation and rejects invalid or missing IDs without changing history', async t => {
  const f = setup(t), session = await f.create(); await f.translate(session.id);
  const before = f.sessionStore.value();
  for (const payload of [
    { sessionId: session.id }, ...[false, null, 1, 'true'].map(confirmed => ({ sessionId: session.id, confirmed })),
    { confirmed: true }, ...['', 'native-session', '../sessions.json', null, 42].map(sessionId => ({ sessionId, confirmed: true })),
    { sessionId: session.id, confirmed: true, extra: true }, null, [],
  ]) {
    const result = await f.runtime.rpc('session-delete', payload);
    assert.equal(result.ok, false); assert.equal(result.error.code, 'vrc-translate/bad-request');
    assert.deepEqual(f.sessionStore.value(), before);
  }
  const missing = await f.runtime.rpc('session-delete', { sessionId: 'vrc-00000000-0000-0000-0000-000000000000', confirmed: true });
  assert.equal(missing.ok, false); assert.equal(missing.error.code, 'vrc-translate/session-not-found');
  assert.deepEqual(conversationOnly((await f.rpc('session-get', { sessionId: session.id })).session), before.sessions[0]);
  assert.deepEqual(f.sessionStore.value(), before);
});

test('session-delete preserves other histories and active selection, and persists deletion across restart', async t => {
  const directory = await tempDirectory(t), path = join(directory, 'sessions.json');
  const first = setup(t, { sessionStore: jsonSessionStore(path) });
  const a = await first.create(), b = await first.create(), c = await first.create();
  await first.translate(a.id, '删除的原文'); await first.translate(b.id, '保留的原文'); await first.translate(c.id, '当前的原文');
  await first.rpc('session-model', { sessionId: b.id, selection: { provider: 'other', model: 'retained', reasoningEffort: 'high' } });
  const savedB = (await first.rpc('session-get', { sessionId: b.id })).session;
  const savedC = (await first.rpc('session-get', { sessionId: c.id })).session;
  assert.deepEqual(await first.rpc('session-delete', { sessionId: a.id, confirmed: true }), { deletedSessionId: a.id });
  assert.equal((await first.rpc('sessions-list')).activeSessionId, c.id);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).sessions, [savedB, savedC].map(conversationOnly));
  const missing = await first.runtime.rpc('session-get', { sessionId: a.id });
  assert.equal(missing.ok, false); assert.equal(missing.error.code, 'vrc-translate/session-not-found');
  await first.runtime.dispose();
  const second = setup(t, { sessionStore: jsonSessionStore(path) });
  const list = await second.rpc('sessions-list');
  assert.deepEqual(list.sessions.map(session => session.id), [b.id, c.id]); assert.equal(list.activeSessionId, c.id);
  assert.deepEqual((await second.rpc('session-get', { sessionId: b.id })).session, savedB);
  assert.deepEqual((await second.rpc('session-get', { sessionId: c.id })).session, savedC);
  assert.deepEqual(await second.rpc('session-delete', { sessionId: c.id, confirmed: true }), { deletedSessionId: c.id });
  assert.equal((await second.rpc('sessions-list')).activeSessionId, null, 'deleting active session must not select the survivor');
  await second.runtime.dispose();
  const third = setup(t, { sessionStore: jsonSessionStore(path) });
  const remaining = await third.rpc('sessions-list'); assert.equal(remaining.activeSessionId, null);
  assert.deepEqual(remaining.sessions.map(session => session.id), [b.id]);
  assert.deepEqual((await third.rpc('session-get', { sessionId: b.id })).session, savedB);
});

test('session-delete removes the last session durably and permits creating a new session', async t => {
  const directory = await tempDirectory(t), path = join(directory, 'sessions.json');
  const first = setup(t, { sessionStore: jsonSessionStore(path) }), session = await first.create(); await first.translate(session.id);
  assert.deepEqual(await first.rpc('session-delete', { sessionId: session.id, confirmed: true }), { deletedSessionId: session.id });
  assert.deepEqual(await first.rpc('sessions-list'), { sessions: [], activeSessionId: null });
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), emptySessions());
  const repeated = await first.runtime.rpc('session-delete', { sessionId: session.id, confirmed: true });
  assert.equal(repeated.ok, false); assert.equal(repeated.error.code, 'vrc-translate/session-not-found');
  await first.runtime.dispose();
  const second = setup(t, { sessionStore: jsonSessionStore(path) });
  assert.deepEqual(await second.rpc('sessions-list'), { sessions: [], activeSessionId: null });
  const fresh = await second.create(); assert.notEqual(fresh.id, session.id);
  assert.equal((await second.rpc('sessions-list')).activeSessionId, fresh.id);
});

test('session-delete clears only the deleted preview and never sends it', async t => {
  const f = setup(t), a = await f.create(), b = await f.create();
  const previewA = (await f.translate(a.id)).preview, previewB = (await f.translate(b.id)).preview;
  await f.rpc('session-delete', { sessionId: a.id, confirmed: true });
  const stale = await f.runtime.rpc('send', { sessionId: a.id, previewId: previewA.id });
  assert.equal(stale.ok, false); assert.equal(f.sent.length, 0);
  await f.rpc('send', { sessionId: b.id, previewId: previewB.id }); assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0][0], previewB.message);
});

test('session-delete rejects busy translation and send without changing committed data', async t => {
  for (const operation of ['translate', 'send']) {
    const started = deferred(), release = deferred();
    const f = setup(t, operation === 'translate'
      ? { translateImpl: async () => { started.resolve(); return release.promise; } }
      : { sendOscImpl: async () => { started.resolve(); await release.promise; } });
    const session = await f.create();
    const preview = operation === 'send' ? (await f.translate(session.id)).preview : null;
    const before = f.sessionStore.value();
    const pending = operation === 'translate' ? f.translate(session.id) : f.rpc('send', { sessionId: session.id, previewId: preview.id });
    await started.promise;
    try {
      const result = await f.runtime.rpc('session-delete', { sessionId: session.id, confirmed: true });
      assert.equal(result.ok, false); assert.equal(result.error.code, 'vrc-translate/busy');
      assert.deepEqual(f.sessionStore.value(), before);
      assert.deepEqual(conversationOnly((await f.rpc('session-get', { sessionId: session.id })).session), before.sessions[0]);
    } finally { release.resolve('Hello'); await pending; }
    assert.deepEqual(await f.rpc('session-delete', { sessionId: session.id, confirmed: true }), { deletedSessionId: session.id });
  }
});

test('session-delete save failure preserves active selection and complete histories and allows retry', async t => {
  const backing = memoryStore(); let fail = false;
  const f = setup(t, { sessionStore: { load: backing.load, save: async value => { if (fail) throw new PluginError('sessions-write', '保存失败'); await backing.save(value); } } });
  const a = await f.create(), b = await f.create(); await f.translate(a.id); await f.translate(b.id, '保留');
  const before = backing.value(); fail = true;
  for (const sessionId of [a.id, b.id]) {
    const failed = await f.runtime.rpc('session-delete', { sessionId, confirmed: true });
    assert.equal(failed.ok, false); assert.equal(failed.error.code, 'vrc-translate/sessions-write');
    assert.deepEqual(backing.value(), before); assert.equal((await f.rpc('sessions-list')).activeSessionId, b.id);
    for (const session of before.sessions) assert.deepEqual(conversationOnly((await f.rpc('session-get', { sessionId: session.id })).session), session);
  }
  fail = false;
  assert.deepEqual(await f.rpc('session-delete', { sessionId: b.id, confirmed: true }), { deletedSessionId: b.id });
  assert.deepEqual(backing.value(), { ...before, activeSessionId: null, sessions: [before.sessions[0]] });
});

test('session-delete commits atomically and serializes a concurrent session selection without lost history', async t => {
  const backing = memoryStore(), started = deferred(), release = deferred(); let block = false;
  const f = setup(t, { sessionStore: { load: backing.load, save: async value => { if (block) { block = false; started.resolve(); await release.promise; } await backing.save(value); } } });
  const a = await f.create(), b = await f.create(); await f.translate(a.id); await f.translate(b.id, '保留');
  const before = backing.value(); block = true;
  const deletion = f.rpc('session-delete', { sessionId: b.id, confirmed: true }); await started.promise;
  let selected = false;
  const selection = f.rpc('session-select', { sessionId: a.id }).then(value => { selected = true; return value; });
  try { assert.deepEqual(backing.value(), before); assert.equal(selected, false); }
  finally { release.resolve(); }
  assert.deepEqual(await deletion, { deletedSessionId: b.id }); await selection;
  assert.deepEqual(backing.value(), { ...before, activeSessionId: a.id, sessions: [before.sessions[0]] });
  assert.deepEqual(conversationOnly((await f.rpc('session-get', { sessionId: a.id })).session), before.sessions[0]);
});

test('OpenCode Go receives stable plugin message identities and isolated history across calls and restart', async t => {
  const directory = await tempDirectory(t), path = join(directory, 'sessions.json');
  const dispatched = [];
  const root = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'opencode-go', model: 'selected' }) },
    llm: { async prepareCall(config) {
      return { config, stream(options) {
        dispatched.push(options);
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: 'Hello' };
          yield { type: 'finish', reason: { kind: 'stop' } };
        })();
      } };
    } },
  };
  // No native session registry or agent service is provided, even on restart.
  const first = setup(t, { sessionStore: jsonSessionStore(path), translateImpl: translateWithLlm }, root);
  const a = await first.create(), b = await first.create();
  await first.translate(a.id, '第一句'); await first.translate(a.id, '第二句');
  await first.translate(b.id, '另一会话'); await first.runtime.dispose();
  const second = setup(t, { sessionStore: jsonSessionStore(path), translateImpl: translateWithLlm }, root);
  await second.translate(a.id, '重启后');
  assert.deepEqual(dispatched.map(options => options.sessionId), [a.id, a.id, b.id, a.id]);
  assert.notEqual(a.id, b.id);
  assert.deepEqual(dispatched.map(options => options.messages.at(-1).content), [
    [{ type: 'text', text: '第一句' }], [{ type: 'text', text: '第二句' }],
    [{ type: 'text', text: '另一会话' }], [{ type: 'text', text: '重启后' }],
  ]);
  assert.deepEqual(dispatched.map(options => options.messages.length), [1, 3, 1, 5]);
  assert.deepEqual(dispatched[1].messages.slice(0, 1), dispatched[0].messages);
  assert.deepEqual(dispatched[3].messages.slice(0, 3), dispatched[1].messages);
  for (const options of dispatched) {
    assert.equal(options.provider, 'opencode-go');
    assert.deepEqual(options.tools, []);
    assert.equal(options.toolHistory, undefined);
  }
  assert.equal(new Set(dispatched.map(options => options.messages.at(-1).id)).size, 4);
});

test('missing or invalid default model remains null until user explicitly chooses', async t => {
  for (const root of [{}, { agentDefaultModel: { currentSelection: () => ({ provider: '', model: 'bad' }) } }]) {
    const f = setup(t, {}, root), session = await f.create(); assert.equal(session.model, null);
    assert.equal((await f.runtime.rpc('translate', { sessionId: session.id, text: '你好' })).ok, false); assert.equal(f.calls.length, 0);
    await f.rpc('session-model', { sessionId: session.id, selection: { provider: 'p', model: 'm' } }); await f.translate(session.id);
  }
});

test('new translations, wrong session, expiration, settings and oversized results cannot send stale previews', async t => {
  let time = 1; const f = setup(t, { now: () => time }), a = await f.create(), b = await f.create();
  const first = (await f.translate(a.id)).preview;
  assert.equal((await f.runtime.rpc('send', { sessionId: b.id, previewId: first.id })).ok, false);
  const second = (await f.translate(a.id)).preview;
  assert.equal((await f.runtime.rpc('send', { sessionId: a.id, previewId: first.id })).ok, false);
  time += 600000; assert.equal((await f.runtime.rpc('send', { sessionId: a.id, previewId: second.id })).ok, false);
  const third = (await f.translate(a.id)).preview; await f.rpc('settings-save', { settings: { prompt: '新语气' } });
  assert.equal((await f.runtime.rpc('send', { sessionId: a.id, previewId: third.id })).ok, false);
  const big = setup(t, { translateImpl: async () => 'x'.repeat(144) }), c = await big.create(), output = await big.translate(c.id);
  assert.equal(output.preview.valid, false); assert.equal(output.session.messages.length, 1);
  assert.equal((await big.runtime.rpc('send', { sessionId: c.id, previewId: output.preview.id })).ok, false); assert.equal(big.sent.length, 0);
});

test('strict RPC rejects legacy modes/commands/raw send, invalid fields and unsafe text without leaking errors', async t => {
  const f = setup(t, { translateImpl: async () => { throw new Error('private provider secret'); } }), session = await f.create();
  for (const [endpoint, payload] of [
    ['modes-get', {}], ['mode-set', {}], ['preview-get', { sessionId: session.id }], ['send', { message: 'bypass' }],
    ['translate', {}], ['settings-save', { settings: { provider: 'google' } }], ['settings-get', { extra: true }],
    ['session-get', { sessionId: 'native-session' }], ['session-model', { sessionId: session.id, selection: null }],
    ['translate', { sessionId: session.id, text: '\0' }], ['translate', { sessionId: session.id, text: 'a'.repeat(MAX_TEXT_LENGTH + 1) }],
  ]) assert.equal((await f.runtime.rpc(endpoint, payload)).ok, false, endpoint);
  const failed = await f.runtime.rpc('translate', { sessionId: session.id, text: '你好' });
  assert.equal(failed.ok, false); assert.ok(!JSON.stringify(failed).includes('private'));
  assert.equal(f.runtime.translate, undefined); assert.equal(f.runtime.mode, undefined);
});

test('transactions serialize across clients, preserve appends and selected model with no lost writes', async t => {
  const backing = memoryStore(), started = deferred(), release = deferred(); let block = false, saves = 0;
  const f = setup(t, { sessionStore: { load: backing.load, save: async value => { saves++; if (block) { block = false; started.resolve(); await release.promise; } await backing.save(value); } } });
  const a = await f.create(), b = await f.create(); block = true;
  const first = f.translate(a.id); await started.promise;
  const second = f.translate(b.id), select = f.rpc('session-select', { sessionId: a.id });
  const model = f.rpc('session-model', { sessionId: a.id, selection: { provider: 'p', model: 'new' } });
  release.resolve(); const [translatedA] = await Promise.all([first, second, select, model]);
  assert.equal(translatedA.preview, null, 'model invalidation while save is in flight prevents preview');
  const data = backing.value(); assert.equal(data.sessions[0].messages.length, 1); assert.equal(data.sessions[1].messages.length, 1);
  assert.equal(data.sessions[0].model.model, 'new'); assert.equal(data.activeSessionId, a.id); assert.equal(saves, 6);
  await f.translate(a.id); assert.equal(backing.value().sessions[0].messages.length, 2);
});

test('history save failure is visible, keeps committed authority and never exposes preview or retries generation', async t => {
  const backing = memoryStore(); let fail = false, calls = 0;
  const f = setup(t, { sessionStore: { load: backing.load, save: async value => { if (fail) throw new PluginError('sessions-write', '保存失败'); await backing.save(value); } }, translateImpl: async () => { calls++; return 'Hello'; } });
  const session = await f.create(); fail = true;
  const result = await f.runtime.rpc('translate', { sessionId: session.id, text: '你好' }); assert.equal(result.ok, false); assert.equal(calls, 1);
  assert.equal((await f.rpc('session-get', { sessionId: session.id })).session.messages.length, 0);
  assert.equal(backing.value().sessions[0].messages.length, 0);
  fail = false; assert.equal((await f.translate(session.id)).session.messages.length, 1); assert.equal(calls, 2);
});

test('corrupt session store reads are visible, retryable and never overwritten with fallback', async t => {
  const directory = await tempDirectory(t), path = join(directory, 'sessions.json'), store = jsonSessionStore(path);
  for (const body of ['{', '{"version":99,"activeSessionId":null,"sessions":[]}', '{"version":2,"activeSessionId":"missing","sessions":[]}']) {
    await writeFile(path, body); await assert.rejects(store.load(), isCode('sessions-read'));
  }
  const f = setup(t, { sessionStore: store });
  assert.equal((await f.runtime.rpc('sessions-list', {})).ok, false); assert.equal((await f.runtime.rpc('session-create', {})).ok, false);
  assert.equal(await readFile(path, 'utf8'), '{"version":2,"activeSessionId":"missing","sessions":[]}');
  await writeFile(path, JSON.stringify(emptySessions())); assert.equal((await f.rpc('sessions-list')).sessions.length, 0);
  await f.create(); assert.equal((await store.load()).sessions.length, 1);
});

test('failed session create/select/model commits never change committed authority', async t => {
  const backing = memoryStore(); let fail = false;
  const f = setup(t, { sessionStore: { load: backing.load, save: async value => { if (fail) throw new PluginError('sessions-write', '保存失败'); await backing.save(value); } } });
  const a = await f.create(), b = await f.create(); fail = true;
  for (const [endpoint, payload] of [
    ['session-create', {}], ['session-select', { sessionId: a.id }], ['session-model', { sessionId: a.id, selection: { provider: 'p', model: 'unsaved' } }],
  ]) assert.equal((await f.runtime.rpc(endpoint, payload)).ok, false);
  const list = await f.rpc('sessions-list'); assert.equal(list.sessions.length, 2); assert.equal(list.activeSessionId, b.id);
  assert.equal((await f.rpc('session-get', { sessionId: a.id })).session.model.model, 'selected');
  assert.deepEqual(backing.value().sessions.map(item => item.id), [a.id, b.id]);
  fail = false; await f.rpc('session-select', { sessionId: a.id }); assert.equal(backing.value().activeSessionId, a.id);
});

test('all successful history entries remain without count-based truncation', async t => {
  const f = setup(t), session = await f.create();
  for (let index = 0; index < 105; index++) await f.translate(session.id, `原文 ${index}`);
  const saved = (await f.rpc('session-get', { sessionId: session.id })).session;
  assert.equal(saved.messages.length, 105); assert.equal(saved.messages[0].original, '原文 0'); assert.equal(saved.messages[104].original, '原文 104');
  assert.equal(f.sessionStore.value().sessions[0].messages.length, 105);
});

test('session schema rejects malformed, oversized or unknown stored data without truncation', async t => {
  const f = setup(t), session = await f.create(); await f.translate(session.id);
  const good = f.sessionStore.value(); assert.deepEqual(validateSessions(good), good);
  for (const mutate of [
    x => { x.extra = true; }, x => { x.sessions.push(x.sessions[0]); }, x => { x.sessions[0].messages[0].original = 'a'.repeat(MAX_TEXT_LENGTH + 1); },
    x => { x.sessions[0].messages[0].translation = 'a'.repeat(MAX_TRANSLATION_LENGTH + 1); }, x => { x.sessions[0].model.provider = ''; },
    x => { x.sessions[0].messages[0].route = null; }, x => { x.sessions[0].createdAt = 'yesterday'; },
  ]) { const bad = structuredClone(good); mutate(bad); assert.throws(() => validateSessions(bad)); }
});

test('clear/model/settings invalidate a noncooperative generation but still durably retain its translation', async t => {
  for (const action of ['clear', 'model', 'settings']) {
    const started = deferred(), release = deferred();
    const f = setup(t, { translateImpl: async () => { started.resolve(); return release.promise; } }), session = await f.create();
    const pending = f.translate(session.id); await started.promise;
    if (action === 'clear') await f.rpc('preview-clear', { sessionId: session.id });
    if (action === 'model') await f.rpc('session-model', { sessionId: session.id, selection: { provider: 'p', model: 'new' } });
    if (action === 'settings') await f.rpc('settings-save', { settings: { targetLanguage: 'ja' } });
    release.resolve('Hello'); const result = await pending; assert.equal(result.preview, null); assert.equal(result.session.messages.length, 1);
    assert.equal(result.session.messages[0].route.model, 'selected');
  }
});

test('per-session busy and global three-call limit; settings save excludes new translation/send', async t => {
  const started = deferred(), release = deferred(); let entered = 0;
  const f = setup(t, { translateImpl: async () => { if (++entered === 3) started.resolve(); return release.promise; } });
  const sessions = await Promise.all(Array.from({ length: 4 }, () => f.create()));
  const pending = sessions.slice(0, 3).map(s => f.translate(s.id)); await started.promise;
  for (const session of [sessions[0], sessions[3]]) assert.equal((await f.runtime.rpc('translate', { sessionId: session.id, text: '你好' })).error.code, 'vrc-translate/busy');
  release.resolve('Hello'); await Promise.all(pending);
  const saving = deferred(), saved = deferred();
  const g = setup(t, { store: { load: async () => DEFAULT_SETTINGS, save: async () => { saving.resolve(); await saved.promise; } } });
  const session = await g.create(), preview = (await g.translate(session.id)).preview;
  const write = g.rpc('settings-save', { settings: { port: 43210 } }); await saving.promise;
  assert.equal((await g.runtime.rpc('translate', { sessionId: session.id, text: '你好' })).error.code, 'vrc-translate/busy');
  assert.equal((await g.runtime.rpc('send', { sessionId: session.id, previewId: preview.id })).error.code, 'vrc-translate/busy');
  saved.resolve(); await write;
});

test('failed UDP send consumes preview and never retries', async t => {
  let sent = 0; const f = setup(t, { sendOscImpl: async () => { sent++; throw new Error('UDP uncertain'); } });
  const session = await f.create(), preview = (await f.translate(session.id)).preview;
  assert.equal((await f.runtime.rpc('send', { sessionId: session.id, previewId: preview.id })).ok, false);
  assert.equal((await f.runtime.rpc('send', { sessionId: session.id, previewId: preview.id })).ok, false); assert.equal(sent, 1);
});

test('dispose drains started atomic history save without post-dispose acknowledgement/preview resurrection', async t => {
  const backing = memoryStore(), started = deferred(), release = deferred(); let block = false;
  const f = setup(t, { sessionStore: { load: backing.load, save: async value => { if (block) { started.resolve(); await release.promise; } await backing.save(value); } } });
  const session = await f.create(); block = true;
  const pending = f.runtime.rpc('translate', { sessionId: session.id, text: '你好' }); await started.promise;
  const disposed = f.runtime.dispose(); release.resolve(); await disposed;
  assert.equal((await pending).ok, false); assert.equal(backing.value().sessions[0].messages.length, 1);
  assert.equal((await f.runtime.rpc('sessions-list', {})).ok, false);
  assert.equal((await f.runtime.rpc('send', { sessionId: session.id, previewId: 'anything' })).ok, false);
});

test('dispose aborts cooperative LLM and noncooperative late result never begins a history save', async t => {
  for (const cooperative of [false, true]) {
    const began = deferred(), release = deferred();
    const f = setup(t, { translateImpl: async (_llm, _payload, { signal }) => {
      began.resolve(); if (cooperative) signal.addEventListener('abort', () => release.reject(new PluginError('cancelled', '取消')), { once: true });
      return release.promise;
    } });
    const session = await f.create(), pending = f.runtime.rpc('translate', { sessionId: session.id, text: '你好' }); await began.promise;
    const disposed = f.runtime.dispose(); if (!cooperative) release.resolve('Hello'); await disposed;
    assert.equal((await pending).ok, false); assert.equal(f.sessionStore.value().sessions[0].messages.length, 0);
  }
});

test('settings store roundtrips atomically; corrupt settings retry without overwrite; sessions path is sibling', async t => {
  const directory = await tempDirectory(t), path = join(directory, 'settings.json'), store = jsonSettingsStore(path);
  assert.deepEqual(await store.load(), { ...DEFAULT_SETTINGS });
  await store.save({ ...DEFAULT_SETTINGS, prompt: '温柔自然的口语' }); assert.equal((await store.load()).prompt, '温柔自然的口语');
  assert.equal(sessionsPath({ DSH_HOME: directory }), join(directory, 'plugins', 'dsh-vrc-translator', 'sessions.json'));
  assert.equal(settingsPath({ DSH_HOME: directory }), join(directory, 'plugins', 'dsh-vrc-translator', 'settings.json'));
  await writeFile(path, '{'); const f = setup(t, { store });
  assert.equal((await f.runtime.rpc('settings-get', {})).ok, false); assert.equal((await f.runtime.rpc('settings-save', { settings: {} })).ok, false);
  assert.equal(await readFile(path, 'utf8'), '{'); await writeFile(path, JSON.stringify(DEFAULT_SETTINGS));
  assert.equal((await f.rpc('settings-get')).settings.prompt, DEFAULT_SETTINGS.prompt);
  const manifestVersion = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
  assert.equal((await f.rpc('settings-get')).version, manifestVersion, 'settings-get reports the version of the module that is running');
});

test('preview preference migrates legacy settings, persists across restart and leaves model context intact', async t => {
  const directory = await tempDirectory(t), path = join(directory, 'settings.json'), sessions = join(directory, 'sessions.json');
  const legacy = { ...DEFAULT_SETTINGS }; delete legacy.previewBeforeSend;
  await writeFile(path, JSON.stringify(legacy));
  const first = setup(t, { store: jsonSettingsStore(path), sessionStore: jsonSessionStore(sessions) });
  assert.equal((await first.rpc('settings-get')).settings.previewBeforeSend, true);
  const session = await first.create(), translated = await first.translate(session.id);
  const before = translated.session.context;
  const saved = await first.rpc('settings-save', { settings: { ...legacy, previewBeforeSend: false } });
  assert.equal(saved.settings.previewBeforeSend, false);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).previewBeforeSend, false);
  assert.deepEqual((await first.rpc('session-get', { sessionId: session.id })).session.context, before);
  assert.equal((await first.runtime.rpc('send', { sessionId: session.id, previewId: translated.preview.id })).ok, false);
  assert.equal(first.sent.length, 0, 'changing the setting cannot send an existing preview');
  await first.runtime.dispose();
  const second = setup(t, { store: jsonSettingsStore(path), sessionStore: jsonSessionStore(sessions) });
  assert.equal((await second.rpc('settings-get')).settings.previewBeforeSend, false);
  const next = await second.translate(session.id);
  assert.equal(second.calls[0].history.length, 1, 'preview-only changes do not reset model context');
  await second.rpc('send', { sessionId: session.id, previewId: next.preview.id });
  assert.equal(second.sent.length, 1);
  assert.equal((await second.runtime.rpc('send', { sessionId: session.id, previewId: next.preview.id })).ok, false);
});

test('entry registers exact authenticated Fetch routes on its scope and disposes the runtime before removing routes', async () => {
  const routes = new Map(); let cleanup, removed = 0;
  const scope = {
    get root() { assert.fail('Plugin services and effects must not escape to root'); },
    connection: {
      get rpc() { assert.fail('Custom RPC handle hits the provider webServer inject guard'); },
      fetch: { register(route) { routes.set(route.path, route); return () => { removed++; routes.delete(route.path); }; } },
    },
    effect(factory) { cleanup = factory(); },
  };
  apply({ inject(deps, fn) { assert.deepEqual(deps, ['connection', 'webServer', 'llm', 'agentDefaultModel']); fn(scope); } });
  assert.equal(routes.size, 25);
  const route = routes.get('/api/dsh-vrc-translate/sessions-list'); assert.ok(route);
  await cleanup(); assert.equal(removed, 25); assert.equal(routes.size, 0);
  const response = await route.fetch(new Request('http://localhost' + route.path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'disposed', method: 'dsh-vrc-translate/sessions-list', payload: {} }) }));
  assert.equal((await response.json()).result.ok, false);
});

test('entry does not register Fetch routes before its declared dependencies become available', async () => {
  const available = new Set(['connection', 'llm', 'agentDefaultModel']);
  let activate, cleanup, registered = 0;
  const scope = {
    connection: { fetch: { register() { registered++; return () => { registered--; }; } } },
    effect(factory) { cleanup = factory(); },
  };
  apply({ inject(deps, fn) { activate = () => { if (deps.every(dep => available.has(dep))) fn(scope); }; activate(); } });
  assert.equal(registered, 0);
  available.add('webServer'); activate(); assert.equal(registered, 25);
  await cleanup(); assert.equal(registered, 0);
});
