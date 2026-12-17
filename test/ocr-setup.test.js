import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { stat } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { dirname, join, normalize, resolve } from 'node:path';
import { initializeOcr, OCR_PACKAGE_PINS, PIP_RUNNER } from '../lib/ocr-setup.js';
import { BOOTSTRAP_ASSETS } from '../lib/ocr-bootstrap.js';

// Filesystem operations, children, downloads and clocks are fake except for one
// read-only packaged helper existence check. No install, capture, model or OSC.
const PROJECT = resolve('test/fake-project');
const HELPER = join(PROJECT, 'python', 'ocr', 'setup_check.py');
const PYTHON = resolve('test/fake-python/python.exe');
const MANAGED = resolve('test/fake-private');
const RUNTIME = join(PROJECT, '.preview');
const code = value => error => error.code === `vrc-translate/${value}`;
const token = path => normalize(path).toLowerCase();
const identity = pythonPath => ({ v: 1, mode: 'identity', status: 'ok', pythonPath, version: [3, 11, 9], bits: 64, implementation: 'CPython', platform: 'win32' });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

class FakeFs {
  constructor() { this.files = new Set([token(HELPER), token(PYTHON)]); this.dirs = new Set(); this.writes = []; this.reads = []; this.removed = []; this.renamed = []; this.count = 0; }
  addRuntime(root) { this.dirs.add(token(root)); this.dirs.add(token(join(root, 'capture-deps'))); this.dirs.add(token(join(root, 'ocr-deps'))); }
  async stat(path) {
    this.reads.push(path); const file = this.files.has(token(path)), dir = this.dirs.has(token(path));
    if (!file && !dir) throw Object.assign(new Error('private path'), { code: 'ENOENT' });
    return { isFile: () => file, isDirectory: () => dir };
  }
  async realpath(path) { return normalize(path); }
  async readdir() { return []; }
  async mkdir(path, options) { this.writes.push(['mkdir', path, options]); this.dirs.add(token(path)); }
  async mkdtemp(prefix) { const path = `${prefix}${++this.count}`; this.writes.push(['mkdtemp', path]); this.dirs.add(token(path)); return path; }
  async rename(from, to) {
    this.renamed.push([from, to]); this.writes.push(['rename', from, to]);
    for (const set of [this.files, this.dirs]) for (const value of [...set]) if (value === token(from) || value.startsWith(`${token(from)}\\`) || value.startsWith(`${token(from)}/`)) { set.delete(value); set.add(token(to) + value.slice(token(from).length)); }
  }
  async rm(path, options) { this.removed.push(path); this.writes.push(['rm', path, options]); for (const set of [this.files, this.dirs]) for (const value of [...set]) if (value.startsWith(token(path))) set.delete(value); }
  async writeFile(path) { this.writes.push(['writeFile', path]); this.files.add(token(path)); }
}
class FakeChild extends EventEmitter {
  constructor() { super(); this.stdout = new PassThrough(); this.stderr = new PassThrough(); this.killCalls = 0; this.closed = false; }
  close(code = 0) { if (!this.closed) { this.closed = true; this.emit('close', code); } }
  kill() { this.killCalls++; queueMicrotask(() => this.close(1)); return true; }
  packet(packet, exit = packet.status === 'ok' ? 0 : 1) { this.stdout.write(JSON.stringify(packet) + '\n'); this.close(exit); }
}
function fixture(options = {}) {
  const io = new FakeFs(), spawns = [], downloads = [], children = [], progress = [];
  if (options.runtime !== false) io.addRuntime(RUNTIME);
  const spawned = deferred();
  const deps = {
    fsImpl: io, platform: 'win32', projectRoot: PROJECT, helperPath: HELPER,
    env: { SystemRoot: resolve('test/fake-windows'), OPENAI_API_KEY: 'provider-secret', DSH_AUTH_TOKEN: 'dsh-secret', NODE_OPTIONS: 'injection', PIP_INDEX_URL: 'https://evil.invalid/simple', HTTP_PROXY: 'private-proxy' },
    spawnImpl(executable, args, launch) {
      const child = new FakeChild(); children.push(child); spawns.push({ executable, args, launch, child }); spawned.resolve(child);
      queueMicrotask(() => {
        if (options.respond) { options.respond({ executable, args, child, io }); return; }
        if (args[0] === '-0p') { child.stdout.write(options.launcherOutput ?? ''); child.close(); }
        else if (args.includes('-c')) { io.dirs.add(token(args[args.indexOf('--target') + 1])); child.close(options.installCode ?? 0); }
        else if (args[5] === 'identity') child.packet({ ...identity(executable), ...options.identity });
        else child.packet({ v: 1, mode: args[5], status: options.verifyStatus ?? 'ok' });
      });
      return child;
    },
    async downloadImpl(kind, path, configuration) { downloads.push({ kind, path, configuration }); io.files.add(token(path)); },
    async extractImpl(archive, path) { io.dirs.add(token(path)); const python = join(path, 'python.exe'); io.files.add(token(python)); return python; },
    ...options.deps,
  };
  const input = { config: { pythonPath: PYTHON, ...options.config }, managedRoot: MANAGED, onProgress: event => progress.push(event), ...options.input };
  return { io, deps, input, spawns, downloads, children, progress, spawned: spawned.promise, initialize: () => initializeOcr(input, deps) };
}

