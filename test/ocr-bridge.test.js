import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { stat } from 'node:fs/promises';
import { PassThrough, Writable } from 'node:stream';
import { dirname, join, resolve } from 'node:path';
import { OcrBridge, safeEnv } from '../lib/ocr-bridge.js';
import { PluginError } from '../lib/host-core.js';

// Children, pipes, clocks and OCR packets are fake; packaged helper existence is
// checked read-only. No process, capture, keyboard, model, OSC or network runs.
const PYTHON = resolve('test/fixtures/fake-python.exe');
const HELPER = resolve('python/ocr/bridge.py');
const RUNTIME = resolve('.preview/fake-ocr-runtime');
const isCode = code => error => error instanceof PluginError && error.code === `vrc-translate/${code}`;
const anyPluginError = error => error instanceof PluginError;
const wire = packet => Buffer.from(JSON.stringify(packet) + '\n', 'utf8');
const hello = { v: 1, type: 'hello' };
const candidate = (overrides = {}) => ({ v: 1, type: 'candidate', runId: 'run-A', seq: 1, trackId: 1, revision: 1, text: '你好 😀\nCan you join later?', confidence: .98, selfEcho: false, ...overrides });
const status = (overrides = {}) => ({ v: 1, type: 'status', runId: 'run-A', state: 'running', message: '本地识别运行中。', ...overrides });
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
const turn = () => new Promise(resolveTurn => queueMicrotask(resolveTurn));

class FakeChild extends EventEmitter {
  constructor({ autoHello = true, autoReply = false, closeOnEof = true, closeOnKill = true, writeError = null } = {}) {
    super();
    this.stdout = new PassThrough(); this.stderr = new PassThrough();
    this.writes = []; this.killCalls = 0; this.eofCalls = 0; this.didClose = false;
    this.closeOnKill = closeOnKill; this.autoReply = autoReply;
    const child = this;
    this.stdin = new Writable({
      write(chunk, encoding, callback) {
        child.writes.push(Buffer.from(chunk));
        callback(writeError);
        if (!writeError && child.autoReply) {
          const request = JSON.parse(chunk.toString('utf8'));
          queueMicrotask(() => child.send({ v: 1, type: 'reply', id: request.id, ok: true, result: request.type === 'stop' ? { state: 'stopped' } : {} }));
        }
      },
      final(callback) {
        child.eofCalls++; callback();
        if (closeOnEof) queueMicrotask(() => child.exit());
      },
    });
    if (autoHello) queueMicrotask(() => this.send(hello));
  }
  send(packet) { this.stdout.write(wire(packet)); }
  raw(data) { this.stdout.write(data); }
  request(index = -1) { return JSON.parse(this.writes.at(index).toString('utf8')); }
  kill() { this.killCalls++; if (this.closeOnKill) queueMicrotask(() => this.exit()); return true; }
  exit(code = 0) { if (this.didClose) return; this.didClose = true; this.emit('close', code, null); }
  dispose() { this.exit(); this.stdin.destroy(); this.stdout.destroy(); this.stderr.destroy(); }
}

function setup(t, options = {}) {
  const children = [], spawns = [], stats = [], events = [];
  const spawned = deferred();
  const childOptions = options.childOptions ?? {};
  const spawnImpl = options.spawnImpl ?? ((...args) => {
    spawns.push(args);
    const child = new FakeChild(childOptions); children.push(child);
    spawned.resolve(child);
    return child;
  });
  const statImpl = options.statImpl ?? (async path => {
    stats.push(path);
    return { isFile: () => path !== RUNTIME, isDirectory: () => path === RUNTIME };
  });
  const bridge = new OcrBridge({ pythonPath: PYTHON, runtimeRoot: RUNTIME, ...options.config }, {
    spawnImpl, statImpl, helperPath: HELPER, platform: 'win32',
    env: { SystemRoot: 'C:\\Windows', Path: 'fake-path', OPENAI_API_KEY: 'secret-provider-key', DSH_HOME: 'secret-dsh-home', NODE_OPTIONS: 'secret-node-options' },
    ...options.dependencies,
  });
  t.after(() => {
    for (const child of children) child.dispose();
  });
  return { bridge, children, spawns, stats, events, spawned: spawned.promise,
    open: () => bridge.open(options.onEvent ?? (packet => events.push(packet))) };
}
async function opened(t, options = {}) { const fixture = setup(t, options); await fixture.open(); return { ...fixture, child: fixture.children[0] }; }

