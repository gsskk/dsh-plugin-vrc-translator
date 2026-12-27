import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { apply } from '../lib/index.js';
import { RPC_ENDPOINTS } from '../lib/rpc-transport.js';

// Optional contract suite: use the actual installed DSH modules, not a second
// Cordis implementation or a production dependency. A no-env run explicitly
// skips these tests. All services MUST be sibling plugin provisions: providing
// Connection or webServer directly on root masks Cordis's def-site inject guard.
const moduleRoot = process.env.DSH_CONTRACT_MODULE_ROOT;
const contract = { skip: !moduleRoot && 'Set DSH_CONTRACT_MODULE_ROOT to an installed/extracted DSH node_modules directory' };
let modules;
async function installedModules() {
  modules ??= Promise.all([
    import(pathToFileURL(resolve(moduleRoot, '@deepseek-ai/cordis/lib/index.js')).href),
    import(pathToFileURL(resolve(moduleRoot, '@deepseek-ai/dsh-client-connection/lib/index.js')).href),
  ]).then(([cordis, connection]) => ({ ...cordis, ...connection }));
  return modules;
}

test('client resolves the installed Cordis remote namespaces and prefers the models catalog', contract, async t => {
  const { Context, Service, normalizeServiceName } = await installedModules();
  const root = new Context();
  t.after(() => root.fiber.dispose());
  let client, panel;
  const document = { createElement: () => ({ dataset: {}, remove() {} }), head: { appendChild() {} } };
  runInNewContext(await readFile(new URL('../lib/client.js', import.meta.url), 'utf8'), {
    document, window: { __ModuleLoader__: { load(def) { client = def.factory(() => ({})); } } },
  });
  const separator = normalizeServiceName ? ':' : '.';
  await root.plugin({ name: 'contract-client-services', inject: [], apply(ctx) {
    new Service(ctx, 'remote');
    ctx.provide(`remote${separator}session`, { modelCatalog: () => assert.fail('unexpected legacy fallback') });
    ctx.provide(`remote${separator}models`, { catalog: () => 'models catalog' });
    ctx.provide('connection', {});
    ctx.provide('layout', {});
    ctx.provide('slots', {
      inject: (_, register) => register(),
      register(options) { if (options.name === 'main') panel = options; },
    });
  } });
  await root.plugin({ name: 'contract-client', ...client });
  assert.ok(panel, 'remote session dependency must allow the panel to mount');
  assert.equal(await panel.inject().getCatalog(), 'models catalog');
});

