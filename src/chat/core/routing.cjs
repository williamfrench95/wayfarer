'use strict';

// Leading routing commands ("spawn Opus ...") and which provider owns a model.

const { CATALOG, CLAUDE } = require('../cockpit-models.cjs');

// The single model list. GET /sessions publishes it as `capabilities.models` so the console never
// keeps a second copy; the Codex slugs are the ones the bridge proxies and the desktop catalog
// (catalog/codex-models.json) offers.
const PRIMARY_PROVIDERS = ['codex', 'claude'];

/** The primary provider that owns a selected model, or null when no primary offers it. */
const primaryForModel = model => PRIMARY_PROVIDERS.find(provider => CATALOG[provider].models.includes(model)) || null;

// Only an explicit leading command routes an auto turn; arbitrary prose never does.
const ROUTING = [
  [/^spawn\s+astra\b/i, 'codex', 'gpt-6-astra', 'spawn Astra'],
  [/^run\s+in\s+sol\b/i, 'codex', 'gpt-5.6-sol', 'run in Sol'],
  [/^spawn\s+opus\b/i, 'claude', CLAUDE.opus, 'spawn Opus'],
  [/^delegate\s+to\s+fable\b/i, 'claude', CLAUDE.fable, 'delegate to Fable'],
  [/^delegate\s+to\s+agy\b/i, 'agy', null, 'delegate to AGY'],
  [/^ask\s+flash\b/i, 'deepseek', 'deepseek-flash', 'ask Flash'],
  [/^get\s+luna\s+review\b/i, 'codex', 'gpt-5.6-luna', 'get Luna review'],
];

const routeCommand = text => {
  const head = String(text || '').replace(/^[\s>*#-]+/, '');
  for (const [pattern, provider, model, reason] of ROUTING) if (pattern.test(head)) return { provider, model, reason };
  return null;
};

// The explicit review triggers run a read-only audit role: the material already in the
// conversation is the only evidence, and one turn may not look anything else up.
const REVIEW_ROLES = new Set(['spawn Opus', 'run in Sol', 'get Luna review']);

module.exports = { primaryForModel, routeCommand, REVIEW_ROLES };