test('import and constructing input is inert until explicit initializeOcr call', () => {
  const f = fixture(); assert.equal(f.spawns.length, 0); assert.equal(f.downloads.length, 0); assert.equal(f.io.writes.length, 0); assert.equal(f.io.reads.length, 0);
});
test('default setup helper resolves to an existing packaged runtime module', async () => {
  const helper = resolve('python/ocr/setup_check.py');
  assert.ok((await stat(helper)).isFile());
  const f = fixture({ deps: { helperPath: undefined } });
  f.io.files.add(token(helper));
  assert.equal((await f.initialize()).reused, true);
  assert.deepEqual(f.spawns.map(item => item.args[5]), ['identity', 'capture', 'ocr']);
  for (const child of f.spawns) {
    assert.equal(child.args[4], helper);
    assert.equal(child.launch.cwd, dirname(helper));
  }
});
test('configured Python and project .preview reuse with zero network and zero writes', async () => {
  const f = fixture(); const result = await f.initialize();
  assert.deepEqual(result, { pythonPath: PYTHON, runtimeRoot: RUNTIME, reused: true });
  assert.deepEqual(f.spawns.map(item => item.args[5]), ['identity', 'capture', 'ocr']);
  assert.equal(f.downloads.length, 0); assert.equal(f.io.writes.length, 0);
  assert.deepEqual(f.progress.map(item => item.stage), ['detect', 'check', 'verify']);
  for (const event of f.progress) { assert.ok(event.progress === null || event.progress >= 0 && event.progress <= 1); assert.ok(!JSON.stringify(event).includes('secret')); }
});
test('explicit configured runtime takes priority over .preview', async () => {
  const custom = resolve('test/custom-runtime'), f = fixture({ config: { runtimeRoot: custom } }); f.io.addRuntime(custom);
  assert.equal((await f.initialize()).runtimeRoot, custom); assert.equal(f.spawns[1].args[6], custom); assert.equal(f.downloads.length, 0);
});
test('checks use fixed helper argv, isolated Python, no shell, whitelist environment only', async () => {
  const f = fixture(); await f.initialize();
  for (const child of f.spawns) {
    assert.deepEqual(child.args.slice(0, 5), ['-I', '-S', '-B', '-u', HELPER]);
    assert.equal(child.launch.shell, false); assert.equal(child.launch.windowsHide, true); assert.equal(child.launch.cwd, dirname(HELPER));
    assert.deepEqual(child.launch.stdio, ['ignore', 'pipe', 'pipe']);
    for (const field of ['OPENAI_API_KEY', 'DSH_AUTH_TOKEN', 'NODE_OPTIONS', 'PIP_INDEX_URL', 'HTTP_PROXY']) assert.equal(child.launch.env[field], undefined);
  }
  assert.equal(f.spawns[2].launch.env.DSH_VRC_OCR_DEPS, join(RUNTIME, 'ocr-deps'));
});
test('py -0p discovers an absolute executable; WindowsApps store stubs never run', async () => {
  const launcherDir = resolve('test/launcher'), good = resolve('test/discovered/python.exe'), stubDir = resolve('test/WindowsApps');
  const f = fixture({ input: { config: {} }, deps: { env: { PATH: `${stubDir};${launcherDir}` } }, launcherOutput: ` -V:3.13 * ${good}\r\n -V:3.12 ${join(stubDir, 'python.exe')}\r\n` });
  f.io.files.add(token(join(launcherDir, 'py.exe'))); f.io.files.add(token(good)); f.io.files.add(token(join(stubDir, 'python.exe')));
  assert.equal((await f.initialize()).pythonPath, good);
  assert.deepEqual(f.spawns[0].args, ['-0p']); assert.equal(f.spawns.some(item => /WindowsApps/iu.test(item.executable)), false); assert.equal(f.downloads.length, 0);
});
test('common ProgramFiles CPython discovered without disk recursion', async () => {
  const programFiles = resolve('test/Program Files'), python = join(programFiles, 'Python311', 'python.exe');
  const f = fixture({ input: { config: {} }, deps: { env: { ProgramFiles: programFiles } } }); f.io.files.add(token(python));
  assert.equal((await f.initialize()).pythonPath, python); assert.equal(f.downloads.length, 0);
  assert.ok(f.io.reads.length < 30);
});
test('LocalAppData and PATH Python executable discovery are bounded', async () => {
  for (const mode of ['local', 'path']) {
    const base = resolve(`test/${mode}`), python = mode === 'local' ? join(base, 'Programs', 'Python', 'Python311', 'python.exe') : join(base, 'python.exe');
    const f = fixture({ input: { config: {} }, deps: { env: mode === 'local' ? { LOCALAPPDATA: base } : { PATH: base } } });
    f.io.files.add(token(python)); assert.equal((await f.initialize()).pythonPath, python); assert.equal(f.downloads.length, 0);
  }
});
test('unsupported platform and relative/control-character paths reject before any child or write', async () => {
  for (const options of [
    { deps: { platform: 'linux' }, expected: 'ocr-platform' },
    { config: { pythonPath: 'python.exe' }, expected: 'ocr-config' },
    { config: { runtimeRoot: 'relative' }, expected: 'ocr-config' },
    { input: { managedRoot: 'relative' }, expected: 'ocr-config' },
    { config: { pythonPath: `${PYTHON}\n` }, expected: 'ocr-config' },
    { config: { pythonPath: '\\\\server\\share\\python.exe' }, expected: 'ocr-config' },
    { config: { runtimeRoot: '\\\\server\\share\\runtime' }, expected: 'ocr-config' },
  ]) {
    const f = fixture(options); await assert.rejects(f.initialize(), code(options.expected)); assert.equal(f.spawns.length, 0); assert.equal(f.io.writes.length, 0);
  }
});
test('32-bit, unsupported version, non-CPython and wrong executable cannot be reused', async () => {
  for (const invalid of [{ bits: 32 }, { version: [3, 10, 9] }, { version: [3, 14, 0] }, { implementation: 'PyPy' }, { platform: 'linux' }, { pythonPath: resolve('test/shim/python.exe') }]) {
    const f = fixture({ identity: invalid, deps: { downloadImpl: async () => { throw Error('private failure'); } } });
    await assert.rejects(f.initialize(), error => !error.message.includes('private failure')); assert.equal(f.spawns.some(item => ['capture', 'ocr'].includes(item.args[5])), false);
  }
});
test('missing dependencies install only in new private target directories with fixed pins', async () => {
  const f = fixture({ runtime: false }); const result = await f.initialize();
  assert.equal(result.pythonPath, PYTHON); assert.equal(result.reused, false); assert.ok(result.runtimeRoot.startsWith(MANAGED));
  assert.deepEqual(f.downloads.map(item => item.kind), ['pip']);
  const installations = f.spawns.filter(item => item.args.includes('-c')); assert.equal(installations.length, 2);
  for (const [index, item] of installations.entries()) {
    const group = index ? 'ocr' : 'capture';
    assert.deepEqual(item.args.slice(0, 5), ['-I', '-S', '-B', '-c', PIP_RUNNER]);
    assert.ok(item.args[5].endsWith(BOOTSTRAP_ASSETS.pip.filename));
    for (const fixed of ['--isolated', 'install', '--disable-pip-version-check', '--no-input', '--no-cache-dir', '--only-binary=:all:', '--no-compile']) assert.ok(item.args.includes(fixed));
    assert.equal(item.args[item.args.indexOf('--index-url') + 1], 'https://pypi.org/simple');
    assert.equal(item.args.includes('--extra-index-url'), false); assert.equal(item.args.includes('--user'), false);
    const target = item.args[item.args.indexOf('--target') + 1]; assert.ok(target.startsWith(`${MANAGED}`)); assert.ok(target.endsWith(`${group}-deps`));
    assert.deepEqual(item.args.slice(-OCR_PACKAGE_PINS[group].length), OCR_PACKAGE_PINS[group]);
    assert.equal(item.launch.env.TEMP, join(dirname(target), 'tmp')); assert.equal(item.launch.env.TMP, item.launch.env.TEMP);
  }
  assert.match(PIP_RUNNER, /PIP_CONFIG_FILE.*os\.devnull/u); assert.match(PIP_RUNNER, /subprocess blocked/u);
  assert.equal(f.io.renamed.length, 1); assert.equal(f.io.removed.length, 0);
});
test('no installed CPython uses private pinned portable path and relocates it with the version', async () => {
  const f = fixture({ runtime: false, input: { config: {} } }); const result = await f.initialize();
  assert.deepEqual(f.downloads.map(item => item.kind), ['python', 'pip']); assert.equal(result.reused, false);
  assert.equal(result.pythonPath, join(result.runtimeRoot, 'python', 'python.exe'));
  assert.equal(f.spawns[0].args[5], 'identity'); assert.ok(f.spawns[0].executable.startsWith(MANAGED));
});
test('failed install, missing package or model verification never publishes a version and removes staging', async () => {
  for (const options of [{ installCode: 1, expected: 'ocr-install' }, { verifyStatus: 'dependencies', expected: 'ocr-verify' }, { verifyStatus: 'models', expected: 'ocr-verify' }]) {
    const f = fixture({ runtime: false, ...options }); await assert.rejects(f.initialize(), code(options.expected));
    assert.equal(f.io.renamed.length, 0); assert.equal(f.io.removed.length, 1); assert.ok(f.io.removed[0].includes('.ocr-staging-'));
  }
});
test('pre-aborted signal does not read, spawn, download or write', async () => {
  const controller = new AbortController(); controller.abort(); const f = fixture({ input: { signal: controller.signal } });
  await assert.rejects(f.initialize(), code('cancelled')); assert.equal(f.io.reads.length, 0); assert.equal(f.io.writes.length, 0); assert.equal(f.spawns.length, 0);
});
test('abort kills only this initializer child, waits for close and removes this staging', async () => {
  const controller = new AbortController(), installing = deferred();
  const f = fixture({ runtime: false, input: { signal: controller.signal }, respond({ executable, args, child }) {
    if (args.includes('-c')) { child.stderr.write('provider-secret private log'); installing.resolve(child); }
    else child.packet(identity(executable));
  } });
  const pending = f.initialize(); const child = await installing.promise; controller.abort();
  await assert.rejects(pending, error => code('cancelled')(error) && !/secret|private/.test(error.message));
  assert.equal(child.killCalls, 1); assert.equal(child.closed, true); assert.equal(f.io.renamed.length, 0); assert.equal(f.io.removed.length, 1);
});
test('install timeout kills and rejects without publication or permanent timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] }); const installing = deferred();
  const f = fixture({ runtime: false, deps: { installTimeoutMs: 25 }, respond({ executable, args, child }) {
    if (args.includes('-c')) installing.resolve(child); else child.packet(identity(executable));
  } }); const pending = f.initialize();
  const child = await installing.promise; t.mock.timers.tick(26);
  await assert.rejects(pending, code('ocr-timeout')); assert.equal(child.killCalls, 1); assert.equal(f.io.renamed.length, 0); assert.equal(f.io.removed.length, 1);
});
test('child EOF, malformed/oversized status and nonzero exit cannot report successful reuse', async () => {
  for (const response of ['eof', 'bad', 'oversized', 'exit']) {
    const f = fixture({ respond({ child, executable }) {
      if (response === 'eof') child.close(0);
      else if (response === 'bad') { child.stdout.write('private shell output'); child.close(); }
      else if (response === 'oversized') child.stdout.write(Buffer.alloc(32769, 65));
      else child.packet(identity(executable), 1);
    }, deps: { downloadImpl: async () => { throw Error('private download'); } } });
    await assert.rejects(f.initialize(), error => !/private shell|private download/.test(error.message)); assert.equal(f.io.renamed.length, 0);
  }
});
test('concurrent same-root calls reject busy; completed calls release lock and never overwrite', async () => {
  const wait = deferred(), gate = deferred();
  const f = fixture({ respond({ child, executable, args }) { if (args[5] === 'identity') { wait.resolve(); gate.promise.then(() => child.packet(identity(executable))); } else child.packet({ v: 1, mode: args[5], status: 'ok' }); } });
  const first = f.initialize(); await wait.promise; await assert.rejects(f.initialize(), code('busy')); gate.resolve(); await first;
  assert.equal((await f.initialize()).reused, true);
});
test('download failure is redacted; no existing runtime can be removed', async () => {
  const f = fixture({ runtime: false, deps: { downloadImpl: async () => { throw Error('API-key private directory'); } } });
  f.io.addRuntime(resolve('test/old-good-runtime'));
  await assert.rejects(f.initialize(), error => code('ocr-setup')(error) && !/API-key|private directory/.test(error.message));
  assert.equal(f.io.removed.length, 1); assert.ok(f.io.removed[0].includes('.ocr-staging-')); assert.ok(f.io.dirs.has(token(resolve('test/old-good-runtime'))));
});
test('cancellation while atomic publish is pending removes the newly reserved version too', async () => {
  const controller = new AbortController(), f = fixture({ runtime: false, input: { signal: controller.signal } });
  const rename = f.io.rename.bind(f.io); f.io.rename = async (...args) => { await rename(...args); controller.abort(); };
  await assert.rejects(f.initialize(), code('cancelled'));
  assert.equal(f.io.renamed.length, 1); assert.equal(f.io.removed.length, 1); assert.ok(f.io.removed[0].includes('ocr-v1-'));
});
test('progress callback failures cannot leak logs or interrupt safe reuse', async () => {
  const f = fixture({ input: { onProgress() { throw Error('private UI'); } } }); assert.equal((await f.initialize()).reused, true);
});
test('bad/old configured executable is skipped in favor of a later discovered CPython', async () => {
  const programFiles = resolve('test/other-python'), good = join(programFiles, 'Python311', 'python.exe');
  const f = fixture({ deps: { env: { ProgramFiles: programFiles } }, respond({ executable, args, child }) {
    if (executable === PYTHON) { child.stderr.write('old Python lacks importlib.metadata'); child.stdout.write('bad shim output'); child.close(1); }
    else child.packet(args[5] === 'identity' ? identity(executable) : { v: 1, mode: args[5], status: 'ok' });
  } }); f.io.files.add(token(good));
  assert.equal((await f.initialize()).pythonPath, good); assert.equal(f.downloads.length, 0);
});
test('timed out configured candidate is killed before another Python is tried', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const programFiles = resolve('test/other-python-timeout'), good = join(programFiles, 'Python311', 'python.exe');
  const f = fixture({ deps: { identityTimeoutMs: 20, env: { ProgramFiles: programFiles } }, respond({ executable, args, child }) {
    if (executable !== PYTHON) child.packet(args[5] === 'identity' ? identity(executable) : { v: 1, mode: args[5], status: 'ok' });
  } }); f.io.files.add(token(good));
  const pending = f.initialize(); const first = await f.spawned; t.mock.timers.tick(21);
  assert.equal((await pending).pythonPath, good); assert.equal(first.killCalls, 1); assert.equal(f.downloads.length, 0);
});
