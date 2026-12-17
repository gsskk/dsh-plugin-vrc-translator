import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRuntime } from '../lib/host-runtime.js';
import { emptySessions } from '../lib/session-store.js';
import { DEFAULT_SETTINGS } from '../lib/llm-core.js';

const copy = value => structuredClone(value);
function gate() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
async function until(predicate) { for (let i = 0; i < 500; i++) { if (predicate()) return; await Promise.resolve(); } assert.ok(predicate(), 'expected asynchronous checkpoint'); }
function setup(t, initialize) {
  let data = emptySessions(), config = { pythonPath: '', runtimeRoot: '', readingLanguage: 'zh-CN', inputGuard: false };
  const calls = [], saves = [], model = [], helpers = [], gates = [];
  let loads = 0, saveHook = null;
  const runtime = createRuntime({ llm: {}, agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'mock' }) } }, {
    store: { load: async () => ({ ...DEFAULT_SETTINGS }), save: async () => {} },
    sessionStore: { load: async () => copy(data), save: async value => { data = copy(value); } },
    translateImpl: async (_llm, request) => { model.push(copy(request)); return 'Hello'; },
    sendOscImpl: async () => assert.fail('initialization must not send OSC'),
    ocrOptions: {
      timerMs: 3600000, managedRoot: join(tmpdir(), 'mock-ocr-managed-root'),
      configStore: { load: async () => { loads++; return copy(config); }, save: async value => { saves.push(copy(value)); await saveHook?.(value); config = copy(value); } },
      initializeImpl: async options => { calls.push(options); return initialize ? initialize(options, calls.length) : { pythonPath: join(tmpdir(), 'Python311', 'python.exe'), runtimeRoot: join(tmpdir(), 'mock-ocr-runtime'), reused: true }; },
      bridgeFactory: () => { helpers.push(true); throw new Error('must not start helper during setup'); },
    },
  });
  t.after(async () => { for (const item of gates) item.resolve(); await runtime.dispose(); });
  const raw = (endpoint, payload = {}) => runtime.rpc(endpoint, payload);
  const rpc = async (endpoint, payload = {}) => { const result = await raw(endpoint, payload); assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
  const create = async () => (await rpc('session-create')).session;
  const enable = async sessionId => { const state = await rpc('ocr-enable', { sessionId }); return { sessionId, leaseId: state.leaseId }; };
  const state = owner => rpc('ocr-state', owner);
  const result = () => ({ pythonPath: join(tmpdir(), 'Python311', 'python.exe'), runtimeRoot: join(tmpdir(), 'mock-ocr-runtime'), reused: true });
  return { runtime, raw, rpc, create, enable, state, result, calls, saves, model, helpers, loads: () => loads, data: () => copy(data), config: () => copy(config),
    onSave(fn) { saveHook = fn; }, cleanup(...items) { gates.push(...items); } };
}

test('one-click setup remains completely absent from default/off and activation alone', async t => {
  const f = setup(t), session = await f.create();
  await f.rpc('translate', { sessionId: session.id, text: '你好' });
  assert.equal(f.loads(), 0); assert.equal(f.calls.length, 0); assert.equal(f.helpers.length, 0);
  assert.equal((await f.raw('ocr-initialize', { sessionId: session.id, leaseId: 'not-active' })).ok, false);
  assert.equal(f.calls.length, 0);
  const owner = await f.enable(session.id), enabled = await f.state(owner);
  assert.equal(enabled.setup.state, 'idle'); assert.equal(f.calls.length, 0); assert.equal(f.helpers.length, 0);
  assert.equal(f.data().version, 2);
});

