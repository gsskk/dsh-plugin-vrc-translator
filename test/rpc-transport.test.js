import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { registerRpc, RPC_ENDPOINTS } from '../lib/rpc-transport.js';

const endpoints = [
  'settings-get', 'settings-save', 'sessions-list',
  'session-create', 'session-get', 'session-select', 'session-delete',
  'session-model', 'session-context-reset', 'preview-clear', 'translate', 'send', 'message-timing',
  'ocr-enable', 'ocr-state', 'ocr-config-save', 'ocr-windows', 'ocr-start',
  'ocr-stop', 'ocr-pause', 'ocr-disable', 'ocr-receive', 'ocr-candidate-ignore',
  'ocr-initialize', 'ocr-cancel-initialize',
];
const methodFor = endpoint => 'dsh-vrc-translate/' + endpoint;
const pathFor = endpoint => '/api/' + methodFor(endpoint);
const envelope = (endpoint = 'settings-get', overrides = {}) => ({ type: 'client-request', rpcId: 'request-1', method: methodFor(endpoint), payload: {}, ...overrides });
function request(body = envelope(), { method = 'POST', contentType = 'application/json', endpoint = 'settings-get', raw = false, signal } = {}) {
  const headers = contentType === null ? {} : { 'content-type': contentType };
  return new Request('http://127.0.0.1' + pathFor(endpoint), {
    method, headers, ...(['GET', 'HEAD'].includes(method) ? {} : { body: raw ? body : JSON.stringify(body) }), ...(signal ? { signal } : {}),
  });
}

// This fixture calls already-admitted Fetch handlers, not an HTTP server.
// Connection's real shared /api carrier owns Host/Origin checks, authentication
// and owner-Peer authorization. Parent integration must verify those checks;
// these unit tests ensure registration never creates a bypass/raw HTTP route.
function setup({ failAt = -1, removeFailures = [], rpcImpl } = {}) {
  const routes = new Map(), registered = [], removed = [], calls = [];
  const failure = new Error('registration failed');
  const scope = {
    get root() { assert.fail('Do not escape plugin scope'); },
    get webServer() { assert.fail('Do not bypass the shared /api carrier'); },
    connection: {
      get rpc() { assert.fail('Do not use generic channel registration'); },
      fetch: { register(route) {
        if (registered.length === failAt) throw failure;
        assert.equal(routes.has(route.path), false); registered.push(route); routes.set(route.path, route);
        return () => {
          removed.push(route.path); routes.delete(route.path);
          if (removeFailures.includes(route.path)) throw new Error('remove failed: ' + route.path);
        };
      } },
    },
  };
  const rpc = async (...args) => {
    calls.push(args);
    return rpcImpl ? rpcImpl(...args) : { ok: true, value: { endpoint: args[0], payload: args[1] } };
  };
  return { routes, registered, removed, calls, scope, rpc, failure,
    install() { return registerRpc(scope, rpc); },
    fetch(req) { const route = routes.get(new URL(req.url).pathname); assert.ok(route, 'exact route must exist'); return route.fetch(req); },
  };
}

test('transport registers exactly all fixed RPC endpoints through Connection Fetch, with no dynamic or unauthenticated route', () => {
  assert.equal(Object.isFrozen(RPC_ENDPOINTS), true);
  assert.deepEqual(RPC_ENDPOINTS, endpoints); assert.equal(new Set(RPC_ENDPOINTS).size, endpoints.length);
  const f = setup(), dispose = f.install();
  assert.equal(f.registered.length, endpoints.length); assert.equal(f.calls.length, 0);
  assert.deepEqual([...f.routes.keys()], endpoints.map(pathFor));
  for (const descriptor of f.registered) {
    assert.deepEqual(Object.keys(descriptor).sort(), ['fetch', 'methods', 'path', 'requestBody']);
    assert.deepEqual(descriptor.methods, ['POST']); assert.equal(descriptor.requestBody, 'buffered');
    assert.equal(typeof descriptor.fetch, 'function');
  }
  for (const path of ['/dsh-vrc-translate/settings-get', '/api/dsh-vrc-translate', '/api/dsh-vrc-translate/unknown', '/api/dsh-vrc-translate/ocr-unknown', '/api/dsh-vrc-translate/settings-get/extra']) {
    assert.equal(f.routes.has(path), false);
  }
  dispose(); assert.equal(f.routes.size, 0);
});

