// Page configuration from the served document: endpoints, token, providers and models.

import { MEMORY_META, MEMORY_ROOT } from './constants.js';
import { text } from './format.js';

export const PROVIDERS = [
  { id: 'auto', label: 'Automatic', note: '' },
  { id: 'codex', label: 'Codex', note: 'plan and review' },
  { id: 'claude', label: 'Claude', note: 'plan and review' },
  { id: 'deepseek', label: 'DeepSeek', note: 'bounded worker' },
  { id: 'agy', label: 'AGY · Antigravity', note: 'public research only' },
  { id: 'dsh', label: 'DSH', note: 'implements in the worktree' }
];

/* The backend's CATALOG (cockpit-chat.cjs) is the only model list; GET /sessions publishes it as
   capabilities.models and adoptModels() replaces this seed. The seed only covers a backend that
   predates that field. */
export const MODELS = {
  codex: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6-luna'],
  claude: ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5'],
  deepseek: ['deepseek-flash', 'deepseek-v4-pro'],
  agy: ['gemini-4-neon-medium', 'gemini-4-carbon-medium', 'gemini-helium-medium', 'gemini-4-hydrogen-medium'],
  dsh: []
};

export function adoptModels(published) {
  if (!published || typeof published !== 'object') return;
  for (const provider in published) {
    if (Object.prototype.hasOwnProperty.call(published, provider) && Array.isArray(published[provider])) {
      MODELS[provider] = published[provider].filter(function (name) { return typeof name === 'string' && name; });
    }
  }
}

export function meta(name) {
  const node = document.querySelector('meta[name="' + name + '"]');
  return node ? String(node.getAttribute('content') || '').trim() : '';
}

/* The templated meta values are document content: a placeholder or anything
   that is not an absolute path is refused, so a broken document can never turn
   the dashboard token into an API base. */
export function cleanPath(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw || raw.charAt(0) !== '/' || raw.indexOf('__') >= 0) return '';
  return raw.replace(/\/+$/, '');
}

export function cleanToken(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text || text.indexOf('__') === 0 || text.indexOf('__NONCE__') >= 0) return '';
  if (text.length < 16) return '';
  return text;
}

export const config = (function () {
  const injected = window.__WAYFARER__ && typeof window.__WAYFARER__ === 'object' ? window.__WAYFARER__ : {};
  let token = '';
  try { token = cleanToken(meta('dashboard-token')); } catch (error) { token = ''; }
  if (!token) token = cleanToken(meta('csrf-token'));
  if (!token) token = cleanToken(injected.token);
  const base = cleanPath(injected.base) || cleanPath(meta('wayfarer-base')) || '/dashboard/api/chat';
  const ops = cleanPath(injected.operations) || cleanPath(meta('wayfarer-operations')) || '/dashboard?view=operations';
  /* The memory ledger is a sibling cockpit surface, so its root is resolved
     the same way as the two above and the default keeps the panel usable
     when the document carries no meta for it. */
  const memory = cleanPath(injected.memory) || cleanPath(meta(MEMORY_META)) || MEMORY_ROOT;
  /* The message-submission segment. POST {base}/sessions/:id/messages is the
     contract; a bridge that advertises it with this meta (or the injected
     value) is followed exactly, while the default stays on the segment the
     shipped bridge actually mounts today so no send is lost in the
     meantime. Anything that is not one of the two known segments is refused
     and the default is used. */
  let route = String(injected.messageRoute || meta('wayfarer-message-route') || '').trim().toLowerCase();
  if (route !== 'messages' && route !== 'turns') route = 'turns';
  return { token: token, base: base, operations: ops, memory: memory, messageRoute: route };
})();

/* The stored model is the worker's real identity: a known family reads as its
   short name and anything else stays the actual id the bridge reported. The
   full provider, model and time stay on the head's title and accessible name,
   so the short label never hides what was really recorded. */
const MODEL_SHORT_LABELS = [
  { match: /astra/i, label: 'Astra' },
  { match: /sol/i, label: 'Sol' },
  { match: /fable/i, label: 'Fable' },
  { match: /opus/i, label: 'Opus' },
  { match: /sonnet/i, label: 'Sonnet' },
  { match: /deepseek-v4-pro/i, label: 'V4 Pro' },
  { match: /entrim\//i, label: 'Entrim' },
  { match: /flash/i, label: 'Flash' }
];

export function modelShortLabel(provider, model) {
  const name = text(model).trim();
  if (!name) return text(provider).trim();
  for (const rule of MODEL_SHORT_LABELS) if (rule.match.test(name)) return rule.label;
  return name;
}
