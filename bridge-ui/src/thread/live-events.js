// Turns raw live activity into the few rows worth showing during a turn.

import { isNumber, isObject } from '../core/format.js';
import { activityRow, activityRows, toolLabel } from './activity.js';

/* The reader-facing state of one event, read only from the reported
   phase/status/outcome. Timing is never used to guess that a step is done. */
const STATE_TERMINAL_ERROR = /error|fail|quota|reject|timeout|interrupt|cancel/;

export function liveStateOf(row) {
  const status = String(row.outcome || row.status || '').toLowerCase();
  if (STATE_TERMINAL_ERROR.test(status)) return 'error';
  if (status === 'end' || status === 'ok' || status === 'completed') return 'done';
  if (row.phase === 'completed') return 'done';
  return 'running';
}

const STATUS_WORDS = {
  start: 'running', running: 'running', starting: 'starting', thinking: 'thinking', waiting: 'waiting',
  end: 'done', ok: 'done', completed: 'done',
  error: 'failed', failed: 'failed', quota: 'quota', rejected: 'rejected',
  cancelled: 'cancelled', canceled: 'cancelled', timeout: 'timed out', interrupted: 'interrupted'
};

export function liveStatusWord(row) {
  const status = String(row.outcome || row.status || '').toLowerCase();
  if (STATUS_WORDS[status]) return STATUS_WORDS[status];
  return row.phase === 'tool' || row.phase === 'running' ? 'running' : row.phase;
}

const PHASE_LABELS = { starting: 'Starting', thinking: 'Thinking', waiting: 'Waiting', completed: 'Completed' };

/* A status that genuinely describes a tool call. A thinking/starting phase can
   echo the current tool in its event, but that is phase progress, not a tool
   state, so the row reads "Thinking" instead of "Bash thinking". */
const TOOL_STATE_WORDS = { start: true, end: true, ok: true, completed: true, running: true, error: true,
  failed: true, quota: true, rejected: true, cancelled: true, canceled: true, timeout: true, interrupted: true };

function liveHasToolState(row) {
  return !!row.tool && TOOL_STATE_WORDS[String(row.outcome || row.status || '').toLowerCase()] === true;
}

export function liveRowLabel(row) {
  if (row.phase === 'thinking' && !liveHasToolState(row)) return 'Thinking';
  if (row.tool) return toolLabel(row.tool);
  return PHASE_LABELS[row.phase] || 'Working';
}

export function liveIsSubagent(row) {
  return !!row.parentId || /subagent|dispatch_agent|^task$/i.test(row.tool || '');
}

/* The newest rows a reader sees inline. Three to five is enough to show the
   shape of the turn without turning the thread into a log viewer. */
export const LIVE_ROW_LIMIT = 4;
export const LIVE_LOG_LIMIT = 240;

/* One flat, ordered event list from every recorded attempt. An attempt with a
   validated activity log contributes its events; an attempt that only carried
   a phase or status contributes one row built from the attempt itself. */
export function liveEvents(turn) {
  const steps = Array.isArray(turn && turn.trajectory) ? turn.trajectory.filter(isObject) : [];
  const events = [];
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    let rows = activityRows(step);
    if (!rows.length) {
      const fallback = activityRow({ phase: step.phase, status: step.status, model: step.model,
        at: step.startedAt, durationMs: step.durationMs });
      if (fallback) rows = [fallback];
    }
    for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
      events.push({ step: step, row: rows[rowIndex] });
    }
  }
  return events;
}

/* A stable key for one event, so the reader's expanded detail survives the
   poll's rebuild even though the row nodes themselves are new. */
export function liveEventKey(event) {
  const row = event.row;
  return [row.seq === null ? '' : row.seq, row.at === null ? '' : row.at, row.phase, row.status,
    row.tool, row.toolId, row.status === 'start' ? 's' : ''].join('|');
}

/* The compact list keeps one row per tool call: a tool that reads "running"
   and later "done" spends one of the few slots, at its newest state, instead
   of two. Consecutive events that read the same also collapse to the newest,
   so a repeated phase does not march down the page. The full history still
   shows every event. */
export function compactLive(events) {
  const kept = [];
  const seenToolIds = {};
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.row.heartbeat) continue;
    const toolId = event.row.toolId;
    if (toolId) {
      if (seenToolIds[toolId]) continue;
      seenToolIds[toolId] = true;
    }
    const label = liveRowLabel(event.row);
    const state = liveStateOf(event.row);
    /* Walking backwards, the last entry kept is the *newer* one; an older row
       that reads the same is dropped unless it carries its own tool id. */
    const newer = kept.length ? kept[kept.length - 1] : null;
    if (newer && !toolId && !newer.event.row.toolId && newer.label === label && newer.state === state) continue;
    kept.push({ event: event, label: label, state: state });
  }
  kept.reverse();
  const out = [];
  for (let keptIndex = 0; keptIndex < kept.length; keptIndex += 1) out.push(kept[keptIndex].event);
  return out;
}

/* The most recent reported progress across the attempt log, or null. */
export function liveLastProgress(turn) {
  let latest = null;
  const steps = Array.isArray(turn && turn.trajectory) ? turn.trajectory : [];
  for (const step of steps) {
    for (const at of [step && step.lastProgressAt, step && step.startedAt]) {
      if (isNumber(at) && (latest === null || at > latest)) latest = at;
    }
  }
  return latest;
}
