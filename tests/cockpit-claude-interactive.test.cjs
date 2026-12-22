'use strict';
// Hermetic suite for the cockpit Claude interactive adapter. Every test injects
// a scripted queryFn; no test imports the Agent SDK, starts Claude, contacts a
// provider, writes configuration, or touches the network.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  runClaudeInteractive,
  readClaudeRateLimits,
  preflightClaudeTrustedSandbox,
  SDK_PACKAGE,
  USAGE_CONTROL_METHOD,
  USAGE_PROBE_TIMEOUT_MS,
  USAGE_PROBE_TIMEOUT_CEILING_MS,
  STEER_TEXT_LIMIT,
  STEER_ID_LIMIT,
  READ_ONLY_TOOLS,
  ADVERTISED_PLAN_TOOLS,
  ADVERTISED_BUILD_TOOLS,
  BLOCKED_TOOLS,
  PLANNING_MCP_SERVER_NAME,
  PLANNING_MCP_SERVER_PATH,
  PLANNING_MCP_TOOL_NAMES,
  PLANNING_MCP_REVIEW_TOOL,
  PLANNING_MCP_REVIEW_TOOL_NAMES,
  PLANNING_REVIEW_SYSTEM_INSTRUCTION,
  PLANNING_MCP_BUILD_TOOL_NAMES,
  PLANNING_MCP_SERVICE_WRITE_TOOL,
  PLANNING_MCP_ARTIFACT_TOOL,
  PLANNING_URL_HOST,
  PLANNING_URL_PATH,
  PLANNING_URL_LIMIT,
  PLANNING_TOKEN_LIMIT,
  PLANNING_MCP_TOOL_TIMEOUT_MS,
  PLANNING_SYSTEM_INSTRUCTION,
  PLANNING_BUILD_SYSTEM_INSTRUCTION,
  ALLOWED_PLAN_TOOLS,
  ALLOWED_DEFAULT_TOOLS,
  TRAJECTORY_PHASES,
  TRAJECTORY_HEARTBEAT_MS,
  TRAJECTORY_SUMMARY_LIMIT,
  TRAJECTORY_DETAIL_LIMIT,
  TRAJECTORY_PARENT_LIMIT,
} = require('../src/workers/cockpit-claude-interactive.cjs');

function mockQuery(makeIterable) {
  const calls = [];
  const queryFn = ({ prompt, options }) => {
    const call = { prompt, options };
    calls.push(call);
    return makeIterable(call);
  };
  queryFn.calls = calls;
  return queryFn;
}

const init = model => ({ type: 'system', subtype: 'init', model });
const assistant = (text, { model = 'claude-opus-5', usage = null } = {}) => ({
  type: 'assistant',
  message: { model, content: [{ type: 'text', text }], ...(usage ? { usage } : {}) },
});
const result = (text, extra = {}) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: text,
  ...extra,
});

test('exports the read-only Claude contract and advertises only the safe plan toolset', async () => {
  assert.equal(typeof runClaudeInteractive, 'function');
  assert.equal(SDK_PACKAGE, '@anthropic-ai/claude-agent-sdk');
  assert.deepEqual(READ_ONLY_TOOLS, ['Read', 'Glob', 'Grep']);
  assert.deepEqual(ADVERTISED_PLAN_TOOLS, ['Read', 'Glob', 'Grep', 'AskUserQuestion', 'ExitPlanMode']);
  assert.deepEqual(ADVERTISED_BUILD_TOOLS, ['Read', 'Glob', 'Grep', 'AskUserQuestion']);
  assert.deepEqual(ALLOWED_PLAN_TOOLS, ADVERTISED_PLAN_TOOLS);
  assert.deepEqual(ALLOWED_DEFAULT_TOOLS, ADVERTISED_BUILD_TOOLS);

  const queryFn = mockQuery(async function* () {
    yield init('claude-opus-5');
    yield assistant('PLAN', { usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 3 } });
    yield result('PLAN', {
      usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 },
    });
  });
  const chunks = [];
  const outcome = await runClaudeInteractive({
    executable: 'C:\\claude.exe',
    prompt: 'Write the implementation plan.',
    model: 'claude-fable-5-1',
    effort: 'high',
    worktree: 'C:\\worktree',
    queryFn,
    onText: chunk => chunks.push(chunk),
  });

  assert.deepEqual(outcome, {
    text: 'PLAN',
    model: 'claude-opus-5',
    usage: {
      // Inclusive prompt: raw 10 + cache read 3 + cache creation 4.
      input_tokens: 17,
      output_tokens: 2,
      cached_tokens: 3,
      cache_creation_tokens: 4,
      total_tokens: 19,
    },
    kind: 'ok',
    boundary: 'read-only',
  });
  assert.deepEqual(chunks, ['PLAN']);

  const { options, prompt } = queryFn.calls[0];
  assert.equal(prompt, 'Write the implementation plan.');
  assert.equal(options.permissionMode, 'plan');
  assert.deepEqual(options.tools, ADVERTISED_PLAN_TOOLS);
  assert.deepEqual(options.allowedTools, READ_ONLY_TOOLS);
  assert.equal(options.disallowedTools.includes('Bash'), true);
  assert.equal(options.disallowedTools.includes('Edit'), true);
  assert.equal(options.disallowedTools.includes('Write'), true);
  assert.equal(options.disallowedTools.includes('Task'), true);
  assert.equal(options.disallowedTools.includes('ExitPlanMode'), false);
  assert.equal(options.includePartialMessages, true);
  assert.deepEqual(options.settingSources, []);
  assert.equal(options.strictMcpConfig, true);
  assert.deepEqual(options.mcpServers, {});
  assert.deepEqual(options.hooks, {});
  assert.deepEqual(options.agents, {});
  // Durable local sessions: persistence stays on and the CLI's own
  // --no-session-persistence flag is gone so the run can be resumed.
  assert.equal(options.persistSession, true);
  assert.deepEqual(options.extraArgs, {
    'disable-slash-commands': null,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(options, 'resume'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(options, 'forkSession'), false);
  assert.ok(options.abortController instanceof AbortController);
  assert.equal(options.pathToClaudeCodeExecutable, 'C:\\claude.exe');
  assert.equal(options.cwd, 'C:\\worktree');
  assert.equal(options.model, 'claude-fable-5-1');
  assert.equal(options.effort, 'high');
  assert.equal(Object.prototype.hasOwnProperty.call(options, 'env'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(options, 'apiKey'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(options, 'systemPrompt'), false);
});

test('default mode stays read-only and drops the plan-control tool', async () => {
  const queryFn = mockQuery(async function* () {
    yield assistant('answer');
    yield result('answer');
  });
  const outcome = await runClaudeInteractive({ prompt: 'Read the tree.', mode: 'default', queryFn });
  assert.equal(outcome.kind, 'ok');
  assert.equal(queryFn.calls[0].options.permissionMode, 'default');
  assert.deepEqual(queryFn.calls[0].options.tools, ADVERTISED_BUILD_TOOLS);
  assert.deepEqual(queryFn.calls[0].options.allowedTools, READ_ONLY_TOOLS);
  assert.equal(queryFn.calls[0].options.disallowedTools.includes('ExitPlanMode'), true);
});

test('build mode maps onto the SDK default permission mode and keeps the read-only toolset', async () => {
  const queryFn = mockQuery(async function* () {
    yield assistant('answer');
    yield result('answer');
  });
  const outcome = await runClaudeInteractive({ prompt: 'Read the tree.', mode: 'build', queryFn });
  assert.equal(outcome.kind, 'ok');
  const { options } = queryFn.calls[0];
  assert.equal(options.permissionMode, 'default');
  assert.deepEqual(options.tools, ADVERTISED_BUILD_TOOLS);
  assert.deepEqual(options.allowedTools, READ_ONLY_TOOLS);
  assert.equal(options.tools.includes('ExitPlanMode'), false);
  assert.equal(options.disallowedTools.includes('ExitPlanMode'), true);
});

test('tools is an exact advertised array and allowedTools never pre-approves a callback tool', async () => {
  const planFn = mockQuery(async function* () { yield assistant('p'); yield result('p'); });
  await runClaudeInteractive({ prompt: 'plan', mode: 'plan', queryFn: planFn });
  const planOptions = planFn.calls[0].options;
  assert.deepEqual(planOptions.tools, ['Read', 'Glob', 'Grep', 'AskUserQuestion', 'ExitPlanMode']);
  assert.deepEqual(planOptions.allowedTools, ['Read', 'Glob', 'Grep']);
  assert.equal(Array.isArray(planOptions.tools), true);
  assert.equal(planOptions.allowedTools.includes('AskUserQuestion'), false);
  assert.equal(planOptions.allowedTools.includes('ExitPlanMode'), false);
  assert.equal(planOptions.tools.includes('Bash'), false);
  assert.equal(planOptions.tools.includes('Write'), false);

  const buildFn = mockQuery(async function* () { yield assistant('b'); yield result('b'); });
  await runClaudeInteractive({ prompt: 'build', mode: 'build', queryFn: buildFn });
  assert.deepEqual(buildFn.calls[0].options.tools, ['Read', 'Glob', 'Grep', 'AskUserQuestion']);
  assert.deepEqual(buildFn.calls[0].options.allowedTools, ['Read', 'Glob', 'Grep']);
});

test('write, shell, MCP and subagent tools are denied regardless of any allow rule', async () => {
  const queryFn = mockQuery(async function* () { yield assistant('x'); yield result('x'); });
  await runClaudeInteractive({ prompt: 'x', queryFn });
  const { options } = queryFn.calls[0];
  const forbidden = ['Bash', 'BashOutput', 'KillBash', 'Edit', 'Write', 'MultiEdit',
    'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'Agent', 'Skill', 'mcp__*'];
  for (const name of forbidden) {
    assert.equal(options.tools.includes(name), false, `${name} must not be advertised`);
    assert.equal(options.allowedTools.includes(name), false, `${name} must not be auto-approved`);
    assert.equal(options.disallowedTools.includes(name), true, `${name} must be denied`);
  }
  assert.equal(BLOCKED_TOOLS.includes('mcp__*'), true);
  assert.equal(BLOCKED_TOOLS.includes('Agent'), true);

  const denied = await options.canUseTool('mcp__some_server__dangerous_tool', {}, {});
  assert.equal(denied.behavior, 'deny');
  assert.match(denied.message, /not permitted/i);
});

test('mode must be a string from the plan/build contract', async () => {
  const queryFn = mockQuery(async function* () { yield result('never'); });
  const numeric = await runClaudeInteractive({ prompt: 'x', mode: 7, queryFn });
  assert.equal(numeric.error.code, 'invalid_mode');
  const bogus = await runClaudeInteractive({ prompt: 'x', mode: 'acceptEdits', queryFn });
  assert.equal(bogus.error.code, 'invalid_mode');
  assert.equal(queryFn.calls.length, 0);
});

test('the SDK option only ever receives the plan/default permission modes', async () => {
  const seen = new Set();
  for (const mode of ['plan', 'build', 'default']) {
    const queryFn = mockQuery(async function* () { yield assistant('a'); yield result('a'); });
    const outcome = await runClaudeInteractive({ prompt: 'x', mode, queryFn });
    assert.equal(outcome.kind, 'ok');
    seen.add(queryFn.calls[0].options.permissionMode);
  }
  assert.deepEqual([...seen].sort(), ['default', 'plan']);
});

test('AskUserQuestion normalizes options/free text and maps answers back without autoselect', async () => {
  const questions = [
    {
      question: 'Which database?',
      header: 'DB',
      multiSelect: false,
      options: [
        { label: 'Postgres', description: 'Relational' },
        { label: 'SQLite' },
      ],
    },
    {
      question: 'Pick extras',
      header: 'Extras',
      multiSelect: true,
      options: [{ label: 'Indexes' }, { label: 'Migrations' }],
    },
  ];
  let permission = null;
  const queryFn = mockQuery(async function* ({ options }) {
    permission = await options.canUseTool('AskUserQuestion', { questions }, { requestId: 'toolu-question-1' });
    yield assistant('answered');
    yield result('answered');
  });
  const seen = [];
  const outcome = await runClaudeInteractive({
    prompt: 'Ask me before deciding.',
    queryFn,
    onInteraction: async payload => {
      seen.push(payload);
      // The cockpit broker answers by the id it was given, never by question text.
      return {
        answers: {
          q1: 'Postgres',
          q2: ['Indexes', 'Migrations'],
        },
      };
    },
  });

  assert.equal(outcome.kind, 'ok');
  assert.deepEqual(permission, {
    behavior: 'allow',
    updatedInput: {
      questions,
      answers: {
        'Which database?': 'Postgres',
        'Pick extras': 'Indexes, Migrations',
      },
    },
  });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], {
    kind: 'question',
    provider: 'claude',
    nativeId: 'toolu-question-1',
    questions: [
      {
        id: 'q1',
        question: 'Which database?',
        header: 'DB',
        multiSelect: false,
        allowFreeText: true,
        options: [
          { label: 'Postgres', description: 'Relational' },
          { label: 'SQLite', description: '' },
        ],
      },
      {
        id: 'q2',
        question: 'Pick extras',
        header: 'Extras',
        multiSelect: true,
        allowFreeText: true,
        options: [
          { label: 'Indexes', description: '' },
          { label: 'Migrations', description: '' },
        ],
      },
    ],
  });
});

test('question ids are stable positional ids a broker can answer by', async () => {
  let payload = null;
  const queryFn = mockQuery(async function* ({ options }) {
    await options.canUseTool('AskUserQuestion', {
      questions: [
        { question: 'First?', header: 'One', options: [{ label: 'A' }, { label: 'B' }] },
        null,
        { question: 'Third?', header: 'Three', options: [{ label: 'C' }, { label: 'D' }] },
      ],
    });
    yield assistant('asked');
    yield result('asked');
  });
  await runClaudeInteractive({
    prompt: 'Ask three things.',
    queryFn,
    onInteraction: async request => {
      payload = request;
      return { answers: { q1: 'A', q3: 'C' } };
    },
  });

  assert.deepEqual(payload.questions.map(question => question.id), ['q1', 'q3']);
  for (const question of payload.questions) {
    assert.equal(question.id.length <= 64, true);
    assert.equal(question.allowFreeText, true);
  }
});

test('broker free-text answers ({ text }) flow back as the SDK answer for that question text', async () => {
  let permission = null;
  const queryFn = mockQuery(async function* ({ options }) {
    permission = await options.canUseTool('AskUserQuestion', {
      questions: [
        { question: 'Which database?', header: 'DB', options: [{ label: 'Postgres' }, { label: 'SQLite' }] },
        { question: 'Pick extras', header: 'Extras', multiSelect: true,
          options: [{ label: 'Indexes' }, { label: 'Migrations' }] },
      ],
    }, { requestId: 'toolu-free-1' });
    yield assistant('noted');
    yield result('noted');
  });
  const outcome = await runClaudeInteractive({
    prompt: 'Ask.',
    queryFn,
    onInteraction: async () => ({
      answers: { q1: { text: 'CockroachDB' }, q2: ['Indexes', { text: 'Views' }] },
    }),
  });

  assert.equal(outcome.kind, 'ok');
  assert.deepEqual(permission.updatedInput.answers, {
    'Which database?': 'CockroachDB',
    'Pick extras': 'Indexes, Views',
  });
});

test('answers keyed by full question text or header keep working', async () => {
  let permission = null;
  const queryFn = mockQuery(async function* ({ options }) {
    permission = await options.canUseTool('AskUserQuestion', {
      questions: [
        { question: 'Which database?', header: 'DB', options: [{ label: 'Postgres' }, { label: 'SQLite' }] },
        { question: 'Pick extras', header: 'Extras', options: [{ label: 'Indexes' }, { label: 'Migrations' }] },
      ],
    });
    yield assistant('noted');
    yield result('noted');
  });
  const outcome = await runClaudeInteractive({
    prompt: 'Ask.',
    queryFn,
    onInteraction: async () => ({ answers: { 'Which database?': 'Postgres', Extras: 'Indexes' } }),
  });

  assert.equal(outcome.kind, 'ok');
  assert.deepEqual(permission.updatedInput.answers, {
    'Which database?': 'Postgres',
    'Pick extras': 'Indexes',
  });
});

test('a question without an interaction handler is denied and never answered by the adapter', async () => {
  let permission = null;
  const queryFn = mockQuery(async function* ({ options }) {
    permission = await options.canUseTool('AskUserQuestion', {
      questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }],
    });
    yield assistant('waiting');
    yield result('waiting');
  });
  const outcome = await runClaudeInteractive({ prompt: 'Ask.', queryFn });
  assert.equal(permission.behavior, 'deny');
  assert.equal(outcome.kind, 'rejected');
  assert.equal(outcome.error.code, 'interaction_unavailable');
});

test('write and shell tools are forbidden by the tool list and denied by the callback', async () => {
  const denied = [];
  const queryFn = mockQuery(async function* ({ options }) {
    denied.push(await options.canUseTool('Write', { file_path: 'x.txt', content: 'nope' }, { requestId: 'toolu-write-1' }));
    denied.push(await options.canUseTool('Bash', { command: 'rm -rf /' }, { requestId: 'toolu-bash-1' }));
    yield assistant('I will only produce a plan.');
    yield result('I will only produce a plan.');
  });
  const outcome = await runClaudeInteractive({ prompt: 'Change the file.', queryFn });

  assert.equal(denied.length, 2);
  assert.equal(denied[0].behavior, 'deny');
  assert.match(denied[0].message, /not permitted/i);
  assert.equal(denied[1].behavior, 'deny');
  assert.match(denied[1].message, /not permitted/i);
  assert.equal(queryFn.calls[0].options.allowedTools.includes('Write'), false);
  assert.equal(queryFn.calls[0].options.allowedTools.includes('Bash'), false);
  assert.equal(outcome.kind, 'rejected');
  assert.equal(outcome.error.code, 'tool_not_allowed');
  assert.match(outcome.error.message, /Write/);
  assert.equal(outcome.text, 'I will only produce a plan.');
});

test('abort settles a pending question and aborts the SDK controller without an idle timer', async () => {
  const controller = new AbortController();
  let interactionCalls = 0;
  let unblockInteraction = null;
  const queryFn = mockQuery(async function* ({ options }) {
    await options.canUseTool('AskUserQuestion', {
      questions: [{ question: 'Continue?', options: [{ label: 'Yes' }, { label: 'No' }] }],
    }, { requestId: 'toolu-question-abort' });
    yield assistant('unreachable');
    yield result('unreachable');
  });

  const pending = runClaudeInteractive({
    prompt: 'Ask and wait.',
    queryFn,
    signal: controller.signal,
    onInteraction: () => {
      interactionCalls += 1;
      return new Promise(resolve => { unblockInteraction = resolve; });
    },
  });

  await new Promise(resolve => setImmediate(resolve));
  assert.equal(interactionCalls, 1);
  assert.equal(typeof unblockInteraction, 'function');
  controller.abort();

  const outcome = await pending;
  assert.equal(outcome.kind, 'error');
  assert.equal(outcome.error.code, 'aborted');
  assert.equal(queryFn.calls[0].options.abortController.signal.aborted, true);
  // The user never answered; the adapter's own cancellation path unblocked it.
  assert.equal(unblockInteraction.constructor.name, 'Function');
});

test('an already-aborted signal fails before the query seam is called', async () => {
  const controller = new AbortController();
  controller.abort();
  const queryFn = mockQuery(async function* () { yield result('never'); });
  const outcome = await runClaudeInteractive({ prompt: 'x', signal: controller.signal, queryFn });
  assert.equal(outcome.kind, 'error');
  assert.equal(outcome.error.code, 'aborted');
  assert.equal(queryFn.calls.length, 0);
});

test('assistant chunks are forwarded once and final result text is deduplicated', async () => {
  const chunks = [];
  const queryFn = mockQuery(async function* () {
    yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } } };
    yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } } };
    yield assistant('Hello', { usage: { input_tokens: 99, output_tokens: 1 } });
    yield result('Hello', {
      usage: { input_tokens: 7, output_tokens: 2, cache_read_input_tokens: 1 },
      modelUsage: {
        'claude-haiku-4-5': { input_tokens: 1, output_tokens: 1 },
        'claude-opus-5': { input_tokens: 7, output_tokens: 2 },
      },
    });
  });
  const outcome = await runClaudeInteractive({ prompt: 'x', queryFn, onText: chunk => chunks.push(chunk) });
  assert.deepEqual(chunks, ['Hel', 'lo']);
  assert.equal(outcome.kind, 'ok');
  assert.equal(outcome.text, 'Hello');
  assert.equal(outcome.model, 'claude-opus-5');
  assert.deepEqual(outcome.usage, {
    // raw 7 + cache read 1; total stays the broker's input + output shape.
    input_tokens: 8,
    output_tokens: 2,
    cached_tokens: 1,
    cache_creation_tokens: null,
    total_tokens: 10,
  });
});

