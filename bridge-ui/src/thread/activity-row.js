// One activity row.

import { modelShortLabel } from '../core/config.js';
import { node } from '../core/dom.js';
import { clock, isNumber, text } from '../core/format.js';
import { renderRich } from '../markdown/blocks.js';
import { openSession } from '../session/load.js';
import { liveRowLabel, liveStatusWord } from './live-events.js';
import { usageBadge } from './usage.js';

export function activityRowNode(row) {
  const item = node('div', 'wf-step');
  const head = node('div', 'wf-msg-head');
  head.appendChild(node('span', null, [liveRowLabel(row), liveStatusWord(row),
    row.model, row.toolId ? 'id ' + row.toolId : '',
    isNumber(row.at) ? clock(row.at) : '',
    isNumber(row.durationMs) ? (row.durationMs / 1000).toFixed(1) + 's' : ''].filter(Boolean).join(' · ')));
  const badge = usageBadge(row.providerUsage);
  if (badge) head.appendChild(badge);
  const child = childSessionChip(row);
  if (child) head.appendChild(child);
  item.appendChild(head);
  /* The bounded summary and detail are grounded provider content: the summary
     is plain text and the detail runs through the same safe Markdown
     formatter as a message body. Neither can become markup. */
  if (row.summary) item.appendChild(node('p', 'wf-live-summary', row.summary));
  if (row.detail) { const body = node('div', 'wf-live-detail-body'); renderRich(body, row.detail); item.appendChild(body); }
  if (row.parentId) item.appendChild(node('p', 'wf-live-parent', 'Reported by ' + row.parentId));
  return item;
}

/* The compact child label: the provider that actually ran, or the child's own
   reported model, never the parent turn. Clicking opens the child through the
   same openSession() machinery the rest of the console uses; no URL is built
   and no unknown value is ever offered. */
const CHILD_PROVIDER_LABELS = { deepseek: 'Flash', agy: 'AGY', dsh: 'DSH' };

export function childSessionChip(row) {
  if (!row.childSessionId) return null;
  const label = CHILD_PROVIDER_LABELS[row.childProvider] || modelShortLabel('', row.model) || 'Child';
  const chip = node('button', 'wf-live-child', label);
  chip.type = 'button';
  const title = 'Open child session ' + row.childSessionId + (row.model ? ' · ' + text(row.model) : '');
  chip.setAttribute('title', title);
  chip.setAttribute('aria-label', title);
  chip.onclick = function () { openSession(row.childSessionId); };
  return chip;
}
