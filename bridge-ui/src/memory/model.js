// Reads memory payloads, including what each one leaves out.

import { node } from '../core/dom.js';
import { errorText } from '../core/errors.js';
import { isNumber, isObject, text } from '../core/format.js';
import { state } from '../core/state.js';
import { MEMORY_ABSENT_CODES, MEMORY_ITEM_CHARS } from './routes.js';

export function memoryPayloadGap(payload) {
  if (!isObject(payload)) return '';
  if (payload.available === false) return text(payload.reason || payload.detail || 'the bridge reports no memory store');
  if (payload.disabled === true) return text(payload.reason || 'memory is switched off in this bridge build');
  /* Every memory route answers with its own public state beside the rows: a
     state that reports itself unavailable is the same honest refusal a 503
     carries, and is reported as a gap rather than as an empty store. */
  if (isObject(payload.memory) && payload.memory.available === false) {
    return text(payload.memory.code || payload.memory.reason || 'the bridge reports no memory store');
  }
  const code = isObject(payload.error) ? text(payload.error.code) : '';
  if (MEMORY_ABSENT_CODES.indexOf(code) >= 0) return text(payload.error.message) || code;
  return '';
}

export function memoryProblem(payload, error) {
  if (error) return errorText(error);
  if (!isObject(payload)) return '';
  if (isObject(payload.error)) return text(payload.error.code) + (text(payload.error.message) ? ' · ' + text(payload.error.message) : '');
  if (payload.ok === false) return text(payload.reason || payload.message || 'the route refused the request');
  return '';
}

export function memoryRows(payload, keys) {
  if (!isObject(payload)) return [];
  for (const key of keys) if (Array.isArray(payload[key])) return payload[key].filter(isObject);
  return [];
}

export function memoryRowId(row) {
  if (!isObject(row)) return '';
  return text(row.id || row.memoryId || row.proposalId || row.rowId).trim();
}

export function memoryText(row) {
  if (!isObject(row)) return '';
  let value = '';
  for (const key of ['content', 'text', 'value']) {
    if (row[key] === undefined || row[key] === null) continue;
    value = row[key];
    break;
  }
  return text(value).trim();
}

export function memoryScopeOf(row) {
  return isObject(row) ? text(row.scope || row.kind).trim() : '';
}

export function memorySourceOf(row) {
  return isObject(row) ? text(row.source || row.provenance || row.origin).trim() : '';
}

export function memoryPreview(value) {
  const body = text(value);
  if (body.length <= MEMORY_ITEM_CHARS) return body;
  return body.slice(0, MEMORY_ITEM_CHARS) + '… (' + (body.length - MEMORY_ITEM_CHARS) + ' more characters are not shown here)';
}

export function memoryGroups(rows, keyOf) {
  const groups = [];
  const index = {};
  for (const row of rows) {
    const key = keyOf(row) || 'unspecified';
    if (!index[key]) {
      index[key] = { key: key, rows: [] };
      groups.push(index[key]);
    }
    index[key].rows.push(row);
  }
  return groups;
}

export function memorySentReport(payload) {
  if (!isObject(payload)) return null;
  for (const key of ['sent', 'lastTurn', 'lastSent', 'turn', 'report']) {
    if (isObject(payload[key])) return payload[key];
  }
  /* A build may answer the action with the report itself: only a payload that
     actually carries report fields is read as one. */
  if (isObject(payload.sections) || isNumber(payload.estimatedTokens) || Array.isArray(payload.omissions) || Array.isArray(payload.memoryIds)) return payload;
  return null;
}

export function memorySections(report) {
  return isObject(report) && Array.isArray(report.sections) ? report.sections.filter(isObject) : [];
}

export function memoryOmissions(report) {
  if (!isObject(report)) return [];
  if (Array.isArray(report.omissions)) return report.omissions.filter(isObject);
  if (Array.isArray(report.omitted)) return report.omitted.filter(isObject);
  return [];
}

export function memorySentIds(report) {
  const ids = [];
  function add(value) {
    const id = text(value).trim();
    if (id && ids.indexOf(id) < 0) ids.push(id);
  }
  if (isObject(report) && Array.isArray(report.memoryIds)) {
    for (const value of report.memoryIds) add(value);
    return ids;
  }
  for (const section of memorySections(report)) {
    if (!Array.isArray(section.memoryIds)) continue;
    for (const listed of section.memoryIds) add(listed);
  }
  return ids;
}

export function memoryOmittedCount(report) {
  if (!isObject(report)) return 0;
  if (isNumber(report.omittedCount)) return report.omittedCount;
  if (isNumber(report.omitted)) return report.omitted;
  const listed = memoryOmissions(report).length;
  if (listed) return listed;
  if (isObject(report.truncation)) {
    if (isNumber(report.truncation.droppedCount)) return report.truncation.droppedCount;
    if (report.truncation.truncated === true) return 1;
  }
  return 0;
}

function memoryGapNote(route) {
  return node('p', 'wf-memory-empty wf-memory-bad',
    'This bridge build did not answer ' + route + '. Nothing was read here, and nothing can be written from this panel.');
}

function memoryIssueNote(message) {
  return node('p', 'wf-memory-empty wf-memory-bad', message);
}

export function memorySectionNote(key) {
  if (state.memoryGap[key]) return memoryGapNote(state.memoryGap[key]);
  if (state.memoryIssue[key]) return memoryIssueNote(state.memoryIssue[key]);
  return null;
}
