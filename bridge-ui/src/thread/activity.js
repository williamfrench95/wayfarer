// Normalizes the activity a provider reports for a turn.

import { isNumber, isObject, text } from '../core/format.js';
import { activityValue, providerUsageOf } from './usage.js';

/* Live, content-free lifecycle telemetry: an interactive adapter may attach an `activity`
   array to a step (`phase`, `status`, `tool`, `at`, `durationMs`, `model`). Only these
   allowlisted fields are read, every value is bounded and stripped of control characters,
   each row is rendered as text (never as markup), and the row count is capped again here so
   a hand-written payload can neither inject anything nor bloat the document. */
export const STEP_ACTIVITY_LIMIT = 60;
const ACTIVITY_PHASES = ['starting', 'thinking', 'tool', 'running', 'waiting', 'completed'];

/* Grounded provider content (a bounded summary or detail the backend attaches
   to an event) keeps its line breaks but still loses every other control
   character, so it can only ever reach the DOM as text or through renderRich. */
function activityText(value, limit) {
  const raw = typeof value === 'string' ? value : '';
  return raw.replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim().slice(0, limit);
}

export function activityPhase(value) {
  const phase = activityValue(value, 24).toLowerCase();
  return ACTIVITY_PHASES.indexOf(phase) >= 0 ? phase : '';
}

/* A delegated child session id is trusted only when it is a canonical UUID,
   so a malformed or hostile value can never become a link target. */
const CHILD_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function activityChildSessionId(value) {
  const raw = activityValue(value, 64);
  return CHILD_SESSION_ID.test(raw) ? raw.toLowerCase() : '';
}

/* The child provider is read only from its own trusted field. An unknown or
   missing provider stays empty and is never guessed from the parent turn. */
function activityChildProvider(value) {
  const raw = activityValue(value, 16).toLowerCase();
  return raw === 'deepseek' || raw === 'agy' || raw === 'dsh' ? raw : '';
}

export function activityRow(entry) {
  if (!isObject(entry)) return null;
  const phase = activityPhase(entry.phase);
  const tool = activityValue(isObject(entry.tool) ? entry.tool.name : entry.tool, 64);
  if (!phase && !tool) return null;
  return {
    phase: phase || 'tool',
    status: activityValue(entry.status, 24),
    tool: tool,
    toolId: activityValue(isObject(entry.tool) ? entry.tool.id : '', 128),
    at: isNumber(entry.at) ? entry.at : null,
    durationMs: isNumber(entry.durationMs) && entry.durationMs >= 0 ? entry.durationMs : null,
    model: activityValue(entry.model, 64),
    seq: isNumber(entry.seq) && entry.seq >= 0 ? entry.seq : null,
    outcome: activityValue(entry.outcome, 24),
    heartbeat: entry.heartbeat === true,
    /* Optional, grounded fields the backend may attach: a bounded summary, a
       bounded detail rendered through the safe Markdown formatter, and the
       id of the parent event when this one was reported by a child/subagent. */
    summary: activityText(entry.summary, 300),
    detail: activityText(entry.detail, 2000),
    parentId: activityValue(entry.parentId || entry.parent_id, 128),
    /* Trusted planning-delegation metadata. The backend reports the child
       session id and the provider that actually ran; both are validated here
       before the row can offer any link. */
    childSessionId: activityChildSessionId(entry.childSessionId || entry.child_session_id),
    childProvider: activityChildProvider(entry.provider),
    /* The provider's own rate-limit reading, when this event reported one. */
    providerUsage: providerUsageOf(entry)
  };
}

export function activityRows(step) {
  const raw = Array.isArray(step.activity) ? step.activity : [];
  const rows = [];
  for (const entry of raw) {
    const row = activityRow(entry);
    if (row) rows.push(row);
  }
  return rows;
}

/* The human-readable form of a reported tool token. A known tool gets a
   stable word for the same operation; an unknown one keeps every character
   the provider reported, only re-spaced and capitalised. Nothing is added. */
const TOOL_LABELS = {
  bash: 'Bash', shell: 'Shell', sh: 'Shell', terminal: 'Terminal',
  read: 'Read', read_file: 'Read file', view: 'Read file', view_file: 'Read file', cat: 'Read file',
  write: 'Write file', write_file: 'Write file', create_file: 'Write file', notebookedit: 'Edit notebook',
  edit: 'Edit file', edit_file: 'Edit file', multiedit: 'Edit file', str_replace: 'Edit file',
  apply_patch: 'Edit files', patch: 'Edit files',
  glob: 'Find files', list: 'List files', ls: 'List files',
  grep: 'Search text', rg: 'Search text', ripgrep: 'Search text', search: 'Search',
  webfetch: 'Fetch URL', fetch: 'Fetch URL', web_search: 'Web search', websearch: 'Web search',
  task: 'Subagent', agent: 'Subagent', subagent: 'Subagent', dispatch_agent: 'Subagent',
  todowrite: 'Plan update', todo: 'Plan update',
  /* Owned planning-hub MCP tools: named exactly as the owned server exposes
     them, so the compact row carries a human label. flash_inspect/agy_research
     are the read-only helpers; dsh_implement is the Build-only bounded local
     implementation delegation the orchestrator owns, labelled the same way so
     it reads as the helper (with its DSH child chip) and not a raw tool id. */
  mcp__wayfarer_plan__flash_inspect: 'Flash inspection',
  mcp__wayfarer_plan__agy_research: 'AGY research',
  mcp__wayfarer_plan__dsh_implement: 'DSH implementation',
  dsh_implement: 'DSH implementation'
};

export function toolLabel(name) {
  const raw = text(name).trim();
  if (!raw) return '';
  const known = TOOL_LABELS[raw.toLowerCase()];
  if (known) return known;
  return raw.replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/\b[a-z]/g, function (character) { return character.toUpperCase(); });
}
