import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeEnv } from './ocr-bridge.js';
import { PluginError } from './host-core.js';
import { BOOTSTRAP_ASSETS, downloadBootstrapAsset, extractPortablePython } from './ocr-bootstrap.js';

const PROJECT = fileURLToPath(new URL('../', import.meta.url));
const HELPER = fileURLToPath(new URL('../python/ocr/setup_check.py', import.meta.url));
const activeRoots = new Set(); // In-process safety; the RPC owner also serializes managedRoot.
export const OCR_PACKAGE_PINS = Object.freeze({
  capture: Object.freeze(['windows-capture==2.0.1', 'numpy==2.2.6', 'opencv-python==4.11.0.86', 'Pillow==13.0.0']),
  ocr: Object.freeze(['rapidocr==3.10.0', 'onnxruntime==1.31.1', 'numpy==2.2.6', 'opencv-python-headless==4.11.0.86', 'Pillow==13.0.0']),
});
// Always execute the SHA-pinned private wheel, never global pip/get-pip or a shell.
// PIP_CONFIG_FILE=os.devnull disables *all* pip configuration, including global
// config that --isolated alone would still read. No persisted pip config changes.
export const PIP_RUNNER = String.raw`import os,platform,runpy,sys
os.environ["PIP_CONFIG_FILE"]=os.devnull
sys.path.insert(0,sys.argv.pop(1))
if sys.platform == "win32":
 w=sys.getwindowsversion()
 native=(str(w.major),f"{w.major}.{w.minor}.{w.build}",w.service_pack,"")
 platform.win32_ver=lambda *args,**kwargs:native
 platform.processor=lambda:"AMD64"
def guard(event,args):
 if event in ("subprocess.Popen","os.system","os.exec","os.posix_spawn","os.spawn"): raise RuntimeError("subprocess blocked")
 if event == "socket.getaddrinfo" and str(args[0]).lower() not in ("pypi.org","files.pythonhosted.org"): raise RuntimeError("host blocked")
sys.addaudithook(guard)
runpy.run_module("pip",run_name="__main__",alter_sys=True)`;
const fail = (code, message) => new PluginError(code, message);
const cancelled = signal => { if (signal?.aborted) throw fail('cancelled', 'OCR 初始化已取消。'); };
const absolute = value => typeof value === 'string' && value.length <= 2048 && !/[\u0000-\u001f]/u.test(value) && !/^(?:\\\\|\/\/)/u.test(value) && isAbsolute(value);
const windowsStub = value => /(?:^|[\\/])WindowsApps(?:[\\/]|$)/iu.test(value);
const key = value => normalize(value).replace(/[\\/]+$/u, '').toLowerCase();
const safeCandidate = value => absolute(value) && !windowsStub(value) && /\.exe$/iu.test(value);
const envValue = (env, name) => Object.entries(env).find(([entry]) => entry.toLowerCase() === name.toLowerCase())?.[1];

/**
 * Explicit one-shot setup only. Importing this module does no filesystem I/O,
 * network, child creation or timer setup. deps are injection seams for fake tests.
 * Return values contain only validated absolute paths and reuse state, no logs.
 */
