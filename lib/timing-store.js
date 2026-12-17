import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { PluginError } from './host-core.js';

// Separate diagnostics keep the strict v2/v3 conversation format unchanged and
// never duplicate prompts, translations, credentials or reasoning in this file.
const id = value => typeof value === 'string' && /^vrc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const HOST_TIMING_FIELDS = ['preflightMs', 'prepareMs', 'firstTextMs', 'modelMs', 'saveMs', 'hostTotalMs'];
export const CLIENT_TIMING_FIELDS = ['clientTotalMs', 'clientFirstTextMs'];
function valid(condition) { if (!condition) throw new PluginError('timing-data', '耗时记录格式无效。'); }
export function validateTimingValues(value, kind) {
  const allowed = kind === 'host' ? HOST_TIMING_FIELDS : CLIENT_TIMING_FIELDS;
  const required = kind === 'host' ? ['preflightMs', 'modelMs', 'saveMs', 'hostTotalMs'] : ['clientTotalMs'];
  valid(object(value) && Object.keys(value).every(key => allowed.includes(key)) && required.every(key => Object.hasOwn(value, key)));
  valid(Object.values(value).every(ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= 86400000));
  // Only compare intervals from the SAME clock. Client numbers are reported
  // observations, never a replacement for authoritative Host measurements.
  if (kind === 'client' && value.clientFirstTextMs !== undefined) valid(value.clientFirstTextMs <= value.clientTotalMs);
  return Object.fromEntries(allowed.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
}
export function validateTimingStore(value) {
  valid(object(value) && Object.keys(value).length === 2 && value.version === 1 && Array.isArray(value.records));
  const seen = new Set();
  const records = value.records.map(record => {
    valid(object(record) && Object.keys(record).every(key => ['sessionId', 'messageId', 'host', 'client'].includes(key)));
    valid(id(record.sessionId) && id(record.messageId) && !seen.has(record.messageId)); seen.add(record.messageId);
    return { sessionId: record.sessionId, messageId: record.messageId, host: validateTimingValues(record.host, 'host'),
      ...(Object.hasOwn(record, 'client') ? { client: validateTimingValues(record.client, 'client') } : {}) };
  });
  return { version: 1, records };
}
export const emptyTimings = () => ({ version: 1, records: [] });
export function memoryTimingStore() {
  let value = emptyTimings();
  return { load: async () => structuredClone(value), save: async next => { value = structuredClone(next); } };
}
export function jsonTimingStore(path) {
  return {
    async load() {
      try { return validateTimingStore(JSON.parse(await readFile(path, 'utf8'))); }
      catch (error) {
        if (error.code === 'ENOENT') return emptyTimings();
        throw new PluginError('timing-read', '无法读取耗时记录，翻译历史不受影响；原记录未被覆盖。');
      }
    },
    async save(value) {
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        const checked = validateTimingStore(value);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(temporary, JSON.stringify(checked, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        await rename(temporary, path);
      } catch { throw new PluginError('timing-write', '耗时记录保存失败，已保存的译文不受影响。'); }
      finally { await unlink(temporary).catch(() => {}); }
    },
  };
}
export function createTimingLog(store) {
  let data, queue = Promise.resolve();
  function transaction(action) {
    const pending = queue.then(async () => {
      if (!data) data = validateTimingStore(await store.load());
      const next = structuredClone(data), result = action(next);
      if (result.write) { await store.save(validateTimingStore(next)); data = next; }
      return structuredClone(result.value);
    });
    queue = pending.catch(() => {}); return pending;
  }
  return {
    host(sessionId, messageId, host) {
      valid(id(sessionId) && id(messageId)); const timings = validateTimingValues(host, 'host');
      return transaction(next => {
        valid(!next.records.some(record => record.messageId === messageId));
        const record = { sessionId, messageId, host: timings }; next.records.push(record);
        return { write: true, value: record };
      });
    },
    client(sessionId, messageId, client) {
      valid(id(sessionId) && id(messageId)); const timings = validateTimingValues(client, 'client');
      return transaction(next => {
        const record = next.records.find(item => item.sessionId === sessionId && item.messageId === messageId);
        if (!record) throw new PluginError('timing-not-found', '本条后台耗时未保存，无法关联页面耗时。');
        if (record.client) {
          if (JSON.stringify(record.client) !== JSON.stringify(timings)) throw new PluginError('timing-conflict', '本条页面耗时已记录，不覆盖已有测量。');
          return { value: record };
        }
        record.client = timings; return { write: true, value: record };
      });
    },
    forSession(sessionId) { return transaction(next => ({ value: next.records.filter(record => record.sessionId === sessionId) })); },
    deleteSession(sessionId) {
      return transaction(next => {
        const length = next.records.length;
        next.records = next.records.filter(record => record.sessionId !== sessionId);
        return { write: length !== next.records.length, value: null };
      });
    },
    drain: () => queue,
  };
}