// Feature-off and child launch boundaries.
test('default OCR helper resolves to an existing packaged runtime module', async t => {
  const fixture = await opened(t, { dependencies: { helperPath: undefined } });
  assert.equal(fixture.bridge.helperPath, HELPER);
  assert.ok((await stat(fixture.bridge.helperPath)).isFile());
  assert.deepEqual(fixture.spawns[0][1], ['-u', HELPER]);
  assert.equal(fixture.spawns[0][2].cwd, dirname(HELPER));
});

test('OCR-off construction is inert: no spawn, stat, dependency process or timer', t => {
  const fixture = setup(t);
  assert.equal(fixture.bridge.child, null);
  assert.equal(fixture.bridge.pending.size, 0);
  assert.equal(fixture.spawns.length, 0);
  assert.equal(fixture.stats.length, 0);
  assert.equal(fixture.bridge.startTimer, undefined);
});

test('explicit open validates paths and launches absolute Python without shell and with fixed helper args', async t => {
  const fixture = await opened(t);
  assert.equal(fixture.spawns.length, 1);
  const [executable, args, options] = fixture.spawns[0];
  assert.equal(executable, PYTHON);
  assert.deepEqual(args, ['-u', HELPER]);
  assert.equal(options.cwd, dirname(HELPER));
  assert.equal(options.shell, false);
  assert.equal(options.windowsHide, true);
  assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
  assert.deepEqual(fixture.stats, [PYTHON, HELPER, RUNTIME]);
  assert.equal(fixture.bridge.closed, false);
});

test('safeEnv allowlist excludes provider, DSH, Python and Node injection variables without mutating source', () => {
  const source = {
    SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', Path: 'safe-path', PATHEXT: '.EXE', TEMP: 'safe-temp', USERPROFILE: 'safe-home',
    OPENAI_API_KEY: 'secret-a', ANTHROPIC_API_KEY: 'secret-b', DEEPSEEK_API_KEY: 'secret-c', DSH_HOME: 'secret-dsh', DSH_AUTH_TOKEN: 'secret-token',
    PYTHONPATH: 'inject-python', PYTHONHOME: 'inject-home', PYTHONSTARTUP: 'inject-startup', NODE_OPTIONS: 'inject-node', HTTP_PROXY: 'secret-proxy',
  };
  const original = structuredClone(source);
  const result = safeEnv(source, RUNTIME);
  assert.deepEqual(source, original);
  assert.equal(result.Path, 'safe-path'); assert.equal(result.SystemRoot, 'C:\\Windows');
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'DEEPSEEK_API_KEY', 'DSH_HOME', 'DSH_AUTH_TOKEN', 'PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP', 'NODE_OPTIONS', 'HTTP_PROXY']) assert.equal(result[key], undefined, key);
  assert.equal(result.PYTHONUTF8, '1'); assert.equal(result.PYTHONIOENCODING, 'utf-8'); assert.equal(result.PYTHONUNBUFFERED, '1');
  assert.equal(result.PYTHONDONTWRITEBYTECODE, '1'); assert.equal(result.PYTHONNOUSERSITE, '1');
  assert.equal(result.DSH_VRC_CAPTURE_DEPS, join(RUNTIME, 'capture-deps'));
  assert.equal(result.DSH_VRC_OCR_DEPS, join(RUNTIME, 'ocr-deps'));
});

