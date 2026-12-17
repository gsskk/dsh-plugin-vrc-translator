import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '../lib/host-runtime.js';
import { PluginError } from '../lib/host-core.js';
import { emptySessions, jsonSessionStore, validateSessions } from '../lib/session-store.js';
import { emptyContext, contextSignature, selectContext } from '../lib/translation-context.js';
import { DEFAULT_SETTINGS, MAX_CONTEXT_CHARS, CONTEXT_RETAIN_CHARS, MESSAGE_OVERHEAD_CHARS, historyEntrySize, systemPrompt, translateWithLlm } from '../lib/llm-core.js';

const route = { provider: 'test', model: 'A' };
// Diagnostics are joined at the API boundary, not written into v2/v3 history.
const conversationOnly = session => ({ ...session, messages: session.messages.map(({ timing, ...message }) => message) });
const historyOf = session => session.messages.map(({ id, original, translation, route }) => ({ id, original, translation, route }));
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
function memoryStore() {
  let value = emptySessions();
  return { load: async () => structuredClone(value), save: async next => { value = structuredClone(next); }, value: () => structuredClone(value) };
}
function setup(t, options = {}, root) {
  const calls = [], backing = options.sessionStore ?? memoryStore();
  const runtime = createRuntime(root ?? { llm: {}, agentDefaultModel: { currentSelection: () => route } }, {
    store: { load: async () => DEFAULT_SETTINGS, save: async () => {} }, sessionStore: backing,
    translateImpl: async (_llm, request) => { calls.push(structuredClone(request)); return `translation ${request.text}`; },
    sendOscImpl: async () => {}, ...options,
  });
  t.after(() => runtime.dispose());
  const rpc = async (endpoint, payload = {}) => {
    const response = await runtime.rpc(endpoint, payload);
    assert.equal(response.ok, true, JSON.stringify(response)); return response.value;
  };
  return { runtime, rpc, calls, backing, create: async () => (await rpc('session-create')).session,
    translate: async (id, text = '你好') => (await rpc('translate', { sessionId: id, text })).session,
    get: async id => (await rpc('session-get', { sessionId: id })).session };
}
async function tempStore(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-vrc-context-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'sessions.json'); return { path, store: jsonSessionStore(path) };
}
function assertError(result, code) { assert.equal(result.ok, false); assert.equal(result.error.code, `vrc-translate/${code}`); }

test('successful context appends stable complete pairs, is detached and isolated by session and survives restart', async t => {
  const { store } = await tempStore(t), first = setup(t, { sessionStore: store });
  const a = await first.create(), b = await first.create();
  const savedA = await first.translate(a.id, 'first');
  await first.translate(b.id, 'other');
  const appended = await first.translate(a.id, 'second');
  assert.deepEqual(first.calls.map(call => call.history), [[], [], historyOf(savedA)]);
  assert.equal(first.calls[0].messageId, savedA.messages[0].id);
  assert.equal(first.calls[2].messageId, appended.messages[1].id);
  assert.notEqual(first.calls[0].messageId, first.calls[2].messageId);
  assert.deepEqual(appended.context, { start: 0, signature: contextSignature(DEFAULT_SETTINGS, route), reason: 'initial' });
  const second = setup(t, { sessionStore: store });
  await second.translate(a.id, 'third');
  assert.deepEqual(second.calls[0].history, historyOf(appended));
  second.calls[0].history[0].original = 'mutated'; second.calls[0].history[0].route.model = 'mutated';
  assert.deepEqual((await second.get(a.id)).messages.slice(0, 2), appended.messages);
});

test('language, prompt, provider, model and reasoning changes reset context; A B A never revives old pairs', async t => {
  for (const change of ['sourceLanguage', 'targetLanguage', 'prompt', 'provider', 'model', 'reasoningEffort']) {
    const f = setup(t), a = await f.create(), b = await f.create();
    await f.translate(a.id, 'old A'); await f.translate(b.id, 'other');
    const isSettings = ['sourceLanguage', 'targetLanguage', 'prompt'].includes(change);
    const update = async changed => isSettings
      ? f.rpc('settings-save', { settings: changed ? { ...DEFAULT_SETTINGS, [change]: change === 'prompt' ? 'new prompt' : 'ja' } : { ...DEFAULT_SETTINGS } })
      : f.rpc('session-model', { sessionId: a.id, selection: changed ? { ...route, [change]: 'B' } : route });
    await update(true);
    assert.equal((await f.get(a.id)).context.reason, 'configuration');
    assert.equal((await f.get(a.id)).metrics, null);
    // Return to A before making a B request: signature-only matching would leak old A.
    await update(false); await f.translate(a.id, 'new A');
    assert.deepEqual(f.calls.at(-1).history, [], change);
    await update(true); await f.translate(a.id, 'new B');
    assert.deepEqual(f.calls.at(-1).history, [], change);
    await update(false); await f.translate(a.id, 'last A');
    assert.deepEqual(f.calls.at(-1).history, [], change);
    assert.equal((await f.get(a.id)).messages.length, 4);
    await f.translate(b.id, 'other next');
    assert.equal(f.calls.at(-1).history.length, isSettings ? 0 : 1, change);
  }
});