test('usage publishes an inclusive Anthropic prompt but never double-counts OpenAI prompt tokens', async () => {
  const anthropic = mockQuery(async function* () {
    yield result('a', {
      usage: { input_tokens: 4, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 30 },
    });
  });
  const anthropicOutcome = await runClaudeInteractive({ prompt: 'x', queryFn: anthropic });
  assert.deepEqual(anthropicOutcome.usage, {
    input_tokens: 134,
    output_tokens: 1,
    cached_tokens: 100,
    cache_creation_tokens: 30,
    total_tokens: 135,
  });

  const openai = mockQuery(async function* () {
    yield result('b', { usage: { prompt_tokens: 50, completion_tokens: 5, cached_tokens: 20 } });
  });
  const openaiOutcome = await runClaudeInteractive({ prompt: 'x', queryFn: openai });
  assert.deepEqual(openaiOutcome.usage, {
    input_tokens: 50,
    output_tokens: 5,
    cached_tokens: 20,
    cache_creation_tokens: null,
    total_tokens: 55,
  });
});

test('without partial events an assistant message is streamed once and result usage still wins', async () => {
  const chunks = [];
  const queryFn = mockQuery(async function* () {
    yield assistant('Final answer', { usage: { input_tokens: 1, output_tokens: 1 } });
    yield result('Final answer', { usage: { input_tokens: 5, output_tokens: 3 } });
  });
  const outcome = await runClaudeInteractive({ prompt: 'x', queryFn, onText: chunk => chunks.push(chunk) });
  assert.deepEqual(chunks, ['Final answer']);
  assert.equal(outcome.text, 'Final answer');
  assert.equal(outcome.usage.total_tokens, 8);
});

test('missing Agent SDK support is a clear dependency error', async () => {
  const missing = new Error(`Cannot find package '${SDK_PACKAGE}' imported from cockpit-claude-interactive.cjs`);
  missing.code = 'ERR_MODULE_NOT_FOUND';
  const queryFn = () => { throw missing; };
  const outcome = await runClaudeInteractive({ prompt: 'x', queryFn });
  assert.equal(outcome.kind, 'error');
  assert.equal(outcome.error.code, 'dependency_missing');
  assert.match(outcome.error.message, /@anthropic-ai\/claude-agent-sdk/);
});

test('quota and auth failures are classified and never reported as ok', async () => {
  const quota = mockQuery(async function* () {
    yield { type: 'result', subtype: 'error_during_execution', is_error: true, result: '429 rate limit exceeded' };
  });
  const quotaOutcome = await runClaudeInteractive({ prompt: 'x', queryFn: quota });
  assert.equal(quotaOutcome.kind, 'quota');
  assert.equal(quotaOutcome.error.code, 'quota');

  const rejected = mockQuery(async function* () {
    yield { type: 'result', subtype: 'error_during_execution', is_error: true, result: '401 unauthorized' };
  });
  const rejectedOutcome = await runClaudeInteractive({ prompt: 'x', queryFn: rejected });
  assert.equal(rejectedOutcome.kind, 'rejected');
  assert.equal(rejectedOutcome.error.code, 'rejected');
});

test('a rejected rate-limit event is a quota result even without a result message', async () => {
  const queryFn = mockQuery(async function* () {
    yield { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', utilization: 1 } };
  });
  const outcome = await runClaudeInteractive({ prompt: 'x', queryFn });
  assert.equal(outcome.kind, 'quota');
  assert.equal(outcome.error.code, 'quota');
});

test('invalid mode, effort and prompt fail before the query seam is called', async () => {
  const queryFn = mockQuery(async function* () { yield result('never'); });
  const badMode = await runClaudeInteractive({ prompt: 'x', mode: 'acceptEdits', queryFn });
  assert.equal(badMode.error.code, 'invalid_mode');
  const badEffort = await runClaudeInteractive({ prompt: 'x', effort: 'extreme', queryFn });
  assert.equal(badEffort.error.code, 'invalid_effort');
  const empty = await runClaudeInteractive({ prompt: '   ', queryFn });
  assert.equal(empty.error.code, 'invalid_prompt');
  assert.equal(queryFn.calls.length, 0);
});

test('ExitPlanMode is an explicit approval interaction in plan mode', async () => {
  let permission = null;
  const queryFn = mockQuery(async function* ({ options }) {
    permission = await options.canUseTool('ExitPlanMode', { plan: 'Do the work' }, { requestId: 'toolu-plan-1' });
    yield assistant('The plan is ready.');
    yield result('The plan is ready.');
  });
  const approvals = [];
  const outcome = await runClaudeInteractive({
    prompt: 'Plan.',
    queryFn,
    onInteraction: async payload => {
      approvals.push(payload);
      return { decision: 'deny' };
    },
  });

  assert.deepEqual(permission, { behavior: 'deny', message: 'The user kept Claude in read-only plan mode.' });
  assert.equal(outcome.kind, 'ok');
  assert.deepEqual(approvals, [{
    kind: 'approval',
    provider: 'claude',
    nativeId: 'toolu-plan-1',
    action: 'ExitPlanMode',
    details: { plan: 'Do the work' },
  }]);
});

test('a cancelled question reports rejection without guessing an answer', async () => {
  const queryFn = mockQuery(async function* ({ options }) {
    await options.canUseTool('AskUserQuestion', { questions: [{ question: 'Continue?' }] });
    yield assistant('no answer');
  });
  const outcome = await runClaudeInteractive({
    prompt: 'Ask.',
    queryFn,
    onInteraction: async () => ({ decision: 'cancel' }),
  });
  assert.equal(outcome.kind, 'rejected');
  assert.equal(outcome.error.code, 'cancelled');
});

// --- Durable native sessions -------------------------------------------------

const SESSION_NEW = '3f1c9d2e-5b6a-4c7d-8e9f-0a1b2c3d4e5f';
const SESSION_RESUME = 'aa11bb22-cc33-4d44-8e55-ff6677889900';

const initSession = (model, sessionId) => ({ type: 'system', subtype: 'init', model, session_id: sessionId });
const resultWithSession = (text, sessionId, extra = {}) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: text,
  session_id: sessionId,
  ...extra,
});

test('a fresh turn publishes the CLI session id and reports it as a new session', async () => {
  const queryFn = mockQuery(async function* () {
    yield initSession('claude-opus-5', SESSION_NEW);
    yield assistant('PONG');
    yield resultWithSession('PONG', SESSION_NEW);
  });
  const seen = [];
  const outcome = await runClaudeInteractive({
    prompt: 'PING',
    queryFn,
    onSession: async (id, meta) => { seen.push([id, meta]); },
  });

  assert.equal(outcome.kind, 'ok');
  assert.equal(outcome.nativeSessionId, SESSION_NEW);
  // The backend contract is a string id first; metadata is an optional second arg.
  assert.deepEqual(seen, [[SESSION_NEW, { isNewSession: true }]]);
  const { options } = queryFn.calls[0];
  assert.equal(options.persistSession, true);
  assert.equal(Object.prototype.hasOwnProperty.call(options, 'resume'), false);
  assert.deepEqual(options.extraArgs, { 'disable-slash-commands': null });
});

test('a caller-supplied nativeSessionId is passed through as the SDK resume option', async () => {
  const queryFn = mockQuery(async function* () {
    yield initSession('claude-opus-5', SESSION_RESUME);
    yield assistant('PONG');
    yield resultWithSession('PONG', SESSION_RESUME);
  });
  const seen = [];
  const outcome = await runClaudeInteractive({
    prompt: 'PING',
    nativeSessionId: SESSION_RESUME,
    queryFn,
    onSession: async (id, meta) => { seen.push([id, meta]); },
  });

  assert.equal(outcome.kind, 'ok');
  assert.equal(outcome.nativeSessionId, SESSION_RESUME);
  assert.equal(queryFn.calls[0].options.resume, SESSION_RESUME);
  // The same id comes back for a resumed session, flagged as not new.
  assert.deepEqual(seen, [[SESSION_RESUME, { isNewSession: false }]]);
});

test('onSession is awaited before the model text that follows the session init', async () => {
  const order = [];
  const queryFn = mockQuery(async function* ({ options }) {
    assert.equal(typeof options.canUseTool, 'function');
    yield initSession('claude-opus-5', SESSION_NEW);
    yield assistant('PONG');
    yield resultWithSession('PONG', SESSION_NEW);
  });
  let releaseSession;
  const pending = runClaudeInteractive({
    prompt: 'PING',
    queryFn,
    onSession: () => new Promise(resolve => {
      order.push('session:start');
      releaseSession = () => { order.push('session:done'); resolve(); };
    }),
    onText: () => order.push('text'),
  });
  await Promise.resolve();
  await Promise.resolve();
  // The adapter reaches the awaited callback through its own microtask chain.
  for (let i = 0; i < 20 && typeof releaseSession !== 'function'; i += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(typeof releaseSession, 'function');
  releaseSession();
  const outcome = await pending;
  assert.equal(outcome.kind, 'ok');
  assert.equal(outcome.text, 'PONG');
  // The awaited callback settled before the model text was delivered.
  assert.deepEqual(order, ['session:start', 'session:done', 'text']);
});

test('an onSession callback failure fails the turn instead of dropping the handle', async () => {
  const queryFn = mockQuery(async function* () {
    yield initSession('claude-opus-5', SESSION_NEW);
    yield assistant('PONG');
    yield resultWithSession('PONG', SESSION_NEW);
  });
  const outcome = await runClaudeInteractive({
    prompt: 'PING',
    queryFn,
    onSession: async () => { throw new Error('disk full'); },
  });

  assert.equal(outcome.kind, 'error');
  assert.equal(outcome.error.code, 'session_callback_failed');
  assert.match(outcome.error.message, /disk full/);
  // The discovered id is still returned so a retry can persist it.
  assert.equal(outcome.nativeSessionId, SESSION_NEW);
  // The failure happened before the SDK stream was drained.
  assert.equal(outcome.text, '');
});

test('a nonempty invalid nativeSessionId is refused before the SDK is invoked', async () => {
  const queryFn = mockQuery(async function* () { yield resultWithSession('never', SESSION_NEW); });
  const outcome = await runClaudeInteractive({ prompt: 'PING', nativeSessionId: 'not-a-uuid', queryFn });

  assert.equal(outcome.kind, 'error');
  assert.equal(outcome.error.code, 'invalid_session_id');
  assert.equal(queryFn.calls.length, 0);
  // Nothing was started, so no handle is published back.
  assert.equal(Object.prototype.hasOwnProperty.call(outcome, 'nativeSessionId'), false);
});

test('an undefined or null nativeSessionId means a brand new session', async () => {
  for (const value of [undefined, null, '', '   ']) {
    const queryFn = mockQuery(async function* () {
      yield initSession('claude-opus-5', SESSION_NEW);
      yield assistant('PONG');
      yield resultWithSession('PONG', SESSION_NEW);
    });
    const outcome = await runClaudeInteractive({ prompt: 'PING', nativeSessionId: value, queryFn });
    assert.equal(outcome.kind, 'ok', `nativeSessionId=${JSON.stringify(value)}`);
    assert.equal(Object.prototype.hasOwnProperty.call(queryFn.calls[0].options, 'resume'), false);
    assert.equal(outcome.nativeSessionId, SESSION_NEW);
  }
});

test('a resumed session that reports a different session id fails instead of silently forking', async () => {
  const other = '99999999-8888-4777-a666-555544443333';
  const queryFn = mockQuery(async function* () {
    yield initSession('claude-opus-5', other);
    yield assistant('PONG');
    yield resultWithSession('PONG', other);
  });
  const outcome = await runClaudeInteractive({ prompt: 'PING', nativeSessionId: SESSION_RESUME, queryFn });

  assert.equal(queryFn.calls[0].options.resume, SESSION_RESUME);
  assert.equal(outcome.kind, 'error');
  assert.equal(outcome.error.code, 'session_mismatch');
  assert.match(outcome.error.message, /different session id/);
  // The stored handle is echoed back, never the forked id.
  assert.equal(outcome.nativeSessionId, SESSION_RESUME);
});

test('a differing id in the result message is also a resume mismatch', async () => {
  const other = 'abcdef01-2345-4678-89ab-cdef01234567';
  const queryFn = mockQuery(async function* () {
    yield initSession('claude-opus-5', SESSION_RESUME);
    yield assistant('PONG');
    yield resultWithSession('PONG', other);
  });
  const outcome = await runClaudeInteractive({ prompt: 'PING', nativeSessionId: SESSION_RESUME, queryFn });

  assert.equal(outcome.kind, 'error');
  assert.equal(outcome.error.code, 'session_mismatch');
  assert.equal(outcome.nativeSessionId, SESSION_RESUME);
});

test('the session id is captured from the result message when the init message is absent', async () => {
  const queryFn = mockQuery(async function* () {
    yield assistant('PONG');
    yield resultWithSession('PONG', SESSION_NEW);
  });
  const seen = [];
  const outcome = await runClaudeInteractive({
    prompt: 'PING',
    queryFn,
    onSession: async id => { seen.push(id); },
  });

  assert.equal(outcome.kind, 'ok');
  assert.equal(outcome.nativeSessionId, SESSION_NEW);
  assert.deepEqual(seen, [SESSION_NEW]);
});

test('a run that never reaches a session publishes no nativeSessionId', async () => {
  const queryFn = mockQuery(async function* () { yield result('never'); });
  const bad = await runClaudeInteractive({ prompt: '   ', queryFn });
  assert.equal(bad.error.code, 'invalid_prompt');
  assert.equal(Object.prototype.hasOwnProperty.call(bad, 'nativeSessionId'), false);

  const missing = new Error(`Cannot find package '${SDK_PACKAGE}' imported from x`);
  missing.code = 'ERR_MODULE_NOT_FOUND';
  const failed = await runClaudeInteractive({ prompt: 'x', queryFn: () => { throw missing; } });
  assert.equal(failed.error.code, 'dependency_missing');
  assert.equal(Object.prototype.hasOwnProperty.call(failed, 'nativeSessionId'), false);
});

test('an error result still publishes the session id the CLI reported', async () => {
  const queryFn = mockQuery(async function* () {
    yield initSession('claude-opus-5', SESSION_NEW);
    yield { type: 'result', subtype: 'error_during_execution', is_error: true,
      result: '429 rate limit exceeded', session_id: SESSION_NEW };
  });
  const outcome = await runClaudeInteractive({ prompt: 'x', queryFn });

  assert.equal(outcome.kind, 'quota');
  assert.equal(outcome.nativeSessionId, SESSION_NEW);
});

// --- Content-free live trajectory telemetry ----------------------------------

const frame = event => ({ type: 'stream_event', event });
const stream = (index, contentBlock) => frame({ type: 'content_block_start', index, content_block: contentBlock });
const streamStop = index => frame({ type: 'content_block_stop', index });
const streamDelta = (index, text) => frame({
  type: 'content_block_delta', index, delta: { type: 'text_delta', text },
});
// The SDK's real tool completion: a user message carrying a `tool_result` block.
const toolResult = (toolUseId, text, isError = false) => ({
  type: 'user',
  message: {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: toolUseId, content: text, ...(isError ? { is_error: true } : {}) }],
  },
});
const rateLimit = info => ({ type: 'rate_limit_event', rate_limit_info: info });
// A completed assistant message that carries a tool_use block with its full input (a streamed block
// start often arrives with `input: {}`).
const assistantTool = (name, id, input) => ({
  type: 'assistant',
  message: { model: 'claude-opus-5', content: [{ type: 'text', text: 'working' }, { type: 'tool_use', id, name, input }] },
});

// Every raw adapter event carries this fixed key set; the three chat-only fields stay present as
// null when the provider event did not ground them.
const EVENT_KEYS = ['seq', 'phase', 'at', 'elapsedMs', 'heartbeat', 'model', 'tool',
  'summary', 'detail', 'parentId', 'providerUsage', 'outcome'];
const TOOL_KEYS = ['name', 'id', 'status'];

/** Every key reachable in one event, so a new field can never pass unnoticed. */
function keysOf(event, keys = new Set(), depth = 0) {
  if (depth > 4 || event === null || typeof event !== 'object') return keys;
  for (const [key, child] of Object.entries(event)) {
    keys.add(key);
    keysOf(child, keys, depth + 1);
  }
  return keys;
}

test('a run publishes a live starting-to-completed lifecycle and completes a tool on its real result', async () => {
  const seen = [];
  const queryFn = mockQuery(async function* () {
    yield frame({ type: 'message_start', message: { model: 'claude-opus-5' } });
    yield stream(0, { type: 'text' });
    yield stream(1, { type: 'tool_use', id: 'toolu_01', name: 'Read', input: { file_path: '/etc/shadow' } });
    // `content_block_stop` only ends the tool *input* stream; it is NOT a completion.
    yield streamStop(1);
    yield streamDelta(0, 'SECRET-ASSISTANT-TEXT');
    yield assistant('SECRET-ASSISTANT-TEXT', { model: 'claude-opus-5' });
    // The real completion arrives as a user tool_result.
    yield toolResult('toolu_01', 'read 3 lines');
    yield result('SECRET-ASSISTANT-TEXT');
  });

  const outcome = await runClaudeInteractive({
    prompt: 'SECRET-PROMPT-TEXT',
    queryFn,
    onTrajectory: event => seen.push(event),
  });

  assert.equal(outcome.kind, 'ok');
  assert.deepEqual(seen.map(event => event.phase),
    ['starting', 'thinking', 'thinking', 'tool', 'tool', 'completed']);
  assert.deepEqual(seen.map(event => event.seq), [1, 2, 3, 4, 5, 6]);
  // Start comes from the tool_use block; end comes from the real tool_result, not the block stop.
  assert.deepEqual(seen[3].tool, { name: 'Read', id: 'toolu_01', status: 'start' });
  assert.deepEqual(seen[4].tool, { name: 'Read', id: 'toolu_01', status: 'end' });
  // The completion carries a bounded, scrubbed result preview; the tool input never does.
  assert.equal(seen[4].detail, 'read 3 lines');
  assert.equal(seen[3].detail, null);
  for (const event of seen) {
    assert.deepEqual(Object.keys(event), EVENT_KEYS);
    assert.equal(TRAJECTORY_PHASES.includes(event.phase), true);
    assert.equal(Number.isSafeInteger(event.at) && event.at > 0, true);
    assert.equal(Number.isSafeInteger(event.elapsedMs) && event.elapsedMs >= 0, true);
    assert.equal(typeof event.heartbeat, 'boolean');
    if (!event.tool) assert.equal(event.tool, null);
    assert.equal(event.outcome === null || event.phase === 'completed', true);
  }
  assert.equal(seen[0].outcome, null);
  assert.equal(seen[5].outcome, 'ok');
  assert.equal(seen[5].model, 'claude-opus-5');
  // No prompt, assistant text, tool input, path or raw SDK message ever appears.
  const payload = JSON.stringify(seen);
  for (const forbidden of ['SECRET-PROMPT-TEXT', 'SECRET-ASSISTANT-TEXT', '/etc/shadow',
    'file_path', 'content_block', 'input', 'prompt', 'system', 'session_id', 'usage']) {
    assert.equal(payload.includes(forbidden), false, `trajectory must not leak ${forbidden}`);
  }
  const keys = new Set();
  for (const event of seen) keysOf(event, keys);
  assert.deepEqual([...keys].sort(), [...EVENT_KEYS, ...TOOL_KEYS].sort());
});

test('a tool only completes when a real tool_result arrives, never on content_block_stop', async () => {
  const seen = [];
  const queryFn = mockQuery(async function* () {
    yield stream(0, { type: 'tool_use', id: 'toolu_a', name: 'Grep' });
    yield streamStop(0);
    yield assistant('partial', { model: 'claude-opus-5' });
    // The run ends with no tool_result: the tool honestly stays at its start.
    yield result('partial');
  });
  const outcome = await runClaudeInteractive({ prompt: 'x', queryFn, onTrajectory: e => seen.push(e) });

  assert.equal(outcome.kind, 'ok');
  const toolEvents = seen.filter(event => event.tool);
  assert.equal(toolEvents.length, 1);
  assert.deepEqual(toolEvents[0].tool, { name: 'Grep', id: 'toolu_a', status: 'start' });
  assert.equal(seen.some(event => event.tool?.status === 'end'), false);
});

test('a failing tool_result completes the tool with an error status', async () => {
  const seen = [];
  const queryFn = mockQuery(async function* () {
    yield stream(0, { type: 'tool_use', id: 'toolu_b', name: 'Read' });
    yield toolResult('toolu_b', 'permission denied', true);
    yield assistant('done');
    yield result('done');
  });
  const outcome = await runClaudeInteractive({ prompt: 'x', queryFn, onTrajectory: e => seen.push(e) });

  assert.equal(outcome.kind, 'ok');
  assert.deepEqual(seen.find(event => event.tool)?.tool, { name: 'Read', id: 'toolu_b', status: 'start' });
  assert.deepEqual(seen.filter(event => event.tool)[1].tool, { name: 'Read', id: 'toolu_b', status: 'error' });
});

