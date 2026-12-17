import test from 'node:test';
import assert from 'node:assert/strict';
import { translateWithLlm, DEFAULT_SETTINGS } from '../lib/llm-core.js';
import { createRuntime } from '../lib/host-runtime.js';
import { emptySessions } from '../lib/session-store.js';

const route = { provider: 'fake', model: 'instant' };
const payload = { text: '你好', ...DEFAULT_SETTINGS, route };
delete payload.port; delete payload.previewBeforeSend;
const gate = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const tick = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
const finish = { type: 'finish', reason: { kind: 'stop' } };
const block = (index, text) => ({ type: 'block-end', index, block: { type: 'text', text } });

test('model timings count preparation and first visible text, never reasoning; full snapshots support final replacement', async () => {
  let time = 0; const texts = [], timings = [];
  const llm = { prepareCall: async () => {
    time = 10;
    return { config: {}, stream: async function* () {
      time = 20; yield { type: 'reasoning-delta', index: 0, text: 'private reasoning' };
      time = 30; yield { type: 'text-delta', index: 1, text: ' ' };
      time = 40; yield { type: 'text-delta', index: 1, text: 'Hello world' };
      time = 45; yield block(1, 'Hello');
      time = 50; yield finish;
    } };
  } };
  assert.equal(await translateWithLlm(llm, payload, { clock: () => time, onText: value => texts.push(value), onTiming: value => timings.push(value) }), 'Hello');
  assert.deepEqual(texts, [' ', ' Hello world', 'Hello']);
  assert.deepEqual(timings, [{ prepareMs: 10 }, { prepareMs: 10, firstTextMs: 40 }]);
  assert.doesNotMatch(JSON.stringify([texts, timings]), /private/);
});

test('final-only text supplies first-text timing, split Unicode stays valid, identical snapshots are suppressed', async () => {
  for (const chunks of [[block(0, '最終😀'), finish], [{ type: 'text-delta', index: 0, text: '\ud83d' }, { type: 'text-delta', index: 0, text: '\ude00' }, block(0, '😀'), finish]]) {
    const texts = [], timings = [];
    const llm = { prepareCall: async () => ({ config: {}, stream: async function* () { yield* chunks; } }) };
    await translateWithLlm(llm, payload, { onText: value => texts.push(value), onTiming: value => timings.push(value) });
    assert.equal(texts.length, 1); assert.equal(texts[0].isWellFormed(), true); assert.equal(timings.length, 2);
    assert.ok(timings[1].firstTextMs >= timings[0].prepareMs);
  }
});

async function runtimeFixture(t, options = {}) {
  let saved = emptySessions();
  const runtime = createRuntime({ llm: {}, agentDefaultModel: { currentSelection: () => route } }, {
    store: { load: async () => DEFAULT_SETTINGS, save: async () => {} },
    sessionStore: { load: async () => structuredClone(saved), save: async value => { saved = structuredClone(value); } },
    sendOscImpl: async () => { assert.fail('No OSC calls in progress tests'); }, ...options,
  });
  t.after(() => runtime.dispose());
  const created = await runtime.rpc('session-create', {}); assert.equal(created.ok, true);
  return { runtime, id: created.value.session.id, saved: () => saved };
}

test('progress remains view-only until durable save and timings do not change the persisted schema', async t => {
  let time = 0, phase = 'create', stored = emptySessions();
  const saving = gate(), entered = gate(), model = gate(), progress = [];
  const f = await runtimeFixture(t, {
    clock: () => time, now: () => 1700000000000 + time,
    translateImpl: async (_llm, _request, { onText, onTiming }) => {
      time += 10; onTiming({ prepareMs: 10 }); onText('partial'); await model.promise;
      time += 30; onTiming({ prepareMs: 10, firstTextMs: 15 }); onText('final'); return 'final';
    },
    sessionStore: { load: async () => stored, save: async value => {
      if (phase === 'translate') { entered.resolve(); await saving.promise; time += 5; }
      stored = structuredClone(value);
    } },
  });
  phase = 'translate';
  const pending = f.runtime.rpc('translate', { sessionId: f.id, text: '你好' }, undefined, { onProgress: value => progress.push(value) });
  await tick(); assert.deepEqual(progress, [{ type: 'text', text: 'partial' }]);
  assert.equal(stored.sessions[0].messages.length, 0);
  assert.equal((await f.runtime.rpc('send', { sessionId: f.id, previewId: 'partial' })).ok, false);
  model.resolve(); await entered.promise;
  assert.equal(stored.sessions[0].messages.length, 0);
  assert.equal((await f.runtime.rpc('send', { sessionId: f.id, previewId: 'final' })).ok, false);
  saving.resolve(); const result = await pending; assert.equal(result.ok, true);
  assert.ok(result.value.preview?.id); assert.equal(stored.sessions[0].messages.length, 1);
  assert.deepEqual(result.value.timings, { preflightMs: 0, prepareMs: 10, firstTextMs: 15, modelMs: 40, saveMs: 5, hostTotalMs: 45 });
  assert.deepEqual(stored.sessions[0].metrics, { durationMs: 40 }); assert.equal(stored.sessions[0].timings, undefined);
});