async function fixture(t, { llm = {}, defaultModel = {} } = {}) {
  const { Context, Service, HostConnectionService, ConnectionAuthentication, normalizeServiceName } = await installedModules();
  const root = new Context();
  const home = await mkdtemp(join(tmpdir(), 'vrc-cordis-contract-'));
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(async () => {
    try { await root.fiber.dispose(); }
    finally {
      if (oldHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = oldHome;
      await rm(home, { recursive: true, force: true });
    }
  });
  let authenticated = true, web, connection, shared;
  const authKey = normalizeServiceName ? 'connection:authentication' : 'connection.authentication';
  const authDeps = ConnectionAuthentication ? [authKey] : [];
  class WebServer extends Service {
    routes = new Map();
    constructor(ctx) { super(ctx, 'webServer'); this.protocol = 'http:'; this.host = '127.0.0.1'; }
    register(route) {
      assert.ok(!this.routes.has(route.path), 'No duplicate web route');
      this.routes.set(route.path, route);
      return () => this.routes.delete(route.path);
    }
  }
  async function provideConnection() {
    if (ConnectionAuthentication) {
      await root.plugin({ name: 'contract-auth-registry', inject: [], apply(ctx) { new ConnectionAuthentication(ctx); } });
    }
    const provider = root.plugin({ name: 'contract-connection-provider', inject: authDeps, apply(ctx) {
      if (ConnectionAuthentication) {
        const host = new HostConnectionService(ctx, []);
        const peer = host.createPeer({ principal: { kind: 'owner' } });
        ctx[authKey].register({ authenticate: () => authenticated ? peer : undefined });
      } else {
        new HostConnectionService(ctx, [], { isAuthenticated: () => authenticated, authenticateApi: () => undefined });
      }
    } });
    await provider;
    return provider;
  }
  async function provideWeb() {
    const provider = root.plugin({ name: 'contract-web-provider', inject: [], apply(ctx) { web = new WebServer(ctx); } });
    await provider;
    return provider;
  }
  async function provideRuntimeServices() {
    const provider = root.plugin({ name: 'contract-llm-default-model-provider', inject: [], apply(ctx) {
      ctx.provide('llm', llm);
      ctx.provide('agentDefaultModel', defaultModel);
    } });
    await provider;
  }
  async function apiCarrier() {
    const carrier = root.plugin({ name: 'contract-api-carrier', inject: ['connection', 'webServer', ...authDeps], apply(ctx) {
      connection = ctx.connection;
      shared = ctx.connection.createSharedFetchHandler('/api');
    } });
    await carrier;
    assert.equal(carrier.state, 2);
  }
  async function startEntry() {
    const plugin = root.plugin({ name: 'contract-vrc-entry', inject: [], apply });
    await plugin;
    const children = [...root.registry.values()].flatMap(runtime => [...runtime.fibers])
      .filter(fiber => fiber.parent.fiber === plugin.ctx.fiber);
    assert.equal(children.length, 1, 'Actual entry has one injected lifetime');
    return { plugin, inner: children[0] };
  }
  const request = ({ endpoint = 'settings-get', signal, method = 'POST', payload = {}, accept } = {}) => new Request('http://dsh.internal/api/dsh-vrc-translate/' + endpoint, {
    method, signal,
    headers: { 'content-type': 'application/json', ...(accept ? { accept } : {}) },
    ...(method === 'GET' || method === 'HEAD' ? {} : { body: JSON.stringify({ type: 'client-request', rpcId: 'contract-request', method: 'dsh-vrc-translate/' + endpoint, payload }) }),
  });
  const admit = headers => connection.admit({ headers: { host: '127.0.0.1', ...headers } });
  return {
    root, provideConnection, provideWeb, provideRuntimeServices, apiCarrier, startEntry, request, admit,
    get web() { return web; }, get shared() { return shared; },
    setAuthenticated(value) { authenticated = value; },
    async call(options = {}, peer) {
      const admitted = admit(); assert.ok(!('rejection' in admitted));
      return shared.fetch(request(options), peer ?? admitted.peer);
    },
  };
}

test('installed Connection denies unauthenticated access before exposing an owner peer', contract, async t => {
  const f = await fixture(t);
  f.setAuthenticated(false);
  await f.provideWeb(); await f.provideConnection(); await f.apiCarrier();
  assert.deepEqual(f.admit(), { rejection: 401 });
  assert.equal(f.admit({ origin: 'https://untrusted.invalid' }).rejection, 403);
  f.setAuthenticated(true);
  assert.equal(f.admit().peer.principal.kind, 'owner');
  assert.equal(f.web.routes.size, 0);
});

for (const order of ['services-first', 'connection-first', 'web-first']) {
  test(`actual entry works with installed Connection exact Fetch routes (${order})`, contract, async t => {
    const f = await fixture(t);
    await f.provideRuntimeServices();
    let running;
    if (order === 'services-first') {
      await f.provideConnection(); await f.provideWeb(); running = await f.startEntry();
    } else {
      running = await f.startEntry();
      assert.equal(running.inner.state, 0, 'Entry must wait for missing carrier/services');
      if (order === 'connection-first') await f.provideConnection(); else await f.provideWeb();
      assert.equal(running.inner.state, 0, 'One service alone must not activate entry');
      if (order === 'connection-first') await f.provideWeb(); else await f.provideConnection();
    }
    await running.inner.await(); assert.equal(running.inner.state, 2);
    await f.apiCarrier();
    // The plugin registers no unguarded node:http route. Only Connection's shared
    // exact Fetch table owns these endpoints, with the built-in owner gate.
    assert.equal(f.web.routes.size, 0);
    assert.equal(new Set(RPC_ENDPOINTS).size, RPC_ENDPOINTS.length);
    const response = await f.call(); assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.type, 'server-response'); assert.equal(body.rpcId, 'contract-request');
    assert.equal(body.result.ok, true); assert.equal(typeof body.result.value.version, 'string');
    assert.equal(body.result.value.settings.previewBeforeSend, true);
    const cancelled = new AbortController(); cancelled.abort();
    const aborted = await f.call({ signal: cancelled.signal });
    const abortedBody = await aborted.json();
    assert.equal(abortedBody.result.ok, false);
    assert.equal(abortedBody.result.error.code, 'vrc-translate/cancelled', 'Request.signal reaches actual runtime');
    assert.equal((await f.call({}, { principal: { kind: 'viewer' } })).status, 403);
    assert.ok(body.result.value.capabilities.includes('message-timings-v1'));
    assert.equal((await f.call({ endpoint: 'message-timing', payload: {} }, { principal: { kind: 'viewer' } })).status, 403);
    assert.equal((await (await f.call({ endpoint: 'message-timing', payload: {} })).json()).result.ok, false, 'owner request still requires valid message binding');
    assert.equal(f.admit({ origin: 'https://untrusted.invalid' }).rejection, 403);
    f.setAuthenticated(false); assert.equal(f.admit().rejection, 401); f.setAuthenticated(true);
    assert.equal((await f.call({ method: 'GET' })).status, 404);
    assert.equal((await f.call({ endpoint: 'not-registered' })).status, 404);
    await running.plugin.dispose();
    assert.equal((await f.call()).status, 404, 'Plugin disposal removes exact routes');
  });
}