test('spawn receives only safeEnv values and never raw source credentials', async t => {
  const fixture = await opened(t);
  const env = fixture.spawns[0][2].env;
  assert.equal(env.OPENAI_API_KEY, undefined); assert.equal(env.DSH_HOME, undefined); assert.equal(env.NODE_OPTIONS, undefined);
  assert.ok(!JSON.stringify(env).includes('secret-'));
});

test('non-Windows, relative Python and unavailable files reject before spawn', async t => {
  for (const options of [
    { dependencies: { platform: 'linux' }, expected: 'ocr-platform' },
    { config: { pythonPath: 'python.exe' }, expected: 'ocr-config' },
    { statImpl: async () => ({ isFile: () => false, isDirectory: () => false }), expected: 'ocr-config' },
    { statImpl: async () => { throw new Error('C:/secret-api-key'); }, expected: 'ocr-config' },
  ]) {
    const fixture = setup(t, options);
    await assert.rejects(fixture.open(), error => isCode(options.expected)(error) && !error.message.includes('secret'));
    assert.equal(fixture.spawns.length, 0);
  }
});

test('spawn errors are redacted and there is no automatic restart', async t => {
  let calls = 0;
  const fixture = setup(t, { spawnImpl: () => { calls++; throw new Error('private file and API key'); } });
  await assert.rejects(fixture.open(), error => isCode('ocr-process')(error) && !error.message.includes('private'));
  assert.equal(calls, 1);
  assert.equal(fixture.bridge.closed, true);
});

test('concurrent open cannot launch two children while stat is pending', async t => {
  const gate = deferred();
  const fixture = setup(t, { statImpl: async () => { await gate.promise; return { isFile: () => true, isDirectory: () => true }; } });
  const first = fixture.open(); first.catch(() => {});
  const second = fixture.open(); second.catch(() => {});
  gate.resolve();
  await fixture.spawned;
  await Promise.race([first.catch(() => {}), second.catch(() => {})]);
  assert.equal(fixture.spawns.length, 1);
  const results = await Promise.allSettled([first, second]);
  assert.ok(results.some(item => item.status === 'fulfilled')); // Sharing one opening promise is also safe.
});

test('stop during async open prevents later child spawn', async t => {
  const gate = deferred();
  const fixture = setup(t, { statImpl: async () => { await gate.promise; return { isFile: () => true, isDirectory: () => true }; } });
  const opening = fixture.open(); opening.catch(() => {});
  await fixture.bridge.stop();
  gate.resolve();
  await assert.rejects(opening, anyPluginError);
  assert.equal(fixture.spawns.length, 0);
  assert.equal(fixture.bridge.closed, true);
});

// Framing, handshake and the only allowed event packet types.
test('hello may be fragmented and multiple packets in one chunk preserve event order and UTF-8', async t => {
  const fixture = setup(t, { childOptions: { autoHello: false } });
  const opening = fixture.open(); opening.catch(() => {});
  const child = await fixture.spawned; assert.ok(child);
  const initial = wire(hello);
  child.raw(initial.subarray(0, 8)); child.raw(initial.subarray(8));
  await opening;
  const bytes = Buffer.concat([wire(candidate()), wire(status())]);
  const multibyte = bytes.indexOf(Buffer.from('你')) + 1;
  child.raw(bytes.subarray(0, multibyte));
  child.raw(bytes.subarray(multibyte, multibyte + 1));
  child.raw(bytes.subarray(multibyte + 1));
  assert.deepEqual(fixture.events, [candidate(), status()]);
  assert.equal(fixture.bridge.buffer.length, 0);
});

test('reply resolves only its request; stale replies are ignored without rerunning commands', async t => {
  const fixture = await opened(t);
  const request = fixture.bridge.request('list'); request.catch(() => {});
  const sent = fixture.child.request();
  fixture.child.send({ v: 1, type: 'reply', id: 'unknown-old-id', ok: true, result: {} });
  assert.equal(fixture.bridge.pending.size, 1);
  fixture.child.send({ v: 1, type: 'reply', id: sent.id, ok: true, result: { windows: [] } });
  assert.deepEqual(await request, { windows: [] });
  assert.equal(fixture.bridge.pending.size, 0);
  assert.equal(fixture.child.writes.length, 1);
});

