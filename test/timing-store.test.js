import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTimingLog, emptyTimings, jsonTimingStore, memoryTimingStore, validateTimingStore, validateTimingValues } from '../lib/timing-store.js';
import { createRuntime } from '../lib/host-runtime.js';
import { DEFAULT_SETTINGS } from '../lib/llm-core.js';
import { jsonSessionStore, validateSessions } from '../lib/session-store.js';

const id = () => 'vrc-' + randomUUID();
const host = { preflightMs: 2, prepareMs: 10, firstTextMs: 40, modelMs: 100, saveMs: 3, hostTotalMs: 105 };
const client = { clientTotalMs: 120, clientFirstTextMs: 45 };
const gate = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function directory(t) { const dir = await mkdtemp(join(tmpdir(), 'vrc-timing-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; }
function runtime(t, path, extra = {}) {
  let calls = 0, sent = 0, clock = 0;
  const instance = createRuntime({ llm: {}, agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock' }) } }, {
    sessionStore: jsonSessionStore(path), store: { load: async () => DEFAULT_SETTINGS, save: async () => {} }, clock: () => clock,
    translateImpl: async (_llm, _request, options) => { calls++; clock += 100; options.onTiming?.({ prepareMs: 10, firstTextMs: 40 }); return 'Hello'; },
    sendOscImpl: async () => { sent++; }, ...extra,
  });
  t.after(() => instance.dispose());
  const rpc = async (endpoint, payload = {}) => { const result = await instance.rpc(endpoint, payload); assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
  return { instance, rpc, calls: () => calls, sent: () => sent };
}

test('diagnostics roundtrip both clocks independently; absent counters stay absent, zero stays zero', async t => {
  const path = join(await directory(t), 'timings.json'); const log = createTimingLog(jsonTimingStore(path));
  const sid = id(), mid = id(); await log.host(sid, mid, host); await log.client(sid, mid, { clientTotalMs: 0 });
  const restored = createTimingLog(jsonTimingStore(path));
  assert.deepEqual(await restored.forSession(sid), [{ sessionId: sid, messageId: mid, host, client: { clientTotalMs: 0 } }]);
  const raw = await readFile(path, 'utf8'); assert.doesNotMatch(raw, /Hello|translation|prompt|reasoning|credentials/);
  assert.equal(JSON.parse(raw).version, 1);
});

test('strict diagnostics reject extra keys, unsafe numbers, malformed ids and duplicate message records', () => {
  for (const value of [null, [], {}, { clientTotalMs: -1 }, { clientTotalMs: 1.2 }, { clientTotalMs: Infinity }, { clientTotalMs: 86400001 }, { clientTotalMs: 3, clientFirstTextMs: 4 }, { clientTotalMs: 3, modelMs: 2 }, { clientTotalMs: 3, original: 'private' }]) assert.throws(() => validateTimingValues(value, 'client'));
  const record = { sessionId: id(), messageId: id(), host };
  for (const value of [{ version: 2, records: [] }, { version: 1, records: [record, record] }, { version: 1, records: [{ ...record, extra: 1 }] }, { version: 1, records: [{ ...record, messageId: '../path' }] }, { version: 1, records: [{ ...record, host: { ...host, secret: 1 } }] }]) assert.throws(() => validateTimingStore(value));
  assert.deepEqual(validateTimingValues({ clientTotalMs: 0 }, 'client'), { clientTotalMs: 0 });
});

test('corrupt diagnostics never overwritten with empty records; fixing file allows an explicit retry', async t => {
  const path = join(await directory(t), 'timings.json'); await writeFile(path, '{broken');
  const log = createTimingLog(jsonTimingStore(path)), sid = id(), mid = id();
  await assert.rejects(log.forSession(sid)); await assert.rejects(log.host(sid, mid, host));
  assert.equal(await readFile(path, 'utf8'), '{broken');
  await writeFile(path, JSON.stringify(emptyTimings())); await log.host(sid, mid, host);
  assert.equal((await log.forSession(sid)).length, 1);
});

test('failed diagnostic write preserves committed values; duplicate client reports are idempotent and conflicts refused', async () => {
  const backing = memoryTimingStore(); let fail = false, saves = 0;
  const log = createTimingLog({ load: backing.load, save: async value => { saves++; if (fail) throw Error('disk'); await backing.save(value); } });
  const sid = id(), mid = id(); await log.host(sid, mid, host);
  fail = true; await assert.rejects(log.client(sid, mid, client)); assert.equal((await log.forSession(sid))[0].client, undefined);
  fail = false; await log.client(sid, mid, client); const count = saves;
  await log.client(sid, mid, { clientFirstTextMs: 45, clientTotalMs: 120 }); assert.equal(saves, count);
  await assert.rejects(log.client(sid, mid, { clientTotalMs: 121 }));
  await assert.rejects(log.client(id(), mid, client));
  assert.deepEqual((await log.forSession(sid))[0].host, host);
});

test('each message retains host and client timings after three translations, context reset and runtime restart', async t => {
  const path = join(await directory(t), 'sessions.json'); const first = runtime(t, path);
  const session = (await first.rpc('session-create')).session, ids = [];
  for (let n = 0; n < 3; n++) {
    const value = await first.rpc('translate', { sessionId: session.id, text: 'test' + n }); ids.push(value.messageId);
    assert.deepEqual(value.session.messages[n].timing.host, value.timings);
    await first.rpc('message-timing', { sessionId: session.id, messageId: value.messageId, client: { clientTotalMs: 200 + n, clientFirstTextMs: 50 } });
  }
  await first.rpc('session-context-reset', { sessionId: session.id }); await first.instance.dispose();
  const second = runtime(t, path); const loaded = (await second.rpc('session-get', { sessionId: session.id })).session;
  assert.deepEqual(loaded.messages.map(item => item.id), ids);
  assert.deepEqual(loaded.messages.map(item => item.timing.client.clientTotalMs), [200, 201, 202]);
  assert.ok(loaded.messages.every(item => item.timing.host.modelMs === 100));
  const saved = JSON.parse(await readFile(path, 'utf8')); validateSessions(saved);
  assert.equal(saved.version, 2); assert.ok(saved.sessions[0].messages.every(item => !Object.hasOwn(item, 'timing')));
  const diagnostic = validateTimingStore(JSON.parse(await readFile(path + '.timings.json', 'utf8'))); assert.equal(diagnostic.records.length, 3);
  assert.equal(first.calls(), 3); assert.equal(first.sent(), 0); assert.equal(second.calls(), 0);
});

test('legacy history remains unchanged and explicitly lacks per-message timing; reporting cannot fabricate its host data', async t => {
  const path = join(await directory(t), 'sessions.json'); const f = runtime(t, path, { timingStore: { load: async () => emptyTimings(), save: async () => { throw Error('failed diagnostics'); } } });
  const sid = (await f.rpc('session-create')).session.id;
  const value = await f.rpc('translate', { sessionId: sid, text: 'history remains' }); assert.ok(value.timingWarning); assert.ok(value.preview);
  assert.equal(value.session.messages[0].timing, undefined);
  const before = await readFile(path, 'utf8');
  const failed = await f.instance.rpc('message-timing', { sessionId: sid, messageId: value.messageId, client }); assert.equal(failed.ok, false);
  const restarted = runtime(t, path); const loaded = await restarted.rpc('session-get', { sessionId: sid });
  assert.equal(loaded.session.messages[0].timing, undefined); assert.equal(await readFile(path, 'utf8'), before);
  assert.equal(f.calls(), 1); assert.equal(f.sent(), 0);
});

test('corrupt sidecar never hides history or triggers model retry; delete still deletes conversation and exposes cleanup warning', async t => {
  const path = join(await directory(t), 'sessions.json'); await writeFile(path + '.timings.json', 'bad file');
  const f = runtime(t, path), sid = (await f.rpc('session-create')).session.id;
  const value = await f.rpc('translate', { sessionId: sid, text: 'test' }); assert.ok(value.timingWarning); assert.ok(value.session.timingWarning); assert.ok(value.preview);
  const read = await f.rpc('session-get', { sessionId: sid }); assert.equal(read.session.messages.length, 1); assert.ok(read.session.timingWarning);
  assert.equal(await readFile(path + '.timings.json', 'utf8'), 'bad file');
  const deleted = await f.rpc('session-delete', { sessionId: sid, confirmed: true }); assert.ok(deleted.timingWarning);
  assert.equal((await f.rpc('sessions-list')).sessions.length, 0); assert.equal(f.calls(), 1); assert.equal(f.sent(), 0);
});

test('client report only annotates exact existing message, preserves preview/context and cannot alter host timings or call OSC', async t => {
  const path = join(await directory(t), 'sessions.json'), f = runtime(t, path);
  const a = (await f.rpc('session-create')).session.id, b = (await f.rpc('session-create')).session.id;
  const translated = await f.rpc('translate', { sessionId: a, text: 'test' }), mid = translated.messageId;
  const before = await readFile(path, 'utf8');
  for (const request of [{ sessionId: b, messageId: mid, client }, { sessionId: a, messageId: id(), client }, { sessionId: a, messageId: mid, client: { ...client, modelMs: 0 } }, { sessionId: a, messageId: mid, client, host: {} }]) assert.equal((await f.instance.rpc('message-timing', request)).ok, false);
  const report = await f.rpc('message-timing', { sessionId: a, messageId: mid, client }); assert.deepEqual(report.timing.host, translated.timings);
  assert.equal(await readFile(path, 'utf8'), before); assert.equal(f.calls(), 1); assert.equal(f.sent(), 0);
  // Mock-only send verifies that diagnostics neither revoked nor replaced the ticket.
  await f.rpc('send', { sessionId: a, previewId: translated.preview.id }); assert.equal(f.sent(), 1);
  await f.rpc('session-delete', { sessionId: a, confirmed: true });
  assert.equal(JSON.parse(await readFile(path + '.timings.json', 'utf8')).records.length, 0);
  assert.equal((await f.instance.rpc('message-timing', { sessionId: a, messageId: mid, client })).ok, false);
});

test('report vs deletion is serialized without orphan resurrection and new sessions cannot inherit old timings', async t => {
  const path = join(await directory(t), 'sessions.json'), entered = gate(), release = gate(); let hold = false;
  const backing = memoryTimingStore();
  const f = runtime(t, path, { timingStore: { load: backing.load, save: async value => { if (hold) { entered.resolve(); await release.promise; } await backing.save(value); } } });
  t.after(() => release.resolve());
  const sid = (await f.rpc('session-create')).session.id, value = await f.rpc('translate', { sessionId: sid, text: 'test' });
  hold = true;
  const pending = f.rpc('message-timing', { sessionId: sid, messageId: value.messageId, client }); await entered.promise;
  const deletion = f.rpc('session-delete', { sessionId: sid, confirmed: true }); hold = false; release.resolve();
  await pending; await deletion; assert.deepEqual(await backing.load(), emptyTimings());
  const fresh = (await f.rpc('session-create')).session; assert.equal(fresh.messages.length, 0);
});
