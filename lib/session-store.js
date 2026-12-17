import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { PluginError } from './host-core.js';
import { MAX_TEXT_LENGTH, MAX_TRANSLATION_LENGTH, validateRoute } from './llm-core.js';
import { validateOcrHistory } from './ocr-history.js';

export const emptySessions = () => ({ version: 2, activeSessionId: null, sessions: [] });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const idPattern = /^vrc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export const isSessionId = value => typeof value === 'string' && idPattern.test(value);
function requireValue(condition) { if (!condition) throw new Error('Invalid session data'); }
function keys(value, expected) {
  requireValue(object(value) && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key)));
}
export function validText(value, maximum, empty = false) {
  return typeof value === 'string' && value.length <= maximum && (empty || value.trim() !== '') && value.isWellFormed()
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(value);
}
function timestamp(value) { requireValue(typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value); }
function route(value) {
  requireValue(object(value));
  requireValue(Object.keys(value).every(key => ['provider', 'model', 'reasoningEffort'].includes(key)));
  return validateRoute(value);
}
/** Strict versioned schema: reject rather than discard or truncate any persisted content. */
export function validateSessions(value) {
  keys(value, ['version', 'activeSessionId', 'sessions']);
  requireValue([2, 3].includes(value.version) && Array.isArray(value.sessions));
  const ids = new Set(), messageIds = new Set();
  const sessions = value.sessions.map(session => {
    keys(session, ['id', 'title', 'createdAt', 'updatedAt', 'model', 'messages',
      'context', 'metrics',
      ...(value.version === 3 && Object.hasOwn(session, 'ocr') ? ['ocr'] : [])]);
    requireValue(isSessionId(session.id) && !ids.has(session.id)); ids.add(session.id);
    requireValue(validText(session.title, MAX_TEXT_LENGTH));
    timestamp(session.createdAt); timestamp(session.updatedAt);
    requireValue(Array.isArray(session.messages));
    const messages = session.messages.map(message => {
      keys(message, ['id', 'original', 'translation', 'route', 'createdAt', 'valid', 'error']);
      requireValue(isSessionId(message.id) && !messageIds.has(message.id)); messageIds.add(message.id);
      requireValue(validText(message.original, MAX_TEXT_LENGTH) && validText(message.translation, MAX_TRANSLATION_LENGTH));
      requireValue(typeof message.valid === 'boolean' && validText(message.error, MAX_TEXT_LENGTH, true));
      timestamp(message.createdAt);
      return { ...message, route: route(message.route) };
    });
    const context = session.context;
    keys(context, ['start', 'signature', 'reason']);
    requireValue(Number.isSafeInteger(context.start) && context.start >= 0 && context.start <= messages.length);
    requireValue(context.signature === null || (typeof context.signature === 'string' && /^[0-9a-f]{64}$/u.test(context.signature)));
    requireValue(['initial', 'manual', 'configuration', 'budget', 'legacy'].includes(context.reason));
    requireValue(context.signature !== null || context.start === messages.length);
    const metrics = session.metrics;
    if (metrics !== null) {
      requireValue(object(metrics) && Object.hasOwn(metrics, 'durationMs'));
      requireValue(Object.keys(metrics).every(key => ['durationMs', 'uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens'].includes(key)));
      requireValue(Object.values(metrics).every(count => Number.isSafeInteger(count) && count >= 0));
    }
    const ocr = value.version === 3 && Object.hasOwn(session, 'ocr') ? validateOcrHistory(session.ocr) : undefined;
    if (ocr) {
      for (const entry of [...ocr.received, ...ocr.submissions]) {
        requireValue(!messageIds.has(entry.id)); messageIds.add(entry.id);
      }
      for (const entry of ocr.submissions) requireValue(messages.some(message => message.id === entry.messageId));
    }
    return { ...session, model: session.model === null ? null : route(session.model), messages, context: { ...context }, metrics: metrics === null ? null : { ...metrics },
      ...(ocr === undefined ? {} : { ocr }) };
  });
  requireValue(value.activeSessionId === null || (isSessionId(value.activeSessionId) && ids.has(value.activeSessionId)));
  return { version: value.version, activeSessionId: value.activeSessionId, sessions };
}
/** Atomic validated storage. Runtime serializes all read/modify/write transactions across clients. */
export function jsonSessionStore(path) {
  return {
    path,
    async load() {
      try { return validateSessions(JSON.parse(await readFile(path, 'utf8'))); }
      catch (error) {
        if (error.code === 'ENOENT') return emptySessions();
        throw new PluginError('sessions-read', '无法读取翻译会话，请检查插件会话文件后重试；原文件未被覆盖。');
      }
    },
    async save(value) {
      const temp = `${path}.${randomUUID()}.tmp`;
      try {
        const validated = validateSessions(value);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(temp, JSON.stringify(validated, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        await rename(temp, path);
      } catch { throw new PluginError('sessions-write', '无法保存翻译会话，未确认保存；请检查插件会话文件。'); }
      finally { await unlink(temp).catch(() => {}); }
    },
  };
}