test('initialize immediately returns a bounded job, duplicate click coalesces, ready auto-saves verified configuration', async t => {
  const pending = gate(), f = setup(t, async () => { await pending.promise; return f.result(); }); f.cleanup(pending);
  const session = await f.create(), owner = await f.enable(session.id);
  const first = await f.rpc('ocr-initialize', { ...owner, readingLanguage: 'ja', inputGuard: true, drawBorder: true });
  assert.equal(first.setup.state, 'running'); assert.match(first.setup.jobId, /^[0-9a-f-]{36}$/u);
  const duplicate = await f.rpc('ocr-initialize', { ...owner, readingLanguage: 'en', inputGuard: false });
  assert.equal(duplicate.setup.jobId, first.setup.jobId);
  await until(() => f.calls.length === 1);
  assert.equal(f.saves.length, 0); assert.equal(f.model.length, 0); assert.equal(f.helpers.length, 0);
  pending.resolve(); await until(() => f.saves.length === 1);
  let ready;
  for (let i = 0; i < 10; i++) { ready = await f.state(owner); if (ready.setup.state === 'ready') break; }
  assert.equal(ready.setup.state, 'ready'); assert.equal(ready.setup.reused, true);
  assert.equal(ready.config.pythonPath, f.result().pythonPath); assert.equal(ready.config.runtimeRoot, f.result().runtimeRoot);
  assert.equal(ready.config.readingLanguage, 'ja'); assert.equal(ready.config.inputGuard, true); assert.equal(ready.config.drawBorder, true);
  assert.equal(f.data().version, 2); assert.equal(f.model.length, 0); assert.equal(f.helpers.length, 0);
});

test('setup progress is stage-only, invalid or late callbacks cannot mutate a completed job', async t => {
  const pending = gate(), f = setup(t, async options => { await pending.promise; return f.result(); }); f.cleanup(pending);
  const session = await f.create(), owner = await f.enable(session.id);
  await f.rpc('ocr-initialize', owner); await until(() => f.calls.length === 1);
  const progress = f.calls[0].onProgress;
  progress({ stage: 'download', message: 'PRIVATE_NATIVE_SECRET', progress: .5 });
  const working = await f.state(owner);
  assert.equal(working.setup.stage, 'download'); assert.equal(working.setup.progress, .5);
  assert.doesNotMatch(JSON.stringify(working.setup), /PRIVATE_NATIVE_SECRET/u);
  progress({ stage: 'unknown', message: 'bad', progress: .7 });
  assert.equal((await f.state(owner)).setup.stage, 'download');
  progress({ stage: 'verify', progress: NaN }); assert.equal((await f.state(owner)).setup.progress, null);
  pending.resolve(); await until(() => f.saves.length === 1);
  for (let i = 0; i < 20 && (await f.state(owner)).setup.state === 'running'; i++) await Promise.resolve();
  const ready = await f.state(owner); assert.equal(ready.setup.state, 'ready'); progress({ stage: 'install', progress: .1 });
  assert.deepEqual((await f.state(owner)).setup, ready.setup);
});

test('initialization blocks discovery/config/capture and never creates a helper while installing', async t => {
  const pending = gate(), f = setup(t, async () => { await pending.promise; return f.result(); }); f.cleanup(pending);
  const owner = await f.enable((await f.create()).id); await f.rpc('ocr-initialize', owner);
  for (const [endpoint, extra] of [['ocr-windows', {}], ['ocr-start', { hwnd: 1, pid: 2 }], ['ocr-config-save', { config: f.config() }]]) {
    const response = await f.raw(endpoint, { ...owner, ...extra }); assert.equal(response.ok, false); assert.equal(response.error.code, 'vrc-translate/busy');
  }
  assert.equal(f.helpers.length, 0); assert.equal(f.model.length, 0);
});

test('explicit cancel aborts initializer and leaves old config unchanged', async t => {
  const f = setup(t, options => new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('private cancellation trace')), { once: true })));
  const owner = await f.enable((await f.create()).id); await f.rpc('ocr-initialize', owner); await until(() => f.calls.length === 1);
  await f.rpc('ocr-cancel-initialize', owner);
  let value;
  for (let i = 0; i < 10; i++) { value = await f.state(owner); if (value.setup.state === 'cancelled') break; }
  assert.equal(value.setup.state, 'cancelled'); assert.equal(f.calls[0].signal.aborted, true);
  assert.equal(f.saves.length, 0); assert.equal(value.config.pythonPath, ''); assert.equal(f.helpers.length, 0);
});