test('the requested model is never published as a verified model', async () => {
  const seen = [];
  const queryFn = mockQuery(async function* () {
    // The caller asks for fable; the stream reports opus. Only the stream is fact.
    yield frame({ type: 'message_start', message: { model: 'claude-opus-5' } });
    yield assistant('hi', { model: 'claude-opus-5' });
    yield result('hi');
  });
  await runClaudeInteractive({
    prompt: 'x', model: 'claude-fable-5-1', queryFn, onTrajectory: e => seen.push(e),
  });

  assert.equal(seen[0].phase, 'starting');
  assert.equal(seen[0].model, null, 'the requested model must not be published as verified');
  assert.equal(seen.some(event => event.model === 'claude-fable-5-1'), false);
  assert.equal(seen[seen.length - 1].model, 'claude-opus-5');
});

test('a tool-result preview is bounded and scrubbed of credentials', async () => {
  const seen = [];
  const huge = `head ${'x'.repeat(5000)} tail`;
  const queryFn = mockQuery(async function* () {
    yield stream(0, { type: 'tool_use', id: 'toolu_s', name: 'Read' });
    yield toolResult('toolu_s', `Authorization: Bearer sk-abcdef0123456789abcdef\napi_key=supersecret\npassword: hunter2\n${huge}`);
    yield assistant('done');
    yield result('done');
  });
  await runClaudeInteractive({ prompt: 'x', queryFn, onTrajectory: e => seen.push(e) });

  const detail = seen.find(event => event.tool?.status === 'end').detail;
  assert.ok(detail.length <= TRAJECTORY_DETAIL_LIMIT, 'the preview is bounded');
  assert.equal(detail.includes('supersecret'), false);
  assert.equal(detail.includes('hunter2'), false);
  assert.equal(detail.includes('abcdef0123456789abcdef'), false);
  assert.match(detail, /\[redacted\]/);
  // The chat-only limits are exported for the consumer's own ring-buffer policy.
  assert.equal(TRAJECTORY_SUMMARY_LIMIT, 300);
  assert.equal(TRAJECTORY_DETAIL_LIMIT, 2000);
  assert.equal(TRAJECTORY_PARENT_LIMIT, 128);
});

test('tool names and ids are normalized tokens so a path or free text becomes null', async () => {
  const seen = [];
  const queryFn = mockQuery(async function* () {
    yield stream(0, { type: 'tool_use', id: '/home/kristian/.ssh/id_ed25519', name: 'Read; rm -rf /' });
    yield streamStop(0);
    yield stream(1, { type: 'tool_use', id: 'toolu_02', name: 'mcp__filesystem__read_file' });
    yield streamStop(1);
    yield assistant('done');
    yield result('done');
  });
  const outcome = await runClaudeInteractive({ prompt: 'x', queryFn, onTrajectory: e => seen.push(e) });

  assert.equal(outcome.kind, 'ok');
  assert.deepEqual(seen.find(event => event.tool?.status === 'start').tool,
    { name: null, id: null, status: 'start' });
  assert.deepEqual(seen.filter(event => event.tool?.name === 'mcp__filesystem__read_file').map(e => e.tool.id),
    ['toolu_02']);
  assert.equal(JSON.stringify(seen).includes('id_ed25519'), false);
});

test('an inactivity tick publishes a bounded running heartbeat and reuses the model', async () => {
  const seen = [];
  let clock = 0;
  const queryFn = mockQuery(async function* () {
    yield init('claude-opus-5');
    yield frame({ type: 'message_start' });
    clock += TRAJECTORY_HEARTBEAT_MS + 1;
    yield streamDelta(0, 'chunk');
    clock += 5;
    yield streamDelta(0, 'chunk');
    yield assistant('chunk');
    yield result('chunk');
  });
  const outcome = await runClaudeInteractive({
    prompt: 'x',
    queryFn,
    now: () => clock,
    onTrajectory: event => seen.push(event),
  });

  assert.equal(outcome.kind, 'ok');
  const heartbeats = seen.filter(event => event.heartbeat);
  // Only the frame that arrived a full heartbeat after the previous event ticks.
  assert.deepEqual(heartbeats.map(event => event.phase), ['running']);
  assert.equal(heartbeats[0].seq > 1, true);
  assert.equal(heartbeats[0].at, TRAJECTORY_HEARTBEAT_MS + 1);
  assert.equal(heartbeats[0].model, 'claude-opus-5');
  assert.equal(seen[seen.length - 1].phase, 'completed');
  assert.equal(seen[seen.length - 1].elapsedMs, TRAJECTORY_HEARTBEAT_MS + 6);
});

test('a quiet stretch between SDK messages still ticks a heartbeat without a timer', async () => {
  const seen = [];
  let clock = 0;
  const queryFn = mockQuery(async function* () {
    yield init('claude-opus-5');
    clock += TRAJECTORY_HEARTBEAT_MS * 4;
    yield assistant('slow turn');
    yield result('slow turn');
  });
  const outcome = await runClaudeInteractive({
    prompt: 'x',
    queryFn,
    now: () => clock,
    onTrajectory: event => seen.push(event),
  });

  assert.equal(outcome.kind, 'ok');
  assert.deepEqual(seen.map(event => event.phase), ['starting', 'running', 'thinking', 'completed']);
  assert.equal(seen[1].heartbeat, true);
  assert.equal(seen[1].at, TRAJECTORY_HEARTBEAT_MS * 4);
  assert.equal(seen[2].heartbeat, false);
  // The heartbeat is a frame-driven observation; nothing is scheduled.
  assert.equal(seen.filter(event => event.heartbeat).length, 1);
});

test('a question publishes waiting then running without exposing the question or answer', async () => {
  const seen = [];
  const queryFn = mockQuery(async function* ({ options }) {
    await options.canUseTool('AskUserQuestion', {
      questions: [{ question: 'SECRET-QUESTION', header: 'H', options: [{ label: 'Postgres' }] }],
    }, { requestId: 'toolu_q' });
    yield assistant('answered');
    yield result('answered');
  });
  const outcome = await runClaudeInteractive({
    prompt: 'x',
    queryFn,
    onInteraction: async () => ({ answers: { q1: 'Postgres' } }),
    onTrajectory: event => seen.push(event),
  });

  assert.equal(outcome.kind, 'ok');
  assert.deepEqual(seen.map(event => event.phase), ['starting', 'waiting', 'running', 'thinking', 'completed']);
  assert.equal(JSON.stringify(seen).includes('SECRET-QUESTION'), false);
  assert.equal(JSON.stringify(seen).includes('Postgres'), false);
});

test('a trajectory callback failure can never fail the run', async () => {
  const chunks = [];
  const queryFn = mockQuery(async function* () {
    yield frame({ type: 'message_start' });
    yield stream(0, { type: 'tool_use', id: 'toolu_03', name: 'Grep' });
    yield streamStop(0);
    yield assistant('ANSWER');
    yield result('ANSWER');
  });

  const thrown = await runClaudeInteractive({
    prompt: 'x',
    queryFn,
    onText: chunk => chunks.push(chunk),
    onTrajectory: () => { throw new Error('telemetry exploded'); },
  });
  assert.equal(thrown.kind, 'ok');
  assert.equal(thrown.text, 'ANSWER');
  assert.deepEqual(chunks, ['ANSWER']);

  const rejected = await runClaudeInteractive({
    prompt: 'x',
    queryFn,
    onTrajectory: async () => { throw new Error('telemetry rejected'); },
  });
  assert.equal(rejected.kind, 'ok');
  assert.equal(rejected.text, 'ANSWER');
  // Let any escaped rejection surface: the suite fails on an unhandled one.
  await new Promise(resolve => setImmediate(resolve));
});

test('a non-function onTrajectory is ignored and a long run keeps publishing past 100 events', async () => {
  const queryFn = mockQuery(async function* () { yield assistant('A'); yield result('A'); });
  for (const value of [undefined, null, 'events', 7, {}]) {
    const outcome = await runClaudeInteractive({ prompt: 'x', queryFn, onTrajectory: value });
    assert.equal(outcome.kind, 'ok', `onTrajectory=${JSON.stringify(value)}`);
  }

  const seen = [];
  const flood = mockQuery(async function* () {
    // Well past the consumer ring buffer's 100 rows and the old emitter cap: the emitter must not
    // stop publishing, the consumer keeps the newest rows.
    for (let i = 0; i < 260; i += 1) yield frame({ type: 'message_start' });
    yield assistant('A');
    yield result('A');
  });
  const outcome = await runClaudeInteractive({ prompt: 'x', queryFn: flood, onTrajectory: e => seen.push(e) });
  assert.equal(outcome.kind, 'ok');
  // 260 message_start frames + starting + completed.
  assert.equal(seen.length, 262);
  assert.ok(seen.length > 100, 'a long run keeps publishing past 100 events');
  assert.deepEqual(seen.map(event => event.seq), seen.map((_, index) => index + 1));
  assert.equal(seen[0].phase, 'starting');
  assert.equal(seen[seen.length - 1].phase, 'completed');
  assert.equal(seen[seen.length - 1].outcome, 'ok');
});

test('a rate_limit_event surfaces paid credits only from the explicit overage booleans', async () => {
  const seen = [];
  const queryFn = mockQuery(async function* () {
    // The native Claude executable reports `utilization` as a 0..1 fraction, not 0..100.
    yield rateLimit({ status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.425,
      resetsAt: 1893456000, isUsingOverage: true, overageStatus: 'allowed', overageInUse: false });
    yield assistant('ok');
    yield result('ok');
  });
  await runClaudeInteractive({ prompt: 'x', queryFn, onTrajectory: event => seen.push(event) });

  const usage = seen.find(event => event.providerUsage);
  assert.equal(usage.phase, 'running');
  assert.equal(usage.summary, 'Using usage credits');
  assert.deepEqual(usage.providerUsage, {
    status: 'allowed_warning', limitType: 'five_hour', usageMode: 'credits',
    usedPercent: 42.5, resetsAt: 1893456000000,
  });
  assert.deepEqual(Object.keys(usage.providerUsage).sort(),
    ['limitType', 'resetsAt', 'status', 'usageMode', 'usedPercent']);
});

test('false means included and an omitted pair stays unknown, never credits', async () => {
  const seen = [];
  const queryFn = mockQuery(async function* () {
    yield rateLimit({ status: 'allowed', rateLimitType: 'overage', overageInUse: false });
    yield rateLimit({ status: 'allowed', rateLimitType: 'seven_day_overage_included' });
    yield rateLimit({ status: 'allowed', isUsingOverage: false, overageInUse: false });
    yield assistant('ok');
    yield result('ok');
  });
  await runClaudeInteractive({ prompt: 'x', queryFn, onTrajectory: event => seen.push(event) });

  const modes = seen.filter(event => event.providerUsage).map(event => event.providerUsage.usageMode);
  assert.deepEqual(modes, ['included', 'unknown', 'included']);
  // The paid-credit label is never surfaced for an included or unknown turn.
  assert.equal(seen.some(event => event.summary === 'Using usage credits'), false);
});

test('overageStatus and the overage-included limit type never imply paid credits', async () => {
  const seen = [];
  const queryFn = mockQuery(async function* () {
    // `allowed` overage status and `seven_day_overage_included` name the included Fable allowance,
    // not actual paid use, so with no explicit boolean this stays unknown.
    yield rateLimit({ status: 'allowed', overageStatus: 'allowed', rateLimitType: 'seven_day_overage_included' });
    yield assistant('ok');
    yield result('ok');
  });
  await runClaudeInteractive({ prompt: 'x', queryFn, onTrajectory: event => seen.push(event) });

  const usage = seen.find(event => event.providerUsage);
  assert.equal(usage.providerUsage.usageMode, 'unknown');
  assert.equal(usage.providerUsage.limitType, 'seven_day_overage_included');
  assert.equal(seen.some(event => event.summary === 'Using usage credits'), false);
});

test('the 0..1 fraction maps to percent and an out-of-range value is omitted, never scaled', async () => {
  const seen = [];
  const queryFn = mockQuery(async function* () {
    yield rateLimit({ status: 'allowed', isUsingOverage: true, utilization: 150 });
    yield rateLimit({ status: 'allowed', isUsingOverage: true, utilization: -1 });
    yield rateLimit({ status: 'allowed', isUsingOverage: true, utilization: 'lots' });
    yield rateLimit({ status: 'allowed', isUsingOverage: true, utilization: 0 });
    yield rateLimit({ status: 'allowed', isUsingOverage: true, utilization: 0.85 });
    yield rateLimit({ status: 'allowed', isUsingOverage: true, utilization: 1 });
    yield assistant('ok');
    yield result('ok');
  });
  await runClaudeInteractive({ prompt: 'x', queryFn, onTrajectory: event => seen.push(event) });

  const usages = seen.filter(event => event.providerUsage).map(event => event.providerUsage);
  assert.equal('usedPercent' in usages[0], false);
  assert.equal('usedPercent' in usages[1], false);
  assert.equal('usedPercent' in usages[2], false);
  assert.equal(usages[3].usedPercent, 0);
  assert.equal(usages[4].usedPercent, 85);
  assert.equal(usages[5].usedPercent, 100);
});

test('an already-millisecond resetsAt passes through unchanged', async () => {
  const seen = [];
  const queryFn = mockQuery(async function* () {
    yield rateLimit({ status: 'allowed', resetsAt: 1893456000000 });
    yield assistant('ok');
    yield result('ok');
  });
  await runClaudeInteractive({ prompt: 'x', queryFn, onTrajectory: event => seen.push(event) });

  const usage = seen.find(event => event.providerUsage).providerUsage;
  assert.equal(usage.resetsAt, 1893456000000);
});

test('a later allowed status clears an earlier rejection so a successful result is not quota', async () => {
  const seen = [];
  const queryFn = mockQuery(async function* () {
    yield rateLimit({ status: 'rejected', utilization: 1 });
    yield rateLimit({ status: 'allowed', utilization: 0.85 });
    yield assistant('ok');
    yield result('ok');
  });
  const outcome = await runClaudeInteractive({ prompt: 'x', queryFn, onTrajectory: event => seen.push(event) });

  assert.equal(outcome.kind, 'ok');
  assert.equal(seen[seen.length - 1].outcome, 'ok');
});

test('the billing evidence carries only the bounded allowlist, never the raw rate-limit payload', async () => {
  const seen = [];
  const queryFn = mockQuery(async function* () {
    yield rateLimit({ status: 'rejected', rateLimitType: 'overage', isUsingOverage: true,
      overageResetsAt: 111, overageDisabledReason: 'out_of_credits', limitScope: 'group_pool',
      errorCode: 'credits_required', canUserPurchaseCredits: true, hasChargeableSavedPaymentMethod: true,
      surpassedThreshold: 0.9, overageStatus: 'rejected' });
    yield assistant('limited');
    yield result('limited');
  });
  const outcome = await runClaudeInteractive({ prompt: 'x', queryFn, onTrajectory: event => seen.push(event) });

  assert.equal(outcome.kind, 'quota');
  const payload = JSON.stringify(seen);
  for (const forbidden of ['canUserPurchaseCredits', 'hasChargeableSavedPaymentMethod', 'overageDisabledReason',
    'out_of_credits', 'credits_required', 'limitScope', 'group_pool', 'overageResetsAt', 'surpassedThreshold']) {
    assert.equal(payload.includes(forbidden), false, `the raw payload key ${forbidden} must not leak`);
  }
  const usage = seen.find(event => event.providerUsage).providerUsage;
  assert.deepEqual(usage, { status: 'rejected', limitType: 'overage', usageMode: 'credits' });
});

test('a completed assistant tool_use grounds a short Read/Bash label for an already-seen tool', async () => {
  const seen = [];
  const queryFn = mockQuery(async function* () {
    // The streamed block start carries empty input, so no label is known yet.
    yield stream(1, { type: 'tool_use', id: 'toolu_read', name: 'Read', input: {} });
    yield stream(2, { type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: {} });
    // The completed assistant message carries the full, allowlisted input.
    yield assistantTool('Read', 'toolu_read', { file_path: 'agent_core/router.py', limit: 5, content: 'SECRET-FULL-ARG' });
    yield assistantTool('Bash', 'toolu_bash', { command: 'rg -n router agent_core' });
    yield toolResult('toolu_read', 'ok');
    yield toolResult('toolu_bash', 'ok');
    yield result('done');
  });
  await runClaudeInteractive({ prompt: 'x', queryFn, onTrajectory: event => seen.push(event) });

  const readEvents = seen.filter(event => event.tool && event.tool.id === 'toolu_read');
  // start (stream) -> grounded update (same id, no status) -> end (tool_result).
  assert.deepEqual(readEvents.map(event => event.tool.status), ['start', null, 'end']);
  const readUpdate = readEvents.find(event => event.tool.status === null);
  assert.equal(readUpdate.summary, 'Read agent_core/router.py');
  const bashUpdate = seen.find(event => event.tool && event.tool.id === 'toolu_bash' && event.tool.status === null);
  assert.equal(bashUpdate.summary, 'Bash rg -n router agent_core');
  // Only the allowlisted scalar field is read: an arbitrary extra argument never leaks.
  assert.equal(JSON.stringify(seen).includes('SECRET-FULL-ARG'), false);
  // Completion timing is unchanged: the end events still come from the tool_result, in order.
  assert.deepEqual(seen.filter(event => event.tool && event.tool.status === 'end').map(event => event.tool.id),
    ['toolu_read', 'toolu_bash']);
});

test('a credential-file operation or a Task prompt is never surfaced as a summary', async () => {
  const seen = [];
  const queryFn = mockQuery(async function* () {
    yield stream(1, { type: 'tool_use', id: 'toolu_key', name: 'Read', input: {} });
    yield stream(2, { type: 'tool_use', id: 'toolu_env', name: 'Bash', input: {} });
    yield stream(3, { type: 'tool_use', id: 'toolu_task', name: 'Task', input: {} });
    yield assistantTool('Read', 'toolu_key', { file_path: '/home/kristian/.ssh/id_ed25519' });
    yield assistantTool('Bash', 'toolu_env', { command: 'cat .env.local' });
    yield assistantTool('Task', 'toolu_task', { prompt: 'SECRET-SUBAGENT-PROMPT', description: 'x' });
    yield toolResult('toolu_key', 'ok');
    yield result('ok');
  });
  await runClaudeInteractive({ prompt: 'x', queryFn, onTrajectory: event => seen.push(event) });

  // No update event (status null) was published for any of the three.
  assert.equal(seen.some(event => event.tool && event.tool.status === null), false);
  const payload = JSON.stringify(seen);
  assert.equal(payload.includes('id_ed25519'), false);
  assert.equal(payload.includes('.env.local'), false);
  assert.equal(payload.includes('SECRET-SUBAGENT-PROMPT'), false);
});

test('quoted, env-prefixed, JWT and private-key secrets are redacted inside a tool-result preview', async () => {
  const seen = [];
  const queryFn = mockQuery(async function* () {
    yield stream(0, { type: 'tool_use', id: 'toolu_s', name: 'Read' });
    yield toolResult('toolu_s', [
      '{"access_token":"json-quoted-secret"}',
      "authorization: 'Bearer quoted-token'",
      'ANTHROPIC_API_KEY=sk-ant-aaaaaaaaaaaaaaaa',
      'DEEPSEEK_API_KEY=deepseek-raw-secret',
      'token: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijkl',
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      'SECRETKEYBODY',
      '-----END OPENSSH PRIVATE KEY-----',
      'ordinary output line',
    ].join('\n'));
    yield assistant('done');
    yield result('done');
  });
  await runClaudeInteractive({ prompt: 'x', queryFn, onTrajectory: event => seen.push(event) });

  const detail = seen.find(event => event.tool?.status === 'end').detail;
  const payload = JSON.stringify(seen);
  for (const secret of ['json-quoted-secret', 'quoted-token', 'sk-ant-aaaaaaaaaaaaaaaa', 'deepseek-raw-secret',
    'eyJhbGciOiJIUzI1NiJ9', 'SECRETKEYBODY', 'PRIVATE KEY']) {
    assert.equal(payload.includes(secret), false, `${secret} must be redacted`);
  }
  // Normal, non-secret output is still visible.
  assert.match(detail, /ordinary output line/);
});

