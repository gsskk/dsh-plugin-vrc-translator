import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PluginError, rpcFailure, sendOsc, validateOscMessage } from './host-core.js';
import { DEFAULT_SETTINGS, MAX_TEXT_LENGTH, MAX_TRANSLATION_LENGTH, validateSettings, validateRoute, translateWithLlm } from './llm-core.js';
import { isSessionId, jsonSessionStore, validateSessions, validText } from './session-store.js';
import { emptyContext, selectContext, contextSignature } from './translation-context.js';
import { createTimingLog, jsonTimingStore, memoryTimingStore, validateTimingValues } from './timing-store.js';

/** Capture at module load: settings-get reports this runtime's build, not a later manifest edit. */
export const PLUGIN_VERSION = (() => {
  try {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return typeof manifest.version === 'string' ? manifest.version : '';
  } catch { return ''; }
})();

export function settingsPath(env = process.env) {
  const home = env.DSH_HOME?.trim() || join(homedir(), '.dsh');
  return join(resolve(home === '~' ? homedir() : home.replace(/^~[/\\]/u, `${homedir()}/`)), 'plugins', 'dsh-vrc-translator', 'settings.json');
}
export function sessionsPath(env = process.env) { return join(dirname(settingsPath(env)), 'sessions.json'); }
export function jsonSettingsStore(path = settingsPath()) {
  return {
    async load() {
      try { return validateSettings(JSON.parse(await readFile(path, 'utf8'))); }
      catch (error) {
        if (error.code === 'ENOENT') return { ...DEFAULT_SETTINGS };
        throw new PluginError('settings-read', '无法读取 VRChat 翻译设置，请检查插件设置文件。');
      }
    },
    async save(settings) {
      const temp = `${path}.${randomUUID()}.tmp`;
      try {
        const value = validateSettings(settings);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        await rename(temp, path);
      } catch { throw new PluginError('settings-write', '无法保存 VRChat 翻译设置。'); }
      finally { await unlink(temp).catch(() => {}); }
    },
  };
}
function fields(payload, allowed) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(key => !allowed.includes(key))) {
    throw new PluginError('bad-request', '插件请求字段无效。');
  }
}
function sessionKey(value) {
  if (!isSessionId(value)) throw new PluginError('bad-request', '翻译会话标识无效。');
  return value;
}
function checkSignal(signal) { if (signal.aborted) throw new PluginError('cancelled', '操作已取消。'); }
const newId = () => `vrc-${randomUUID()}`;
const copy = value => structuredClone(value);
function sessionIn(data, id) {
  const session = data.sessions.find(item => item.id === id);
  if (!session) throw new PluginError('session-not-found', '翻译会话不存在，请刷新会话列表。');
  return session;
}

