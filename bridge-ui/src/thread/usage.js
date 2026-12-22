// Provider usage: the rate-limit reading the provider itself reports.

import { node } from '../core/dom.js';
import { clock, isNumber, isObject } from '../core/format.js';

export function activityValue(value, limit) {
  const raw = typeof value === 'string' ? value : '';
  return raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, limit);
}

/* `attempt.providerUsage` (and an event's own copy) is `{status, limitType,
   usedPercent, resetsAt, usageMode}`. Only an explicit credits mode earns the
   Credits badge; an unknown mode is named as unknown rather than implying the
   turn is free or included. Every value is bounded and rendered as text. */
export function providerUsageOf(source) {
  if (!isObject(source) || !isObject(source.providerUsage)) return null;
  const raw = source.providerUsage;
  let mode = activityValue(raw.usageMode, 24).toLowerCase();
  if (mode !== 'credits' && mode !== 'included' && mode !== 'unknown') mode = 'unknown';
  const status = activityValue(raw.status, 24).toLowerCase();
  const limitType = activityValue(raw.limitType, 32);
  const usedPercent = isNumber(raw.usedPercent) && raw.usedPercent >= 0 && raw.usedPercent <= 100 ? raw.usedPercent : null;
  const resetsAt = isNumber(raw.resetsAt) && raw.resetsAt > 0 ? raw.resetsAt : null;
  if (!status && !limitType && usedPercent === null && resetsAt === null && mode === 'unknown') return null;
  return { mode: mode, status: status, limitType: limitType, usedPercent: usedPercent, resetsAt: resetsAt };
}

function usageLabel(usage) {
  if (usage.mode === 'credits') return 'Credits';
  if (usage.mode === 'included') return 'Included';
  return 'Usage unknown';
}

function usageEvidence(usage) {
  const parts = ['mode ' + usage.mode];
  if (usage.status) parts.push('status ' + usage.status);
  if (usage.limitType) parts.push('limit ' + usage.limitType);
  if (usage.usedPercent !== null) parts.push(usage.usedPercent + '% used');
  if (usage.resetsAt !== null) parts.push('resets ' + clock(usage.resetsAt));
  return 'Provider usage · ' + parts.join(' · ');
}

export function usageBadge(usage) {
  if (!usage) return null;
  const badge = node('span', 'wf-usage wf-usage-' + usage.mode, usageLabel(usage));
  badge.setAttribute('title', usageEvidence(usage));
  badge.setAttribute('aria-label', usageEvidence(usage));
  return badge;
}

/* The newest attempt that reported its own usage, for the turn-level badge. */
export function lastProviderUsage(steps) {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const usage = providerUsageOf(steps[index]);
    if (usage) return usage;
  }
  return null;
}