test('installed shared Connection streams text before model completion and preserves owner gate and cancellation', contract, async t => {
  let complete, modelSignal, calls = 0;
  const gate = new Promise(resolve => { complete = resolve; });
  t.after(() => complete());
  const f = await fixture(t, {
    defaultModel: { currentSelection: () => ({ provider: 'test', model: 'mock' }) },
    llm: { prepareCall: async (_route, signal) => {
      calls++; modelSignal = signal;
      return { config: {}, stream: async function* () {
        yield { type: 'text-delta', index: 0, text: 'Hello' }; await gate;
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Hello!' } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      } };
    } },
  });
  await f.provideRuntimeServices(); await f.provideConnection(); await f.provideWeb();
  const running = await f.startEntry(); await running.inner.await(); await f.apiCarrier();
  const settings = await (await f.call()).json(); assert.ok(settings.result.value.capabilities.includes('translation-stream-v1'));
  const created = await (await f.call({ endpoint: 'session-create' })).json(); const sessionId = created.result.value.session.id;
  const options = { endpoint: 'translate', accept: 'application/x-ndjson', payload: { sessionId, text: '你好' } };
  assert.equal((await f.call(options, { principal: { kind: 'viewer' } })).status, 403); assert.equal(calls, 0);
  const response = await f.call(options); assert.match(response.headers.get('content-type'), /application\/x-ndjson/);
  const reader = response.body.getReader();
  const first = JSON.parse(new TextDecoder().decode((await reader.read()).value));
  assert.equal(first.type, 'translation-text'); assert.equal(first.text, 'Hello');
  assert.equal(first.preview, undefined);
  await reader.cancel(); assert.equal(modelSignal.aborted, true); complete();
  await running.plugin.dispose(); assert.equal(calls, 1);
  assert.equal((await f.call()).status, 404);
});
