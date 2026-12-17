import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PluginError } from './host-core.js';

const HELPER = fileURLToPath(new URL('../python/ocr/bridge.py', import.meta.url));
const MAX_LINE = 65536;
const failure = (code, message) => new PluginError(code, message);
const safeEnv = (source, runtimeRoot) => {
  const allowed = new Set(['systemroot', 'windir', 'path', 'pathext', 'comspec', 'temp', 'tmp', 'userprofile', 'localappdata', 'appdata', 'programfiles', 'programfiles(x86)', 'systemdrive', 'homedrive', 'homepath']);
  const env = Object.fromEntries(Object.entries(source).filter(([key]) => allowed.has(key.toLowerCase())));
  Object.assign(env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1' });
  if (runtimeRoot) Object.assign(env, { DSH_VRC_CAPTURE_DEPS: join(runtimeRoot, 'capture-deps'), DSH_VRC_OCR_DEPS: join(runtimeRoot, 'ocr-deps') });
  return env;
};
export { safeEnv };

/** No child exists until open(). Pipes are private; no HTTP, shell or logs of text. */
export class OcrBridge {
  constructor(config, { spawnImpl = spawn, statImpl = stat, helperPath = HELPER, platform = process.platform, env = process.env } = {}) {
    this.config = config; this.spawnImpl = spawnImpl; this.statImpl = statImpl; this.helperPath = helperPath; this.platform = platform; this.env = env;
    this.child = null; this.pending = new Map(); this.buffer = Buffer.alloc(0); this.sequence = 0; this.onEvent = () => {}; this.closed = false; this.ready = null;
    this.opening = null; this.stopping = false; this.helloReceived = false; this.decoder = new TextDecoder('utf-8', { fatal: true });
  }
  async open(onEvent = () => {}) {
    if (this.closed || this.stopping) throw failure('ocr-process', 'OCR 辅助进程已关闭。');
    if (this.opening) return this.opening;
    this.opening = this.openInternal(onEvent);
    return this.opening;
  }
  async openInternal(onEvent) {
    if (this.child || this.closed) throw failure('ocr-process', 'OCR 辅助进程状态无效，请关闭功能后重新开启。');
    if (this.platform !== 'win32') throw failure('ocr-platform', 'OCR 仅支持运行 DSH 的 Windows 电脑；文字翻译不受影响。');
    if (!this.config.pythonPath || !isAbsolute(this.config.pythonPath)) throw failure('ocr-config', '请先点击一键初始化，或在高级设置中填写 Python 可执行文件的绝对路径。');
    try {
      if (!(await this.statImpl(this.config.pythonPath)).isFile() || !(await this.statImpl(this.helperPath)).isFile()) throw new Error();
      if (this.config.runtimeRoot && !(await this.statImpl(this.config.runtimeRoot)).isDirectory()) throw new Error();
    } catch { throw failure('ocr-config', 'Python、辅助程序或依赖根目录不存在；不会自动安装依赖。'); }
    if (this.closed || this.stopping) throw failure('cancelled', 'OCR 启动已取消，不会创建辅助进程。');
    this.onEvent = onEvent;
    this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    this.startTimer = setTimeout(() => this.fail(failure('ocr-timeout', 'OCR 辅助进程启动超时。')), 10000); this.startTimer.unref?.();
    try {
      this.child = this.spawnImpl(this.config.pythonPath, ['-u', this.helperPath], {
        cwd: dirname(this.helperPath), shell: false, windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'], env: safeEnv(this.env, this.config.runtimeRoot),
      });
      this.child.stdout.on('data', chunk => this.consume(Buffer.from(chunk)));
      // Drain, never forward or retain stderr: a library may print private text/paths.
      this.child.stderr.on('data', () => {});
      this.child.stdin.on('error', () => this.fail(failure('ocr-process', 'OCR 辅助进程输入通道已关闭。')));
      this.child.on('error', () => this.fail(failure('ocr-process', '无法启动 OCR 辅助进程，请检查本机配置。')));
      this.child.on('close', () => {
        this.closed = true; clearTimeout(this.startTimer);
        const error = failure('ocr-process', 'OCR 辅助进程已退出；未自动重启采集。');
        this.rejectReady?.(error);
        for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); }
        this.pending.clear(); this.buffer = Buffer.alloc(0);
        try { this.onEvent({ v: 1, type: 'closed' }); } catch { /* optional teardown must not escape a child event */ }
      });
    } catch { this.fail(failure('ocr-process', '无法启动 OCR 辅助进程。')); }
    return this.ready;
  }
  fail(error) {
    clearTimeout(this.startTimer); this.rejectReady?.(error);
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); }
    this.pending.clear(); this.buffer = Buffer.alloc(0);
    this.child?.kill(); this.closed = true;
  }
  consume(chunk) {
    if (this.closed) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    let end;
    while ((end = this.buffer.indexOf(10)) >= 0) {
      if (end > MAX_LINE) { this.fail(failure('ocr-protocol', 'OCR 辅助进程返回的数据过大，已停止。')); return; }
      const bytes = this.buffer.subarray(0, end); this.buffer = this.buffer.subarray(end + 1);
      let packet, line;
      try { line = this.decoder.decode(bytes).trim(); if (!line) continue; packet = JSON.parse(line); if (!packet || typeof packet !== 'object' || Array.isArray(packet) || packet.v !== 1) throw new Error(); }
      catch { this.fail(failure('ocr-protocol', 'OCR 辅助进程协议无效，已停止。')); return; }
      if (packet.type === 'hello') {
        if (this.helloReceived || Object.keys(packet).some(key => !['v', 'type'].includes(key))) { this.fail(failure('ocr-protocol', 'OCR 握手无效。')); return; }
        this.helloReceived = true; clearTimeout(this.startTimer); this.resolveReady?.();
      }
      else if (packet.type === 'reply') {
        if (!this.helloReceived || typeof packet.id !== 'string' || packet.id.length > 64 || typeof packet.ok !== 'boolean') { this.fail(failure('ocr-protocol', 'OCR 响应格式无效。')); return; }
        const pending = this.pending.get(packet.id);
        if (!pending) continue;
        clearTimeout(pending.timer); this.pending.delete(packet.id);
        if (packet.ok === true) pending.resolve(packet.result);
        else pending.reject(failure('ocr-helper', 'OCR 操作未成功，请检查窗口状态或本地依赖；没有改采整屏或自动重试。'));
      } else if (['candidate', 'status'].includes(packet.type)) {
        const token = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u.test(value);
        const positive = value => Number.isSafeInteger(value) && value > 0;
        const candidateValid = packet.type !== 'candidate' || (positive(packet.seq) && positive(packet.trackId) && positive(packet.revision)
          && typeof packet.text === 'string' && !!packet.text.trim() && packet.text.length <= 4000 && packet.text.isWellFormed()
          && Number.isFinite(packet.confidence) && packet.confidence >= 0 && packet.confidence <= 1 && typeof packet.selfEcho === 'boolean');
        const statusValid = packet.type !== 'status' || (['starting', 'running', 'paused', 'stopped', 'error'].includes(packet.state)
          && typeof packet.message === 'string' && packet.message.length <= 1000);
        if (!this.helloReceived || !token(packet.runId) || !candidateValid || !statusValid) { this.fail(failure('ocr-protocol', 'OCR 事件格式无效。')); return; }
        try { this.onEvent(packet); } catch { this.fail(failure('ocr-protocol', 'OCR 事件无效，已停止。')); return; }
      } else { this.fail(failure('ocr-protocol', 'OCR 辅助进程返回未知数据，已停止。')); return; }
    }
    if (this.buffer.length > MAX_LINE) this.fail(failure('ocr-protocol', 'OCR 辅助进程返回的数据过大，已停止。'));
  }
  async request(type, payload = {}, timeoutMs = 10000) {
    if (!this.child || this.closed || this.child.stdin.destroyed || !this.helloReceived || (this.stopping && type !== 'stop')) throw failure('ocr-process', 'OCR 辅助进程未运行。');
    if (!['list', 'start', 'pause', 'resume', 'remember', 'stop', 'ping'].includes(type) || !payload || typeof payload !== 'object' || Array.isArray(payload)
        || ['v', 'id', 'type'].some(key => Object.hasOwn(payload, key))) throw failure('ocr-protocol', 'OCR 命令或封包字段无效。');
    if (this.pending.size >= 16) throw failure('busy', 'OCR 操作过多，请稍后再试。');
    const id = `req-${++this.sequence}`;
    const line = JSON.stringify({ v: 1, id, type, ...payload }) + '\n';
    if (Buffer.byteLength(line) > MAX_LINE) throw failure('ocr-protocol', 'OCR 请求过大。');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id); reject(failure('ocr-timeout', 'OCR 操作超时；不会自动重新执行。'));
      }, timeoutMs); timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(line, 'utf8', error => {
        if (!error) return;
        const item = this.pending.get(id);
        if (item) { clearTimeout(item.timer); this.pending.delete(id); item.reject(failure('ocr-process', 'OCR 通道写入失败。')); }
      });
    });
  }
  async stop(runId) {
    this.stopping = true;
    if (!this.child || this.closed) { this.closed = true; return; }
    try { if (runId) await this.request('stop', { runId }, 1500); } catch { /* bounded native cleanup, then terminate our own child */ }
    if (this.closed) return;
    this.child.stdin.end();
    await new Promise(resolve => {
      const timer = setTimeout(() => { this.child.kill(); resolve(); }, 500);
      this.child.once('close', () => { clearTimeout(timer); resolve(); });
    });
    this.closed = true;
  }
}
