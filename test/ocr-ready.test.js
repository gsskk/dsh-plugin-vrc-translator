import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createOcrRuntime } from '../lib/ocr-runtime.js';

function setup(t) {
  let time = 0, helper;
  const service = createOcrRuntime({ now: () => time, timerMs: 3600000,
    configStore: { load: async () => ({ pythonPath: '', runtimeRoot: '', readingLanguage: 'zh-CN', inputGuard: false }), save: async () => {} },
    hooks: { read: async () => ({ messages: [] }) },
    bridgeFactory: () => helper = { closed: false, stops: 0, async open(onEvent) { this.event = onEvent; },
      async request(type, payload) { if (type === 'start') this.runId = payload.runId; return type === 'resume' ? { state: 'starting' } : {}; },
      async stop() { this.closed = true; this.stops++; } },
  });
  t.after(() => service.dispose());
  return { service, setTime(value) { time = value; }, helper: () => helper };
}

test('capture readiness has its own deadline even while the UI renews its lease', async t => {
  const f = setup(t), sessionId = `vrc-${randomUUID()}`;
  const enabled = await f.service.enable(sessionId), owner = { sessionId, leaseId: enabled.leaseId };
  const start = await f.service.rpc('ocr-start', { ...owner, hwnd: 100, pid: 200 });
  assert.equal(start.state, 'starting');
  f.setTime(20000); await f.service.rpc('ocr-state', owner);
  f.setTime(35000); await f.service.tick();
  const result = await f.service.rpc('ocr-state', owner);
  assert.equal(result.state, 'error'); assert.match(result.message, /初始化超过30秒/u);
  assert.equal(f.helper().stops, 1); assert.equal(f.helper().closed, true);
});

test('running with no candidates is not mistaken for failed readiness, and resume honors starting reply', async t => {
  const f = setup(t), sessionId = `vrc-${randomUUID()}`;
  const enabled = await f.service.enable(sessionId), owner = { sessionId, leaseId: enabled.leaseId };
  await f.service.rpc('ocr-start', { ...owner, hwnd: 100, pid: 200 });
  f.setTime(6000);
  f.helper().event({ v: 1, type: 'status', runId: f.helper().runId, state: 'running' });
  f.setTime(25000); await f.service.rpc('ocr-state', owner);
  f.setTime(40000); await f.service.tick();
  const running = await f.service.rpc('ocr-state', owner);
  assert.equal(running.state, 'running'); assert.equal(running.candidates.length, 0); assert.equal(f.helper().stops, 0);
  await f.service.rpc('ocr-pause', { ...owner, paused: true });
  const resumed = await f.service.rpc('ocr-pause', { ...owner, paused: false });
  assert.equal(resumed.state, 'starting');
});
