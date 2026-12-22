'use strict';
// Cockpit child chats: a pure, dependency-free planner for the real subagent chat a user asks for.
// Given the parent chat record and a request body it returns the child session record plus the
// first plan-mode turn, or throws a coded ChildChatError. Nothing here performs I/O, touches the
// network, reads configuration or holds a process handle, so a caller can validate and stage a
// child-chat request with no runtime side effect and no provider-specific handler.
const crypto = require('node:crypto');

const TEXT_LIMIT = 8000;
const TITLE_LIMIT = 80;
const MODEL_LIMIT = 100;
const CONTEXT_MESSAGE_LIMIT = 40;
const CONTEXT_BYTE_LIMIT = 96 * 1024;
const MESSAGE_CONTENT_LIMIT = 16 * 1024;
const LABEL_LIMIT = 32;
const PROVIDERS = Object.freeze(['deepseek', 'agy', 'codex', 'claude']);
const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const MODEL_PATTERN = /^[A-Za-z0-9._-]+$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A validation refusal with a stable machine code, mirroring the cockpit's ChatError shape. */
class ChildChatError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ChildChatError';
    this.code = code;
    this.status = 400;
  }
}

const isUuid = value => typeof value === 'string' && UUID_PATTERN.test(value);
// Provider text is trimmed, stripped of control bytes and capped so no field can carry an
// unbounded blob; the extra character above a limit is what lets the caller detect an oversize.
const clean = (value, limit) => (typeof value === 'string'
  ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, limit) : '');
const bytesOf = value => Buffer.byteLength(value, 'utf8');

/**
 * One sanitised copy of a transcript message: a safe id, the role and content, and only the plain
 * metadata that describes the message. Provider trajectories and any other nested structure are
 * dropped, so a prior tool run or native handle can never be replayed into the child session.
 */
const cloneMessage = message => {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
  if (typeof message.content !== 'string') return null;
  const clone = {
    id: isUuid(message.id) ? message.id : crypto.randomUUID(),
    role: clean(message.role, LABEL_LIMIT) || 'user',
    content: message.content.slice(0, MESSAGE_CONTENT_LIMIT),
  };
  const createdAt = Number(message.createdAt);
  if (Number.isFinite(createdAt)) clone.createdAt = createdAt;
  const provider = clean(message.provider, LABEL_LIMIT);
  if (provider) clone.provider = provider;
  const model = clean(message.model, MODEL_LIMIT);
  if (model) clone.model = model;
  return clone;
};

/** The newest bounded slice of the parent transcript, kept whole-message and under a byte budget. */
const recentContext = messages => {
  const list = Array.isArray(messages) ? messages : [];
  const kept = [];
  let total = 0;
  for (let index = list.length - 1; index >= 0 && kept.length < CONTEXT_MESSAGE_LIMIT; index -= 1) {
    const clone = cloneMessage(list[index]);
    if (!clone) continue;
    const size = bytesOf(JSON.stringify(clone));
    if (kept.length && total + size > CONTEXT_BYTE_LIMIT) break;
    kept.unshift(clone);
    total += size;
  }
  return kept;
};

/**
 * Plan the child session and its opening turn for a user-requested subagent chat.
 * @returns {{session: object, turn: object}}
 * @throws {ChildChatError} a valid child chat can never be a nested child of another child chat.
 */
function createChildSpec(parent, body) {
  if (!parent || typeof parent !== 'object' || Array.isArray(parent)) {
    throw new ChildChatError('parent_required', 'A parent chat record is required.');
  }
  if (!isUuid(parent.id)) {
    throw new ChildChatError('parent_id_invalid', 'The parent session id must be a UUID.');
  }
  // No nesting: a chat that is itself a subagent may not start another child, so a delegate tree
  // can only ever be one level deep and cannot grow unbounded behind the user's request.
  if (parent.relation === 'subagent') {
    throw new ChildChatError('child_chat_nested', 'A subagent chat cannot start another child chat.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ChildChatError('body_required', 'A request body is required.');
  }
  const rawText = typeof body.text === 'string' ? body.text : '';
  if (rawText.trim().length > TEXT_LIMIT) {
    throw new ChildChatError('text_too_large', `Message text exceeds ${TEXT_LIMIT} characters.`);
  }
  const text = clean(rawText, TEXT_LIMIT);
  if (!text) throw new ChildChatError('text_required', 'A non-empty text field is required.');

  const provider = clean(body.provider, LABEL_LIMIT).toLowerCase();
  if (!PROVIDERS.includes(provider)) {
    throw new ChildChatError('provider_unsupported', `Provider must be one of: ${PROVIDERS.join(', ')}.`);
  }
  const turn = { text, provider, mode: 'plan', allowEdits: false };

  if (body.model !== undefined && body.model !== null && body.model !== '') {
    const model = clean(body.model, MODEL_LIMIT + 1);
    if (!model || model.length > MODEL_LIMIT || !MODEL_PATTERN.test(model)) {
      throw new ChildChatError('model_invalid', 'model must be at most 100 characters of letters, '
        + 'digits, dot, underscore or hyphen.');
    }
    turn.model = model;
  }
  if (body.effort !== undefined && body.effort !== null && body.effort !== '') {
    const effort = clean(body.effort, LABEL_LIMIT).toLowerCase();
    if (!EFFORTS.includes(effort)) {
      throw new ChildChatError('effort_unknown', `effort must be one of: ${EFFORTS.join(', ')}.`);
    }
    turn.effort = effort;
  }

  const session = {
    id: crypto.randomUUID(),
    title: text.slice(0, TITLE_LIMIT),
    projectId: isUuid(parent.projectId) ? parent.projectId : null,
    messages: recentContext(parent.messages),
    mode: 'plan',
    parentSessionId: parent.id,
    relation: 'subagent',
    // The child starts with no provider-native handle of its own and keeps the dashboard as the
    // single controller, so no native thread is shared or adopted from the parent.
    nativeSessions: {},
    nativeControl: 'dashboard',
    archived: false,
    pinned: false,
    activeTurn: null,
    interactions: [],
  };
  return { session, turn };
}

module.exports = {
  createChildSpec, ChildChatError,
  TEXT_LIMIT, TITLE_LIMIT, MODEL_LIMIT, CONTEXT_MESSAGE_LIMIT, CONTEXT_BYTE_LIMIT,
  MESSAGE_CONTENT_LIMIT, PROVIDERS, EFFORTS, MODEL_PATTERN,
};