test('port-only and identical configuration saves preserve append-only context and metrics', async t => {
  const f = setup(t), session = await f.create(), saved = await f.translate(session.id);
  await f.rpc('settings-save', { settings: { ...DEFAULT_SETTINGS, port: 43210 } });
  await f.rpc('session-model', { sessionId: session.id, selection: route });
  assert.deepEqual((await f.get(session.id)).context, saved.context);
  assert.deepEqual((await f.get(session.id)).metrics, saved.metrics);
  await f.rpc('settings-save', { settings: { ...DEFAULT_SETTINGS, port: 43210 } });
  await f.translate(session.id, 'next');
  assert.deepEqual(f.calls.at(-1).history, historyOf(saved));
});

test('manual reset clears only active context and metrics, preserves display history and persists across restart', async t => {
  const { store } = await tempStore(t), f = setup(t, { sessionStore: store });
  const a = await f.create(), b = await f.create();
  const old = await f.translate(a.id), other = await f.translate(b.id);
  const reset = (await f.rpc('session-context-reset', { sessionId: a.id })).session;
  assert.deepEqual(reset.messages, old.messages);
  assert.deepEqual(reset.context, emptyContext(1, 'manual')); assert.equal(reset.metrics, null);
  assert.deepEqual(await f.get(b.id), other);
  const g = setup(t, { sessionStore: store });
  assert.deepEqual(await g.get(a.id), reset);
  const next = await g.translate(a.id, 'new'); assert.deepEqual(g.calls[0].history, []);
  await g.translate(a.id, 'newer'); assert.deepEqual(g.calls[1].history, historyOf(next).slice(1));
  const list = await g.rpc('sessions-list');
  assert.equal(list.sessions.find(s => s.id === a.id).messageCount, 3);
  assert.deepEqual(list.sessions.find(s => s.id === a.id).context, (await g.get(a.id)).context);
});

test('manual reset rejects busy translation, send and settings without resetting committed state', async t => {
  for (const operation of ['translate', 'send', 'settings']) {
    const started = deferred(), release = deferred(); let block = false;
    const f = setup(t, {
      translateImpl: async () => { if (block && operation === 'translate') { started.resolve(); await release.promise; } return 'Hello'; },
      sendOscImpl: async () => { started.resolve(); await release.promise; },
      store: { load: async () => DEFAULT_SETTINGS, save: async () => { started.resolve(); await release.promise; } },
    });
    const session = await f.create();
    const { preview } = await f.rpc('translate', { sessionId: session.id, text: 'old' });
    const before = await f.get(session.id); block = true;
    const pending = operation === 'translate' ? f.translate(session.id, 'next')
      : operation === 'send' ? f.rpc('send', { sessionId: session.id, previewId: preview.id })
      : f.rpc('settings-save', { settings: { ...DEFAULT_SETTINGS, port: 43210 } });
    await started.promise;
    try {
      assertError(await f.runtime.rpc('session-context-reset', { sessionId: session.id }), 'busy');
      assert.deepEqual(await f.get(session.id), before);
    } finally { release.resolve(); await pending; }
  }
});

test('manual reset save failure preserves committed context and metrics; retry clears them', async t => {
  const backing = memoryStore(); let fail = false;
  const f = setup(t, { sessionStore: { load: backing.load, save: async next => { if (fail) throw new PluginError('sessions-write', 'failed'); await backing.save(next); } } });
  const session = await f.create(), before = await f.translate(session.id); fail = true;
  assertError(await f.runtime.rpc('session-context-reset', { sessionId: session.id }), 'sessions-write');
  assert.deepEqual(await f.get(session.id), before); assert.deepEqual(backing.value().sessions[0], conversationOnly(before));
  fail = false; await f.translate(session.id, 'after failure');
  assert.deepEqual(f.calls.at(-1).history, historyOf(before));
  await f.rpc('session-context-reset', { sessionId: session.id });
  await f.translate(session.id, 'after reset'); assert.deepEqual(f.calls.at(-1).history, []);
});

