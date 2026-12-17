/**
 * Exact Fetch routes under Connection's shared /api carrier, not raw HTTP routes.
 * Connection owns the Host/Origin fence, browser/API authentication and the
 * owner-principal gate before invoking these handlers. This module only checks
 * the RPC wire envelope; it must never be mounted directly on webServer or root.
 */
export const RPC_ENDPOINTS = Object.freeze([
  'settings-get', 'settings-save', 'sessions-list',
  'session-create', 'session-get', 'session-select', 'session-delete',
  'session-model', 'session-context-reset', 'preview-clear', 'translate', 'send', 'message-timing',
  'ocr-enable', 'ocr-state', 'ocr-config-save', 'ocr-windows', 'ocr-start',
  'ocr-stop', 'ocr-pause', 'ocr-disable', 'ocr-receive', 'ocr-candidate-ignore',
  'ocr-initialize', 'ocr-cancel-initialize',
]);
const PREFIX = 'dsh-vrc-translate/';
const envelopeKeys = new Set(['type', 'rpcId', 'method', 'payload']);
const json = (value, status = 200, headers = {}) => Response.json(value, {
  status, headers: { 'cache-control': 'no-store', ...headers },
});
const invalid = message => json({ error: message }, 400);

// The existing authenticated endpoint negotiates streaming; older clients still
// receive one JSON envelope. Only provisional text crosses the progress channel.
function translationStream(rpc, body, requestSignal) {
  const abort = new AbortController();
  const signal = AbortSignal.any([requestSignal, abort.signal]);
  const encoder = new TextEncoder();
  let target, pendingText, terminal, closed = false;
  function pump() {
    if (closed || !target || target.desiredSize <= 0) return;
    if (pendingText !== undefined) {
      const text = pendingText; pendingText = undefined;
      target.enqueue(encoder.encode(JSON.stringify({ type: 'translation-text', rpcId: body.rpcId, text }) + '\n'));
    }
    if (terminal && target.desiredSize > 0) {
      const frame = terminal; terminal = undefined; closed = true;
      target.enqueue(frame); target.close();
    }
  }
  const stream = new ReadableStream({
    start(controller) {
      target = controller;
      void (async () => {
        let result;
        try {
          result = await rpc('translate', body.payload, signal, { onProgress(event) {
            if (closed || signal.aborted || event?.type !== 'text' || typeof event.text !== 'string' || event.text.length > 16000) return;
            // At most one queued frame + one latest snapshot: slow readers never
            // accumulate a token-by-token, quadratic transcript in memory.
            pendingText = event.text; pump();
          } });
          terminal = encoder.encode(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result }) + '\n');
        } catch {
          terminal = encoder.encode(JSON.stringify({ type: 'server-response', rpcId: body.rpcId,
            result: { ok: false, error: { code: 'vrc-translate/stream-failed', message: '翻译响应中断，请检查历史后手动重试。' } } }) + '\n');
        }
        if (!closed) pump();
      })();
    },
    pull() { pump(); },
    cancel() { closed = true; pendingText = undefined; terminal = undefined; abort.abort(); },
  });
  return new Response(stream, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no' } });
}

function handlerFor(endpoint, rpc) {
  const method = PREFIX + endpoint;
  return async request => {
    if (request.method !== 'POST') return json({ error: 'method must be POST' }, 405, { allow: 'POST' });
    if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
      return json({ error: 'content type must be application/json' }, 415);
    }
    let body;
    try { body = await request.json(); }
    catch { return invalid('body is not JSON'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some(key => !envelopeKeys.has(key))
        || body.type !== 'client-request'
        || typeof body.rpcId !== 'string' || !body.rpcId.trim()
        || body.method !== method || !Object.hasOwn(body, 'payload')) {
      return invalid('invalid client-request envelope');
    }
    if (endpoint === 'translate' && request.headers.get('accept')?.split(',').some(type => type.trim().toLowerCase() === 'application/x-ndjson')) {
      return translationStream(rpc, body, request.signal);
    }
    try {
      return json({ type: 'server-response', rpcId: body.rpcId, result: await rpc(endpoint, body.payload, request.signal) });
    } catch {
      // Runtime normally returns its own safe failure result. An unexpected
      // exception or serialization failure must not expose provider/file data.
      return json({ error: 'RPC handler failed' }, 500);
    }
  };
}

/**
 * Register only the fixed plugin endpoints on an injected plugin Context.
 * Exact registration and its rollback are synchronous in Connection. Disposing
 * removes all routes in reverse acquisition order, even if one remover fails.
 */
export function registerRpc(scope, rpc) {
  const unregister = [];
  const dispose = () => {
    const failures = [];
    for (const remove of unregister.splice(0).reverse()) {
      try { remove(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Unable to unregister all VRChat RPC routes');
  };
  try {
    for (const endpoint of RPC_ENDPOINTS) {
      unregister.push(scope.connection.fetch.register({
        path: '/api/' + PREFIX + endpoint,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: handlerFor(endpoint, rpc),
      }));
    }
  } catch (error) {
    try { dispose(); }
    catch (rollbackError) { throw new AggregateError([error, rollbackError], 'VRChat RPC registration failed and rollback reported errors', { cause: error }); }
    throw error;
  }
  return dispose;
}