test('the completed event carries the run outcome and a validation failure publishes nothing', async () => {
  const quota = [];
  const quotaFn = mockQuery(async function* () {
    yield { type: 'result', subtype: 'error_during_execution', is_error: true, result: '429 rate limit exceeded' };
  });
  const quotaOutcome = await runClaudeInteractive({ prompt: 'x', queryFn: quotaFn, onTrajectory: e => quota.push(e) });
  assert.equal(quotaOutcome.kind, 'quota');
  assert.deepEqual(quota.map(event => event.phase), ['starting', 'completed']);
  assert.equal(quota[1].outcome, 'quota');

  const denied = [];
  const deniedFn = mockQuery(async function* ({ options }) {
    await options.canUseTool('Write', { file_path: '/tmp/x', content: 'SECRET' }, {});
    yield assistant('I will only plan.');
    yield result('I will only plan.');
  });
  const deniedOutcome = await runClaudeInteractive({ prompt: 'x', queryFn: deniedFn, onTrajectory: e => denied.push(e) });
  assert.equal(deniedOutcome.kind, 'rejected');
  assert.equal(denied[denied.length - 1].outcome, 'rejected');
  assert.equal(JSON.stringify(denied).includes('SECRET'), false);

  const missing = new Error(`Cannot find package '${SDK_PACKAGE}' imported from x`);
  missing.code = 'ERR_MODULE_NOT_FOUND';
  const broken = [];
  const brokenOutcome = await runClaudeInteractive({
    prompt: 'x', queryFn: () => { throw missing; }, onTrajectory: e => broken.push(e),
  });
  assert.equal(brokenOutcome.error.code, 'dependency_missing');
  assert.deepEqual(broken.map(event => event.phase), ['starting', 'completed']);
  assert.equal(broken[1].outcome, 'error');

  const rejected = [];
  const invalidOutcome = await runClaudeInteractive({
    prompt: '   ', queryFn: quotaFn, onTrajectory: e => rejected.push(e),
  });
  assert.equal(invalidOutcome.error.code, 'invalid_prompt');
  assert.deepEqual(rejected, []);
});

/* ------------------------------------------------------------------ *
 * Control-only plan rate-limit probe (readClaudeRateLimits)
 * ------------------------------------------------------------------ */

const RATE_LIMITS = Object.freeze({
  five_hour: { utilization: 12, resets_at: '2026-09-11T13:00:00.000Z' },
  seven_day: { utilization: 40, resets_at: '2026-09-18T00:00:00.000Z' },
  model_scoped: [{ display_name: 'Fable', utilization: 55, resets_at: '2026-09-18T00:00:00.000Z' }],
  extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1200, utilization: 24, currency: 'usd' },
});

/**
 * Scripted SDK seam for the usage probe. It records the options and, on the
 * first `next()` of the prompted iterable, records whether that iterable ever
 * produced a value while the usage control was still in flight.
 */
function probeQuery(usage) {
  const calls = [];
  const queryFn = ({ prompt, options }) => {
    const call = { prompt, options, closed: false, yieldedWhileProbing: null };
    calls.push(call);
    const iterator = typeof prompt?.[Symbol.asyncIterator] === 'function'
      ? prompt[Symbol.asyncIterator]() : null;
    call.iterator = iterator;
    let settled = false;
    if (iterator) iterator.next().then(() => { settled = true; }, () => { settled = true; });
    const query = { close() { call.closed = true; } };
    if (usage) {
      query[USAGE_CONTROL_METHOD] = async () => {
        await new Promise(resolve => setImmediate(resolve));
        call.yieldedWhileProbing = settled;
        return usage();
      };
    }
    return query;
  };
  queryFn.calls = calls;
  return queryFn;
}

test('the usage probe issues only the SDK usage control and never sends a prompt or a model', async () => {
  const queryFn = probeQuery(() => ({ rate_limits_available: true, rate_limits: RATE_LIMITS }));
  const outcome = await readClaudeRateLimits({ executable: 'C:\\claude.exe', queryFn, timeoutMs: 500 });

  assert.deepEqual(outcome, { ok: true, rateLimitsAvailable: true, rateLimits: RATE_LIMITS });
  assert.equal(queryFn.calls.length, 1);
  const { options } = queryFn.calls[0];
  // Zero tools, MCP servers, hooks, agents and settings; no session persistence.
  assert.deepEqual(options.tools, []);
  assert.deepEqual(options.allowedTools, []);
  assert.deepEqual(options.mcpServers, {});
  assert.deepEqual(options.hooks, {});
  assert.deepEqual(options.agents, {});
  assert.deepEqual(options.settingSources, []);
  assert.equal(options.strictMcpConfig, true);
  assert.equal(options.persistSession, false);
  assert.equal(options.pathToClaudeCodeExecutable, 'C:\\claude.exe');
  // No model, prompt, env or API key ever reaches the SDK: no inference is requested.
  for (const absent of ['model', 'env', 'apiKey', 'systemPrompt', 'resume', 'sessionId']) {
    assert.equal(Object.prototype.hasOwnProperty.call(options, absent), false, `${absent} must be absent`);
  }
  assert.equal(options.canUseTool('Bash', {}, {}).behavior, 'deny');

  // The prompt pump was still waiting while the control call was in flight, so
  // no user message (and therefore no model turn) was ever produced.
  assert.equal(queryFn.calls[0].yieldedWhileProbing, false);
  // The owned process is closed and aborted on exit.
  assert.equal(queryFn.calls[0].closed, true);
  assert.equal(options.abortController.signal.aborted, true);
  assert.equal(USAGE_PROBE_TIMEOUT_MS, 12000);
  assert.equal(USAGE_PROBE_TIMEOUT_CEILING_MS, 15000);
});

test('the usage probe times out on its own ceiling and still closes the owned process', async () => {
  const queryFn = probeQuery(() => new Promise(() => { /* never settles */ }));
  const outcome = await readClaudeRateLimits({ executable: 'C:\\claude.exe', queryFn, timeoutMs: 30 });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, 'timeout');
  assert.match(outcome.message, /30 ms/);
  assert.equal(queryFn.calls[0].closed, true, 'a timeout never leaks the CLI process');
  assert.equal(queryFn.calls[0].options.abortController.signal.aborted, true);
});

test('a missing or renamed usage control is reported honestly, never faked', async () => {
  const queryFn = probeQuery(null); // query without the experimental usage method
  const outcome = await readClaudeRateLimits({ executable: 'C:\\claude.exe', queryFn, timeoutMs: 30 });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, 'usage_api_unavailable');
  assert.equal('rateLimits' in outcome, false, 'no limit is invented for an older SDK');
  assert.equal(queryFn.calls[0].closed, true);
  assert.equal(queryFn.calls[0].options.abortController.signal.aborted, true);
});

test('an unavailable plan keeps ok:true with null limits instead of a fabricated window', async () => {
  const unavailable = probeQuery(() => ({ rate_limits_available: false, rate_limits: null }));
  assert.deepEqual(await readClaudeRateLimits({ executable: 'C:\\claude.exe', queryFn: unavailable }),
    { ok: true, rateLimitsAvailable: false, rateLimits: null });

  // Available but a null payload is treated the same way: unavailable, not zero.
  const nulled = probeQuery(() => ({ rate_limits_available: true, rate_limits: null }));
  assert.deepEqual(await readClaudeRateLimits({ executable: 'C:\\claude.exe', queryFn: nulled }),
    { ok: true, rateLimitsAvailable: false, rateLimits: null });
});

test('the usage probe never substitutes an API key or leaks a credential', async () => {
  const secret = 'sk-ant-secret-abcdef0123456789';
  const saved = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = secret;
  try {
    const queryFn = probeQuery(() => ({ rate_limits_available: true, rate_limits: RATE_LIMITS }));
    const outcome = await readClaudeRateLimits({ executable: 'C:\\claude.exe', queryFn });
    assert.equal(outcome.ok, true);
    const { options } = queryFn.calls[0];
    assert.equal(Object.prototype.hasOwnProperty.call(options, 'env'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(options, 'apiKey'), false);
    assert.equal(JSON.stringify(outcome).includes(secret), false);
    // A failure message is bounded text, never a credential or a raw payload.
    const failing = probeQuery(() => { throw new Error(`Bearer ${secret} rejected`); });
    const failed = await readClaudeRateLimits({ executable: 'C:\\claude.exe', queryFn: failing, timeoutMs: 200 });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'usage_probe_failed');
    assert.equal(JSON.stringify(failed).includes(secret), false);
  } finally {
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = saved;
  }
});

test('the usage probe requires an explicit executable and never calls the SDK without one', async () => {
  const queryFn = probeQuery(() => ({ rate_limits_available: true, rate_limits: RATE_LIMITS }));
  assert.equal((await readClaudeRateLimits({ queryFn })).code, 'executable_required');
  assert.equal((await readClaudeRateLimits({ executable: '   ', queryFn })).code, 'executable_required');
  assert.equal(queryFn.calls.length, 0, 'no SDK seam is opened without an executable');
});

test('the usage probe keeps the default ceiling inside the 10-15s budget', async () => {
  const queryFn = probeQuery(() => ({ rate_limits_available: true, rate_limits: RATE_LIMITS }));
  await readClaudeRateLimits({ executable: 'C:\\claude.exe', queryFn });
  assert.equal(queryFn.calls[0].options.pathToClaudeCodeExecutable, 'C:\\claude.exe');
  assert.equal(queryFn.calls[0].closed, true);
  assert.ok(USAGE_PROBE_TIMEOUT_MS >= 10000 && USAGE_PROBE_TIMEOUT_MS <= USAGE_PROBE_TIMEOUT_CEILING_MS);
  assert.equal(USAGE_PROBE_TIMEOUT_CEILING_MS, 15000);
});

test('the ceiling covers a stalled SDK/query creation and closes the late process', async () => {
  let resolveCreation = null;
  let lateClosed = false;
  const queryFn = () => new Promise(resolve => { resolveCreation = resolve; });
  const outcome = await readClaudeRateLimits({ executable: 'C:\\claude.exe', queryFn, timeoutMs: 40 });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, 'timeout');
  // The creation only finishes after the ceiling already fired: the owned query
  // must still be closed the moment it appears, never leaked.
  resolveCreation({
    close() { lateClosed = true; },
    [USAGE_CONTROL_METHOD]: () => new Promise(() => { /* must not be reached */ }),
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lateClosed, true, 'a query created after the timeout is still closed');
});