test('manual reset validates payload and missing session IDs without changing history', async t => {
  const f = setup(t), session = await f.create(); await f.translate(session.id);
  const before = await f.get(session.id);
  for (const payload of [null, [], {}, { sessionId: 'native' }, { sessionId: session.id, extra: true }]) {
    assertError(await f.runtime.rpc('session-context-reset', payload), 'bad-request');
  }
  assertError(await f.runtime.rpc('session-context-reset', { sessionId: 'vrc-00000000-0000-0000-0000-000000000000' }), 'session-not-found');
  assert.deepEqual(await f.get(session.id), before);
});

function entry(index, size) {
  const original = `u${index}`.padEnd(Math.max(2, size - 16000 - MESSAGE_OVERHEAD_CHARS * 2), 'u');
  return { id: `pair-${index}`, original, translation: 't'.repeat(size - original.length - MESSAGE_OVERHEAD_CHARS * 2), route: { ...route } };
}
test('24000 budget is inclusive; overflow retains newest complete pairs up to 6000, not a partial pair', () => {
  assert.equal(MAX_CONTEXT_CHARS, 24000); assert.equal(CONTEXT_RETAIN_CHARS, 6000);
  const settings = { ...DEFAULT_SETTINGS }, text = 'current';
  const overhead = systemPrompt(settings).length + text.length + MESSAGE_OVERHEAD_CHARS;
  const sizes = [MAX_CONTEXT_CHARS - overhead - 6000, 2500, 3500];
  const messages = sizes.map((size, i) => entry(i, size));
  const session = { messages, context: { start: 0, signature: contextSignature(settings, route), reason: 'initial' } };
  const exact = selectContext(session, settings, route, text);
  assert.equal(exact.context.start, 0); assert.deepEqual(exact.history, messages);
  exact.history[0].original = 'mutated'; exact.history[0].route.model = 'mutated';
  assert.notEqual(messages[0].original, 'mutated'); assert.equal(messages[0].route.model, 'A');
  const overflow = selectContext(session, settings, route, text + 'x');
  assert.deepEqual(overflow.context, { start: 1, signature: session.context.signature, reason: 'budget' });
  assert.deepEqual(overflow.history, messages.slice(1));
  assert.equal(overflow.history.reduce((sum, pair) => sum + historyEntrySize(pair), 0), 6000);
  assert.equal(overhead + 1 + overflow.history.reduce((sum, pair) => sum + historyEntrySize(pair), 0) <= 24000, true);
  assert.equal(session.context.start, 0, 'selection must not mutate committed state');
  const oversizedLast = { ...session, messages: [entry(0, 16000), entry(1, 6001), entry(2, 2500)] };
  assert.deepEqual(selectContext(oversizedLast, settings, route, text).history, oversizedLast.messages.slice(2));
  const tooBig = { ...session, messages: [entry(0, 16000), entry(1, 7000)] };
  assert.deepEqual(selectContext(tooBig, settings, route, text).history, []);
});

test('budget rebasing never crosses manual, configuration or legacy boundaries and keeps append-only suffix', () => {
  for (const reason of ['manual', 'configuration', 'legacy']) {
    const messages = [entry(0, 500), entry(1, 16000), entry(2, 6001), entry(3, 2500)];
    const signature = contextSignature(DEFAULT_SETTINGS, route);
    const session = { messages, context: { start: 1, signature, reason } };
    const result = selectContext(session, DEFAULT_SETTINGS, route, 'next');
    assert.equal(result.context.start, 3); assert.deepEqual(result.history, messages.slice(3));
    const next = { messages: [...messages, entry(4, 200)], context: result.context };
    const appended = selectContext(next, DEFAULT_SETTINGS, route, 'next');
    assert.deepEqual(appended.history, next.messages.slice(3)); assert.equal(appended.context.start, 3);
    // A short current segment must not pull in the old small pair even if the retention budget has room.
    const bounded = { messages: [entry(0, 500), entry(1, 2500)], context: { start: 1, signature, reason } };
    assert.deepEqual(selectContext(bounded, DEFAULT_SETTINGS, route, 'next').history, bounded.messages.slice(1));
  }
});