test('helper errors are converted to safe messages without echoing OCR or native secrets', async t => {
  const fixture = await opened(t);
  const request = fixture.bridge.request('start', { runId: 'run-A', hwnd: 1, pid: 2, inputGuard: false }); request.catch(() => {});
  fixture.child.send({ v: 1, type: 'reply', id: fixture.child.request().id, ok: false, error: { code: 'start-failed', message: 'secret OCR text C:/private/api-key' } });
  await assert.rejects(request, error => isCode('ocr-helper')(error) && !/secret|private|api-key/.test(error.message));
  assert.equal(fixture.child.writes.length, 1);
});

test('stderr is drained but never forwarded as a UI event or rejected error', async t => {
  const fixture = await opened(t);
  fixture.child.stderr.write('secret OCR text with provider key and private paths\n');
  assert.deepEqual(fixture.events, []);
  const request = fixture.bridge.request('ping');
  fixture.child.send({ v: 1, type: 'reply', id: fixture.child.request().id, ok: true, result: {} });
  assert.deepEqual(await request, {});
  assert.ok(!JSON.stringify(fixture.events).includes('secret'));
});

test('unknown, corrupt, invalid-version and oversized protocol stop the child', async t => {
  const cases = [
    Buffer.from('{not JSON}\n'), wire({ v: 1, type: 'unknown' }), wire({ v: true, type: 'hello' }), wire({ v: 2, type: 'hello' }),
    wire([]), wire(null), Buffer.alloc(65537, 65), Buffer.concat([Buffer.alloc(65537, 65), Buffer.from('\n')]),
  ];
  for (const bytes of cases) {
    const fixture = await opened(t);
    const pending = fixture.bridge.request('ping'); pending.catch(() => {});
    fixture.child.raw(bytes);
    await assert.rejects(pending, isCode('ocr-protocol'));
    assert.equal(fixture.child.killCalls, 1);
    assert.equal(fixture.bridge.closed, true);
    assert.equal(fixture.bridge.pending.size, 0);
    assert.equal(fixture.bridge.buffer.length, 0);
  }
});

test('malformed UTF-8 inside otherwise valid JSON fails rather than inserting replacement characters', async t => {
  const fixture = await opened(t);
  const pending = fixture.bridge.request('ping'); pending.catch(() => {});
  const prefix = Buffer.from('{"v":1,"type":"candidate","runId":"run-A","seq":1,"trackId":1,"revision":1,"text":"');
  const suffix = Buffer.from('","confidence":0.99,"selfEcho":false}\n');
  fixture.child.raw(Buffer.concat([prefix, Buffer.from([0xff]), suffix]));
  assert.equal(fixture.bridge.closed, true);
  await assert.rejects(pending, isCode('ocr-protocol'));
  assert.equal(fixture.events.filter(item => item.type === 'candidate').length, 0);
});

test('invalid known packet shapes are rejected instead of forwarded as trusted protocol', async t => {
  for (const packet of [
    candidate({ revision: 0 }), candidate({ confidence: 2 }), candidate({ selfEcho: 'yes' }), candidate({ text: '' }),
    status({ state: 'teleporting' }), status({ runId: '' }),
  ]) {
    const fixture = await opened(t);
    const pending = fixture.bridge.request('ping'); pending.catch(() => {});
    fixture.child.send(packet);
    assert.equal(fixture.bridge.closed, true);
    await assert.rejects(pending, isCode('ocr-protocol'));
    assert.equal(fixture.events.filter(item => ['candidate', 'status'].includes(item.type)).length, 0);
  }
});