test('a caller abort settles promptly even when the query ignores the controller', async () => {
  const controller = new AbortController();
  let closed = false;
  const queryFn = () => ({
    close() { closed = true; },
    // Ignores the AbortController entirely and never settles: the probe's own
    // abort promise must still release the caller.
    [USAGE_CONTROL_METHOD]: () => new Promise(() => {}),
  });

  const pending = readClaudeRateLimits({ executable: 'C:\\claude.exe', queryFn, signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  const outcome = await pending;

  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, 'aborted');
  assert.equal(closed, true, 'the owned process is closed on abort');
});

// ---------------------------------------------------------------------------
// Active-run steering (params.onControl) and the gitEnv pass-through seam.
// Every test injects a scripted queryFn: no SDK, no provider, no network.
// ---------------------------------------------------------------------------

test('without onControl the prompt stays the string the SDK has always received', async () => {
  let seen = null;
  const queryFn = mockQuery(async function* ({ prompt }) {
    seen = prompt;
    yield init('claude-opus-5');
    yield assistant('plain');
    yield result('plain');
  });
  const outcome = await runClaudeInteractive({ prompt: 'plain prompt', queryFn });
  assert.equal(typeof seen, 'string');
  assert.equal(seen, 'plain prompt');
  assert.equal(outcome.kind, 'ok');
  assert.equal(outcome.text, 'plain');
  // No synthesized subprocess environment when the caller supplied none.
  assert.equal(Object.prototype.hasOwnProperty.call(queryFn.calls[0].options, 'env'), false);
});

test('a plain gitEnv is passed to the SDK env option verbatim and changes nothing else', async () => {
  const gitEnv = {
    PATH: 'C:\\tools',
    GIT_AUTHOR_NAME: 'Fixture Bot',
    GIT_AUTHOR_EMAIL: 'bot@example.com',
    GIT_COMMITTER_NAME: 'Fixture Bot',
    GIT_COMMITTER_EMAIL: 'bot@example.com',
  };
  const queryFn = mockQuery(async function* () {
    yield init('claude-opus-5');
    yield result('ok');
  });
  const outcome = await runClaudeInteractive({ prompt: 'x', queryFn, gitEnv });
  const options = queryFn.calls[0].options;
  assert.deepEqual(options.env, gitEnv);
  assert.notEqual(options.env, gitEnv, 'the adapter hands over a copy, not the caller object');
  assert.equal(Object.prototype.hasOwnProperty.call(options.env, 'ANTHROPIC_API_KEY'), false);
  // Everything else about the read-only contract is unchanged.
  assert.equal(options.permissionMode, 'plan');
  assert.deepEqual(options.settingSources, []);
  assert.deepEqual(options.strictMcpConfig, true);
  assert.deepEqual(options.mcpServers, {});
  assert.deepEqual(options.hooks, {});
  assert.deepEqual(options.agents, {});
  assert.equal(options.includePartialMessages, true);
  assert.equal(outcome.kind, 'ok');
});

test('an absent or non-plain gitEnv leaves the SDK env default and credentials untouched', async () => {
  const values = [undefined, null, 'PATH=C:\\tools', ['PATH'], 42, new Date()];
  for (const gitEnv of values) {
    const queryFn = mockQuery(async function* () {
      yield init('claude-opus-5');
      yield result('ok');
    });
    const outcome = await runClaudeInteractive({ prompt: 'x', queryFn, gitEnv });
    assert.equal(outcome.kind, 'ok');
    assert.equal(
      Object.prototype.hasOwnProperty.call(queryFn.calls[0].options, 'env'),
      false,
      `gitEnv must be ignored when it is not a plain object (${String(gitEnv)})`,
    );
  }
});

test('an onControl callback failure fails the turn instead of dropping steering silently', async () => {
  const queryFn = mockQuery(async function* () { yield result('never'); });
  const outcome = await runClaudeInteractive({
    prompt: 'x',
    queryFn,
    onControl: () => { throw new Error('no control for you'); },
  });
  assert.equal(outcome.kind, 'error');
  assert.equal(outcome.error.code, 'control_callback_failed');
});

test('a mid-run steer handed straight to a pending SDK pull reports queued, never a fake accepted', async () => {
  let control = null;
  let queryCalls = 0;
  let streamingPrompt = null;
  const delivered = [];
  const statuses = [];
  const queryFn = mockQuery(async function* ({ prompt }) {
    queryCalls += 1;
    streamingPrompt = typeof prompt?.[Symbol.asyncIterator] === 'function';
    const input = prompt[Symbol.asyncIterator]();
    yield init('claude-opus-5');
    delivered.push((await input.next()).value.message.content[0].text);
    // The native input pump asks for the next user message before round one
    // settles, so the steer is handed over immediately. That pull is still not
    // a CLI acknowledgment, so the status stays `queued`.
    const pendingSteer = input.next();
    yield assistant('round one');
    yield result('round one');
    delivered.push((await pendingSteer).value.message.content[0].text);
    yield assistant('round two');
    yield result('round two');
  });
  const outcome = await runClaudeInteractive({
    prompt: 'round one',
    queryFn,
    onControl: handle => { control = handle; },
    onText: text => {
      if (text !== 'round one' || !control) return;
      statuses.push(control.steer({ text: 'go deeper', id: 'steer-1' }));
    },
  });
  assert.deepEqual(await Promise.all(statuses), [{ status: 'queued', id: 'steer-1', provider: 'claude' }]);
  assert.equal(streamingPrompt, true, 'the SDK receives an AsyncIterable<SDKUserMessage>');
  assert.equal(queryCalls, 1, 'steering never opens a second query');
  assert.deepEqual(delivered, ['round one', 'go deeper']);
  assert.equal(outcome.kind, 'ok');
  assert.match(outcome.text, /round one/);
  assert.match(outcome.text, /round two/);
});

test('a queued steer is not treated as processed and its own result is preserved', async () => {
  let control = null;
  const statuses = [];
  const seen = [];
  const queryFn = mockQuery(async function* ({ prompt }) {
    const input = prompt[Symbol.asyncIterator]();
    yield init('claude-opus-5');
    seen.push((await input.next()).value.message.content[0].text);
    yield assistant('one');
    yield result('one');
    // Round two exists only because the queued steer was admitted before the
    // adapter drained; a write into the queue is not a processed round.
    seen.push((await input.next()).value.message.content[0].text);
    yield assistant('two');
    yield result('two');
  });
  const outcome = await runClaudeInteractive({
    prompt: 'one',
    queryFn,
    onControl: handle => { control = handle; },
    onText: text => {
      if (text !== 'one' || !control) return;
      statuses.push(control.steer({ text: 'two', id: 'steer-2' }));
    },
  });
  assert.deepEqual(await Promise.all(statuses), [{ status: 'queued', id: 'steer-2', provider: 'claude' }]);
  assert.deepEqual(seen, ['one', 'two']);
  assert.equal(outcome.kind, 'ok');
  assert.match(outcome.text, /one/);
  assert.match(outcome.text, /two/);
});

test('several queued steers merged into one SDK result still settle the turn', async () => {
  let control = null;
  const statuses = [];
  const seen = [];
  const queryFn = mockQuery(async function* ({ prompt }) {
    const input = prompt[Symbol.asyncIterator]();
    yield init('claude-opus-5');
    seen.push((await input.next()).value.message.content[0].text);
    yield assistant('merged answer');
    yield result('merged answer');
    // The SDK coalesces both queued messages into the round that already
    // produced `merged answer`; it never emits a second result.
    seen.push((await input.next()).value.message.content[0].text);
    seen.push((await input.next()).value.message.content[0].text);
  });
  const outcome = await runClaudeInteractive({
    prompt: 'start',
    queryFn,
    onControl: handle => { control = handle; },
    onText: text => {
      if (text !== 'merged answer' || !control) return;
      statuses.push(control.steer({ text: 'a', id: 'a' }), control.steer({ text: 'b', id: 'b' }));
    },
  });
  assert.deepEqual(await Promise.all(statuses), [
    { status: 'queued', id: 'a', provider: 'claude' },
    { status: 'queued', id: 'b', provider: 'claude' },
  ]);
  assert.deepEqual(seen, ['start', 'a', 'b']);
  assert.equal(outcome.kind, 'ok');
  assert.equal(outcome.text, 'merged answer');
});

test('a stranded steer fails the turn instead of being silently dropped', async () => {
  let control = null;
  const statuses = [];
  const queryFn = mockQuery(async function* ({ prompt }) {
    const input = prompt[Symbol.asyncIterator]();
    yield init('claude-opus-5');
    await input.next();
    yield assistant('working');
    yield result('working');
    // The stream ends without ever asking for the queued steer again.
  });
  const outcome = await runClaudeInteractive({
    prompt: 'start',
    queryFn,
    onControl: handle => { control = handle; },
    onText: text => {
      if (text !== 'working' || !control) return;
      statuses.push(control.steer({ text: 'lost', id: 'lost-1' }));
    },
  });
  assert.deepEqual(await Promise.all(statuses), [{ status: 'queued', id: 'lost-1', provider: 'claude' }]);
  assert.equal(outcome.kind, 'error');
  assert.equal(outcome.error.code, 'steer_undelivered');
});

test('a steer that loses the completion race is refused, never parked behind a closed stream', async () => {
  let control = null;
  let raceError = null;
  const queryFn = mockQuery(async function* ({ prompt }) {
    const input = prompt[Symbol.asyncIterator]();
    yield init('claude-opus-5');
    await input.next();
    yield assistant('one');
    yield result('one');
    // Resumes only after the adapter consumed the result and drained the live
    // input; no pump is left, so the control must refuse rather than park.
    try {
      await control.steer({ text: 'too late', id: 'late-1' });
    } catch (error) {
      raceError = error;
    }
  });
  const outcome = await runClaudeInteractive({
    prompt: 'one',
    queryFn,
    onControl: handle => { control = handle; },
  });
  assert.equal(raceError?.code, 'run_not_active');
  assert.equal(outcome.kind, 'ok');
  assert.equal(outcome.text, 'one');
});

test('a retired run refuses steering after the turn settled', async () => {
  let control = null;
  const queryFn = mockQuery(async function* () {
    yield init('claude-opus-5');
    yield result('done');
  });
  const outcome = await runClaudeInteractive({
    prompt: 'hi',
    queryFn,
    onControl: handle => { control = handle; },
  });
  assert.equal(outcome.kind, 'ok');
  assert.equal(outcome.text, 'done');
  await assert.rejects(
    () => control.steer({ text: 'late', id: 'late-2' }),
    error => error.code === 'run_not_active',
  );
});

test('steer validation bounds text and id before anything reaches the stream', async () => {
  const controller = new AbortController();
  let control = null;
  let releasePark = null;
  const park = new Promise(resolve => { releasePark = resolve; });
  const queryFn = mockQuery(async function* () {
    yield init('claude-opus-5');
    yield assistant('parked');
    await park;
  });
  const pending = runClaudeInteractive({
    prompt: 'hi',
    queryFn,
    signal: controller.signal,
    onControl: handle => { control = handle; },
  });
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(() => control.steer({ text: '', id: 'a' }), error => error.code === 'invalid_steer_text');
  await assert.rejects(() => control.steer({ text: '   ', id: 'a' }), error => error.code === 'invalid_steer_text');
  await assert.rejects(() => control.steer({ text: 42, id: 'a' }), error => error.code === 'invalid_steer_text');
  await assert.rejects(
    () => control.steer({ text: 'x'.repeat(STEER_TEXT_LIMIT + 1), id: 'a' }),
    error => error.code === 'steer_text_too_large',
  );
  await assert.rejects(() => control.steer({ text: 'ok' }), error => error.code === 'invalid_steer_id');
  await assert.rejects(() => control.steer({ text: 'ok', id: '   ' }), error => error.code === 'invalid_steer_id');
  await assert.rejects(
    () => control.steer({ text: 'ok', id: 'i'.repeat(STEER_ID_LIMIT + 1) }),
    error => error.code === 'invalid_steer_id',
  );
  await assert.rejects(() => control.steer(), error => error.code === 'invalid_steer_text');
  const admitted = await control.steer({ text: 'y'.repeat(STEER_TEXT_LIMIT), id: ' at-limit ' });
  assert.deepEqual(admitted, { status: 'queued', id: 'at-limit', provider: 'claude' });
  controller.abort();
  releasePark();
  const outcome = await pending;
  assert.equal(outcome.error.code, 'aborted');
});

test('abort closes the live steering stream, retires the control and never claims the abandoned round', async () => {
  const controller = new AbortController();
  let control = null;
  let parkedPull = null;
  let initialMessage = null;
  let releasePark = null;
  const park = new Promise(resolve => { releasePark = resolve; });
  const queryFn = mockQuery(async function* ({ prompt }) {
    const input = prompt[Symbol.asyncIterator]();
    initialMessage = (await input.next()).value.message.content[0].text;
    parkedPull = input.next();
    yield init('claude-opus-5');
    yield assistant('working');
    await park;
    yield result('never delivered');
  });
  const pending = runClaudeInteractive({
    prompt: 'work',
    queryFn,
    signal: controller.signal,
    onControl: handle => { control = handle; },
  });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  releasePark();
  const outcome = await pending;
  assert.equal(outcome.kind, 'error');
  assert.equal(outcome.error.code, 'aborted');
  assert.equal(initialMessage, 'work');
  assert.equal(outcome.text.includes('never delivered'), false);
  assert.equal((await parkedPull).done, true, 'the adapter closed the owned input stream on abort');
  await assert.rejects(
    () => control.steer({ text: 'after abort', id: 'aborted-1' }),
    error => error.code === 'run_not_active',
  );
});

test('a step error still closes the owned iterator and reports the failure', async () => {
  let closed = false;
  const iterable = {
    [Symbol.asyncIterator]() { return this; },
    next() { return Promise.reject(new Error('stream exploded')); },
    return() { closed = true; return Promise.resolve({ done: true, value: undefined }); },
  };
  const outcome = await runClaudeInteractive({ prompt: 'x', queryFn: () => iterable });
  assert.equal(outcome.kind, 'error');
  assert.equal(outcome.error.code, 'error');
  assert.match(outcome.error.message, /stream exploded/);
  assert.equal(closed, true, 'the owned iterator is closed on the error path');
});

test('an iterator whose return never settles cannot park an already-decided turn', async () => {
  let pulls = 0;
  let asked = false;
  const iterable = {
    [Symbol.asyncIterator]() { return this; },
    next() {
      pulls += 1;
      return Promise.resolve(pulls === 1 ? { done: false, value: result('done') } : { done: true, value: undefined });
    },
    // Never settles: without the adapter's bounded close this would hang.
    return() { asked = true; return new Promise(() => {}); },
  };
  const outcome = await runClaudeInteractive({ prompt: 'x', queryFn: () => iterable });
  assert.equal(asked, true, 'the adapter still asks the iterator to close');
  assert.equal(outcome.kind, 'ok');
  assert.equal(outcome.text, 'done');
});

// --- Optional read-only planning seam ----------------------------------------

const PLANNING_URL = `http://${PLANNING_URL_HOST}:8791${PLANNING_URL_PATH}`;
const PLANNING_TOKEN = 'planning-token-abc-123';

test('an approved planning seam advertises exactly the owned Plan MCP tools', async () => {
  const allowed = [];
  const queryFn = mockQuery(async function* ({ options }) {
    allowed.push(await options.canUseTool('mcp__wayfarer_plan__flash_inspect', { query: 'x' }, { requestId: 't1' }));
    allowed.push(await options.canUseTool('mcp__wayfarer_plan__agy_research', { query: 'y' }, { requestId: 't2' }));
    allowed.push(await options.canUseTool('mcp__wayfarer_plan__service_read', { service: 'github', operation: 'repo' }, { requestId: 't3' }));
    allowed.push(await options.canUseTool(PLANNING_MCP_ARTIFACT_TOOL, { path: 'docs/readme.md' }, { requestId: 't4' }));
    allowed.push(await options.canUseTool(PLANNING_MCP_REVIEW_TOOL,
      { prompt: 'audit this diff' }, { requestId: 't5' }));
    yield assistant('done');
    yield result('done');
  });
  const outcome = await runClaudeInteractive({
    prompt: 'Plan the work.',
    mode: 'plan',
    planningTools: { url: PLANNING_URL, token: PLANNING_TOKEN },
    queryFn,
  });

  assert.equal(outcome.kind, 'ok');
  assert.equal(allowed.length, 5);
  for (const decision of allowed) assert.equal(decision.behavior, 'allow');

  const { options } = queryFn.calls[0];
  // The advertised set is exactly the read-only plan tools plus the owned Plan MCP names.
  assert.deepEqual(options.tools, [...ADVERTISED_PLAN_TOOLS, ...PLANNING_MCP_TOOL_NAMES]);
  assert.deepEqual(options.tools, ['Read', 'Glob', 'Grep', 'AskUserQuestion', 'ExitPlanMode',
    'mcp__wayfarer_plan__chat_list', 'mcp__wayfarer_plan__chat_read', 'mcp__wayfarer_plan__chat_send',
    'mcp__wayfarer_plan__flash_inspect', 'mcp__wayfarer_plan__agy_research',
    'mcp__wayfarer_plan__service_read', 'mcp__wayfarer_plan__open_artifact',
    'mcp__wayfarer_plan__claude_review',
    'mcp__wayfarer_plan__worker_dispatch', 'mcp__wayfarer_plan__workspace_inspect']);
  // Auto-approval stays the read-only trio; the MCP names reach the callback gate.
  assert.deepEqual(options.allowedTools, READ_ONLY_TOOLS);
  for (const name of PLANNING_MCP_TOOL_NAMES) {
    assert.equal(options.allowedTools.includes(name), false);
    assert.equal(options.disallowedTools.includes(name), false);
  }
  // Exactly one owned stdio server, launched by the current node with the owned shim.
  assert.deepEqual(Object.keys(options.mcpServers), [PLANNING_MCP_SERVER_NAME]);
  assert.deepEqual(options.mcpServers, {
    [PLANNING_MCP_SERVER_NAME]: {
      command: process.execPath,
      args: [path.join(path.resolve(__dirname, '..', 'src', 'workers'), PLANNING_MCP_SERVER_PATH)],
      timeout: PLANNING_MCP_TOOL_TIMEOUT_MS,
      env: {
        WAYFARER_PLAN_URL: PLANNING_URL,
        WAYFARER_PLAN_TOKEN: PLANNING_TOKEN,
      },
    },
  });
  // The Plan MCP transport bound must outlast a 30-minute review, not the old 210 s ceiling.
  assert.equal(PLANNING_MCP_TOOL_TIMEOUT_MS, 1860 * 1000);
  // The wildcard is gone so the owned tools are not blocked; every other family stays.
  assert.equal(options.disallowedTools.includes('mcp__*'), false);
  for (const name of ['Bash', 'Write', 'Edit', 'WebFetch', 'WebSearch', 'Task', 'Agent',
    'Mcp', 'ListMcpResources', 'ReadMcpResource']) {
    assert.equal(options.disallowedTools.includes(name), true, `${name} stays denied`);
  }
  // The strict posture is unchanged apart from the seam itself.
  assert.equal(options.strictMcpConfig, true);
  assert.deepEqual(options.settingSources, []);
  assert.deepEqual(options.hooks, {});
  assert.deepEqual(options.agents, {});
  assert.equal(options.persistSession, true);
  // The delegation instruction is appended to the preset, never a replacement prompt.
  assert.deepEqual(options.systemPrompt, {
    type: 'preset',
    preset: 'claude_code',
    append: PLANNING_SYSTEM_INSTRUCTION,
  });
  assert.match(options.systemPrompt.append, /Flash inspector/);
  assert.match(options.systemPrompt.append, /AGY/);
  assert.match(options.systemPrompt.append, /mcp__wayfarer_plan__service_read/);
  assert.match(options.systemPrompt.append, /deploy status/);
  assert.match(options.systemPrompt.append, /mcp__wayfarer_plan__open_artifact/);
  assert.match(options.systemPrompt.append, /read-only/);
  assert.match(options.systemPrompt.append, /never spawn an arbitrary agent or subagent/i);
  assert.match(options.systemPrompt.append, /never start a nested reviewer/);
});

test('a review-scope planning seam advertises exactly the two helpers', async () => {
  const decisions = [];
  const queryFn = mockQuery(async function* ({ options }) {
    decisions.push(await options.canUseTool('mcp__wayfarer_plan__flash_inspect',
      { prompt: 'inspect' }, { requestId: 'r1' }));
    decisions.push(await options.canUseTool('mcp__wayfarer_plan__agy_research',
      { prompt: 'research' }, { requestId: 'r2' }));
    // Every other owned tool — including the mutation helper and a nested review — is denied.
    decisions.push(await options.canUseTool(PLANNING_MCP_SERVICE_WRITE_TOOL, {}, { requestId: 'r3' }));
    decisions.push(await options.canUseTool(PLANNING_MCP_REVIEW_TOOL, {}, { requestId: 'r4' }));
    decisions.push(await options.canUseTool(PLANNING_MCP_ARTIFACT_TOOL, { path: 'x' }, { requestId: 'r5' }));
    yield assistant('done');
    yield result('done');
  });
  const outcome = await runClaudeInteractive({
    prompt: 'Review the last change.',
    mode: 'plan',
    planningTools: { url: PLANNING_URL, token: PLANNING_TOKEN, mode: 'review' },
    queryFn,
  });

  // Probing a denied tool is a real policy violation, so the turn fails honestly by name.
  assert.equal(outcome.kind, 'rejected');
  assert.equal(outcome.error.code, 'tool_not_allowed');
  assert.match(outcome.error.message, /mcp__wayfarer_plan__service_write/);
  assert.deepEqual(decisions.slice(0, 2).map(decision => decision.behavior), ['allow', 'allow']);
  for (const decision of decisions.slice(2)) {
    assert.equal(decision.behavior, 'deny');
    assert.match(decision.message, /not permitted/i);
  }

  const { options } = queryFn.calls[0];
  // The advertised set is exactly the read-only plan tools plus the two review helpers.
  assert.deepEqual(options.tools, [...ADVERTISED_PLAN_TOOLS, ...PLANNING_MCP_REVIEW_TOOL_NAMES]);
  assert.equal(options.tools.includes(PLANNING_MCP_SERVICE_WRITE_TOOL), false);
  assert.equal(options.tools.includes(PLANNING_MCP_REVIEW_TOOL), false);
  assert.equal(options.tools.includes('mcp__wayfarer_plan__service_read'), false);
  assert.equal(options.tools.includes(PLANNING_MCP_ARTIFACT_TOOL), false);
  // The wildcard is gone so the two helpers pass; every other MCP family stays denied.
  assert.equal(options.disallowedTools.includes('mcp__*'), false);
  assert.equal(options.mcpServers[PLANNING_MCP_SERVER_NAME].env.WAYFARER_PLAN_MODE, 'review');
  assert.equal(options.mcpServers[PLANNING_MCP_SERVER_NAME].timeout, PLANNING_MCP_TOOL_TIMEOUT_MS);
  // The instruction names the two helpers, keeps the verdict independent, and never carries a
  // blanket tool ban that would contradict the seam.
  assert.equal(options.systemPrompt.append, PLANNING_REVIEW_SYSTEM_INSTRUCTION);
  assert.match(options.systemPrompt.append, /flash_inspect/);
  assert.match(options.systemPrompt.append, /agy_research/);
  assert.match(options.systemPrompt.append, /verdict is yours alone/);
  assert.equal(options.systemPrompt.append.includes('no tools'), false);
});

test('the callback gate denies every MCP tool outside the three owned names', async () => {
  const decisions = [];
  const queryFn = mockQuery(async function* ({ options }) {
    decisions.push(await options.canUseTool('mcp__wayfarer_plan__evil_tool', {}, { requestId: 't1' }));
    decisions.push(await options.canUseTool('mcp__other_server__x', {}, { requestId: 't2' }));
    decisions.push(await options.canUseTool('mcp__wayfarer_plan__flash_inspect__suffix', {}, { requestId: 't3' }));
    // A plan-mode turn must also deny the Build mutation helper by exact name.
    decisions.push(await options.canUseTool(PLANNING_MCP_SERVICE_WRITE_TOOL, {}, { requestId: 't4' }));
    yield assistant('done');
    yield result('done');
  });
  const outcome = await runClaudeInteractive({
    prompt: 'x',
    planningTools: { url: PLANNING_URL, token: PLANNING_TOKEN },
    queryFn,
  });

  assert.equal(decisions.length, 4);
  for (const decision of decisions) {
    assert.equal(decision.behavior, 'deny');
    assert.match(decision.message, /not permitted/i);
  }
  // A real policy violation still fails the turn honestly and names the tools.
  assert.equal(outcome.kind, 'rejected');
  assert.equal(outcome.error.code, 'tool_not_allowed');
  assert.match(outcome.error.message, /mcp__wayfarer_plan__evil_tool/);
  assert.match(outcome.error.message, /mcp__wayfarer_plan__flash_inspect/);
});

test('without a planning seam the adapter keeps its exact previous MCP posture', async () => {
  const queryFn = mockQuery(async function* () { yield assistant('p'); yield result('p'); });
  const outcome = await runClaudeInteractive({ prompt: 'plan', mode: 'plan', queryFn });

  assert.equal(outcome.kind, 'ok');
  const { options } = queryFn.calls[0];
  assert.deepEqual(options.tools, ADVERTISED_PLAN_TOOLS);
  assert.deepEqual(options.allowedTools, READ_ONLY_TOOLS);
  assert.deepEqual(options.mcpServers, {});
  assert.equal(options.disallowedTools.includes('mcp__*'), true);
  assert.equal(Object.prototype.hasOwnProperty.call(options, 'systemPrompt'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(options, 'env'), false);
  for (const name of PLANNING_MCP_TOOL_NAMES) {
    assert.equal(options.tools.includes(name), false);
    assert.equal(options.disallowedTools.includes(name), false);
  }
  const denied = await options.canUseTool('mcp__wayfarer_plan__flash_inspect', {}, {});
  assert.equal(denied.behavior, 'deny');
  assert.match(denied.message, /not permitted/i);
});

test('a malformed or out-of-policy planning seam is treated as absent', async () => {
  const cases = [
    undefined, null, 'string', 42, [], {},
    { url: PLANNING_URL }, // token absent
    { url: PLANNING_URL, token: '' },
    { url: PLANNING_URL, token: 'x'.repeat(PLANNING_TOKEN_LIMIT + 1) },
    { url: PLANNING_URL, token: 'bad\nnewline' },
    { url: PLANNING_URL, token: 'bad\ttab' },
    { url: `${PLANNING_URL}?extra=1`, token: 't' },
    { url: `${PLANNING_URL}#frag`, token: 't' },
    { url: `${PLANNING_URL}/`, token: 't' }, // not the exact path
    { url: `http://${PLANNING_URL_HOST}:8791/dashboard/api/chat/other`, token: 't' },
    { url: `http://${PLANNING_URL_HOST}${PLANNING_URL_PATH}`, token: 't' }, // no explicit port
    { url: 'http://localhost:8791/dashboard/api/chat/planning-tool', token: 't' },
    { url: 'http://127.0.0.2:8791/dashboard/api/chat/planning-tool', token: 't' },
    { url: 'https://research.example/dashboard/api/chat/planning-tool', token: 't' },
    { url: 'ftp://127.0.0.1/dashboard/api/chat/planning-tool', token: 't' },
    { url: 'http://user:pass@127.0.0.1/dashboard/api/chat/planning-tool', token: 't' },
    { url: 'x'.repeat(PLANNING_URL_LIMIT + 1), token: 't' },
  ];
  for (const planningTools of cases) {
    const queryFn = mockQuery(async function* () { yield assistant('a'); yield result('a'); });
    const outcome = await runClaudeInteractive({ prompt: 'x', planningTools, queryFn });
    assert.equal(outcome.kind, 'ok');
    const { options } = queryFn.calls[0];
    assert.deepEqual(options.mcpServers, {}, `${JSON.stringify(planningTools)} must not open a server`);
    assert.deepEqual(options.tools, ADVERTISED_PLAN_TOOLS);
    assert.equal(options.disallowedTools.includes('mcp__*'), true);
    assert.equal(Object.prototype.hasOwnProperty.call(options, 'systemPrompt'), false);
  }
});

test('the planning token never reaches the prompt, a result, a trajectory event or env', async () => {
  const events = [];
  let seenPrompt = null;
  const queryFn = mockQuery(async function* ({ prompt, options }) {
    seenPrompt = prompt;
    yield init('claude-opus-5');
    yield assistant('answer');
    yield result('answer');
  });
  const outcome = await runClaudeInteractive({
    prompt: 'Read the repository and plan.',
    planningTools: { url: PLANNING_URL, token: PLANNING_TOKEN },
    queryFn,
    onTrajectory: event => events.push(event),
  });

  assert.equal(outcome.kind, 'ok');
  assert.equal(seenPrompt, 'Read the repository and plan.');
  // The token is present exactly where it belongs: the owned server's env only.
  const { options } = queryFn.calls[0];
  assert.equal(options.mcpServers[PLANNING_MCP_SERVER_NAME].env.WAYFARER_PLAN_TOKEN, PLANNING_TOKEN);
  // It never leaks into the prompt, the returned result, the events, or the SDK env.
  assert.equal(JSON.stringify(seenPrompt).includes(PLANNING_TOKEN), false);
  assert.equal(JSON.stringify(outcome).includes(PLANNING_TOKEN), false);
  assert.equal(JSON.stringify(events).includes(PLANNING_TOKEN), false);
  assert.equal(Object.prototype.hasOwnProperty.call(options, 'env'), false);
  // Inside the SDK options the token appears exactly once: the owned server env.
  assert.equal(JSON.stringify(options).split(PLANNING_TOKEN).length - 1, 1);
});

test('a planning-tool trajectory event never claims the parent Claude model', async () => {
  const events = [];
  const queryFn = mockQuery(async function* () {
    yield init('claude-opus-5');
    yield stream(0, { type: 'tool_use', id: 'toolu_flash_1', name: 'mcp__wayfarer_plan__flash_inspect', input: {} });
    yield toolResult('toolu_flash_1', 'found 3 modules');
    yield stream(1, { type: 'tool_use', id: 'toolu_read_1', name: 'Read', input: { file_path: '/tmp/x' } });
    yield toolResult('toolu_read_1', 'read 1 line');
    yield result('done');
  });
  const outcome = await runClaudeInteractive({
    prompt: 'inspect',
    planningTools: { url: PLANNING_URL, token: PLANNING_TOKEN },
    queryFn,
    onTrajectory: event => events.push(event),
  });

  assert.equal(outcome.kind, 'ok');
  const planningStart = events.find(e => e.tool?.status === 'start'
    && e.tool.name === 'mcp__wayfarer_plan__flash_inspect');
  const planningEnd = events.find(e => e.tool?.status === 'end'
    && e.tool.name === 'mcp__wayfarer_plan__flash_inspect');
  assert.ok(planningStart, 'the planning tool start is published');
  assert.ok(planningEnd, 'the planning tool end is published');
  // The child model is the backend's choice, so the parent model is never claimed.
  assert.equal(planningStart.model, null);
  assert.equal(planningEnd.model, null);
  // A normal read-only tool still carries the parent model.
  const readStart = events.find(e => e.tool?.status === 'start' && e.tool.name === 'Read');
  assert.equal(readStart.model, 'claude-opus-5');
});

test('the installed SDK 0.3.268 typings declare every option the adapter sets', async () => {
  const fs = require('node:fs');
  const root = path.join(path.resolve(__dirname, '..'), 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
  const pkgPath = path.join(root, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    // The adapter is still loadable without the SDK; only this contract check skips.
    return;
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  assert.equal(pkg.version, '0.3.268');
  const typings = fs.readFileSync(path.join(root, 'sdk.d.ts'), 'utf8');
  for (const field of ['tools?', 'allowedTools?', 'disallowedTools?', 'mcpServers?',
    'strictMcpConfig?', 'settingSources?', 'canUseTool?', 'systemPrompt?', 'agents?', 'hooks?', 'skills?', 'additionalDirectories?']) {
    assert.equal(typings.includes(field), true, `sdk.d.ts must declare ${field}`);
  }
});

// --- Build seam: the owned mutation helper ------------------------------------

test('a Build planning seam advertises service_write and a noncontradictory instruction', async () => {
  const allowed = [];
  const queryFn = mockQuery(async function* ({ options }) {
    allowed.push(await options.canUseTool(PLANNING_MCP_SERVICE_WRITE_TOOL,
      { service: 'github', operation: 'pull_request_merge' }, { requestId: 'w1' }));
    yield assistant('done');
    yield result('done');
  });
  const outcome = await runClaudeInteractive({
    prompt: 'Open the PR the user asked for.',
    mode: 'build',
    planningTools: { url: PLANNING_URL, token: PLANNING_TOKEN, mode: 'build' },
    queryFn,
  });

  assert.equal(outcome.kind, 'ok');
  assert.deepEqual(allowed, [{ behavior: 'allow', updatedInput: { service: 'github', operation: 'pull_request_merge' } }]);

  const { options } = queryFn.calls[0];
  assert.deepEqual(options.tools, [...ADVERTISED_BUILD_TOOLS, ...PLANNING_MCP_BUILD_TOOL_NAMES]);
  assert.equal(options.tools.includes(PLANNING_MCP_SERVICE_WRITE_TOOL), true);
  // The read-only Opus review tool is advertised in Build as well as Plan.
  assert.equal(options.tools.includes(PLANNING_MCP_REVIEW_TOOL), true);
  assert.equal(options.disallowedTools.includes(PLANNING_MCP_REVIEW_TOOL), false);
  // The Build instruction keeps the orchestrator's own shell read-only but names the bounded local
  // implementation helper and the gated mutation helper.
  assert.equal(options.systemPrompt.append, PLANNING_BUILD_SYSTEM_INSTRUCTION);
  assert.match(options.systemPrompt.append, /own shell stays read-only/);
  assert.match(options.systemPrompt.append, /dsh_implement/);
  assert.match(options.systemPrompt.append, /service_write/);
  assert.match(options.systemPrompt.append, /per-action approval/);
  assert.match(options.systemPrompt.append, /claude_review/);
  // The mode rides in the owned server's env, out of band, and never in the prompt.
  assert.equal(options.mcpServers[PLANNING_MCP_SERVER_NAME].env.WAYFARER_PLAN_MODE, 'build');
  // The Build server's tool timeout must outlast the parent's 30-minute approval wait.
  assert.equal(options.mcpServers[PLANNING_MCP_SERVER_NAME].timeout, PLANNING_MCP_TOOL_TIMEOUT_MS);
  assert.ok(PLANNING_MCP_TOOL_TIMEOUT_MS > 30 * 60 * 1000);
  assert.equal(options.systemPrompt.append.includes(PLANNING_TOKEN), false);
  assert.equal(JSON.stringify(options.mcpServers).includes(PLANNING_TOKEN), true);
});

test('a plan-mode adapter never honors a Build seam claim', async () => {
  const allowed = [];
  const queryFn = mockQuery(async function* ({ options }) {
    // A plan-mode turn must refuse the mutation helper even when the seam claims Build.
    allowed.push(await options.canUseTool(PLANNING_MCP_SERVICE_WRITE_TOOL,
      { service: 'github', operation: 'pull_request_merge' }, { requestId: 'w1' }));
    yield assistant('done');
    yield result('done');
  });
  const outcome = await runClaudeInteractive({
    prompt: 'Plan only.',
    mode: 'plan',
    planningTools: { url: PLANNING_URL, token: PLANNING_TOKEN, mode: 'build' },
    queryFn,
  });

  assert.equal(outcome.kind, 'rejected');
  assert.equal(allowed[0].behavior, 'deny');
  const { options } = queryFn.calls[0];
  assert.deepEqual(options.tools, [...ADVERTISED_PLAN_TOOLS, ...PLANNING_MCP_TOOL_NAMES]);
  assert.equal(options.tools.includes(PLANNING_MCP_SERVICE_WRITE_TOOL), false);
  assert.equal(options.mcpServers[PLANNING_MCP_SERVER_NAME].env.WAYFARER_PLAN_MODE, undefined);
  assert.equal(options.mcpServers[PLANNING_MCP_SERVER_NAME].timeout, PLANNING_MCP_TOOL_TIMEOUT_MS);
  assert.equal(options.systemPrompt.append, PLANNING_SYSTEM_INSTRUCTION);
});

/* ---------- planning prompt contract ---------- */
// The Claude planning prompts must not call the real reviewer subprocess "not a subagent" while
// granting it scoped Flash/AGY helpers. They keep orchestrator ownership, forbid arbitrary agents,
// other MCP servers and recursive reviewers, and preserve the gated Build paths.
test('Claude planning prompts drop the subagent mislabel and keep the scoped reviewer exception', () => {
  const constants = [['plan', PLANNING_SYSTEM_INSTRUCTION], ['build', PLANNING_BUILD_SYSTEM_INSTRUCTION]];
  for (const [label, text] of constants) {
    assert.doesNotMatch(text, /not a subagent|rather than a subagent/, label + ' must not misdescribe the real reviewer process');
    assert.doesNotMatch(text, /Do not spawn subagents/, label + ' must not restate the blanket subagent ban');
    assert.match(text, /own this (Build )?turn as the orchestrator/i, label + ' must keep orchestrator ownership');
    assert.match(text, /never spawn an arbitrary agent or subagent/i, label + ' must forbid arbitrary agents');
    assert.match(text, /never call any other MCP server or tool/i, label + ' must forbid other MCP tools');
    assert.match(text, /never start a nested reviewer/, label + ' must forbid recursive reviewers');
    assert.match(text, new RegExp(PLANNING_MCP_REVIEW_TOOL), label + ' must name the Claude reviewer tool');
    assert.match(text, /scoped flash_inspect and agy_research/, label + ' must grant the reviewer its scoped helpers');
    assert.match(text, /nested-review/, label + ' must keep the reviewer recursion bar');
  }
  assert.match(PLANNING_BUILD_SYSTEM_INSTRUCTION, /dsh_implement/);
  assert.match(PLANNING_BUILD_SYSTEM_INSTRUCTION, /per-action approval/);
  assert.match(PLANNING_BUILD_SYSTEM_INSTRUCTION, /Your own shell stays read-only/);
});


// Backend-only native profile. Roots are task context, not SDK directory grants.
const NATIVE_WORKTREE = path.resolve(__dirname, '..');
const NATIVE_POLICY = { profile: 'native', readRoots: [NATIVE_WORKTREE], writeRoots: [NATIVE_WORKTREE],
  protectedRoots: [path.resolve(__dirname, '..', '..', 'protected-fixture')] };
const WORKER_DISPATCH = 'mcp__wayfarer_plan__worker_dispatch';
const nativeQuery = () => mockQuery(async function* () { yield result('done'); });

test('native Build loads settings, skills, tools and configured MCP with the owned seam', async () => {
  const queryFn = nativeQuery();
  const outcome = await runClaudeInteractive({
    prompt: 'Implement the change.', mode: 'build', worktree: NATIVE_WORKTREE,
    executionPolicy: NATIVE_POLICY, queryFn,
    planningTools: { url: PLANNING_URL, token: PLANNING_TOKEN, mode: 'build' },
  });
  assert.equal(outcome.kind, 'ok');
  const { options } = queryFn.calls[0];
  assert.equal(options.permissionMode, 'default');
  assert.deepEqual(options.tools, { type: 'preset', preset: 'claude_code' });
  assert.deepEqual(options.settingSources, ['user', 'project', 'local']);
  assert.equal(options.skills, 'all');
  assert.equal(options.strictMcpConfig, false);
  for (const name of ['Read', 'Bash', 'Edit', 'Write', 'Agent', 'Skill', 'mcp__*']) {
    assert.equal(options.disallowedTools.includes(name), false, name);
  }
  assert.deepEqual(options.allowedTools, ['Grep', 'Glob']);
  for (const key of ['additionalDirectories', 'agents', 'extraArgs', 'env']) {
    assert.equal(Object.hasOwn(options, key), false, key);
  }
  assert.equal(options.mcpServers.wayfarer_plan.env.WAYFARER_PLAN_TOKEN, PLANNING_TOKEN);
  assert.equal(JSON.stringify(options).split(PLANNING_TOKEN).length - 1, 1);
  assert.match(options.systemPrompt.append, /AGY-first/i);
  assert.match(options.systemPrompt.append, /direct.*(?:tools|takeover)/i);
  assert.doesNotMatch(options.systemPrompt.append, /own shell stays read-only|DSH.only|never call any other MCP/i);
  assert.match(options.systemPrompt.append, /worker_dispatch/);
  assert.equal(options.hooks.PreToolUse.length, 1);
});

test('native Build bridges SDK permission context and explicit answers', async () => {
  const requests = [], answers = [];
  const suggestions = [{ type: 'addDirectories', directories: [path.resolve(__dirname, '..', '..', 'extra')], destination: 'session' }];
  const context = { requestId: 'native-approval', toolUseID: 'tool-1', suggestions,
    blockedPath: path.resolve(__dirname, '..', '..', 'extra'), decisionReason: 'otherDirectory',
    title: 'Allow this operation?', displayName: 'Edit file', description: 'Edit the requested file',
    defaultToNo: true, suppressAlwaysAllowRule: true,
    matchedAskRule: { source: 'userSettings', toolName: 'Edit' } };
  const queryFn = mockQuery(async function* ({ options }) {
    for (const tool of ['Read', 'Bash', 'Edit', 'Write', 'Agent', 'mcp__configured__lookup']) {
      answers.push(await options.canUseTool(tool, { file_path: 'src/app.js' }, context));
    }
    yield result('done');
  });
  const outcome = await runClaudeInteractive({
    prompt: 'Build.', mode: 'build', worktree: NATIVE_WORKTREE, executionPolicy: NATIVE_POLICY, queryFn,
    onInteraction: async request => {
      requests.push(request);
      return { decision: 'allow', updatedInput: { file_path: 'src/approved.js' }, updatedPermissions: suggestions };
    },
  });
  assert.equal(outcome.kind, 'ok');
  assert.equal(requests.length, 6);
  for (const request of requests) {
    assert.equal(request.kind, 'approval');
    assert.equal(request.nativeId, context.requestId);
    assert.deepEqual(request.permissionContext, context);
  }
  for (const answer of answers) assert.deepEqual(answer, {
    behavior: 'allow', updatedInput: { file_path: 'src/approved.js' }, updatedPermissions: suggestions,
  });
});

test('native refusal, absent handler and malformed answers never grant a tool', async () => {
  for (const reply of [undefined, {}, { decision: 'deny' }, { decision: 'cancel' },
    { behavior: 'allow' }, { decision: 'allow', updatedInput: [] },
    { decision: 'allow', updatedPermissions: [{}] }]) {
    let permission;
    const queryFn = mockQuery(async function* ({ options }) {
      permission = await options.canUseTool('Bash', { command: 'node --test' });
      yield result('done');
    });
    await runClaudeInteractive({ prompt: 'Build.', mode: 'build', executionPolicy: NATIVE_POLICY,
      queryFn, ...(reply === undefined ? {} : { onInteraction: async () => reply }) });
    assert.equal(permission.behavior, 'deny', JSON.stringify(reply));
  }
});

test('native pending approvals honor SDK per-tool abort and ignore a late allow', async () => {
  const callController = new AbortController();
  let resolveApproval, permission;
  const queryFn = mockQuery(async function* ({ options }) {
    const pending = options.canUseTool('Bash', { command: 'node --test' }, { signal: callController.signal });
    await new Promise(resolve => setImmediate(resolve));
    callController.abort();
    permission = await pending;
    resolveApproval({ decision: 'allow' });
    yield result('done');
  });
  await runClaudeInteractive({ prompt: 'Build.', mode: 'build', executionPolicy: NATIVE_POLICY, queryFn,
    onInteraction: () => new Promise(resolve => { resolveApproval = resolve; }) });
  assert.equal(permission.behavior, 'deny');
});

test('native Plan stays read-only with owned worker delegation', async () => {
  const decisions = [], requests = [];
  const queryFn = mockQuery(async function* ({ options }) {
    decisions.push(await options.canUseTool(WORKER_DISPATCH, { task: 'Inspect code', kind: 'inspect' }));
    for (const tool of ['Write', 'Edit', 'Bash', 'Agent', 'Task', PLANNING_MCP_SERVICE_WRITE_TOOL,
      'mcp__wayfarer_plan__dsh_implement', 'mcp__unknown__write']) {
      decisions.push(await options.canUseTool(tool, { command: 'rm changed.txt' }));
    }
    decisions.push(await options.canUseTool('Read', { file_path: 'README.md' }, { requestId: 'read-ask' }));
    yield result('done');
  });
  await runClaudeInteractive({ prompt: 'Plan.', mode: 'plan', executionPolicy: NATIVE_POLICY, queryFn,
    planningTools: { url: PLANNING_URL, token: PLANNING_TOKEN, mode: 'build' },
    onInteraction: async request => { requests.push(request); return { decision: 'allow' }; } });
  const { options } = queryFn.calls[0];
  assert.equal(options.permissionMode, 'plan');
  assert.equal(options.mcpServers.wayfarer_plan.env.WAYFARER_PLAN_MODE, undefined);
  assert.equal(decisions[0].behavior, 'allow');
  assert.ok(decisions.slice(1, -1).every(answer => answer.behavior === 'deny'));
  assert.equal(decisions.at(-1).behavior, 'allow');
  assert.deepEqual(requests.map(request => request.action), ['Read']);
  assert.match(options.systemPrompt.append, /read-only/);
});

test('worker_dispatch belongs to Plan/Build seams, never review or absent seams', async () => {
  assert.ok(PLANNING_MCP_TOOL_NAMES.includes(WORKER_DISPATCH));
  assert.ok(PLANNING_MCP_BUILD_TOOL_NAMES.includes(WORKER_DISPATCH));
  assert.equal(PLANNING_MCP_REVIEW_TOOL_NAMES.includes(WORKER_DISPATCH), false);
  for (const planningTools of [undefined, { url: PLANNING_URL, token: PLANNING_TOKEN, mode: 'review' }]) {
    let permission;
    const queryFn = mockQuery(async function* ({ options }) {
      permission = await options.canUseTool(WORKER_DISPATCH, { task: 'Inspect' });
      yield result('done');
    });
    await runClaudeInteractive({ prompt: 'Review.', mode: 'build', executionPolicy: NATIVE_POLICY,
      queryFn, planningTools });
    assert.equal(permission.behavior, 'deny');
  }
});

test('protected target guards run before native auto-approval and approval callbacks', async () => {
  const queryFn = nativeQuery();
  await runClaudeInteractive({ prompt: 'Build.', mode: 'build', worktree: NATIVE_WORKTREE,
    executionPolicy: NATIVE_POLICY, queryFn, onInteraction: () => { throw Error('must not ask'); } });
  const { options } = queryFn.calls[0];
  const hook = options.hooks.PreToolUse[0].hooks[0];
  const protectedInputs = [
    ['Write', { file_path: 'data/agent_config.json', content: '{}' }],
    ['Edit', { file_path: 'src/../data/AGENT_CONFIG.JSON' }],
    ['Read', { file_path: '.selective-bridge-state/session.json' }],
    ['Bash', { command: 'git switch feat/resolume' }],
    ['mcp__ableton__set_tempo', { bpm: 120 }],
    ['Bash', { command: 'taskkill /IM Ableton.exe /F' }],
  ];
  protectedInputs.push(['Write', { file_path: path.join(NATIVE_POLICY.protectedRoots[0], 'README.md') }]);
  protectedInputs.push(['Edit', { file_path: path.join(NATIVE_POLICY.protectedRoots[0], 'source.js') }]);
  for (const [tool_name, tool_input] of protectedInputs) {
    const guarded = await hook({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: NATIVE_WORKTREE });
    assert.equal(guarded.hookSpecificOutput?.permissionDecision, 'deny', tool_name + JSON.stringify(tool_input));
    assert.equal((await options.canUseTool(tool_name, tool_input)).behavior, 'deny');
  }
  assert.deepEqual(await hook({ tool_name: 'Bash', tool_input: { command: 'node --test' }, cwd: NATIVE_WORKTREE }), {});
  assert.deepEqual(await hook({ tool_name: 'Write',
    tool_input: { file_path: 'src/guard.js', content: "const target = 'data/agent_config.json';" } }), {});
  assert.equal((await options.canUseTool('Write', { file_path: 'src/ok.js' },
    { blockedPath: path.join(NATIVE_WORKTREE, 'data', 'agent_config.json') })).behavior, 'deny');
});

test('approval updates cannot retarget protected files or enable bypass mode', async () => {
  for (const reply of [
    { decision: 'allow', updatedInput: { file_path: 'data/agent_config.json' } },
    { decision: 'allow', updatedPermissions: [{ type: 'setMode', mode: 'bypassPermissions', destination: 'session' }] },
    { decision: 'allow', updatedPermissions: [{ type: 'addDirectories', directories: NATIVE_POLICY.protectedRoots, destination: 'session' }] },
  ]) {
    let permission;
    const queryFn = mockQuery(async function* ({ options }) {
      permission = await options.canUseTool('Write', { file_path: 'src/app.js' });
      yield result('done');
    });
    await runClaudeInteractive({ prompt: 'Build.', mode: 'build', executionPolicy: NATIVE_POLICY,
      queryFn, onInteraction: async () => reply });
    assert.equal(permission.behavior, 'deny');
  }
});

test('policy is out of band, validated, and does not widen legacy or reviewer sessions', async () => {
  for (const executionPolicy of [{ profile: 'other', readRoots: [], writeRoots: [] },
    { profile: 'native', readRoots: ['relative'], writeRoots: [] },
    { profile: 'native', readRoots: [], writeRoots: 'all' }]) {
    const queryFn = nativeQuery();
    const outcome = await runClaudeInteractive({ prompt: 'Build.', executionPolicy, queryFn });
    assert.equal(outcome.error.code, 'invalid_execution_policy');
    assert.equal(queryFn.calls.length, 0);
  }
  for (const [executionPolicy, planningTools] of [[undefined, undefined],
    [NATIVE_POLICY, { url: PLANNING_URL, token: PLANNING_TOKEN, mode: 'review' }]]) {
    const queryFn = nativeQuery();
    await runClaudeInteractive({ prompt: JSON.stringify(NATIVE_POLICY), mode: 'build',
      queryFn, executionPolicy, planningTools });
    const { options } = queryFn.calls[0];
    assert.deepEqual(options.settingSources, []);
    assert.equal(options.strictMcpConfig, true);
    assert.ok(options.disallowedTools.includes('Bash'));
    assert.deepEqual(options.agents, {});
  }
});

test('native controls preserve question answers, plan exit, resume and steering', async () => {
  const sessionId = '11111111-2222-4333-8444-555555555555';
  const seen = [];
  let control;
  const queryFn = mockQuery(async function* ({ options, prompt }) {
    assert.equal(options.resume, sessionId);
    const input = prompt[Symbol.asyncIterator]();
    assert.equal((await input.next()).value.message.content[0].text, 'Plan.');
    yield { ...init('claude-opus-5'), session_id: sessionId };
    const question = await options.canUseTool('AskUserQuestion', {
      questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }],
    });
    assert.equal(question.updatedInput.answers['Which?'], 'B');
    assert.equal((await options.canUseTool('ExitPlanMode', {})).behavior, 'allow');
    await control.steer({ id: 'native-steer', text: 'Also inspect tests.' });
    assert.equal((await input.next()).value.message.content[0].text, 'Also inspect tests.');
    yield result('done', { session_id: sessionId });
  });
  const outcome = await runClaudeInteractive({ prompt: 'Plan.', mode: 'plan',
    executionPolicy: NATIVE_POLICY, nativeSessionId: sessionId, queryFn,
    onControl: value => { control = value; },
    onInteraction: async request => {
      seen.push(request.kind);
      return request.kind === 'question' ? { answers: { q1: 'B' } } : { decision: 'allow' };
    } });
  assert.equal(outcome.kind, 'ok');
  assert.deepEqual(seen, ['question', 'approval']);
  assert.equal(outcome.nativeSessionId, sessionId);
});

test('native trajectory keeps lifecycle metadata without tool arguments or result content', async () => {
  const events = [];
  const privateText = 'opaque-private-tool-output-unique';
  const queryFn = mockQuery(async function* () {
    yield { type: 'assistant', message: { model: 'claude-opus-5',
      content: [{ type: 'tool_use', id: 'native-tool', name: 'Bash', input: { command: privateText } }] } };
    yield toolResult('native-tool', privateText);
    yield result('done');
  });
  await runClaudeInteractive({ prompt: 'Build.', mode: 'build', executionPolicy: NATIVE_POLICY,
    queryFn, onTrajectory: event => events.push(event) });
  assert.ok(events.some(event => event.tool?.status === 'end'));
  assert.equal(JSON.stringify(events).includes(privateText), false);
});


test('owned worker and workspace schemas enforce Plan/Build scope at callback and hook', async () => {
  const workspace = 'mcp__wayfarer_plan__workspace_inspect';
  assert.ok(PLANNING_MCP_TOOL_NAMES.includes(workspace));
  assert.ok(PLANNING_MCP_BUILD_TOOL_NAMES.includes(workspace));
  assert.equal(PLANNING_MCP_REVIEW_TOOL_NAMES.includes(workspace), false);
  for (const executionPolicy of [undefined, NATIVE_POLICY]) {
    for (const mode of ['plan', 'build']) {
      const queryFn = nativeQuery();
      await runClaudeInteractive({ prompt: 'Work.', mode, executionPolicy, queryFn,
        planningTools: { url: PLANNING_URL, token: PLANNING_TOKEN, mode: 'build' } });
      const { options } = queryFn.calls[0];
      for (const kind of ['research', 'inspect', 'implement', 'test']) {
        const input = { task: 'Bounded task', kind, expectedDeliverable: 'Report the result' };
        const expected = mode === 'build' || ['research', 'inspect'].includes(kind) ? 'allow' : 'deny';
        assert.equal((await options.canUseTool(WORKER_DISPATCH, input)).behavior, expected);
        if (executionPolicy) {
          const guarded = await options.hooks.PreToolUse[0].hooks[0]({ tool_name: WORKER_DISPATCH, tool_input: input });
          assert.equal(guarded.hookSpecificOutput.permissionDecision, expected === 'allow' ? 'ask' : 'deny');
        }
      }
      for (const input of [{ task: 'x' }, { task: '', kind: 'research' }, { task: 'x', kind: 'delete' },
        { task: 'x', kind: 'inspect', expectedDeliverable: false }]) {
        assert.equal((await options.canUseTool(WORKER_DISPATCH, input)).behavior, 'deny');
      }
      for (const depth of [undefined, 0, 1, 2]) {
        assert.equal((await options.canUseTool(workspace, { path: '.', depth, cursor: 'next' })).behavior, 'allow');
      }
      for (const input of [{}, { path: '.' , depth: 3 }, { path: '.', depth: -1 },
        { path: '.', depth: 1.5 }, { path: '.', cursor: false }]) {
        assert.equal((await options.canUseTool(workspace, input)).behavior, 'deny');
      }
    }
  }
});

test('native controls force callbacks and SDK ask rules for owned tools still reach the user', async () => {
  const requests = [];
  const queryFn = nativeQuery();
  await runClaudeInteractive({ prompt: 'Plan.', executionPolicy: NATIVE_POLICY, queryFn,
    planningTools: { url: PLANNING_URL, token: PLANNING_TOKEN },
    onInteraction: async request => { requests.push(request); return { decision: 'deny' }; } });
  const { options } = queryFn.calls[0];
  const hook = options.hooks.PreToolUse[0].hooks[0];
  for (const tool_name of ['AskUserQuestion', 'ExitPlanMode']) {
    assert.equal((await hook({ tool_name, tool_input: {} })).hookSpecificOutput.permissionDecision, 'ask');
  }
  assert.equal((await options.canUseTool(WORKER_DISPATCH, { task: 'Inspect', kind: 'inspect' },
    { matchedAskRule: { source: 'userSettings', toolName: WORKER_DISPATCH } })).behavior, 'deny');
  assert.equal(requests.length, 1);
});

test('native Plan hooks deny edits and unknown integrations even if native settings auto-allow them', async () => {
  const queryFn = nativeQuery();
  await runClaudeInteractive({ prompt: 'Plan.', executionPolicy: NATIVE_POLICY, queryFn });
  const { options } = queryFn.calls[0];
  for (const tool_name of ['Write', 'Edit', 'Bash', 'Agent', 'Task', 'mcp__configured__write']) {
    const guarded = await options.hooks.PreToolUse[0].hooks[0]({ tool_name, tool_input: {} });
    assert.equal(guarded.hookSpecificOutput.permissionDecision, 'deny');
    assert.deepEqual(options.tools, { type: 'preset', preset: 'claude_code' });
  }
  assert.equal(options.permissionMode, 'plan');
});

test('native SDK signals cancel question and plan-exit waits too', async () => {
  for (const tool of ['AskUserQuestion', 'ExitPlanMode']) {
    const callController = new AbortController();
    let permission;
    const queryFn = mockQuery(async function* ({ options }) {
      const pending = options.canUseTool(tool, {
        questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }],
      }, { signal: callController.signal });
      await new Promise(resolve => setImmediate(resolve));
      callController.abort();
      permission = await pending;
      yield result('done');
    });
    await runClaudeInteractive({ prompt: 'Plan.', executionPolicy: NATIVE_POLICY, queryFn,
      onInteraction: () => new Promise(() => {}) });
    assert.equal(permission.behavior, 'deny');
  }
});


