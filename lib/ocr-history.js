import { PluginError } from './host-core.js';
import { validateRoute, MAX_TEXT_LENGTH, MAX_TRANSLATION_LENGTH } from './llm-core.js';

const id = value => typeof value === 'string' && /^vrc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value);
const text = (value, maximum, empty = false) => typeof value === 'string' && value.length <= maximum && (empty || !!value.trim())
  && value.isWellFormed() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(value);
const requireValue = condition => { if (!condition) throw new Error('Invalid OCR history'); };
function keys(value, expected) { requireValue(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key))); }
function timestamp(value) { requireValue(typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value); }
function routeValue(value) {
  requireValue(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => ['provider', 'model', 'reasoningEffort'].includes(key)));
  return validateRoute(value);
}
export const emptyOcrHistory = () => ({ received: [], submissions: [] });

/** Optional v3 extension. No OCR fields are added to a v2 session until admission/send. */
export function validateOcrHistory(value) {
  keys(value, ['received', 'submissions']);
  requireValue(Array.isArray(value.received) && Array.isArray(value.submissions));
  const ids = new Set(), candidates = new Set();
  const received = value.received.map(entry => {
    keys(entry, ['id', 'candidateKey', 'original', 'translation', 'route', 'createdAt', 'action', 'status', 'error']);
    requireValue(id(entry.id) && !ids.has(entry.id)); ids.add(entry.id);
    requireValue(text(entry.candidateKey, 256) && !candidates.has(entry.candidateKey)); candidates.add(entry.candidateKey);
    requireValue(text(entry.original, MAX_TEXT_LENGTH)); timestamp(entry.createdAt);
    requireValue(['context', 'translate'].includes(entry.action) && ['pending', 'complete', 'failed'].includes(entry.status));
    requireValue(text(entry.error, 1000, true));
    requireValue(entry.translation === null || text(entry.translation, MAX_TRANSLATION_LENGTH));
    const route = entry.route === null ? null : routeValue(entry.route);
    if (entry.action === 'context') requireValue(entry.status === 'complete' && entry.translation === null && route === null);
    if (entry.action === 'translate') requireValue(route !== null && (entry.status !== 'complete' || entry.translation !== null));
    return { ...entry, route };
  });
  const submissions = value.submissions.map(entry => {
    keys(entry, ['id', 'messageId', 'original', 'translation', 'message', 'route', 'createdAt', 'status']);
    requireValue(id(entry.id) && !ids.has(entry.id)); ids.add(entry.id);
    requireValue(id(entry.messageId) && text(entry.original, MAX_TEXT_LENGTH) && text(entry.translation, MAX_TRANSLATION_LENGTH) && text(entry.message, 144));
    requireValue(['attempting', 'submitted', 'failed-or-unknown'].includes(entry.status)); timestamp(entry.createdAt);
    return { ...entry, route: routeValue(entry.route) };
  });
  return { received, submissions };
}

export function attachOcrHistory(data, session) {
  if (!session.ocr) { data.version = 3; session.ocr = emptyOcrHistory(); }
  return session.ocr;
}

export function cancelled(signal) {
  if (signal?.aborted) throw new PluginError('cancelled', 'OCR 操作已取消；不会自动重新调用模型。');
}