test('a setup failure is visible/redacted and only another explicit click retries with a new job id', async t => {
  const f = setup(t, async (_options, index) => { if (index === 1) throw new Error('PRIVATE_DOWNLOAD_SECRET'); return f.result(); });
  const owner = await f.enable((await f.create()).id), first = await f.rpc('ocr-initialize', owner);
  let failed;
  for (let i = 0; i < 10; i++) { failed = await f.state(owner); if (failed.setup.state === 'error') break; }
  assert.equal(failed.setup.state, 'error'); assert.doesNotMatch(JSON.stringify(failed), /PRIVATE_DOWNLOAD_SECRET/u);
  await f.state(owner); assert.equal(f.calls.length, 1); assert.equal(f.saves.length, 0);
  const retry = await f.rpc('ocr-initialize', owner); assert.notEqual(retry.setup.jobId, first.setup.jobId);
  await until(() => f.saves.length === 1); assert.equal(f.calls.length, 2);
});

test('disable cancels old setup, late completion cannot publish config, and a new owner initializes serially', async t => {
  const pending = gate(), f = setup(t, async (_options, index) => { if (index === 1) await pending.promise; return f.result(); }); f.cleanup(pending);
  const session = await f.create(), old = await f.enable(session.id); await f.rpc('ocr-initialize', { ...old, inputGuard: true }); await until(() => f.calls.length === 1);
  await f.rpc('ocr-disable', old); assert.equal(f.calls[0].signal.aborted, true);
  const next = await f.enable(session.id); await f.rpc('ocr-initialize', next);
  assert.equal(f.calls.length, 1); assert.equal(f.saves.length, 0);
  pending.resolve(); await until(() => f.calls.length === 2); await until(() => f.saves.length === 1);
  let state;
  for (let i = 0; i < 10; i++) { state = await f.state(next); if (state.setup.state === 'ready') break; }
  assert.equal(state.setup.state, 'ready'); assert.equal(state.config.inputGuard, false);
  assert.equal(f.saves.length, 1); assert.equal(f.model.length, 0); assert.equal(f.helpers.length, 0);
});

test('configuration save failure cannot report setup ready or overwrite live settings', async t => {
  const f = setup(t); f.onSave(async () => { throw new Error('PRIVATE_DISK_ERROR'); });
  const owner = await f.enable((await f.create()).id); await f.rpc('ocr-initialize', owner);
  let value;
  for (let i = 0; i < 20; i++) { value = await f.state(owner); if (value.setup.state === 'error') break; }
  assert.equal(value.setup.state, 'error'); assert.equal(value.config.pythonPath, '');
  assert.doesNotMatch(JSON.stringify(value), /PRIVATE_DISK_ERROR/u); assert.equal(f.helpers.length, 0);
});

test('invalid initializer results and input preferences fail without saving or capturing', async t => {
  const f = setup(t, async () => ({ pythonPath: 'relative.exe', runtimeRoot: 'relative', reused: true }));
  const owner = await f.enable((await f.create()).id);
  assert.equal((await f.raw('ocr-initialize', { ...owner, inputGuard: 'yes' })).ok, false);
  assert.equal((await f.raw('ocr-initialize', { ...owner, drawBorder: 'no' })).ok, false);
  assert.equal((await f.raw('ocr-initialize', { ...owner, readingLanguage: 'auto' })).ok, false);
  assert.equal(f.calls.length, 0);
  await f.rpc('ocr-initialize', owner);
  let result;
  for (let i = 0; i < 10; i++) { result = await f.state(owner); if (result.setup.state === 'error') break; }
  assert.equal(result.setup.state, 'error'); assert.equal(f.saves.length, 0); assert.equal(f.helpers.length, 0);
});