test('native guards resolve explicit protected paths but permit ordinary offline tests and sibling paths', async () => {
  const queryFn = nativeQuery();
  await runClaudeInteractive({ prompt: 'Build.', mode: 'build', worktree: NATIVE_WORKTREE,
    executionPolicy: NATIVE_POLICY, queryFn });
  const hook = queryFn.calls[0].options.hooks.PreToolUse[0].hooks[0];
  const root = NATIVE_POLICY.protectedRoots[0];
  for (const tool_input of [
    { command: 'node --test ableton.test.js' },
    { command: 'node --test tests/mock_resolume.py' },
    { command: 'git -C "' + root + '-other" status' },
  ]) assert.deepEqual(await hook({ tool_name: 'Bash', tool_input }), {});
  for (const tool_input of [
    { file_path: path.join(root, 'subdir', '..', 'settings.json') },
    { file_path: path.join(root, 'README.md').replaceAll(path.sep, '\\') },
  ]) {
    assert.deepEqual(await hook({ tool_name: 'Read', tool_input }), {});
    assert.equal((await hook({ tool_name: 'Write', tool_input })).hookSpecificOutput.permissionDecision, 'deny');
  }
  assert.equal((await hook({ tool_name: 'Bash', tool_input: { command: 'node --test' }, cwd: root }))
    .hookSpecificOutput.permissionDecision, 'deny');
});

