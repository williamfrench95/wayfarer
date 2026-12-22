'use strict';
// Hermetic suite for the pure child-chat planner. No test performs I/O, contacts a provider or
// starts a process: every case calls createChildSpec directly and inspects the returned records.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  createChildSpec, ChildChatError,
  TEXT_LIMIT, TITLE_LIMIT, MODEL_LIMIT, CONTEXT_MESSAGE_LIMIT, CONTEXT_BYTE_LIMIT,
  MESSAGE_CONTENT_LIMIT, PROVIDERS, EFFORTS,
} = require('../src/chat/cockpit-child-chats.cjs');

const uuid = () => crypto.randomUUID();
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');

function parent(overrides = {}) {
  return {
    id: uuid(),
    projectId: uuid(),
    relation: 'user',
    messages: [message('user', 'hello'), message('assistant', 'hi there')],
    ...overrides,
  };
}

function message(role, content, overrides = {}) {
  return { id: uuid(), role, content, createdAt: 1700000000000, provider: null, model: null, ...overrides };
}

const body = (overrides = {}) => ({ text: 'summarise the crash log', provider: 'deepseek', ...overrides });

/** Assert `fn` throws a ChildChatError carrying the exact code. */
function refuses(code, fn) {
  assert.throws(fn, error => error instanceof ChildChatError && error.code === code && error.status === 400,
    `expected a ChildChatError with code ${code}`);
}

test('creates a linked plan-mode child session and turn for a real subagent request', () => {
  const source = parent();
  const { session, turn } = createChildSpec(source, body({ model: 'deepseek-flash', effort: 'high' }));

  assert.ok(session.id !== source.id && session.id.length === 36);
  assert.equal(session.parentSessionId, source.id);
  assert.equal(session.relation, 'subagent');
  assert.equal(session.projectId, source.projectId);
  assert.equal(session.mode, 'plan');
  assert.equal(session.title, 'summarise the crash log');
  assert.deepEqual(session.nativeSessions, {});
  assert.equal(session.nativeControl, 'dashboard');
  assert.equal(session.archived, false);
  assert.equal(session.pinned, false);
  assert.equal(session.activeTurn, null);
  assert.deepEqual(session.interactions, []);

  assert.deepEqual(turn, { text: 'summarise the crash log', provider: 'deepseek',
    model: 'deepseek-flash', effort: 'high', mode: 'plan', allowEdits: false });
});

test('accepts every supported provider and effort, and omits absent model and effort', () => {
  for (const provider of PROVIDERS) {
    const { turn } = createChildSpec(parent(), body({ provider }));
    assert.equal(turn.provider, provider);
    assert.ok(!('model' in turn) && !('effort' in turn));
  }
  for (const effort of EFFORTS) {
    assert.equal(createChildSpec(parent(), body({ effort })).turn.effort, effort);
  }
});

test('refuses a parent that is missing or has a non-UUID id', () => {
  refuses('parent_required', () => createChildSpec(null, body()));
  refuses('parent_required', () => createChildSpec([], body()));
  refuses('parent_id_invalid', () => createChildSpec(parent({ id: 'not-a-uuid' }), body()));
  refuses('parent_id_invalid', () => createChildSpec(parent({ id: undefined }), body()));
});

test('refuses to nest a child chat under another subagent chat', () => {
  refuses('child_chat_nested', () => createChildSpec(parent({ relation: 'subagent' }), body()));
  // A built child chat is itself a subagent, so it cannot spawn a grandchild.
  const { session } = createChildSpec(parent(), body());
  refuses('child_chat_nested', () => createChildSpec(session, body()));
});

test('bounds text: non-empty, control-stripped and at most 8000 characters', () => {
  refuses('body_required', () => createChildSpec(parent(), undefined));
  refuses('text_required', () => createChildSpec(parent(), body({ text: '' })));
  refuses('text_required', () => createChildSpec(parent(), body({ text: '   \n\t ' })));
  refuses('text_too_large', () => createChildSpec(parent(), body({ text: 'x'.repeat(TEXT_LIMIT + 1) })));

  const long = `${'x'.repeat(TITLE_LIMIT + 20)}`;
  const { session, turn } = createChildSpec(parent(), body({ text: `\u0000${long}\u0007` }));
  assert.equal(turn.text, long);
  assert.equal(session.title, long.slice(0, TITLE_LIMIT));
  assert.equal(session.title.length, TITLE_LIMIT);
  // Exactly the limit is accepted; one more character is not.
  assert.equal(createChildSpec(parent(), body({ text: 'y'.repeat(TEXT_LIMIT) })).turn.text.length, TEXT_LIMIT);
});

test('refuses an unknown provider', () => {
  refuses('provider_unsupported', () => createChildSpec(parent(), body({ provider: 'gemini' })));
  refuses('provider_unsupported', () => createChildSpec(parent(), body({ provider: '' })));
  refuses('provider_unsupported', () => createChildSpec(parent(), body({ provider: 'auto' })));
});