test('budget rebasing persists without truncating display history, and restart appends only the retained suffix', async t => {
  const { store } = await tempStore(t), requests = [];
  const options = { sessionStore: store, translateImpl: async (_llm, request) => {
    requests.push(structuredClone(request)); return 't'.repeat(3000);
  } };
  const f = setup(t, options), session = await f.create();
  const text = 'u'.repeat(1000);
  for (let index = 0; index < 7; index++) await f.translate(session.id, text);
  assert.deepEqual(requests.slice(0, 6).map(request => request.history.length), [0, 1, 2, 3, 4, 5]);
  const saved = await f.get(session.id);
  assert.equal(saved.messages.length, 7);
  assert.deepEqual(saved.context, { start: 5, signature: contextSignature(DEFAULT_SETTINGS, route), reason: 'budget' });
  assert.deepEqual(requests[5].history, historyOf(saved).slice(0, 5));
  assert.deepEqual(requests[6].history, historyOf(saved).slice(5, 6));
  for (const request of requests) {
    assert.ok(systemPrompt(request).length + request.text.length + MESSAGE_OVERHEAD_CHARS
      + request.history.reduce((sum, pair) => sum + historyEntrySize(pair), 0) <= MAX_CONTEXT_CHARS);
  }
  const restarted = setup(t, options); await restarted.translate(session.id, text);
  assert.deepEqual(requests.at(-1).history, historyOf(saved).slice(5));
  assert.equal((await restarted.get(session.id)).messages.length, 8);
});

test('unsupported session schemas are rejected without rewriting or silently creating empty history', async t => {
  const { path, store } = await tempStore(t), f = setup(t), session = await f.create();
  await f.translate(session.id, 'saved original');
  for (const version of [1, 4]) {
    const unsupported = f.backing.value(); unsupported.version = version;
    const original = JSON.stringify(unsupported);
    await writeFile(path, original);
    await assert.rejects(store.load(), error => error.code === 'vrc-translate/sessions-read');
    const g = setup(t, { sessionStore: store });
    const result = await g.runtime.rpc('sessions-list', {});
    assert.equal(result.ok, false);
    assert.equal(g.calls.length, 0);
    assert.equal(await readFile(path, 'utf8'), original);
  }
});

test('provider failure, invalid translation, cancellation and history-save failure never pollute context or metrics', async t => {
  for (const failure of ['provider', 'invalid', 'cancelled', 'save']) {
    const backing = memoryStore(); let fail = false;
    const calls = [];
    const f = setup(t, {
      sessionStore: { load: backing.load, save: async next => { if (fail && failure === 'save') throw new PluginError('sessions-write', 'failed'); await backing.save(next); } },
      translateImpl: async (_llm, request, { onUsage }) => {
        calls.push(structuredClone(request)); onUsage({ inputTokens: fail ? 999 : 1 });
        if (fail && failure === 'provider') throw new Error('secret');
        if (fail && failure === 'cancelled') throw new PluginError('cancelled', 'cancelled');
        return fail && failure === 'invalid' ? '' : 'Hello';
      },
    });
    const session = await f.create(), before = await f.translate(session.id); fail = true;
    const response = await f.runtime.rpc('translate', { sessionId: session.id, text: 'failed' });
    assert.equal(response.ok, false, failure); assert.deepEqual(await f.get(session.id), before);
    assert.deepEqual(backing.value().sessions[0], conversationOnly(before));
    fail = false; await f.translate(session.id, 'success'); assert.deepEqual(calls.at(-1).history, historyOf(before));
    assert.notEqual(calls.at(-1).messageId, calls.at(-2).messageId);
  }
});

test('late concurrent results after settings A B A or model A B A stay display-only and never restore context', async t => {
  for (const boundary of ['settings', 'model']) {
    const started = deferred(), release = deferred(); let blocked = 0, hold = false;
    const f = setup(t, { translateImpl: async (_llm, request, { onUsage }) => {
      f.calls.push(structuredClone(request));
      if (hold) { if (++blocked === 2) started.resolve(); await release.promise; }
      onUsage({ inputTokens: 3 }); return 'Hello';
    } });
    const a = await f.create(), b = await f.create(); await f.translate(a.id, 'old A'); await f.translate(b.id, 'old B'); hold = true;
    const pending = [f.translate(a.id, 'late A'), f.translate(b.id, 'late B')]; await started.promise;
    if (boundary === 'settings') {
      await f.rpc('settings-save', { settings: { ...DEFAULT_SETTINGS, targetLanguage: 'ja' } });
      await f.rpc('settings-save', { settings: DEFAULT_SETTINGS });
    } else {
      for (const session of [a, b]) {
        await f.rpc('session-model', { sessionId: session.id, selection: { ...route, model: 'B' } });
        await f.rpc('session-model', { sessionId: session.id, selection: route });
      }
    }
    release.resolve(); const results = await Promise.all(pending);
    for (const result of results) {
      assert.equal(result.messages.length, 2); assert.deepEqual(result.context, emptyContext(2, 'configuration')); assert.equal(result.metrics, null);
    }
    hold = false; await f.translate(a.id, 'new A'); await f.translate(b.id, 'new B');
    assert.deepEqual(f.calls.slice(-2).map(call => call.history), [[], []]);
  }
});