/** Own sessions only: no native agents, commands, session registry, or history projection. */
export function createRuntime(root, { store = jsonSettingsStore(), sessionStore = jsonSessionStore(sessionsPath()), translateImpl = translateWithLlm, sendOscImpl = sendOsc, now = Date.now, clock = now === Date.now ? () => performance.now() : now, ocrOptions = {}, timingStore = sessionStore.path ? jsonTimingStore(sessionStore.path + '.timings.json') : memoryTimingStore() } = {}) {
  const timingLog = createTimingLog(timingStore);
  async function withTimings(session) {
    try {
      const records = new Map((await timingLog.forSession(session.id)).map(record => [record.messageId, record]));
      return { ...session, messages: session.messages.map(message => {
        const record = records.get(message.id);
        return record ? { ...message, timing: { host: record.host, ...(record.client ? { client: record.client } : {}) } } : message;
      }) };
    } catch { return { ...session, timingWarning: '耗时记录读取失败；翻译历史仍可使用，缺失指标不代表零。' }; }
  }
  const lifetime = new AbortController(), operations = new Set(), busy = new Set(), previews = new Map(), previewMessages = new Map(), generations = new Map(), contextEpochs = new Map();
  function resetContext(session, reason) {
    session.context = emptyContext(session.messages.length, reason);
    session.metrics = null;
  }
  let data, dataLoading, sessionQueue = Promise.resolve(), settings, settingsLoading, saving = false, activeTranslations = 0;
  let ocr = null, ocrLoading = null;
  async function optionalOcr() {
    if (ocr) return ocr;
    if (!ocrLoading) ocrLoading = (async () => {
      const { createOcrRuntime, jsonOcrConfigStore } = await import('./ocr-runtime.js');
      checkSignal(lifetime.signal);
      ocr = createOcrRuntime({ ...ocrOptions, now,
        configStore: ocrOptions.configStore ?? jsonOcrConfigStore(join(dirname(settingsPath()), 'ocr-settings.json')),
        managedRoot: ocrOptions.managedRoot ?? join(dirname(settingsPath()), 'ocr-runtime'),
        hooks: {
          read: readSession,
          async prepare(key, signal) {
            await loadSettings(); checkSignal(signal);
            return transaction(signal, current => ({ value: { session: sessionIn(current, key), settings: { ...settings } } }));
          },
          mutate(key, action, signal = lifetime.signal) {
            return transaction(signal, async current => { const session = sessionIn(current, key); await action(session, current); return { next: current, value: null }; });
          },
          withBusy(key, action) {
            if (busy.has(key) || saving || activeTranslations >= 3) throw new PluginError('busy', '正在翻译、发送或保存设置，请稍后再确认接收。');
            busy.add(key); activeTranslations++;
            return Promise.resolve().then(action).finally(() => { busy.delete(key); activeTranslations--; });
          },
          translate: (request, options) => translateImpl(root.llm, request, options),
        },
      });
      return ocr;
    })().finally(() => { ocrLoading = null; });
    return ocrLoading;
  }
  const date = () => new Date(now()).toISOString();
  function invalidate(key) { const preview = previews.get(key); if (preview) previewMessages.delete(preview.id); previews.delete(key); generations.set(key, (generations.get(key) ?? 0) + 1); }
  function invalidateAll() {
    for (const key of new Set([...generations.keys(), ...previews.keys(), ...busy])) invalidate(key);
  }
  // Failures never install fallback state. The next request retries the actual read.
  async function loadSettings() {
    if (settings) return settings;
    if (!settingsLoading) {
      settingsLoading = Promise.resolve().then(() => store.load()).then(value => { settings = validateSettings(value); return settings; });
      settingsLoading.finally(() => { settingsLoading = null; }).catch(() => {});
    }
    return settingsLoading;
  }
  async function loadData() {
    if (data) return data;
    if (!dataLoading) dataLoading = Promise.resolve().then(() => sessionStore.load()).then(value => {
      data = validateSessions(value); return data;
    }).catch(error => {
      if (error instanceof PluginError) throw error;
      throw new PluginError('sessions-read', '无法读取翻译会话，请检查插件会话文件后重试。');
    }).finally(() => { dataLoading = null; });
    return dataLoading;
  }
  function transaction(signal, action) {
    const operation = sessionQueue.then(async () => {
      checkSignal(signal);
      await loadData();
      checkSignal(signal);
      const result = await action(copy(data));
      if (result.next) {
        const next = validateSessions(result.next);
        checkSignal(signal);
        // Once started, the atomic save drains even if disposal/cancellation occurs.
        await sessionStore.save(next);
        data = next;
        // Epochs are commit effects, never speculative mutations from a failed action/save.
        for (const key of result.contextResets ?? []) {
          contextEpochs.set(key, (contextEpochs.get(key) ?? 0) + 1);
          ocr?.resetContext(key);
        }
      }
      checkSignal(signal);
      return copy(result.value);
    });
    sessionQueue = operation.catch(() => {});
    return operation;
  }
  const readSession = (key, signal) => transaction(signal, current => ({ value: sessionIn(current, key) }));
  function track(work) {
    const operation = Promise.resolve().then(work);
    operations.add(operation);
    operation.then(() => operations.delete(operation), () => operations.delete(operation));
    return operation;
  }
  function signalFor(caller) {
    const signal = caller ? AbortSignal.any([caller, lifetime.signal]) : lifetime.signal;
    checkSignal(signal); return signal;
  }
  function previewFor(key) {
    const preview = previews.get(key);
    if (preview && preview.expiresAt <= now()) { previews.delete(key); previewMessages.delete(preview.id); }
    return previews.get(key) ?? null;
  }
  async function translate(key, text, signal, onProgress) {
    const hostStarted = clock();
    const elapsed = since => Math.max(0, Math.round(clock() - since));
    if (!validText(text, MAX_TEXT_LENGTH)) throw new PluginError('bad-request', '原文无效或超过 4000 个字符。');
    if (busy.has(key) || saving || activeTranslations >= 3) throw new PluginError('busy', '正在处理翻译或设置，请稍后再试。');
    busy.add(key); activeTranslations++; invalidate(key);
    const generation = generations.get(key);
    try {
      await loadSettings(); checkSignal(signal);
      // Capture history, settings and its epoch in one serialized observation: a queued
      // model change before this read must not misclassify the new-route result as stale.
      const { session, snapshot, contextEpoch } = await transaction(signal, current => {
        if (saving) throw new PluginError('busy', '设置正在保存，请稍后再试。');
        return { value: { session: sessionIn(current, key), snapshot: { ...settings }, contextEpoch: contextEpochs.get(key) ?? 0 } };
      });
      const route = validateRoute(session.model);
      const selected = selectContext(session, snapshot, route, text);
      const entryId = newId(), startedAt = clock();
      const useOcrContext = ocr?.isEnabledFor(key) === true;
      let usage;
      const timings = { preflightMs: elapsed(hostStarted) };
      // Stable text, message identities and session affinity across calls and restarts.
      const result = await translateImpl(root.llm, {
        text, sourceLanguage: snapshot.sourceLanguage, targetLanguage: snapshot.targetLanguage, prompt: snapshot.prompt,
        route, sessionId: session.id, messageId: entryId, history: useOcrContext ? [] : selected.history,
        ...(useOcrContext ? { conversation: ocr.context(key) } : {}),
      }, { signal, clock, onUsage: value => { usage = value; },
        onTiming(value) {
          for (const field of ['prepareMs', 'firstTextMs']) {
            if (Number.isSafeInteger(value?.[field]) && value[field] >= 0) timings[field] = value[field];
          }
        },
        onText(text) {
          if (!signal.aborted && generation === generations.get(key) && validText(text, MAX_TRANSLATION_LENGTH, true)) onProgress?.({ type: 'text', text });
        },
      });
      const metrics = { durationMs: elapsed(startedAt) };
      timings.modelMs = metrics.durationMs;
      if (usage && typeof usage === 'object') {
        for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens']) {
          if (Number.isSafeInteger(usage[field]) && usage[field] >= 0) metrics[field === 'inputTokens' ? 'uncachedInputTokens' : field] = usage[field];
        }
      }
      checkSignal(signal);
      if (!validText(result, MAX_TRANSLATION_LENGTH)) throw new PluginError('provider-response', '模型未返回完整有效的译文，请手动重试。');
      const translation = result, original = text, message = `${original}\n${translation}`;
      let valid = true, error = '';
      try { validateOscMessage(message); } catch (failure) { valid = false; error = failure.message; }
      const createdAt = date();
      const entry = { id: entryId, original, translation, route, createdAt, valid, error };
      const saveStarted = clock();
      const saved = await transaction(signal, current => {
        const next = sessionIn(current, key);
        if (!next.messages.length) next.title = [...original.trim().replace(/\s+/gu, ' ')].slice(0, 30).join('');
        next.messages.push(entry); next.updatedAt = createdAt;
        if ((contextEpochs.get(key) ?? 0) === contextEpoch) {
          next.context = selected.context; next.metrics = metrics;
        } else {
          // A late result is display history only after a configuration boundary.
          next.context.start = next.messages.length; next.context.signature = null;
          next.metrics = null;
        }
        return { next: current, value: next };
      });
      checkSignal(signal);
      timings.saveMs = elapsed(saveStarted);
      timings.hostTotalMs = elapsed(hostStarted);
      // The measurement ends at durable history, before diagnostics bookkeeping.
      // A diagnostic failure must never turn an already-saved translation into
      // an apparent model failure that encourages a second billable request.
      let timingWarning;
      try { await timingLog.host(key, entryId, timings); }
      catch { timingWarning = '本条耗时记录保存失败；译文已保存，请勿因此重复翻译。'; }
      const projected = await withTimings(saved);
      checkSignal(signal);
      // History is durable before a sendable preview can be returned to any client.
      let preview = null;
      if (generation === generations.get(key)) {
        preview = { id: newId(), original, translation, message, route, port: snapshot.port, valid, error, expiresAt: now() + 10 * 60 * 1000 };
        previews.set(key, preview); previewMessages.set(preview.id, entryId);
      }
      return { session: projected, messageId: entryId, preview: copy(preview), timings: { ...timings }, ...(timingWarning ? { timingWarning } : {}) };
    } finally { busy.delete(key); activeTranslations--; }
  }
  async function send(key, previewId, signal) {
    if (typeof previewId !== 'string') throw new PluginError('bad-request', '预览标识无效。');
    if (busy.has(key) || saving) throw new PluginError('busy', '当前会话仍在处理操作，请稍后再试。');
    const preview = previewFor(key);
    if (!preview || preview.id !== previewId) throw new PluginError('stale-preview', '预览不存在、已失效或已发送，请重新翻译后确认。');
    if (!preview.valid) throw new PluginError('message-limit', preview.error);
    // Consume synchronously before UDP: failure or uncertainty never permits a retry.
    const messageId = previewMessages.get(preview.id);
    previewMessages.delete(preview.id); previews.delete(key); busy.add(key);
    let submission = null, submitted = false;
    try {
      checkSignal(signal);
      if (ocr?.isEnabledFor(key)) submission = await ocr.beforeSend(key, { ...preview, messageId }, signal);
      await sendOscImpl(preview.message, preview.port, { signal }); submitted = true;
      if (submission) {
        // Local transport already completed: caller cancellation cannot undo it
        // or skip echo registration/the durable outcome. Disposal still aborts.
        try { await ocr.afterSend(key, submission, true, lifetime.signal); }
        catch { throw new PluginError('ocr-send-state', '本机 OSC 已调用，但 OCR 提交记录保存失败；无法确认送达，不会自动重发。'); }
      }
      checkSignal(signal);
      return { message: '已提交到本机 OSC；UDP 无法确认 VRChat 是否收到。本条预览已失效，不会重复发送。' };
    } catch (error) {
      if (submission && !submitted) await ocr.afterSend(key, submission, false, lifetime.signal).catch(() => {});
      throw error;
    } finally { busy.delete(key); }
  }
  const rpc = (endpoint, payload, callerSignal, { onProgress } = {}) => track(async () => {
    try {
      const signal = signalFor(callerSignal);
      let value;
      if (endpoint === 'ocr-enable') {
        fields(payload, ['sessionId']); const key = sessionKey(payload.sessionId);
        if (busy.has(key) || saving) throw new PluginError('busy', '请先完成当前操作再开启 OCR。');
        await readSession(key, signal);
        value = await (await optionalOcr()).enable(key, signal);
      } else if (typeof endpoint === 'string' && endpoint.startsWith('ocr-')) {
        if (!ocr) {
          if (endpoint === 'ocr-disable') { fields(payload, ['sessionId', 'leaseId']); sessionKey(payload.sessionId); value = { enabled: false }; }
          else throw new PluginError('ocr-disabled', 'OCR 默认关闭，请先显式开启；文字翻译不受影响。');
        } else {
          value = await ocr.rpc(endpoint, payload, signal);
        }
      } else if (endpoint === 'settings-get') {
        fields(payload, []); value = { settings: { ...await loadSettings() }, version: PLUGIN_VERSION, capabilities: ['translation-stream-v1', 'message-timings-v1'] }; checkSignal(signal);
      } else if (endpoint === 'settings-save') {
        fields(payload, ['settings']);
        if (!Object.hasOwn(payload, 'settings')) throw new PluginError('bad-request', '缺少设置。');
        if (saving) throw new PluginError('busy', '设置正在保存，请稍后再试。');
        const next = validateSettings(payload.settings);
        saving = true; invalidateAll();
        try {
          const previous = await loadSettings(); checkSignal(signal);
          const identityRoute = { provider: '', model: '' };
          if (contextSignature(previous, identityRoute) !== contextSignature(next, identityRoute)) {
            // Reset first: even if the separate settings save fails, old context cannot leak across a boundary.
            await transaction(signal, current => {
              for (const session of current.sessions) resetContext(session, 'configuration');
              return { next: current, value: null, contextResets: current.sessions.map(session => session.id) };
            });
          }
          await store.save(next); settings = next; checkSignal(signal);
          value = { settings: { ...settings } };
        } finally { saving = false; }
      } else if (endpoint === 'sessions-list') {
        fields(payload, []);
        value = await transaction(signal, current => ({ value: {
          sessions: current.sessions.map(({ messages, ocr: _ocr, ...session }) => ({ ...session, messageCount: messages.length })), activeSessionId: current.activeSessionId,
        } }));
      } else if (endpoint === 'session-create') {
        fields(payload, []);
        if (ocr) await ocr.stopFor();
        let model = null;
        try { model = validateRoute(root.agentDefaultModel?.currentSelection()); } catch { /* User must choose a model when no valid default exists. */ }
        const timestamp = date();
        const session = { id: newId(), title: '翻译会话', createdAt: timestamp, updatedAt: timestamp, model, messages: [], context: emptyContext(), metrics: null };
        value = { session: await transaction(signal, current => {
          current.sessions.push(session); current.activeSessionId = session.id;
          return { next: current, value: session };
        }) };
      } else if (endpoint === 'session-get' || endpoint === 'session-select') {
        fields(payload, ['sessionId']); const key = sessionKey(payload.sessionId);
        if (endpoint === 'session-select' && ocr) await ocr.stopFor();
        value = { session: await transaction(signal, current => {
          const session = sessionIn(current, key);
          if (endpoint === 'session-select') { current.activeSessionId = key; return { next: current, value: session }; }
          return { value: session };
        }) };
      } else if (endpoint === 'session-delete') {
        fields(payload, ['sessionId', 'confirmed']); const key = sessionKey(payload.sessionId);
        if (payload.confirmed !== true) throw new PluginError('bad-request', '请确认永久删除此翻译会话及全部历史。');
        if (busy.has(key)) throw new PluginError('busy', '当前会话仍在处理翻译或发送，请完成后再删除。');
        if (ocr) await ocr.stopFor(key);
        busy.add(key); invalidate(key);
        try {
          value = await transaction(signal, current => {
            sessionIn(current, key);
            current.sessions = current.sessions.filter(session => session.id !== key);
            if (current.activeSessionId === key) current.activeSessionId = null;
            return { next: current, value: { deletedSessionId: key } };
          });
          try { await timingLog.deleteSession(key); }
          catch { value.timingWarning = '会话已删除，但关联耗时记录清理失败。'; }
        } finally { busy.delete(key); }
      } else if (endpoint === 'session-model') {
        fields(payload, ['sessionId', 'selection']); const key = sessionKey(payload.sessionId), selection = validateRoute(payload.selection);
        invalidate(key);
        value = { session: await transaction(signal, current => {
          const session = sessionIn(current, key);
          const changed = !session.model || JSON.stringify([session.model.provider, session.model.model, session.model.reasoningEffort ?? null])
              !== JSON.stringify([selection.provider, selection.model, selection.reasoningEffort ?? null]);
          if (changed) resetContext(session, 'configuration');
          session.model = selection; session.updatedAt = date();
          return { next: current, value: session, contextResets: changed ? [key] : [] };
        }) };
      } else if (endpoint === 'session-context-reset') {
        fields(payload, ['sessionId']); const key = sessionKey(payload.sessionId);
        if (busy.has(key) || saving) throw new PluginError('busy', '当前会话仍在处理操作，请稍后再重置上下文。');
        busy.add(key); invalidate(key);
        try {
          value = { session: await transaction(signal, current => {
            const session = sessionIn(current, key); resetContext(session, 'manual'); session.updatedAt = date();
            return { next: current, value: session, contextResets: [key] };
          }) };
        } finally { busy.delete(key); }
      } else if (endpoint === 'preview-clear') {
        fields(payload, ['sessionId']); const key = sessionKey(payload.sessionId); invalidate(key);
        // Revocation must not queue behind a durable write or clone all history.
        // Check existence against the latest committed state (a pending create is
        // not visible until it commits); only the cold initial read is shared.
        const committed = await loadData(); checkSignal(signal); sessionIn(committed, key); value = {};
      } else if (endpoint === 'message-timing') {
        fields(payload, ['sessionId', 'messageId', 'client']);
        const key = sessionKey(payload.sessionId), messageId = sessionKey(payload.messageId);
        const client = validateTimingValues(payload.client, 'client');
        // Serialize admission with deletion, but mutate only the diagnostic file.
        // No busy/preview/context effects; duplicates are idempotent, not rewrites.
        value = await transaction(signal, async current => {
          const session = sessionIn(current, key);
          if (!session.messages.some(message => message.id === messageId)) throw new PluginError('timing-not-found', '翻译记录不存在，无法关联耗时。');
          const record = await timingLog.client(key, messageId, client);
          return { value: { sessionId: key, messageId, timing: { host: record.host, client: record.client } } };
        });
      } else if (endpoint === 'translate') {
        fields(payload, ['sessionId', 'text']); value = await translate(sessionKey(payload.sessionId), payload.text, signal, onProgress);
      } else if (endpoint === 'send') {
        fields(payload, ['sessionId', 'previewId']); value = await send(sessionKey(payload.sessionId), payload.previewId, signal);
      } else { throw new PluginError('unknown-endpoint', '不支持的插件操作。'); }
      if (endpoint !== 'translate' && value?.session) value.session = await withTimings(value.session);
      return { ok: true, value };
    } catch (error) { return rpcFailure(error); }
  });
  return {
    rpc,
    async dispose() {
      lifetime.abort(); invalidateAll(); previews.clear(); previewMessages.clear();
      if (ocr) await ocr.dispose();
      await Promise.allSettled([...operations]);
      await timingLog.drain();
      // A lazy enable that was already loading must not leave a subsystem behind.
      if (ocr) await ocr.dispose();
    },
  };
}