test('bounds an optional model id to safe characters and 100 characters', () => {
  assert.equal(createChildSpec(parent(), body({ model: 'gemini-4-neon-medium' })).turn.model,
    'gemini-4-neon-medium');
  refuses('model_invalid', () => createChildSpec(parent(), body({ model: 'bad model' })));
  refuses('model_invalid', () => createChildSpec(parent(), body({ model: 'semi;colon' })));
  refuses('model_invalid', () => createChildSpec(parent(), body({ model: `$${'a'.repeat(10)}` })));
  refuses('model_invalid', () => createChildSpec(parent(), body({ model: 'a'.repeat(MODEL_LIMIT + 1) })));
});

test('refuses an effort outside the bounded allowlist', () => {
  refuses('effort_unknown', () => createChildSpec(parent(), body({ effort: 'turbo' })));
  refuses('effort_unknown', () => createChildSpec(parent(), body({ effort: 'MEDIUM-HIGH' })));
});

test('clones recent context without mutating the parent or sharing message objects', () => {
  const source = parent({ messages: [
    message('user', 'first', { trajectory: [{ step: 'secret' }], nativeId: 'provider-thread-1' }),
    message('assistant', 'second', { provider: 'codex', model: 'gpt-6-astra', trajectory: [{ step: 'x' }] }),
    { id: 'bad', role: 'user' },
    message('user', 'third'),
  ] });
  const before = JSON.stringify(source);
  const { session } = createChildSpec(source, body());

  assert.equal(JSON.stringify(source), before, 'the parent record is never mutated');
  const survivors = [source.messages[0], source.messages[1], source.messages[3]];
  assert.equal(session.messages.length, 3, 'only messages with string content survive');
  for (const [index, clone] of session.messages.entries()) {
    assert.ok(!('trajectory' in clone), 'no prior trajectory is copied');
    assert.ok(!('nativeId' in clone), 'no native id leaks into a cloned message');
    assert.notStrictEqual(clone, survivors[index]);
  }
  assert.equal(session.messages[0].id, source.messages[0].id, 'safe message ids are preserved');
  assert.equal(session.messages[0].role, 'user');
  assert.equal(session.messages[0].content, 'first');
  assert.equal(session.messages[0].createdAt, 1700000000000);
  assert.equal(session.messages[1].provider, 'codex');
  assert.equal(session.messages[1].model, 'gpt-6-astra');

  // A message id that is not a UUID is replaced instead of trusted.
  const unknownId = parent({ messages: [{ id: 'nope', role: 'user', content: 'x' }] });
  const repaired = createChildSpec(unknownId, body()).session.messages[0];
  assert.ok(repaired.id !== 'nope' && repaired.id.length === 36);

  // The clone is independent of the returned record.
  session.messages.push(message('user', 'later'));
  assert.equal(source.messages.length, 4);
});

test('keeps only the last 40 messages and bounds the cloned context to 96KB', () => {
  const many = parent({ messages: Array.from({ length: 45 }, (unused, index) => message('user', `m${index}`)) });
  const sliced = createChildSpec(many, body()).session.messages;
  assert.equal(sliced.length, CONTEXT_MESSAGE_LIMIT);
  assert.equal(sliced[0].content, 'm5');
  assert.equal(sliced.at(-1).content, 'm44');

  const heavy = parent({ messages: Array.from({ length: CONTEXT_MESSAGE_LIMIT },
    (unused, index) => message('user', `${index}:${'z'.repeat(MESSAGE_CONTENT_LIMIT - 8)}`)) });
  const bounded = createChildSpec(heavy, body()).session.messages;
  assert.ok(bounded.length < CONTEXT_MESSAGE_LIMIT, 'the byte budget trims the oldest messages');
  assert.ok(bytes(bounded) <= CONTEXT_BYTE_LIMIT);
  assert.equal(bounded.at(-1).content,
    `${CONTEXT_MESSAGE_LIMIT - 1}:${'z'.repeat(MESSAGE_CONTENT_LIMIT - 8)}`);
});

test('never reuses a handler: calls stay independent and share no native session or turn object', () => {
  const source = parent();
  const first = createChildSpec(source, body());
  const second = createChildSpec(source, body());

  assert.ok(first.session.id !== second.session.id);
  assert.ok(first.turn !== second.turn && first.session !== second.session);
  assert.notStrictEqual(first.session.messages, second.session.messages);
  assert.deepEqual(Object.keys(first.session.nativeSessions), []);
  assert.deepEqual(Object.keys(second.session.nativeSessions), []);
  assert.equal(first.turn.allowEdits, false);
  assert.equal(second.turn.mode, 'plan');

  // Mutating one result never reaches the shared parent or the sibling result.
  first.session.nativeSessions.codex = { id: uuid() };
  first.session.messages.length = 0;
  assert.deepEqual(second.session.nativeSessions, {});
  assert.equal(second.session.messages.length, 2);
  assert.equal(source.messages.length, 2);
});