test('fixed endpoint list covers actual host and OCR RPC dispatch branches', async () => {
  const host = await readFile(new URL('../lib/host-runtime.js', import.meta.url), 'utf8');
  const ocr = await readFile(new URL('../lib/ocr-runtime.js', import.meta.url), 'utf8');
  const actual = new Set([...host.matchAll(/(?<!typeof )\bendpoint\s*===\s*'([^']+)'/gu), ...ocr.matchAll(/(?<!typeof )\bendpoint\s*===\s*'([^']+)'/gu)].map(match => match[1]));
  const extras = /const extras = \{([^\n]+)\};/u.exec(ocr); assert.ok(extras, 'review endpoint discovery if OCR dispatch structure changes');
  for (const match of extras[1].matchAll(/'([^']+)'\s*:/gu)) actual.add(match[1]);
  assert.deepEqual([...RPC_ENDPOINTS].sort(), [...actual].sort());
});

test('every endpoint accepts the client envelope and returns a standard server envelope, retaining payload and request signal', async () => {
  const f = setup(), dispose = f.install();
  try {
    for (const [index, endpoint] of endpoints.entries()) {
      const body = envelope(endpoint, { rpcId: 'rpc-' + index, payload: { sessionId: 'test', text: '你好', nested: { value: [1, false] } } });
      const req = request(body, { endpoint }); const response = await f.fetch(req);
      assert.equal(response.status, 200); assert.match(response.headers.get('content-type'), /^application\/json/u);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await response.json(), { type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { endpoint, payload: body.payload } } });
      assert.deepEqual(f.calls[index].slice(0, 2), [endpoint, body.payload]);
      assert.equal(f.calls[index][2], req.signal); assert.equal(f.calls[index].length, 3);
    }
    assert.equal(f.calls.length, endpoints.length);
  } finally { dispose(); }
});

test('runtime success or failure results pass through unchanged, without retries or alternative dispatch', async () => {
  for (const result of [{ ok: true, value: null }, { ok: false, error: { code: 'vrc-translate/busy', message: '稍后重试', details: {} } }]) {
    const f = setup({ rpcImpl: async () => result }), dispose = f.install();
    const response = await f.fetch(request(envelope('send'), { endpoint: 'send' }));
    assert.deepEqual(await response.json(), { type: 'server-response', rpcId: 'request-1', result }); assert.equal(f.calls.length, 1);
    dispose();
  }
});

test('unexpected runtime or serialization failures return a redacted 500 without exposing secrets or retrying', async () => {
  const cyclic = {}; cyclic.self = cyclic;
  for (const rpcImpl of [async () => { throw new Error('secret provider key and private file'); }, async () => ({ ok: true, value: cyclic })]) {
    const f = setup({ rpcImpl }), dispose = f.install();
    const response = await f.fetch(request()); assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: 'RPC handler failed' }); assert.equal(f.calls.length, 1);
    dispose();
  }
});

test('transport leaves payload business validation to the runtime rather than rewriting or inventing payloads', async () => {
  const f = setup(), dispose = f.install();
  for (const payload of [null, false, 0, '', [], { extra: true }]) {
    const response = await f.fetch(request(envelope('settings-get', { payload })));
    assert.equal(response.status, 200); assert.deepEqual(f.calls.at(-1)[1], payload);
  }
  assert.equal(f.calls.length, 6); dispose();
});

test('application/json parameters and case are accepted; missing or other media types receive 415 without runtime dispatch', async () => {
  const f = setup(), dispose = f.install();
  for (const contentType of ['application/json', 'application/json; charset=utf-8', ' Application/JSON ; charset=UTF-8 ']) {
    assert.equal((await f.fetch(request(envelope(), { contentType }))).status, 200);
  }
  const before = f.calls.length;
  for (const contentType of [null, '', 'text/plain', 'application/problem+json', 'application/jsonp', 'application/json, text/plain']) {
    const response = await f.fetch(request(envelope(), { contentType }));
    assert.equal(response.status, 415); assert.deepEqual(await response.json(), { error: 'content type must be application/json' });
  }
  assert.equal(f.calls.length, before); dispose();
});

test('non-POST methods receive 405 with Allow POST before body parsing or runtime dispatch', async () => {
  const f = setup(), dispose = f.install();
  for (const method of ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const response = await f.fetch(request('not JSON', { method, raw: true }));
    assert.equal(response.status, 405); assert.equal(response.headers.get('allow'), 'POST');
    assert.deepEqual(await response.json(), { error: 'method must be POST' });
  }
  assert.equal(f.calls.length, 0); dispose();
});