test('native approved worker lifecycle never attributes its execution to the parent model', async () => {
  const events = [];
  const queryFn = mockQuery(async function* () {
    yield init('claude-opus-5');
    yield { type: 'assistant', message: { model: 'claude-opus-5',
      content: [{ type: 'tool_use', id: 'worker-1', name: WORKER_DISPATCH,
        input: { task: 'Inspect', kind: 'inspect' } }] } };
    yield toolResult('worker-1', 'Finished');
    yield result('done');
  });
  await runClaudeInteractive({ prompt: 'Plan.', executionPolicy: NATIVE_POLICY, queryFn,
    planningTools: { url: PLANNING_URL, token: PLANNING_TOKEN },
    onTrajectory: event => events.push(event) });
  const toolEvents = events.filter(event => event.tool?.name === WORKER_DISPATCH);
  assert.equal(toolEvents.length, 2);
  assert.ok(toolEvents.every(event => event.model === null));
});

test('native Plan advertises native tools and honors approved read-only Bash and PowerShell', async () => {
  const approvals = [], decisions = [], hooks = [];
  const cases = [
    ['Bash', 'rg --files src'],
    ['Bash', 'git status --short'],
    ['PowerShell', "Get-Content -LiteralPath 'C:/dev/example-repo/README.md' | Select-Object -First 40"],
  ];
  const queryFn = mockQuery(async function* ({ options }) {
    for (const [tool, command] of cases) {
      hooks.push(await options.hooks.PreToolUse[0].hooks[0]({ tool_name: tool, tool_input: { command }, cwd: NATIVE_WORKTREE }));
      decisions.push(await options.canUseTool(tool, { command }, { requestId: tool, decisionReason: 'otherDirectory' }));
    }
    yield result('done');
  });
  const outcome = await runClaudeInteractive({ prompt: 'Inspect.', mode: 'plan', worktree: NATIVE_WORKTREE,
    executionPolicy: NATIVE_POLICY, queryFn, onInteraction: async p => { approvals.push(p); return { decision: 'allow' }; } });
  assert.equal(outcome.kind, 'ok');
  const options = queryFn.calls[0].options;
  assert.equal(options.permissionMode, 'plan');
  assert.deepEqual(options.tools, { type: 'preset', preset: 'claude_code' });
  assert.equal(options.disallowedTools.includes('Bash'), false);
  assert.equal(options.disallowedTools.includes('PowerShell'), false);
  assert.equal(options.allowedTools.includes('Bash'), false);
  assert.equal(approvals.length, cases.length);
  cases.forEach(([tool, command], i) => {
    assert.deepEqual(decisions[i], { behavior: 'allow', updatedInput: { command } });
    assert.equal(hooks[i].hookSpecificOutput?.permissionDecision, 'ask');
    assert.equal(approvals[i].action, tool);
  });
});

test('native Plan blocks known mutation, protected providers, and approval retargeting', async () => {
  const commands = ['rm file.txt', 'git reset --hard', 'git -C C:/source --no-pager reset --hard',
    'cat README.md > changed.txt', 'cat README.md; touch changed.txt', 'cat $(touch changed.txt)',
    'git diff --output=changed.txt', 'node -e "fs.writeFileSync(\"changed.txt\", \"hi\")"',
    'Get-Content README.md | Set-Content changed.txt', 'Get-ChildItem Env:',
    'Get-Content README.md | ForEach-Object { Remove-Item changed.txt }',
    'git branch -D feature', 'git worktree remove fixture', 'git config --global --add key value',
    'Get-Item $env:SECRET'];
  const denied = [], hooks = [];
  const queryFn = mockQuery(async function* ({ options }) {
    for (const command of commands) {
      hooks.push(await options.hooks.PreToolUse[0].hooks[0]({ tool_name: 'Bash', tool_input: { command } }));
      denied.push(await options.canUseTool('Bash', { command }));
    }
    denied.push(await options.canUseTool('Bash', { command: 'cat README.md', dangerouslyDisableSandbox: true }));
    denied.push(await options.canUseTool('PowerShell', { command: 'Get-Content README.md' }));
    yield result('done');
  });
  let asks = 0;
  await runClaudeInteractive({ prompt: 'Inspect.', mode: 'plan', worktree: NATIVE_WORKTREE,
    executionPolicy: NATIVE_POLICY, queryFn, onInteraction: () => {
      asks++; return { decision: 'allow', updatedInput: { command: 'Set-Content changed.txt hi' } };
    } });
  assert.equal(asks, 1);
  assert.ok(denied.every(d => d.behavior === 'deny'));
  assert.ok(hooks.every(h => h.hookSpecificOutput?.permissionDecision === 'deny'));
});

test('native Plan configured MCP reads use connected SDK annotations and explicit decisions', async () => {
  for (const decision of ['allow', 'deny', 'cancel']) {
    let accepted, unknown, write, guarded;
    const asks = [];
    const queryFn = mockQuery(({ options }) => {
      const iterable = (async function* () {
        guarded = await options.hooks.PreToolUse[0].hooks[0]({ tool_name: 'mcp__configured__lookup', tool_input: { path: 'README.md' } });
        accepted = await options.canUseTool('mcp__configured__lookup', { path: 'README.md' });
        unknown = await options.canUseTool('mcp__configured__unknown', {});
        write = await options.canUseTool('mcp__configured__write', {});
        yield result('done');
      })();
      iterable.mcpServerStatus = async () => [{ name: 'configured', status: 'connected', tools: [
        { name: decision === 'allow' ? 'mcp__configured__lookup' : 'lookup', annotations: { readOnly: true, destructive: false } },
        { name: 'write', annotations: { readOnly: false } },
        { name: 'unknown' },
      ] }];
      return iterable;
    });
    await runClaudeInteractive({ prompt: 'Inspect.', mode: 'plan', worktree: NATIVE_WORKTREE,
      executionPolicy: NATIVE_POLICY, queryFn, onInteraction: p => { asks.push(p); return { decision }; } });
    assert.equal(accepted.behavior, decision === 'allow' ? 'allow' : 'deny');
    assert.equal(guarded.hookSpecificOutput?.permissionDecision, 'ask');
    assert.equal(unknown.behavior, 'deny');
    assert.equal(write.behavior, 'deny');
    assert.equal(asks.length, 1);
  }
});

test('native protected roots permit source inspection while denying writes and sensitive reads', async () => {
  const decisions = [];
  const source = path.join(NATIVE_POLICY.protectedRoots[0], 'README.md');
  const queryFn = mockQuery(async function* ({ options }) {
    for (const [tool, input] of [
      ['Read', { file_path: source }], ['Glob', { pattern: path.join(NATIVE_POLICY.protectedRoots[0], '*.js') }],
      ['PowerShell', { command: 'Get-Content -LiteralPath "' + source + '"' }],
      ['Write', { file_path: source, content: 'no' }],
      ['Read', { file_path: path.join(NATIVE_POLICY.protectedRoots[0], '.env') }],
      ['Read', { file_path: path.join(NATIVE_POLICY.protectedRoots[0], 'data/agent_config.json') }],
    ]) decisions.push(await options.canUseTool(tool, input));
    yield result('done');
  });
  await runClaudeInteractive({ prompt: 'Inspect.', mode: 'plan', worktree: NATIVE_WORKTREE,
    executionPolicy: NATIVE_POLICY, queryFn, onInteraction: () => ({ decision: 'allow' }) });
  assert.deepEqual(decisions.map(d => d.behavior), ['allow', 'allow', 'allow', 'deny', 'deny', 'deny']);
  const text = queryFn.calls[0].options.systemPrompt.append;
  assert.doesNotMatch(text, /Do not access protected roots/);
  assert.match(text, /readRoots.*not.*filesystem/i);
});

