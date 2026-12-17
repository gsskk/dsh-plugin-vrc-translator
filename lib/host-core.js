import { createSocket } from 'node:dgram';

export const RPC_CHANNEL = '/dsh-vrc-translate';
export const DEFAULT_OSC_PORT = 9000;
export const MAX_OSC_LENGTH = 144;
export const MAX_OSC_LINES = 9;
export const LANGUAGES = Object.freeze(['auto', 'zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'fr', 'de', 'es', 'ru', 'pt']);

export class PluginError extends Error {
  constructor(code, message) { super(message); this.name = 'PluginError'; this.code = `vrc-translate/${code}`; }
}
function badRequest(message) { throw new PluginError('bad-request', message); }
export function validatePort(port = DEFAULT_OSC_PORT) {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) badRequest('OSC 端口必须是 1–65535 的整数。');
  return port;
}
export function validateOscMessage(message) {
  if (typeof message !== 'string') badRequest('OSC 消息必须是文字。');
  const normalized = message.replace(/\r\n?/gu, '\n');
  if (!normalized.trim()) badRequest('OSC 消息不能为空。');
  if (normalized.length > MAX_OSC_LENGTH) badRequest('原文与译文合计不能超过 144 个 UTF-16 字符，请缩短原文重新翻译。');
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(normalized) || !normalized.isWellFormed()) badRequest('OSC 消息包含无效字符。');
  if (normalized.split('\n').length > MAX_OSC_LINES) badRequest('OSC 消息不能超过 9 行。');
  return normalized;
}
export function encodeOscString(value) {
  if (typeof value !== 'string' || value.includes('\0') || !value.isWellFormed()) badRequest('OSC 字符串包含无效字符。');
  const bytes = Buffer.from(value, 'utf8');
  const result = Buffer.alloc(Math.ceil((bytes.length + 1) / 4) * 4);
  bytes.copy(result); return result;
}
export function encodeOscChatbox(message) {
  return Buffer.concat([encodeOscString('/chatbox/input'), encodeOscString(',sTF'), encodeOscString(validateOscMessage(message))]);
}
function cancellation(signal) { return signal?.reason instanceof PluginError ? signal.reason : new PluginError('cancelled', '操作已取消。'); }
function checkSignal(signal) { if (signal?.aborted) throw cancellation(signal); }
function deadline(signal, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new PluginError('timeout', '操作超时，请稍后手动重试。')), timeoutMs);
  return { signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal, dispose: () => clearTimeout(timer) };
}
/** One ephemeral UDP socket per confirmed send, IPv4 loopback only; no retries. */
export async function sendOsc(message, port = DEFAULT_OSC_PORT, { signal, timeoutMs = 2000, createSocketImpl = createSocket } = {}) {
  const packet = encodeOscChatbox(message); validatePort(port); checkSignal(signal);
  const call = deadline(signal, timeoutMs);
  let socket, onError;
  try {
    socket = createSocketImpl('udp4');
    await new Promise((resolve, reject) => {
      let settled = false;
      const settle = (error) => {
        if (settled) return; settled = true;
        call.signal.removeEventListener('abort', onAbort);
        error ? reject(error) : resolve();
      };
      const onAbort = () => settle(cancellation(call.signal));
      onError = () => settle(new PluginError('send-failed', 'OSC 发送失败，请检查本机网络设置。'));
      socket.on('error', onError);
      call.signal.addEventListener('abort', onAbort, { once: true });
      if (call.signal.aborted) { onAbort(); return; }
      try { socket.send(packet, port, '127.0.0.1', (error) => error ? onError() : settle()); }
      catch { onError(); }
    });
    checkSignal(call.signal);
  } catch (error) {
    checkSignal(call.signal);
    if (error instanceof PluginError) throw error;
    throw new PluginError('send-failed', 'OSC 发送失败，请检查本机网络设置。');
  } finally {
    call.dispose();
    if (socket) {
      await new Promise((resolve) => { try { socket.close(resolve); } catch { resolve(); } });
      if (onError) socket.removeListener('error', onError);
    }
  }
}
export function rpcFailure(error) {
  const safe = error instanceof PluginError ? error : new PluginError('failed', '操作失败，请稍后重试。');
  return { ok: false, error: { code: safe.code, message: safe.message, details: {} } };
}