test('malformed JSON gets 400 without echoing request text or dispatching the runtime', async () => {
  const f = setup(), dispose = f.install();
  for (const body of ['', ' ', '{', '{"secret":"do not echo",', '{"type":"client-request",}', '\u0000', 'undefined']) {
    const response = await f.fetch(request(body, { raw: true }));
    assert.equal(response.status, 400); assert.deepEqual(await response.json(), { error: 'body is not JSON' });
  }
  assert.equal(f.calls.length, 0); dispose();
});

test('invalid client-request envelope, missing payload, extra fields and endpoint confusion get 400 before runtime dispatch', async () => {
  const f = setup(), dispose = f.install();
  const good = envelope(); const missingPayload = { ...good }; delete missingPayload.payload;
  const bad = [null, false, 1, 'text', [], {},
    { ...good, type: undefined }, { ...good, type: 'server-response' }, { ...good, type: 1 },
    { ...good, rpcId: undefined }, { ...good, rpcId: null }, { ...good, rpcId: 1 }, { ...good, rpcId: '' }, { ...good, rpcId: ' \t\n ' },
    { ...good, method: undefined }, { ...good, method: null }, { ...good, method: 'settings-get' },
    { ...good, method: '/api/dsh-vrc-translate/settings-get' }, { ...good, method: '/dsh-vrc-translate/settings-get' },
    { ...good, method: 'dsh-vrc-translate/settings-save' }, { ...good, method: 'dsh-vrc-translate/settings-get/extra' },
    { ...good, method: 'dsh-vrc-translate/../settings-get' }, { ...good, method: 'dsh-vrc-translate/%73ettings-get' },
    missingPayload, { ...good, extra: 'not part of envelope' }, { ...good, result: { ok: true } },
    JSON.parse('{"type":"client-request","rpcId":"id","method":"dsh-vrc-translate/settings-get","payload":{},"__proto__":{}}'),
  ];
  for (const body of bad) {
    const response = await f.fetch(request(body)); assert.equal(response.status, 400, JSON.stringify(body));
    assert.deepEqual(await response.json(), { error: 'invalid client-request envelope' });
  }
  assert.equal(f.calls.length, 0); dispose();
});

test('rpcId is returned exactly and cancellation reaches the one active runtime operation', async () => {
  let signalSeen, started;
  const began = new Promise(resolve => { started = resolve; });
  const f = setup({ rpcImpl: async (_endpoint, _payload, signal) => {
    signalSeen = signal; started();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return { ok: false, error: { code: 'vrc-translate/cancelled', message: '取消', details: {} } };
  } }), dispose = f.install();
  const controller = new AbortController(), rpcId = ' request / 标识 ';
  const req = request(envelope('settings-get', { rpcId }), { signal: controller.signal });
  const pending = f.fetch(req);
  // Wait for dispatch so the abort tests RPC propagation, not JSON-body parsing.
  await began;
  controller.abort(); const response = await pending;
  assert.equal(signalSeen, req.signal); assert.equal(signalSeen.aborted, true);
  assert.equal((await response.json()).rpcId, rpcId); assert.equal(f.calls.length, 1); dispose();
});

test('disposer removes every route in reverse order and is idempotent', () => {
  const f = setup(), dispose = f.install();
  dispose(); assert.equal(f.routes.size, 0); assert.deepEqual(f.removed, endpoints.map(pathFor).reverse());
  dispose(); assert.equal(f.removed.length, endpoints.length);
});

test('registration failure rolls back every earlier route and preserves the original error', () => {
  for (const failAt of [0, 1, 12, 23]) {
    const f = setup({ failAt });
    assert.throws(() => f.install(), error => error === f.failure);
    assert.equal(f.routes.size, 0); assert.deepEqual(f.removed, endpoints.slice(0, failAt).map(pathFor).reverse());
  }
});

test('one failed remover does not prevent disposal of the other routes or make a second dispose repeat work', () => {
  const f = setup({ removeFailures: [pathFor('ocr-start'), pathFor('session-get')] }), dispose = f.install();
  assert.throws(dispose, error => error instanceof AggregateError && error.errors.length === 2);
  assert.equal(f.routes.size, 0); assert.equal(f.removed.length, endpoints.length);
  assert.deepEqual(f.removed, endpoints.map(pathFor).reverse());
  assert.doesNotThrow(dispose); assert.equal(f.removed.length, endpoints.length);
});