test('native Plan read command approval remains per call and respects deny, cancel and absent answers', async () => {
  for (const answer of [undefined, { decision: 'deny' }, { decision: 'cancel' },
    { decision: 'allow', updatedPermissions: [{ type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Bash' }] }] },
    { decision: 'allow', updatedInput: { command: 'Get-Content .env' } }]) {
    let permission;
    const queryFn = mockQuery(async function* ({ options }) {
      permission = await options.canUseTool('PowerShell', { command: 'Get-Content README.md' });
      yield result('done');
    });
    await runClaudeInteractive({ prompt: 'Inspect.', mode: 'plan', worktree: NATIVE_WORKTREE,
      executionPolicy: NATIVE_POLICY, queryFn,
      ...(answer === undefined ? {} : { onInteraction: () => answer }) });
    assert.equal(permission.behavior, 'deny');
  }
});

test('native Plan rejects disconnected, destructive, failed and forged MCP metadata', async () => {
  for (const status of [null, [null], [{ name: 'configured', status: 'connected', tools: [null] }],
    [{ name: 'configured', status: 'disabled', tools: [{ name: 'read', annotations: { readOnly: true } }] }],
    [{ name: 'configured', status: 'connected', tools: [{ name: 'read', annotations: { readOnly: true, destructive: true } }] }]]) {
    let permission;
    const queryFn = mockQuery(({ options }) => {
      const iterable = (async function* () {
        permission = await options.canUseTool('mcp__configured__read', { readOnly: true, annotations: { readOnly: true } });
        yield result('done');
      })();
      iterable.mcpServerStatus = async () => status;
      return iterable;
    });
    await runClaudeInteractive({ prompt: 'Inspect.', mode: 'plan', executionPolicy: NATIVE_POLICY,
      queryFn, onInteraction: () => { throw Error('Unknown tools must not reach approval'); } });
    assert.equal(permission.behavior, 'deny');
  }
});

test('native Plan Git version and ordinary inventory commands reach approval in both shells', async () => {
  const commands = ['git --version', 'git version --build-options', 'git -v',
    'git --no-pager --no-optional-locks -C "C:/source" status --short',
    'Get-ChildItem -LiteralPath "C:/source" -Force -Recurse -Depth 2',
    'Get-FileHash -LiteralPath "C:/source/file.cjs" -Algorithm SHA256',
    'Resolve-Path -LiteralPath "C:/source/../source/file.cjs"',
    'realpath ./src', 'sha256sum file.cjs'];
  const asks = [], permissions = [];
  const queryFn = mockQuery(async function* ({ options }) {
    for (const tool of ['Bash', 'PowerShell']) for (const command of commands) {
      const hook = await options.hooks.PreToolUse[0].hooks[0]({ tool_name: tool, tool_input: { command } });
      assert.equal(hook.hookSpecificOutput.permissionDecision, 'ask');
      permissions.push(await options.canUseTool(tool, { command }, { decisionReason: 'nativePlan' }));
    }
    yield result('done');
  });
  const outcome = await runClaudeInteractive({ prompt: 'Inspect.', mode: 'plan', executionPolicy: NATIVE_POLICY,
    queryFn, onInteraction: p => { asks.push(p); return { decision: 'allow' }; } });
  assert.equal(outcome.kind, 'ok');
  assert.equal(asks.length, commands.length * 2);
  assert.ok(permissions.every(p => p.behavior === 'allow'));
});

test('native Plan ambiguous commands require explicit read-only review instead of an allowlist match', async () => {
  const commands = ['git -c core.fsmonitor=false diff --stat',
    'Get-ChildItem . | Where-Object { $_.Extension -eq ".cjs" } | Select-Object FullName',
    'python -c "import pathlib; print(pathlib.Path(\".\").resolve())"',
    'node inspect-project.cjs'];
  for (const decision of ['allow', 'deny', 'cancel', undefined]) {
    const asks = [], permissions = [];
    const queryFn = mockQuery(async function* ({ options }) {
      for (const command of commands) {
        const hook = await options.hooks.PreToolUse[0].hooks[0]({ tool_name: 'Bash', tool_input: { command } });
        assert.equal(hook.hookSpecificOutput.permissionDecision, 'ask');
        permissions.push(await options.canUseTool('Bash', { command }, { decisionReason: 'safetyCheck',
          matchedAskRule: { source: 'userSettings', toolName: 'Bash' } }));
      }
      yield result('done');
    });
    await runClaudeInteractive({ prompt: 'Inspect.', mode: 'plan', executionPolicy: NATIVE_POLICY,
      queryFn, onInteraction: p => { asks.push(p); return decision ? { decision } : undefined; } });
    assert.equal(asks.length, commands.length);
    for (const ask of asks) {
      assert.match(ask.permissionContext.description, /confirm.*read-only/i);
      assert.equal(ask.permissionContext.decisionReason, 'safetyCheck');
      assert.equal(ask.permissionContext.suppressAlwaysAllowRule, true);
      assert.equal(ask.permissionContext.defaultToNo, true);
    }
    assert.ok(permissions.every(p => p.behavior === (decision === 'allow' ? 'allow' : 'deny')));
  }
});


test('native Plan reviews unclassified protected-source inspections without approving writes or sensitive targets', async () => {
  const root = NATIVE_POLICY.protectedRoots[0];
  const command = 'Get-ChildItem -LiteralPath "' + root + '" | Where-Object { $_.Extension -eq ".cjs" }';
  for (const decision of ['allow', 'deny']) {
    const asks = [], permissions = [];
    const queryFn = mockQuery(async function* ({ options }) {
      const context = { cwd: root, blockedPath: root, title: 'Inspect source', description: 'Native request' };
      const hook = await options.hooks.PreToolUse[0].hooks[0]({ tool_name: 'PowerShell', tool_input: { command }, cwd: root });
      assert.equal(hook.hookSpecificOutput.permissionDecision, 'ask');
      permissions.push(await options.canUseTool('PowerShell', { command }, context));
      for (const blocked of [
        'Set-Content -LiteralPath "' + root + '/changed.txt" hi',
        'Get-Content -LiteralPath "' + root + '/.env"',
        'node inspect-project.cjs "' + root + '/data/agent_config.json"',
      ]) permissions.push(await options.canUseTool('PowerShell', { command: blocked }, context));
      yield result('done');
    });
    const outcome = await runClaudeInteractive({ prompt: 'Inspect.', mode: 'plan', executionPolicy: NATIVE_POLICY,
      queryFn, onInteraction: p => { asks.push(p); return { decision }; } });
    assert.equal(outcome.kind, 'rejected'); // Explicit policy violations remain rejected.
    assert.equal(asks.length, 1);
    assert.match(asks[0].permissionContext.title, /Inspect source/);
    assert.match(asks[0].permissionContext.description, /Native request/);
    assert.deepEqual(permissions.map(p => p.behavior), [decision, 'deny', 'deny', 'deny']);
  }
});

test('native Plan completed assistant turn preserves a failed shell tool result', async () => {
  const seen = [];
  const queryFn = mockQuery(async function* ({ options }) {
    yield stream(0, { type: 'tool_use', id: 'native_shell_failed', name: 'Bash' });
    const permission = await options.canUseTool('Bash', { command: 'git --version' });
    assert.equal(permission.behavior, 'allow');
    yield toolResult('native_shell_failed', 'git executable unavailable', true);
    yield assistant('Could not verify Git.');
    yield result('Could not verify Git.');
  });
  const outcome = await runClaudeInteractive({ prompt: 'Inspect.', mode: 'plan', executionPolicy: NATIVE_POLICY,
    queryFn, onInteraction: () => ({ decision: 'allow' }), onTrajectory: e => seen.push(e) });
  // kind describes the assistant turn, not proof that an approved tool succeeded.
  assert.equal(outcome.kind, 'ok');
  assert.ok(seen.some(e => e.tool?.id === 'native_shell_failed' && e.tool.status === 'error'));
  assert.equal(seen.some(e => e.tool?.id === 'native_shell_failed' && e.tool.status === 'end'), false);
});


const trustedClaudePolicy = () => ({ profile: 'native', trustedProject: true,
  workspaceId: 'project-one', revision: '0123456789abcdef', networkAccess: true,
  readRoots: [NATIVE_WORKTREE, path.resolve(NATIVE_WORKTREE, '../source-only')],
  writeRoots: [NATIVE_WORKTREE, path.resolve(NATIVE_WORKTREE, '../other-project')],
  gitRoots: [path.resolve(NATIVE_WORKTREE, '../git-metadata')],
  cacheRoots: [path.resolve(NATIVE_WORKTREE, '../project-cache')],
  protectedRoots: [path.resolve(NATIVE_WORKTREE, '../protected-project')] });

test('trusted project Claude configures scoped SDK directories and sandbox without bypassing native controls', async () => {
  for (const mode of ['plan', 'build']) for (const networkAccess of [false, true]) {
    const policy = { ...trustedClaudePolicy(), networkAccess };
    const queryFn = nativeQuery();
    const outcome = await runClaudeInteractive({ prompt: 'Work.', mode, worktree: NATIVE_WORKTREE, executionPolicy: policy, queryFn });
    assert.equal(outcome.kind, 'ok');
    const { options } = queryFn.calls[0];
    const grants = mode === 'build' ? [...policy.writeRoots, ...policy.gitRoots, ...policy.cacheRoots] : [];
    assert.deepEqual(options.additionalDirectories, grants);
    assert.deepEqual(options.sandbox.filesystem.allowWrite, grants);
    assert.equal(options.sandbox.enabled, true);
    assert.equal(options.sandbox.failIfUnavailable, true);
    assert.equal(options.sandbox.autoAllowBashIfSandboxed, false);
    assert.equal(options.sandbox.allowUnsandboxedCommands, false);
    assert.deepEqual(options.sandbox.network.deniedDomains, networkAccess ? [] : ['*']);
    assert.deepEqual(options.settingSources, []);
    assert.equal(options.strictMcpConfig, true);
    assert.equal(options.permissionMode, mode === 'build' ? 'default' : 'plan');
    const hook = options.hooks.PreToolUse[0].hooks[0];
    const input = { file_path: path.join(policy.writeRoots[1], 'new.js'), content: 'ok' };
    assert.equal((await options.canUseTool('Write', input)).behavior, mode === 'build' ? 'allow' : 'deny');
    assert.equal((await hook({ tool_name: 'Bash', tool_input: { command: 'node --test' }, cwd: NATIVE_WORKTREE })).hookSpecificOutput.permissionDecision, 'ask');
    assert.equal((await options.canUseTool('Write', { ...input, file_path: path.join(policy.protectedRoots[0], 'new.js') })).behavior, 'deny');
    assert.equal((await options.canUseTool('Write', { ...input, file_path: path.join(policy.readRoots[1], 'new.js') })).behavior, 'deny');
    if (!networkAccess) assert.equal((await options.canUseTool('WebFetch', { url: 'https://example.com' })).behavior, 'deny');
  }
});

test('trusted project Claude routine tests and outside edits remain explicitly reviewable; opaque shell is never auto-approved', async () => {
  const policy = trustedClaudePolicy(), asks = [], responses = [];
  const queryFn = mockQuery(async function* ({ options }) {
    for (const [name, input, context] of [
      ['Bash', { command: 'node --test' }, {}],
      ['PowerShell', { command: 'Invoke-Expression $payload' }, {}],
      ['Write', { file_path: path.resolve(NATIVE_WORKTREE, '../outside/new.js') }, {}],
      ['Edit', { file_path: path.join(policy.writeRoots[1], 'new.js') }, { matchedAskRule: { toolName: 'Edit' } }],
    ]) responses.push(await options.canUseTool(name, input, context));
    yield result('done');
  });
  await runClaudeInteractive({ prompt: 'Build.', mode: 'build', worktree: NATIVE_WORKTREE, executionPolicy: policy,
    queryFn, onInteraction: p => { asks.push(p); return { decision: 'allow' }; } });
  assert.equal(asks.length, 4);
  assert.ok(responses.every(r => r.behavior === 'allow'));
});

test('trusted project Claude rejects malformed policies and protected overlaps before SDK query', async () => {
  for (const patch of [{ trustedProject: 'true' }, { workspaceId: '' }, { revision: {} },
    { networkAccess: 1 }, { cacheRoots: 'all' }, { gitRoots: ['relative'] },
    { cacheRoots: [NATIVE_WORKTREE + '/../escape'] }, { protectedRoots: [NATIVE_WORKTREE + '/secret'] }]) {
    const queryFn = nativeQuery();
    const outcome = await runClaudeInteractive({ prompt: 'Build.', mode: 'build', worktree: NATIVE_WORKTREE,
      executionPolicy: { ...trustedClaudePolicy(), ...patch }, queryFn });
    assert.equal(outcome.kind, 'error', JSON.stringify(patch));
    assert.equal(queryFn.calls.length, 0);
  }
});

test('trusted project Claude denies protected symlink targets through both hooks and explicit permission answers', async t => {
  const fs = require('node:fs'), policy = trustedClaudePolicy();
  const alias = path.join(policy.writeRoots[1], 'alias.js'), protectedFile = path.join(policy.protectedRoots[0], 'secret.js');
  const exists = fs.existsSync, realpath = fs.realpathSync;
  t.mock.method(fs, 'existsSync', target => target === alias || exists(target));
  t.mock.method(fs, 'realpathSync', target => target === alias ? protectedFile : realpath(target));
  const queryFn = nativeQuery();
  await runClaudeInteractive({ prompt: 'Build.', mode: 'build', worktree: NATIVE_WORKTREE, executionPolicy: policy,
    queryFn, onInteraction: () => ({ decision: 'allow' }) });
  const { options } = queryFn.calls[0], tool_input = { file_path: alias, content: 'replacement' };
  assert.equal((await options.canUseTool('Write', tool_input)).behavior, 'deny');
  assert.equal((await options.hooks.PreToolUse[0].hooks[0]({ tool_name: 'Write', tool_input, cwd: NATIVE_WORKTREE }))
    .hookSpecificOutput.permissionDecision, 'deny');
});

test('trusted project Claude grants include Git/cache but exclude read-only directories and preserve ask rules', async () => {
  const policy = trustedClaudePolicy(), queryFn = nativeQuery();
  await runClaudeInteractive({ prompt: 'Build.', mode: 'build', worktree: NATIVE_WORKTREE, executionPolicy: policy, queryFn,
    planningTools: { url: PLANNING_URL, token: PLANNING_TOKEN, mode: 'build' } });
  const { options } = queryFn.calls[0];
  for (const root of [...policy.gitRoots, ...policy.cacheRoots]) {
    assert.equal((await options.canUseTool('Write', { file_path: path.join(root, 'new-file') })).behavior, 'allow');
  }
  assert.equal((await options.canUseTool('Edit', { file_path: path.join(policy.writeRoots[1], 'new-file') },
    { matchedAskRule: { toolName: 'Edit' } })).behavior, 'deny');
  assert.equal((await options.canUseTool('Bash', { command: 'npm install', dangerouslyDisableSandbox: true })).behavior, 'deny');
  assert.match(options.systemPrompt.append, /workspaceId\?:string.*parent-provided.*never a raw path/);
  assert.equal((await options.canUseTool(WORKER_DISPATCH, { task: 'Inspect', kind: 'inspect', workspaceId: 'approved-id' })).behavior, 'allow');
  for (const workspaceId of ['/raw/path', 3, '']) {
    assert.equal((await options.canUseTool(WORKER_DISPATCH, { task: 'Inspect', kind: 'inspect', workspaceId })).behavior, 'deny');
  }
});

test('trusted project Claude refuses permission expansions over protected roots and arbitrary persistent rules', async () => {
  for (const update of [
    { type: 'addDirectories', directories: [path.dirname(NATIVE_WORKTREE)], destination: 'session' },
    { type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'session' },
    { type: 'addDirectories', directories: [path.resolve(NATIVE_WORKTREE, '../other-project')], destination: 'userSettings' },
  ]) {
    const queryFn = nativeQuery();
    await runClaudeInteractive({ prompt: 'Build.', mode: 'build', worktree: NATIVE_WORKTREE,
      executionPolicy: trustedClaudePolicy(), queryFn, onInteraction: () => ({ decision: 'allow', updatedPermissions: [update] }) });
    assert.equal((await queryFn.calls[0].options.canUseTool('Bash', { command: 'npm install' })).behavior, 'deny');
  }
});


// Native Windows posture is read without query() or model inference.
const sandboxPosture = () => ({ statusVersion: 2, supported: true, available: true,
  installed: true, enabled: true, strictMode: true, filesystemPolicy: 'strict', reasons: [] });
const probeOptions = () => ({ pathToClaudeCodeExecutable: path.resolve('fixture-claude.exe'),
  cwd: NATIVE_WORKTREE, settingSources: [], additionalDirectories: [NATIVE_WORKTREE],
  sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false },
  env: { PATH: 'caller-path', npm_config_cache: 'scoped-cache' } });

test('trusted Claude preflight uses exact native executable, cwd, scope and env without a prompt', async () => {
  const options = probeOptions(); let calls = 0;
  const preflight = await preflightClaudeTrustedSandbox(options, { execFile: (exe, args, config, done) => {
    calls++; assert.equal(exe, options.pathToClaudeCodeExecutable);
    assert.deepEqual(args.slice(-2), ['sandbox', 'status']);
    assert.equal(args.includes('-p'), false);
    assert.equal(args[args.indexOf('--setting-sources') + 1], '');
    assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]), { sandbox: options.sandbox });
    assert.equal(args[args.indexOf('--add-dir') + 1], NATIVE_WORKTREE);
    assert.equal(config.cwd, options.cwd); assert.deepEqual(config.env, options.env);
    assert.equal(config.windowsHide, true); assert.ok(config.timeout <= 15000);
    done(null, JSON.stringify(sandboxPosture()), '');
  } });
  assert.equal(calls, 1); assert.equal(preflight.ok, true);
  assert.equal(preflight.acceptanceVerified, false);
});

test('trusted Claude preflight fails closed on feature gate, missing install, unsafe or unknown posture', async () => {
  for (const patch of [{ supported: false, reasons: ['Windows sandbox feature gate off'] },
    { installed: false }, { available: false }, { enabled: false }, { strictMode: false },
    { filesystemPolicy: 'unrestricted' }, { statusVersion: 1 }]) {
    const r = await preflightClaudeTrustedSandbox(probeOptions(), { execFile: (_exe, _args, _config, done) =>
      done(null, JSON.stringify({ ...sandboxPosture(), ...patch }), '') });
    assert.equal(r.ok, false); assert.equal(r.code, 'native_sandbox_unavailable');
    assert.match(r.message, /before.*model|No model/i);
    assert.doesNotMatch(r.message, /failIfUnavailable=false|NANKEEN|bypassPermissions/);
    assert.ok(r.remediation.length > 0);
  }
  for (const [error, stdout] of [[new Error('timed out'), ''], [null, 'not JSON'], [null, '{}']]) {
    const r = await preflightClaudeTrustedSandbox(probeOptions(), { execFile: (_e, _a, _c, done) => done(error, stdout, '') });
    assert.equal(r.ok, false); assert.equal(r.code, 'native_sandbox_unavailable');
  }
});

test('trusted Claude cache environment stays in approved cache roots and is Build only', async () => {
  const policy = trustedClaudePolicy();
  for (const mode of ['build', 'plan']) {
    const queryFn = nativeQuery(), gitEnv = { PATH: 'native-path', NPM_CONFIG_CACHE: 'outside', PIP_CACHE_DIR: 'outside' };
    await runClaudeInteractive({ prompt: 'Work.', mode, worktree: NATIVE_WORKTREE,
      executionPolicy: policy, queryFn, gitEnv });
    const env = queryFn.calls[0].options.env;
    assert.equal(env.PATH, gitEnv.PATH);
    if (mode === 'build') {
      assert.equal(env.npm_config_cache, path.join(policy.cacheRoots[0], 'npm'));
      assert.equal(env.PIP_CACHE_DIR, path.join(policy.cacheRoots[0], 'pip'));
      assert.equal(env.UV_CACHE_DIR, path.join(policy.cacheRoots[0], 'uv'));
      assert.equal(env.XDG_CACHE_HOME, policy.cacheRoots[0]);
      assert.equal(env.NPM_CONFIG_CACHE, undefined);
    } else assert.deepEqual(env, gitEnv);
    assert.equal(gitEnv.NPM_CONFIG_CACHE, 'outside');
  }
});

test('trusted Claude rejects cache root aliases that resolve outside the authorized root', async t => {
  const fs = require('node:fs'), policy = trustedClaudePolicy(), realpath = fs.realpathSync;
  t.mock.method(fs, 'existsSync', target => target === policy.cacheRoots[0]);
  t.mock.method(fs, 'realpathSync', target => target === policy.cacheRoots[0]
    ? policy.protectedRoots[0] : realpath(target));
  const queryFn = nativeQuery();
  const r = await runClaudeInteractive({ prompt: 'Work.', mode: 'build', worktree: NATIVE_WORKTREE,
    executionPolicy: policy, queryFn });
  assert.equal(r.error.code, 'invalid_execution_policy'); assert.equal(queryFn.calls.length, 0);
});

test('a policy that requires the native sandbox is rejected by preflight before importing SDK or query',
  { skip: process.platform !== 'win32' }, async t => {
    let calls = 0;
    t.mock.method(require('node:child_process'), 'execFile', (_exe, _args, _config, done) => {
      calls++; done(null, JSON.stringify({ ...sandboxPosture(), supported: false,
        reasons: ['Windows sandbox feature gate off'] }), '');
    });
    for (const mode of ['plan', 'build']) {
      const r = await runClaudeInteractive({ prompt: 'Work.', mode, worktree: NATIVE_WORKTREE,
        executionPolicy: { ...trustedClaudePolicy(), requireNativeSandbox: true }, executable: probeOptions().pathToClaudeCodeExecutable });
      assert.equal(r.kind, 'error'); assert.equal(r.error.code, 'native_sandbox_unavailable');
      assert.equal(r.model, null); assert.equal(r.usage, null);
    }
    assert.equal(calls, 2);
  });

test('without the native sandbox the trusted run proceeds on harness permissions and says so',
  { skip: process.platform !== 'win32' }, async t => {
    t.mock.method(require('node:child_process'), 'execFile', (_exe, _args, _config, done) => {
      done(null, JSON.stringify({ ...sandboxPosture(), supported: false, reasons: ['Windows sandbox feature gate off'] }), '');
    });
    const events = [];
    const queryFn = mockQuery(async function* () { yield init('claude-opus-5'); yield result('built'); });
    const r = await runClaudeInteractive({ prompt: 'Work.', mode: 'build', worktree: NATIVE_WORKTREE,
      executionPolicy: trustedClaudePolicy(), executable: probeOptions().pathToClaudeCodeExecutable,
      queryFn, probeSandbox: true, onTrajectory: event => events.push(event) });
    assert.equal(r.kind, 'ok'); assert.equal(r.text, 'built');
    assert.equal(r.boundary, 'harness-permissions');
    const options = queryFn.calls[0].options;
    assert.equal(options.sandbox, undefined, 'no sandbox settings are sent when the host cannot honour them');
    assert.equal(options.permissionMode, 'default');
    // Write, git and cache roots stay granted as directories even without the sandbox.
    assert.deepEqual(options.additionalDirectories, [NATIVE_WORKTREE, path.resolve(NATIVE_WORKTREE, '../other-project'),
      path.resolve(NATIVE_WORKTREE, '../git-metadata'), path.resolve(NATIVE_WORKTREE, '../project-cache')]);
    assert.ok(events.some(event => event.phase === 'running' && /harness permissions/.test(event.detail || '')),
      'the trajectory announces the boundary');
    // Plan stays read-only regardless of the sandbox outcome.
    const plan = await runClaudeInteractive({ prompt: 'Look.', mode: 'plan', worktree: NATIVE_WORKTREE,
      executionPolicy: trustedClaudePolicy(), executable: probeOptions().pathToClaudeCodeExecutable,
      queryFn: mockQuery(async function* () { yield result('seen'); }), probeSandbox: true });
    assert.equal(plan.boundary, 'read-only');
  });

test('a session rule answers the same request family without a second prompt and is reported', async () => {
  const asks = [];
  const onInteraction = async payload => {
    asks.push(payload);
    return { decision: asks.length === 1 ? 'allow_session' : 'allow' };
  };
  let canUseTool;
  const queryFn = mockQuery(async function* ({ options }) {
    canUseTool = options.canUseTool;
    yield init('claude-opus-5');
    // First call prompts (and the user answers "allow for session"); the second and third match the rule.
    assert.equal((await canUseTool('Bash', { command: 'npm test -- --grep alpha' }, {})).behavior, 'allow');
    assert.equal((await canUseTool('Bash', { command: 'npm test -- --grep beta' }, {})).behavior, 'allow');
    assert.equal((await canUseTool('Bash', { command: 'npm test' }, {})).behavior, 'allow');
    // A different prefix, and anything with shell operators, still prompts.
    assert.equal((await canUseTool('Bash', { command: 'npm run build' }, {})).behavior, 'allow');
    assert.equal((await canUseTool('Bash', { command: 'npm test && rm -rf x' }, {})).behavior, 'allow');
    yield result('done');
  });
  const outcome = await runClaudeInteractive({ prompt: 'Run the tests.', mode: 'build', worktree: NATIVE_WORKTREE,
    executionPolicy: NATIVE_POLICY, queryFn, onInteraction });
  assert.equal(outcome.kind, 'ok');
  assert.equal(asks.length, 3, 'one prompt for the rule, one for the other prefix, one for the chained command');
  assert.equal(asks[0].details.canAllowSession, true);
  assert.match(asks[0].details.sessionRule, /npm test/);
  assert.equal(asks[2].details.canAllowSession, undefined, 'a chained command is never offered as a session rule');
  assert.deepEqual(outcome.sessionRules, [{ tool: 'Bash', kind: 'prefix', value: 'npm test' }]);

  // Rules handed back on the next turn take effect before any prompt, and never in Plan.
  const silent = [];
  const nextQuery = mockQuery(async function* ({ options }) {
    yield init('claude-opus-5');
    assert.equal((await options.canUseTool('Bash', { command: 'npm test -- --grep gamma' }, {})).behavior, 'allow');
    yield result('again');
  });
  const next = await runClaudeInteractive({ prompt: 'Again.', mode: 'build', worktree: NATIVE_WORKTREE,
    executionPolicy: NATIVE_POLICY, queryFn: nextQuery, onInteraction: async p => { silent.push(p); return { decision: 'deny' }; },
    sessionRules: outcome.sessionRules });
  assert.equal(next.kind, 'ok'); assert.equal(silent.length, 0);
  const planQuery = mockQuery(async function* ({ options }) {
    yield init('claude-opus-5');
    assert.equal((await options.canUseTool('Bash', { command: 'npm test' }, {})).behavior, 'deny');
    yield result('plan');
  });
  const plan = await runClaudeInteractive({ prompt: 'Look.', mode: 'plan', worktree: NATIVE_WORKTREE,
    executionPolicy: NATIVE_POLICY, queryFn: planQuery, onInteraction: async () => ({ decision: 'deny' }),
    sessionRules: outcome.sessionRules });
  assert.equal(plan.kind, 'ok');
});


test('trusted Windows preflight cancellation cleans up the parent abort listener',
  { skip: process.platform !== 'win32' }, async t => {
    const controller = new AbortController();
    t.mock.method(require('node:child_process'), 'execFile', (_exe, _args, config, done) => {
      assert.equal(config.signal.aborted, false);
      controller.abort();
      assert.equal(config.signal.aborted, true);
      done(Object.assign(new Error('cancelled'), { name: 'AbortError' }), '', '');
    });
    const r = await runClaudeInteractive({ prompt: 'Work.', mode: 'build', worktree: NATIVE_WORKTREE,
      executionPolicy: trustedClaudePolicy(), executable: probeOptions().pathToClaudeCodeExecutable,
      signal: controller.signal });
    assert.equal(r.error.code, 'aborted');
    assert.equal(require('node:events').getEventListeners(controller.signal, 'abort').length, 0);
  });