test('onEvent exception closes the helper rather than keeping unvalidated event flow alive', async t => {
  const fixture = await opened(t, { onEvent: packet => { if (packet.type === 'candidate') throw new Error('secret callback context'); } });
  const pending = fixture.bridge.request('ping'); pending.catch(() => {});
  fixture.child.send(candidate());
  await assert.rejects(pending, error => isCode('ocr-protocol')(error) && !error.message.includes('secret'));
  assert.equal(fixture.bridge.closed, true);
});

// Requests, bounded state and cleanup.
test('requests have fixed envelopes and cannot override v, id or type through payload', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = await opened(t);
  for (const payload of [{ id: 'other-id' }, { v: 2 }, { type: 'start' }]) {
    const request = fixture.bridge.request('ping', payload, 1); request.catch(() => {});
    t.mock.timers.tick(2);
    await assert.rejects(request, anyPluginError);
  }
  assert.equal(fixture.child.writes.length, 0);
  assert.equal(fixture.bridge.pending.size, 0);
});

test('request timeout rejects once without retry and a late reply is harmless', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = await opened(t);
  const pending = fixture.bridge.request('list', {}, 20); pending.catch(() => {});
  const sent = fixture.child.request();
  t.mock.timers.tick(21);
  await assert.rejects(pending, isCode('ocr-timeout'));
  assert.equal(fixture.child.writes.length, 1);
  assert.equal(fixture.bridge.pending.size, 0);
  fixture.child.send({ v: 1, type: 'reply', id: sent.id, ok: true, result: { windows: [] } });
  assert.equal(fixture.child.writes.length, 1);
  assert.equal(fixture.bridge.closed, false);
});

test('request queue has a hard cap and oversized requests never reach stdin', async t => {
  const fixture = await opened(t);
  const requests = Array.from({ length: 16 }, () => { const p = fixture.bridge.request('ping'); p.catch(() => {}); return p; });
  await assert.rejects(fixture.bridge.request('ping'), isCode('busy'));
  assert.equal(fixture.child.writes.length, 16);
  fixture.child.exit();
  await Promise.all(requests.map(p => assert.rejects(p, isCode('ocr-process'))));
  assert.equal(fixture.bridge.pending.size, 0);
  const next = await opened(t);
  await assert.rejects(next.bridge.request('remember', { runId: 'run-A', text: 'x'.repeat(70000) }), isCode('ocr-protocol'));
  assert.equal(next.child.writes.length, 0);
  assert.equal(next.bridge.pending.size, 0);
});

test('unexpected child close rejects all pending operations and discards partial output', async t => {
  const fixture = await opened(t);
  const one = fixture.bridge.request('ping'); one.catch(() => {});
  const two = fixture.bridge.request('list'); two.catch(() => {});
  fixture.child.raw(Buffer.from('{"v":1,"type":'));
  fixture.child.exit(1);
  await assert.rejects(one, isCode('ocr-process'));
  await assert.rejects(two, isCode('ocr-process'));
  assert.equal(fixture.bridge.pending.size, 0);
  assert.equal(fixture.bridge.buffer.length, 0);
  assert.deepEqual(fixture.events.at(-1), { v: 1, type: 'closed' });
  await assert.rejects(fixture.bridge.request('ping'), isCode('ocr-process'));
  assert.equal(fixture.spawns.length, 1);
});

test('closed bridge cannot report a stale successful open', async t => {
  const fixture = await opened(t);
  fixture.child.exit();
  assert.equal(fixture.bridge.closed, true);
  await assert.rejects(fixture.open(), isCode('ocr-process'));
  assert.equal(fixture.spawns.length, 1);
});

test('closed-event callback errors do not escape child lifecycle cleanup', async t => {
  const fixture = await opened(t, { onEvent: packet => { if (packet.type === 'closed') throw new Error('private callback context'); } });
  const pending = fixture.bridge.request('ping'); pending.catch(() => {});
  assert.doesNotThrow(() => fixture.child.exit());
  await assert.rejects(pending, isCode('ocr-process'));
  assert.equal(fixture.bridge.pending.size, 0);
  assert.equal(fixture.bridge.closed, true);
});