test('same-tick model change and translation capture the new segment epoch with its model snapshot', async t => {
  const f = setup(t), session = await f.create();
  const oldA = await f.translate(session.id, 'old A');
  const selection = { ...route, model: 'B' };
  const [, firstB] = await Promise.all([
    f.rpc('session-model', { sessionId: session.id, selection }),
    f.translate(session.id, 'first B'),
  ]);
  assert.deepEqual(f.calls.at(-1).route, selection);
  assert.deepEqual(f.calls.at(-1).history, []);
  assert.deepEqual(firstB.context, { start: 1, signature: contextSignature(DEFAULT_SETTINGS, selection), reason: 'configuration' });
  assert.notEqual(firstB.metrics, null);
  assert.deepEqual(firstB.messages[0], oldA.messages[0]);
  await f.translate(session.id, 'next B');
  assert.deepEqual(f.calls.at(-1).history, historyOf(firstB).slice(1));
});

test('failed model or settings context-reset save cannot advance epoch or discard an in-flight A segment', async t => {
  for (const boundary of ['model', 'settings']) {
    const backing = memoryStore(), started = deferred(), release = deferred();
    let failSave = false, hold = false, settingsSaves = 0;
    const f = setup(t, {
      sessionStore: { load: backing.load, save: async next => {
        if (failSave) throw new PluginError('sessions-write', 'failed');
        await backing.save(next);
      } },
      store: { load: async () => DEFAULT_SETTINGS, save: async () => { settingsSaves++; } },
      translateImpl: async (_llm, request, { onUsage }) => {
        f.calls.push(structuredClone(request));
        if (hold) { started.resolve(); await release.promise; }
        onUsage({ inputTokens: hold ? 2 : 1 }); return 'Hello';
      },
    });
    const session = await f.create(), before = await f.translate(session.id, 'first A');
    hold = true;
    const pending = f.translate(session.id, 'second A'); await started.promise;
    failSave = true;
    try {
      const failed = boundary === 'model'
        ? await f.runtime.rpc('session-model', { sessionId: session.id, selection: { ...route, model: 'B' } })
        : await f.runtime.rpc('settings-save', { settings: { ...DEFAULT_SETTINGS, targetLanguage: 'ja' } });
      assertError(failed, 'sessions-write');
      assert.deepEqual(await f.get(session.id), before);
      assert.deepEqual(backing.value().sessions[0], conversationOnly(before));
      assert.deepEqual((await f.rpc('settings-get')).settings, DEFAULT_SETTINGS);
      assert.equal(settingsSaves, 0);
    } finally { failSave = false; release.resolve(); }
    const secondA = await pending;
    assert.deepEqual(secondA.model, route);
    assert.deepEqual(secondA.context, before.context);
    assert.equal(secondA.messages.length, 2);
    assert.equal(secondA.metrics.uncachedInputTokens, 2);
    assert.deepEqual(f.calls.at(-1).history, historyOf(before));
    hold = false; await f.translate(session.id, 'third A');
    assert.deepEqual(f.calls.at(-1).history, historyOf(secondA));
  }
});

