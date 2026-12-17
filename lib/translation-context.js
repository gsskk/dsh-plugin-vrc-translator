import { createHash } from 'node:crypto';
import { systemPrompt, historyEntrySize, MAX_CONTEXT_CHARS, CONTEXT_RETAIN_CHARS, MESSAGE_OVERHEAD_CHARS } from './llm-core.js';

export const emptyContext = (start = 0, reason = 'initial') => ({ start, signature: null, reason });
export function contextSignature(settings, route) {
  return createHash('sha256').update(JSON.stringify([
    systemPrompt(settings), route.provider, route.model, route.reasoningEffort ?? null,
  ])).digest('hex');
}
/** Append-only within a segment. Rebase only at configuration boundaries or the budget. */
export function selectContext(session, settings, route, text) {
  const signature = contextSignature(settings, route);
  let context = { ...session.context };
  if (context.signature !== null && context.signature !== signature) context = emptyContext(session.messages.length, 'configuration');
  context.signature = signature;
  const overhead = systemPrompt(settings).length + text.length + MESSAGE_OVERHEAD_CHARS;
  let history = session.messages.slice(context.start);
  if (overhead + history.reduce((sum, entry) => sum + historyEntrySize(entry), 0) > MAX_CONTEXT_CHARS) {
    const retain = Math.min(CONTEXT_RETAIN_CHARS, MAX_CONTEXT_CHARS - overhead);
    let size = 0, start = session.messages.length;
    // Never cross a manual/configuration boundary, and never split a pair.
    while (start > context.start && size + historyEntrySize(session.messages[start - 1]) <= retain) {
      size += historyEntrySize(session.messages[--start]);
    }
    context = { start, signature, reason: 'budget' };
    history = session.messages.slice(start);
  }
  return { context, history: history.map(({ id, original, translation, route: selected }) => ({ id, original, translation, route: { ...selected } })) };
}
