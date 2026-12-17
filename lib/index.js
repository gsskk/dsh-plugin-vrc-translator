import { registerRpc } from './rpc-transport.js';
import { createRuntime } from './host-runtime.js';

export const name = 'dsh-vrc-translator';
export function apply(ctx) {
  // Exact Fetch routes use Connection's existing authenticated /api carrier.
  // Custom rpc.handle channels can fail its provider-side webServer inject guard.
  ctx.inject(['connection', 'webServer', 'llm', 'agentDefaultModel'], scope => {
    const runtime = createRuntime(scope);
    const unregisterRpc = registerRpc(scope, runtime.rpc);
    scope.effect(() => async () => {
      // Stop admission immediately, then drain started durable commits and unregister.
      const disposed = runtime.dispose();
      try { await unregisterRpc(); } finally { await disposed; }
    }, 'vrc independent sessions, RPC and LLM operation cleanup');
  });
}