test('failed settings save still conservatively persists a boundary and late output cannot undo it', async t => {
  const started = deferred(), release = deferred(); let hold = false;
  const f = setup(t, {
    store: { load: async () => DEFAULT_SETTINGS, save: async () => { throw new PluginError('settings-write', 'failed'); } },
    translateImpl: async (_llm, request) => { f.calls.push(structuredClone(request)); if (hold) { started.resolve(); await release.promise; } return 'Hello'; },
  });
  const session = await f.create(); await f.translate(session.id, 'old'); hold = true;
  const pending = f.translate(session.id, 'late'); await started.promise;
  assertError(await f.runtime.rpc('settings-save', { settings: { ...DEFAULT_SETTINGS, targetLanguage: 'ja' } }), 'settings-write');
  release.resolve(); const late = await pending;
  assert.deepEqual(late.context, emptyContext(2, 'configuration')); assert.equal(late.metrics, null);
  assert.deepEqual((await f.rpc('settings-get')).settings, DEFAULT_SETTINGS);
  hold = false; await f.translate(session.id, 'new'); assert.deepEqual(f.calls.at(-1).history, []);
});

test('metrics record duration without inventing absent token counters; validated usage is exposed and persists', async t => {
  const { store } = await tempStore(t); let time = 100, usage;
  const f = setup(t, { sessionStore: store, now: () => time, translateImpl: async (_llm, _request, options) => {
    time += 12; if (usage !== undefined) options.onUsage(usage); return 'Hello';
  } });
  const session = await f.create(); assert.equal(session.metrics, null);
  const absent = await f.translate(session.id); assert.deepEqual(absent.metrics, { durationMs: 12 });
  usage = { inputTokens: 8, outputTokens: 4, cacheReadTokens: 20, cacheWriteTokens: 0, totalTokens: 32, secret: 999 };
  const saved = await f.translate(session.id);
  const expected = { durationMs: 12, uncachedInputTokens: 8, outputTokens: 4, cacheReadTokens: 20, cacheWriteTokens: 0, totalTokens: 32 };
  assert.deepEqual(saved.metrics, expected);
  assert.deepEqual((await f.rpc('sessions-list')).sessions[0].metrics, expected);
  const g = setup(t, { sessionStore: store }); assert.deepEqual((await g.get(session.id)).metrics, expected);
  usage = { inputTokens: -1, outputTokens: 1.5, cacheReadTokens: NaN, cacheWriteTokens: '3', totalTokens: Infinity };
  assert.deepEqual((await f.translate(session.id)).metrics, { durationMs: 12 });
  usage = undefined; assert.deepEqual((await f.translate(session.id)).metrics, { durationMs: 12 });
});

test('host reads DSH usage after finish without treating cached tokens as uncached input', async t => {
  let time = 0;
  const root = { agentDefaultModel: { currentSelection: () => route }, llm: { async prepareCall(config) {
    return { config, stream: () => (async function* () {
      yield { type: 'text-delta', index: 0, text: 'Hello' };
      yield { type: 'usage', usage: { inputTokens: 7, cacheReadTokens: 15 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
      time = 25; yield { type: 'usage', usage: { outputTokens: 2, cacheWriteTokens: 1, totalTokens: 25 } };
    })() };
  } } };
  const f = setup(t, { translateImpl: translateWithLlm, now: () => time }, root), session = await f.create();
  assert.deepEqual((await f.translate(session.id)).metrics, { durationMs: 25, uncachedInputTokens: 7, outputTokens: 2, cacheReadTokens: 15, cacheWriteTokens: 1, totalTokens: 25 });
});

test('v2 schema strictly validates context and metrics; missing metrics is not silently converted to zero', async t => {
  const f = setup(t), session = await f.create(); await f.translate(session.id);
  const good = f.backing.value();
  for (const mutate of [
    s => { delete s.context; }, s => { delete s.metrics; }, s => { s.metrics = {}; },
    s => { s.metrics = { durationMs: -1 }; }, s => { s.metrics = { durationMs: 0, outputTokens: null }; },
    s => { s.metrics = { durationMs: 0, inputTokens: 1 }; }, s => { s.metrics = { durationMs: 0.5 }; },
    s => { s.context.start = -1; }, s => { s.context.start = 2; }, s => { s.context.start = 0.5; },
    s => { s.context.signature = 'bad'; }, s => { s.context.signature = null; },
    s => { s.context.reason = 'unknown'; }, s => { s.context.extra = true; },
  ]) {
    const bad = structuredClone(good); mutate(bad.sessions[0]); assert.throws(() => validateSessions(bad));
  }
  const nullMetrics = structuredClone(good); nullMetrics.sessions[0].metrics = null;
  assert.deepEqual(validateSessions(nullMetrics), nullMetrics);
  const zeroMetrics = structuredClone(good); zeroMetrics.sessions[0].metrics = { durationMs: 0, uncachedInputTokens: 0 };
  assert.deepEqual(validateSessions(zeroMetrics), zeroMetrics);
});