test('rollback attempts all removers even when one fails and reports registration plus rollback errors', () => {
  const f = setup({ failAt: 12, removeFailures: [pathFor('session-get')] });
  assert.throws(() => f.install(), error => error instanceof AggregateError && error.cause === f.failure
    && error.errors[0] === f.failure && error.errors[1] instanceof AggregateError);
  assert.equal(f.routes.size, 0); assert.deepEqual(f.removed, endpoints.slice(0, 12).map(pathFor).reverse());
});

function streamRequest(signal) {
  const req = request(envelope('translate', { payload: { sessionId: 'test', text: '你好' } }), { endpoint: 'translate', signal });
  req.headers.set('accept', 'application/x-ndjson');
  return req;
}
const frame = value => JSON.parse(new TextDecoder().decode(value));
function gate() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

test('streaming negotiation emits provisional text before durable completion, one terminal envelope and no second call', async () => {
  const saving = gate(), entered = gate();
  const f = setup({ rpcImpl: async (_endpoint, _payload, _signal, { onProgress }) => {
    onProgress({ type: 'reasoning', text: 'private thought' });
    onProgress({ type: 'text', text: 'こんにちは' }); entered.resolve();
    await saving.promise;
    return { ok: true, value: { session: { messages: ['saved'] }, preview: { id: 'only-after-save' }, timings: { modelMs: 42, saveMs: 5 } } };
  } });
  const dispose = f.install();
  try {
    const response = await f.fetch(streamRequest());
    assert.match(response.headers.get('content-type'), /^application\/x-ndjson/u);
    assert.equal(response.headers.get('cache-control'), 'no-store, no-transform');
    const reader = response.body.getReader(); await entered.promise;
    assert.deepEqual(frame((await reader.read()).value), { type: 'translation-text', rpcId: 'request-1', text: 'こんにちは' });
    assert.equal(f.calls.length, 1); saving.resolve();
    const result = frame((await reader.read()).value);
    assert.equal(result.type, 'server-response'); assert.equal(result.result.value.preview.id, 'only-after-save');
    assert.deepEqual(result.result.value.timings, { modelMs: 42, saveMs: 5 });
    assert.equal((await reader.read()).done, true); assert.equal(f.calls.length, 1);
  } finally { saving.resolve(); dispose(); }
});

test('slow readers retain bounded text snapshots rather than every model token', async () => {
  const f = setup({ rpcImpl: async (_e, _p, _s, { onProgress }) => {
    for (let index = 0; index < 10000; index++) onProgress({ type: 'text', text: String(index) });
    return { ok: true, value: {} };
  } });
  const dispose = f.install();
  try {
    const response = await f.fetch(streamRequest());
    const frames = (await response.text()).trim().split('\n').map(JSON.parse);
    assert.ok(frames.length <= 3); assert.equal(frames.at(-2).text, '9999'); assert.equal(frames.at(-1).type, 'server-response');
  } finally { dispose(); }
});

test('stream reader cancellation aborts the single runtime call and late progress cannot enqueue', async () => {
  const waiting = gate(), entered = gate(); let signalSeen, notify;
  const f = setup({ rpcImpl: async (_e, _p, signal, { onProgress }) => {
    signalSeen = signal; notify = onProgress; entered.resolve(); await waiting.promise;
    onProgress({ type: 'text', text: 'late' }); return { ok: false, error: { message: 'cancelled' } };
  } });
  const dispose = f.install();
  try {
    const response = await f.fetch(streamRequest()); await entered.promise;
    await response.body.cancel(); assert.equal(signalSeen.aborted, true);
    assert.doesNotThrow(() => notify({ type: 'text', text: 'late' })); waiting.resolve();
    assert.equal(f.calls.length, 1);
  } finally { waiting.resolve(); dispose(); }
});

test('streaming request signal is forwarded and provider/serialization errors are terminal, redacted and never retried', async () => {
  const cyclic = {}; cyclic.self = cyclic;
  for (const impl of [async () => { throw Error('private secret'); }, async () => ({ ok: true, value: cyclic }), async () => ({ ok: false, error: { code: 'save-failed', message: '未保存' } })]) {
    const f = setup({ rpcImpl: impl }), dispose = f.install();
    try {
      const cancelled = new AbortController(); cancelled.abort();
      const response = await f.fetch(streamRequest(cancelled.signal));
      assert.equal(f.calls[0][2].aborted, true);
      const text = await response.text(); assert.doesNotMatch(text, /private secret/);
      const result = JSON.parse(text); assert.equal(result.type, 'server-response'); assert.equal(result.result.ok, false);
      assert.equal(f.calls.length, 1);
    } finally { dispose(); }
  }
});
