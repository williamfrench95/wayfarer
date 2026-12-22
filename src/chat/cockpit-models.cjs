'use strict';

// Provider IDs are exact. AGY's effort suffix is part of its CLI model ID.
const levels = ['low', 'medium', 'high'];
const variants = (base, xhigh = false) =>
  (xhigh ? [...levels, 'xhigh'] : levels).map(level => base + '-' + level);
const AGY_MODEL = 'gemini-4-neon-medium';
const AGY_MODELS = Object.freeze([
  ...variants('gemini-4-neon', true), ...variants('gemini-4-carbon'),
  ...variants('gemini-helium', true), ...variants('gemini-4-hydrogen', true),
  'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator',
  ...variants('claude-opus-5-5'), ...variants('claude-sonnet-5-5'),
]);
const CLAUDE = Object.freeze({ fable: 'claude-fable-5-2', opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5' });
const CLAUDE_PINS = Object.freeze(['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', ...Object.values(CLAUDE)]);
const DEEPSEEK = Object.freeze(['deepseek-flash', 'deepseek-v4-pro']);
const ENTRIM = 'entrim/deepseek-ai/DeepSeek-V4.1-Flash-1214-Uncensored';
const CATALOG = Object.freeze({
  codex: { fallback: 'gpt-6-astra', models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra',
    'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-luna'] },
  claude: { fallback: CLAUDE.fable, models: [...CLAUDE_PINS, 'claude-fable-5-1', 'claude-opus-5'] },
  deepseek: { fallback: DEEPSEEK[0], models: DEEPSEEK },
  dsh: { fallback: DEEPSEEK[0], models: [...DEEPSEEK, ENTRIM] },
  agy: { fallback: AGY_MODEL, models: AGY_MODELS },
});
module.exports = { AGY_MODEL, AGY_MODELS, CLAUDE, CLAUDE_PINS, DEEPSEEK, ENTRIM, CATALOG };