test('clear bypasses an unrelated pending save and suppresses later progress and send authorization', async t => {
  const writing = gate(), entered = gate(), model = gate(); let hold = false, notify;
  let stored = emptySessions();
  const f = await runtimeFixture(t, {
    sessionStore: { load: async () => stored, save: async value => { if (hold) { entered.resolve(); await writing.promise; } stored = structuredClone(value); } },
    translateImpl: async (_llm, _request, { onText }) => { notify = onText; onText('early'); await model.promise; onText('late'); return 'complete'; },
  });
  const progress = [];
  const pending = f.runtime.rpc('translate', { sessionId: f.id, text: 'hi' }, undefined, { onProgress: event => progress.push(event.text) });
  await tick(); assert.equal(typeof notify, 'function');
  hold = true; const creating = f.runtime.rpc('session-create', {}); await entered.promise;
  // This promise resolves even while the save gate is held. A regression would
  // leave it pending, so use a deterministic microtask observation, no sleep.
  let cleared;
  const clear = f.runtime.rpc('preview-clear', { sessionId: f.id }).then(value => { cleared = value; });
  await tick(); assert.equal(cleared?.ok, true);
  notify('late external'); assert.deepEqual(progress, ['early']);
  writing.resolve(); hold = false; await creating; model.resolve();
  const result = await pending; await clear;
  assert.equal(result.ok, true); assert.equal(result.value.preview, null); assert.deepEqual(progress, ['early']);
});

for (const failure of ['provider', 'invalid', 'save', 'abort']) test(`partial ${failure} never produces a sendable preview or retries`, async t => {
  let phase = 'create', calls = 0, saved = emptySessions(); const abort = new AbortController();
  const f = await runtimeFixture(t, {
    translateImpl: async (_llm, _payload, { onText }) => {
      calls++; onText('partial');
      if (failure === 'provider') throw Error('private provider error');
      if (failure === 'abort') abort.abort();
      return failure === 'invalid' ? '\u0000' : 'complete';
    },
    sessionStore: { load: async () => saved, save: async value => { if (phase === 'translate' && failure === 'save') throw Error('disk failure'); saved = structuredClone(value); } },
  });
  phase = 'translate'; const progress = [];
  const result = await f.runtime.rpc('translate', { sessionId: f.id, text: 'hi' }, abort.signal, { onProgress: value => progress.push(value) });
  assert.equal(result.ok, false); assert.equal(result.value, undefined); assert.equal(calls, 1); assert.equal(progress.length, 1);
  assert.equal(saved.sessions[0].messages.length, 0);
  const send = await f.runtime.rpc('send', { sessionId: f.id, previewId: 'anything' }); assert.equal(send.ok, false);
});

test('model timeout after partial text aborts producer and never returns success', async () => {
  let signal; const texts = [];
  const llm = { prepareCall: async (_request, value) => { signal = value; return { config: {}, stream: async function* () {
    yield { type: 'text-delta', index: 0, text: 'partial' }; await new Promise(() => {});
  } }; } };
  await assert.rejects(translateWithLlm(llm, payload, { timeoutMs: 5, onText: value => texts.push(value) }), error => error.code === 'vrc-translate/timeout');
  assert.deepEqual(texts, ['partial']); assert.equal(signal.aborted, true);
});