test('stdin write failure safely rejects without retransmitting', async t => {
  const fixture = await opened(t, { childOptions: { writeError: new Error('secret pipe context') } });
  const pending = fixture.bridge.request('ping'); pending.catch(() => {});
  await assert.rejects(pending, error => isCode('ocr-process')(error) && !error.message.includes('secret'));
  assert.equal(fixture.child.writes.length, 1);
  assert.equal(fixture.bridge.pending.size, 0);
});

test('list-only helper stops with stdin EOF and never sends start or capture commands', async t => {
  const fixture = await opened(t, { childOptions: { autoReply: true } });
  await fixture.bridge.request('list');
  await fixture.bridge.stop();
  assert.deepEqual(fixture.child.writes.map(line => JSON.parse(line).type), ['list']);
  assert.equal(fixture.child.eofCalls, 1);
  assert.equal(fixture.child.killCalls, 0);
  assert.equal(fixture.bridge.closed, true);
});

test('stop waits for stop reply, closes stdin for EOF and does not kill a clean child', async t => {
  const fixture = await opened(t, { childOptions: { autoReply: true } });
  await fixture.bridge.stop('run-A');
  assert.deepEqual(fixture.child.request(), { v: 1, id: 'req-1', type: 'stop', runId: 'run-A' });
  assert.equal(fixture.child.eofCalls, 1);
  assert.equal(fixture.child.killCalls, 0);
  assert.equal(fixture.bridge.closed, true);
  assert.equal(fixture.bridge.pending.size, 0);
  await fixture.bridge.stop('run-A');
  assert.equal(fixture.child.eofCalls, 1);
});

test('stop kills only its child after bounded EOF wait if native shutdown does not exit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = await opened(t, { childOptions: { autoReply: true, closeOnEof: false } });
  const stopping = fixture.bridge.stop('run-A');
  await turn(); await turn();
  assert.equal(fixture.child.eofCalls, 1);
  assert.equal(fixture.child.killCalls, 0);
  t.mock.timers.tick(501);
  await stopping;
  assert.equal(fixture.child.killCalls, 1);
  assert.equal(fixture.bridge.closed, true);
});

test('hello startup timeout is bounded, closes child and never retries', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = setup(t, { childOptions: { autoHello: false } });
  const opening = fixture.open(); opening.catch(() => {});
  await fixture.spawned;
  assert.equal(fixture.spawns.length, 1);
  t.mock.timers.tick(10001);
  await assert.rejects(opening, isCode('ocr-timeout'));
  assert.equal(fixture.children[0].killCalls, 1);
  assert.equal(fixture.bridge.closed, true);
  assert.equal(fixture.spawns.length, 1);
});

test('hello, replies and close clear their timers rather than leaving later timeout actions', async t => {
  const timers = [], cleared = [];
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    const timer = { callback, delay, unref() {} }; timers.push(timer); return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', timer => { cleared.push(timer); });
  const fixture = await opened(t);
  const startup = timers.find(timer => timer.delay === 10000);
  assert.ok(cleared.includes(startup));
  const one = fixture.bridge.request('ping', {}, 321); one.catch(() => {});
  const firstRequestTimer = timers.find(timer => timer.delay === 321);
  fixture.child.send({ v: 1, type: 'reply', id: fixture.child.request().id, ok: true, result: {} });
  await one;
  assert.ok(cleared.includes(firstRequestTimer));
  const two = fixture.bridge.request('list', {}, 654); two.catch(() => {});
  const secondRequestTimer = timers.find(timer => timer.delay === 654);
  fixture.child.exit();
  await assert.rejects(two, isCode('ocr-process'));
  assert.ok(cleared.includes(secondRequestTimer));
  assert.equal(fixture.bridge.pending.size, 0);
});