export async function initializeOcr({ config = {}, managedRoot, signal, onProgress } = {}, deps = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config) || !absolute(managedRoot)
      || ['pythonPath', 'runtimeRoot'].some(field => config[field] !== undefined && config[field] !== '' && !absolute(config[field]))) throw fail('ocr-config', 'OCR 初始化目录必须为本机绝对路径，不支持网络共享。');
  if ((deps.platform ?? process.platform) !== 'win32') throw fail('ocr-platform', 'OCR 初始化仅支持 Windows 64 位系统。');
  cancelled(signal);
  const lock = key(managedRoot);
  if (activeRoots.has(lock)) throw fail('busy', '此 OCR 目录正在初始化，请稍后重试。');
  activeRoots.add(lock);
  const io = deps.fsImpl ?? fs, spawnImpl = deps.spawnImpl ?? spawn, env = deps.env ?? process.env;
  const helper = deps.helperPath ?? HELPER, project = deps.projectRoot ?? PROJECT;
  const report = (stage, message, progress = null) => { try { onProgress?.({ stage, message, progress }); } catch { /* UI teardown must not leak or strand a child */ } };
  let staging = null, version = null, published = false;

  // Each invocation owns its children. Logs are drained, not relayed or included
  // in errors. On cancellation/timeout wait for close, with a bounded kill grace.
  const run = (executable, args, { json = false, timeoutMs = 15000, runtimeRoot, tempRoot } = {}) => new Promise((resolve, reject) => {
    try { cancelled(signal); } catch (error) { reject(error); return; }
    let child, timer, grace, completed = false, pendingError = null, output = Buffer.alloc(0);
    const finish = (error, result) => {
      if (completed) return; completed = true;
      clearTimeout(timer); clearTimeout(grace); signal?.removeEventListener('abort', abort);
      output = Buffer.alloc(0);
      error ? reject(error) : resolve(result);
    };
    const terminate = error => {
      if (completed || pendingError) return;
      pendingError = error;
      try { child?.kill(); } catch { /* still bounded; never process-wide kill */ }
      if (!completed) grace = setTimeout(() => finish(pendingError), 2000);
    };
    const abort = () => terminate(fail('cancelled', 'OCR 初始化已取消。'));
    try {
      const childEnv = safeEnv(env, runtimeRoot);
      if (tempRoot) {
        for (const field of Object.keys(childEnv)) if (['temp', 'tmp'].includes(field.toLowerCase())) delete childEnv[field];
        Object.assign(childEnv, { TEMP: tempRoot, TMP: tempRoot });
      }
      child = spawnImpl(executable, args, { shell: false, windowsHide: true, cwd: dirname(helper), stdio: ['ignore', 'pipe', 'pipe'], env: childEnv });
      child.stdout.on('data', chunk => {
        if (!json || completed || pendingError) return;
        if (output.length + chunk.length > 32768) { terminate(fail('ocr-protocol', 'OCR 环境检查输出无效。')); return; }
        output = Buffer.concat([output, Buffer.from(chunk)]);
      });
      child.stderr.on('data', () => {});
      child.once('error', () => terminate(fail('ocr-process', '无法运行 OCR 环境检查或安装程序。')));
      child.once('close', code => {
        const text = output.toString('utf8');
        finish(pendingError, { code, text });
      });
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => terminate(fail('ocr-timeout', 'OCR 环境检查或安装超时，已停止。')), timeoutMs);
      if (signal?.aborted) abort();
    } catch { finish(fail('ocr-process', '无法启动 OCR 环境检查或安装程序。')); }
  });
  const exists = async (path, type) => {
    cancelled(signal);
    try { const result = await io.stat(path); cancelled(signal); return type === 'file' ? result.isFile() : result.isDirectory(); }
    catch (error) { cancelled(signal); if (error instanceof PluginError) throw error; return false; }
  };
  const check = async (python, mode, root) => {
    cancelled(signal);
    const result = await run(python, ['-I', '-S', '-B', '-u', helper, mode, ...(root ? [root] : [])], {
      json: true, runtimeRoot: root, timeoutMs: mode === 'identity' ? (deps.identityTimeoutMs ?? 10000) : (deps.checkTimeoutMs ?? 90000),
    });
    cancelled(signal);
    let packet;
    try { packet = JSON.parse(result.text); } catch { throw fail('ocr-protocol', 'OCR 环境检查未返回有效状态。'); }
    if (!packet || Array.isArray(packet) || packet.v !== 1 || packet.mode !== mode || typeof packet.status !== 'string'
        || Object.keys(packet).some(field => !['v', 'mode', 'status', ...(mode === 'identity' ? ['pythonPath', 'version', 'bits', 'implementation', 'platform'] : [])].includes(field))) throw fail('ocr-protocol', 'OCR 环境检查状态无效。');
    if (packet.status !== 'ok' || result.code !== 0) return null;
    return packet;
  };
  const identities = new Map();
  const identify = async candidate => {
    if (!safeCandidate(candidate)) return null;
    const token = key(candidate);
    if (identities.has(token)) return identities.get(token);
    identities.set(token, null);
    if (!await exists(candidate, 'file')) return null;
    let packet;
    try { packet = await check(candidate, 'identity'); }
    catch (error) { cancelled(signal); if (error.code === 'vrc-translate/cancelled') throw error; return null; }
    if (!packet || !safeCandidate(packet.pythonPath) || packet.implementation !== 'CPython' || packet.platform !== 'win32' || packet.bits !== 64
        || !Array.isArray(packet.version) || packet.version.length !== 3 || packet.version.some(part => !Number.isSafeInteger(part) || part < 0)
        || packet.version[0] !== 3 || packet.version[1] < 11 || packet.version[1] > 13) return null;
    // Reject launchers/shims claiming to be some other executable. Normal file
    // aliases are allowed only when both canonical paths identify the same file.
    let a = candidate, b = packet.pythonPath;
    if (io.realpath) { try { [a, b] = await Promise.all([io.realpath(a), io.realpath(b)]); } catch { return null; } }
    if (key(a) !== key(b)) return null;
    identities.set(token, packet.pythonPath);
    return packet.pythonPath;
  };
  try {
    if (!absolute(helper) || !absolute(project) || !await exists(helper, 'file')) throw fail('ocr-config', '缺少 OCR 本地初始化检查程序。');
    report('detect', '正在查找本机 Python 和已有依赖。', 0);
    const roots = [...new Set([config.runtimeRoot, join(project, '.preview'), project, managedRoot].filter(Boolean))];
    const managedPythons = [];
    // Bounded, immediate managed children only. Never scan arbitrary disks/home.
    if (await exists(managedRoot, 'directory')) {
      let entries = [];
      try { entries = await io.readdir(managedRoot, { withFileTypes: true }); } catch { /* no previous private versions */ }
      for (const entry of entries.slice(0, 128)) {
        if (entry.isDirectory() && /^ocr-v1-[A-Za-z0-9_-]+$/u.test(entry.name)) {
          const root = join(managedRoot, entry.name, 'runtime');
          roots.push(root); managedPythons.push(join(root, 'python', 'python.exe'));
        }
      }
    }
    const localRoots = [];
    for (const root of roots) if (await exists(join(root, 'capture-deps'), 'directory') && await exists(join(root, 'ocr-deps'), 'directory')) localRoots.push(root);
    let python = null;
    const tryPython = async candidate => {
      const valid = await identify(candidate);
      if (!valid) return null;
      python ??= valid;
      for (const root of localRoots) {
        report('check', '正在离线检查已有 OCR 环境。');
        try {
          if (await check(valid, 'capture', root) && await check(valid, 'ocr', root)) {
            cancelled(signal); report('verify', '已验证并复用本地 OCR 环境。', 1); cancelled(signal);
            return { pythonPath: valid, runtimeRoot: root, reused: true };
          }
        } catch (error) { cancelled(signal); if (error.code === 'vrc-translate/cancelled') throw error; /* Incompatible local candidate; try the next pair. */ }
      }
      return null;
    };
    // Config first, so a valid configured pair does not even launch py -0p.
    if (config.pythonPath) { const reused = await tryPython(config.pythonPath); if (reused) return reused; }
    const paths = (envValue(env, 'PATH') ?? '').split(';').filter(path => absolute(path) && !windowsStub(path)).slice(0, 64);
    const local = envValue(env, 'LOCALAPPDATA'), programFiles = envValue(env, 'ProgramFiles'), windows = envValue(env, 'SystemRoot');
    const launchers = [local && join(local, 'Programs', 'Python', 'Launcher', 'py.exe'), windows && join(windows, 'py.exe'), ...paths.map(path => join(path, 'py.exe'))].filter(safeCandidate);
    const discovered = [];
    for (const launcher of [...new Set(launchers)]) {
      if (!await exists(launcher, 'file')) continue;
      let result;
      try { result = await run(launcher, ['-0p'], { json: true, timeoutMs: deps.identityTimeoutMs ?? 10000 }); }
      catch { cancelled(signal); continue; }
      if (result.code === 0) for (const line of result.text.split(/\r?\n/u)) {
        const match = line.match(/(?:[A-Za-z]:[\\/]|\\\\)[^\r\n]*?\.exe\s*$/iu);
        const candidate = match?.[0].trim();
        if (candidate && safeCandidate(candidate)) discovered.push(candidate);
      }
      break; // One launcher enumerates all registered versions.
    }
    const common = [];
    for (const minor of ['311', '312', '313']) {
      if (absolute(programFiles)) common.push(join(programFiles, `Python${minor}`, 'python.exe'));
      if (absolute(local)) common.push(join(local, 'Programs', 'Python', `Python${minor}`, 'python.exe'));
      const drive = envValue(env, 'SystemDrive');
      if (drive && /^[A-Za-z]:$/u.test(drive)) common.push(`${drive}\\Python${minor}\\python.exe`);
    }
    for (const candidate of [...new Set([...discovered, ...common, ...managedPythons, ...paths.flatMap(path => ['python.exe', 'python3.exe'].map(name => join(path, name)))])]) {
      if (identities.has(key(candidate))) continue;
      const reused = await tryPython(candidate); if (reused) return reused;
    }
    cancelled(signal);
    // From here downloads are explicitly authorized by the initialize RPC only.
    await io.mkdir(managedRoot, { recursive: true }); cancelled(signal);
    staging = await io.mkdtemp(join(managedRoot, '.ocr-staging-')); cancelled(signal);
    let portable = false;
    const download = deps.downloadImpl ?? downloadBootstrapAsset;
    const downloadOptions = { signal, fsImpl: io, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) };
    if (!python) {
      report('download', '正在下载官方便携 Python。');
      const archive = join(staging, BOOTSTRAP_ASSETS.python.filename);
      await download('python', archive, downloadOptions); cancelled(signal);
      report('install', '正在准备插件私有 Python。');
      python = await (deps.extractImpl ?? extractPortablePython)(archive, join(staging, 'python'), { signal, fsImpl: io });
      cancelled(signal);
      python = await identify(python);
      if (!python) throw fail('ocr-python', '私有 Python 身份校验失败，未安装依赖。');
      portable = true;
    }
    report('download', '正在获取已校验的官方安装工具。');
    const pipWheel = join(staging, BOOTSTRAP_ASSETS.pip.filename);
    await download('pip', pipWheel, downloadOptions); cancelled(signal);
    const tempRoot = join(staging, 'tmp');
    await io.mkdir(tempRoot, { recursive: false }); cancelled(signal);
    for (const [index, group] of ['capture', 'ocr'].entries()) {
      report('install', group === 'capture' ? '正在安装私有采集依赖。' : '正在安装私有识别依赖。', index / 2);
      const result = await run(python, ['-I', '-S', '-B', '-c', PIP_RUNNER, pipWheel, '--isolated', 'install',
        '--disable-pip-version-check', '--no-input', '--no-cache-dir', '--only-binary=:all:', '--no-compile',
        '--index-url', 'https://pypi.org/simple', '--target', join(staging, `${group}-deps`), ...OCR_PACKAGE_PINS[group]],
      { timeoutMs: deps.installTimeoutMs ?? 600000, tempRoot });
      cancelled(signal);
      if (result.code !== 0) throw fail('ocr-install', 'OCR 私有依赖安装失败，原有环境未更改。');
    }
    report('verify', '正在离线验证依赖、模型和合成识别。', 0);
    if (!await check(python, 'capture', staging) || !await check(python, 'ocr', staging)) throw fail('ocr-verify', 'OCR 依赖或本地模型验证失败，未发布环境。');
    cancelled(signal);
    // Reserve a separate unpredictable version directory, then atomically move
    // the verified runtime inside it. Never rename over any existing runtime.
    version = await io.mkdtemp(join(managedRoot, 'ocr-v1-')); cancelled(signal);
    const runtimeRoot = join(version, 'runtime');
    await io.rename(staging, runtimeRoot); staging = null;
    cancelled(signal);
    const result = { pythonPath: portable ? join(runtimeRoot, 'python', 'python.exe') : python, runtimeRoot, reused: false };
    report('verify', 'OCR 私有环境已就绪，尚未启动采集。', 1);
    cancelled(signal); published = true;
    return result;
  } catch (cause) {
    if (signal?.aborted) throw fail('cancelled', 'OCR 初始化已取消。');
    if (cause instanceof PluginError) throw cause;
    throw fail('ocr-setup', 'OCR 初始化失败，原有环境未更改。');
  } finally {
    // Remove only directories minted by this invocation. A previous good
    // runtime is never removed, even on timeout, abort or failed verification.
    if (staging) await io.rm(staging, { recursive: true, force: true }).catch(() => {});
    if (version && !published) await io.rm(version, { recursive: true, force: true }).catch(() => {});
    activeRoots.delete(lock);
  }
}
