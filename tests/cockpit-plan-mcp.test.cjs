'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { PassThrough } = require('node:stream');
const {
  AGY_RESEARCH,
  FLASH_INSPECT,
  SERVICE_READ,
  SERVICE_WRITE,
  OPEN_ARTIFACT,
  CLAUDE_REVIEW,
  MODE_REVIEW,
  MCP_TOOL_TIMEOUT_ENV,
  REVIEW_TOOL_NAMES,
  BUILD_TOOL_NAMES,
  MODE_ENV,
  PROMPT_LIMIT,
  RESPONSE_LIMIT,
  DEFAULT_TIMEOUT_MS,
  SERVICE_WRITE_TIMEOUT_MS,
  CLAUDE_REVIEW_TIMEOUT_MS,
  transportTimeoutFor,
  PLAN_PATH,
  validatePlanUrl,
  createPlanMcpServer,
  runStdio,
} = require('../src/workers/cockpit-plan-mcp.cjs');
// The module object is kept so the lazily-resolved TOOL_DEFINITIONS getter is read at assertion
// time rather than captured before the sibling service module can be found.
const shim = require('../src/workers/cockpit-plan-mcp.cjs');
const servicesModule = require('../src/workspace/cockpit-services.cjs');
// MCP tool order is not semantic; exact membership (including duplicates) is.
const PLAN_NAMES = ['chat_list', 'chat_read', 'chat_send', 'worker_dispatch', 'workspace_inspect',
  FLASH_INSPECT, AGY_RESEARCH, SERVICE_READ, OPEN_ARTIFACT, CLAUDE_REVIEW];
const assertNames = (actual, expected) => assert.deepEqual([...actual].sort(), [...expected].sort());

const endpoint = (port) => `http://127.0.0.1:${port}${PLAN_PATH}`;
const rpc = (server, method, id, params) =>
  server.handleMessage({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
const call = (server, name, args, id = 1) =>
  rpc(server, 'tools/call', id, { name, arguments: args });

function readRequest(request) {
  return new Promise((resolve) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

async function withLoopback(handler, run) {
  const sockets = new Set();
  const server = http.createServer(handler);
  server.on('connection', (socket) => sockets.add(socket));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await run(endpoint(server.address().port));
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('initialize and tools/list expose the exact expanded top-level Plan toolset', async () => {
  const server = createPlanMcpServer({ env: {}, timeoutMs: 50 });
  const initialized = await rpc(server, 'initialize', 'init-1', { protocolVersion: '2024-11-05' });
  assert.equal(initialized.id, 'init-1');
  assert.equal(initialized.result.protocolVersion, '2024-11-05');
  assert.deepEqual(initialized.result.capabilities, { tools: {} });

  const listed = await rpc(server, 'tools/list', 2);
  assert.deepEqual(listed.result.tools, shim.TOOL_DEFINITIONS);
  assertNames(shim.TOOL_NAMES, PLAN_NAMES);
  assertNames(listed.result.tools.map((tool) => tool.name), PLAN_NAMES);
  const [flash, agy, service] = [FLASH_INSPECT, AGY_RESEARCH, SERVICE_READ]
    .map(name => listed.result.tools.find(tool => tool.name === name));
  assert.equal(flash.inputSchema.additionalProperties, false);
  assert.deepEqual(flash.inputSchema.required, ['prompt']);
  assert.deepEqual(flash.annotations, { readOnlyHint: true, destructiveHint: false, openWorldHint: false });
  assert.deepEqual(agy.annotations, { readOnlyHint: true, destructiveHint: false, openWorldHint: true });
  assert.match(agy.description, /citations/i);
  // service_read is advertised read-only and open-world, with the schema its own module defines.
  assert.equal(service.name, SERVICE_READ);
  assert.deepEqual(service.annotations, { readOnlyHint: true, destructiveHint: false, openWorldHint: true });
  assert.equal(service.inputSchema.type, 'object');
  assert.ok(Buffer.byteLength(service.description, 'utf8') > 0);
  assert.equal(service.inputSchema, servicesModule.serviceSchema);
});

test('flash_inspect advertises registered-worktree inspection and no shell or migration', async () => {
  const server = createPlanMcpServer({ env: {}, timeoutMs: 50 });
  const listed = await rpc(server, 'tools/list', 'list-flash-copy');
  const flash = listed.result.tools.find((tool) => tool.name === FLASH_INSPECT);
  assert.match(flash.description, /registered git worktrees/i);
  assert.match(flash.description, /status and local ancestry/i);
  assert.match(flash.description, /registered-sibling source/i);
  assert.match(flash.description, /no shell/i);
  assert.match(flash.description, /no\s+migration/i);
  // The schema stays exactly `{prompt}`; only the description changed.
  assert.deepEqual(flash.inputSchema, {
    type: 'object',
    additionalProperties: false,
    required: ['prompt'],
    properties: { prompt: { type: 'string', minLength: 1, maxLength: PROMPT_LIMIT } },
  });
  assert.deepEqual(flash.inputSchema, shim.TOOL_DEFINITIONS.find((tool) => tool.name === FLASH_INSPECT).inputSchema);
});

test('malformed tool arguments and unknown methods are rejected', async () => {
  const server = createPlanMcpServer({ env: {}, timeoutMs: 50 });
  for (const args of [
    null,
    [],
    {},
    { prompt: 'x', cwd: '/' },
    { prompt: 'x'.repeat(PROMPT_LIMIT + 1) },
  ]) {
    const response = await call(server, FLASH_INSPECT, args);
    assert.equal(response.error.code, -32602);
  }
  const unknownTool = await call(server, 'shell_everything', { prompt: 'x' });
  assert.equal(unknownTool.error.code, -32602);
  assert.match(unknownTool.error.message, /unknown tool/i);

  const unknownMethod = await rpc(server, 'tools/nope', 9);
  assert.equal(unknownMethod.error.code, -32601);
  const initializedNotification = await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(initializedNotification, null);
  const ping = await rpc(server, 'ping', 10);
  assert.deepEqual(ping, { jsonrpc: '2.0', id: 10, result: {} });
});

test('planning URL is restricted to the exact loopback endpoint', () => {
  assert.equal(validatePlanUrl(endpoint(43123)).port, '43123');
  for (const bad of [
    `https://127.0.0.1:43123${PLAN_PATH}`,
    `http://localhost:43123${PLAN_PATH}`,
    `http://127.0.0.2:43123${PLAN_PATH}`,
    `http://user:pass@127.0.0.1:43123${PLAN_PATH}`,
    `http://127.0.0.1:43123${PLAN_PATH}?x=1`,
    `http://127.0.0.1:43123${PLAN_PATH}#frag`,
    `http://127.0.0.1:43123${PLAN_PATH}/`,
    `http://127.0.0.1${PLAN_PATH}`,
    'not-a-url',
  ]) {
    assert.throws(() => validatePlanUrl(bad), /configured|invalid/i);
  }
});

test('tools/call posts the exact payload and forwards bearer auth without logging secrets', async () => {
  await withLoopback(async (request, response) => {
    const body = JSON.parse(await readRequest(request));
    assert.equal(request.headers.authorization, 'Bearer per-turn-secret');
    assert.deepEqual(body, { tool: FLASH_INSPECT, arguments: { prompt: 'inspect the shim' } });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ text: 'inspected' }));
  }, async (url) => {
    const server = createPlanMcpServer({
      env: { WAYFARER_PLAN_URL: url, WAYFARER_PLAN_TOKEN: 'per-turn-secret' },
      timeoutMs: 2000,
    });
    const logged = [];
    const original = { log: console.log, error: console.error, warn: console.warn };
    try {
      for (const key of Object.keys(original)) {
        console[key] = (...args) => logged.push(args.join(' '));
      }
      const response = await call(server, FLASH_INSPECT, { prompt: 'inspect the shim' }, 'call-1');
      assert.equal(response.id, 'call-1');
      assert.deepEqual(response.result, { content: [{ type: 'text', text: 'inspected' }] });
      assert.equal(
        logged.some((line) => line.includes('per-turn-secret') || line.includes('inspect the shim')),
        false
      );
    } finally {
      Object.assign(console, original);
    }
  });
});

test('denial, transport failure, and invalid responses become sanitized tool errors', async () => {
  let mode = 'denial';
  await withLoopback((request, response) => {
    if (mode === 'denial') {
      response.writeHead(403, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ text: 'denied by parent', isError: true }));
      return;
    }
    if (mode === 'destroy') {
      request.destroy();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ nope: true }));
  }, async (url) => {
    const server = createPlanMcpServer({
      env: { WAYFARER_PLAN_URL: url, WAYFARER_PLAN_TOKEN: 'token' },
      timeoutMs: 1000,
    });
    const denied = await call(server, AGY_RESEARCH, { prompt: 'research it' });
    assert.equal(denied.result.isError, true);
    assert.equal(denied.result.content[0].text, 'denied by parent');

    mode = 'destroy';
    const transport = await call(server, FLASH_INSPECT, { prompt: 'inspect' });
    assert.equal(transport.result.isError, true);
    assert.match(transport.result.content[0].text, /request failed/i);

    mode = 'invalid';
    const invalid = await call(server, FLASH_INSPECT, { prompt: 'inspect' });
    assert.equal(invalid.result.isError, true);
    assert.match(invalid.result.content[0].text, /invalid response/i);
  });
});

test('response size and timeout are bounded', async () => {
  let mode = 'large';
  await withLoopback((request, response) => {
    if (mode === 'large') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ text: 'x'.repeat(RESPONSE_LIMIT) }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.write('{"text":"never');
  }, async (url) => {
    const largeServer = createPlanMcpServer({
      env: { WAYFARER_PLAN_URL: url, WAYFARER_PLAN_TOKEN: 'token' },
      timeoutMs: 1000,
    });
    const large = await call(largeServer, FLASH_INSPECT, { prompt: 'inspect' });
    assert.equal(large.result.isError, true);
    assert.match(large.result.content[0].text, /size limit/i);

    mode = 'hang';
    const timeoutServer = createPlanMcpServer({
      env: { WAYFARER_PLAN_URL: url, WAYFARER_PLAN_TOKEN: 'token' },
      timeoutMs: 25,
    });
    const timed = await call(timeoutServer, FLASH_INSPECT, { prompt: 'inspect' });
    assert.equal(timed.result.isError, true);
    assert.match(timed.result.content[0].text, /timed out/i);
  });
});

test('close aborts a pending request and stdio EOF closes the shim', async () => {
  await withLoopback(() => {}, async (url) => {
    const server = createPlanMcpServer({
      env: { WAYFARER_PLAN_URL: url, WAYFARER_PLAN_TOKEN: 'token' },
      timeoutMs: 5000,
    });
    const pending = call(server, FLASH_INSPECT, { prompt: 'inspect' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    server.close();
    const aborted = await pending;
    assert.equal(aborted.result.isError, true);
    assert.match(aborted.result.content[0].text, /stdio closed/i);
  });

  const input = new PassThrough();
  const output = new PassThrough();
  const server = runStdio({ input, output, env: {}, timeoutMs: 50 });
  input.end();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(server.closed, true);
});

// A stand-in for the sibling service module, injected through the same option seam `httpModule`
// already uses, so the structured-argument path is exercised without depending on that module's
// real schema or on it being present yet.
const FAKE_SERVICES = Object.freeze({
  serviceSchema: Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: ['service'],
    properties: Object.freeze({
      service: Object.freeze({ type: 'string', minLength: 1, maxLength: 64 }),
      action: Object.freeze({ type: 'string', minLength: 1, maxLength: 64 }),
    }),
  }),
  validateServiceArgs(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return { ok: false, error: { code: 'invalid_arguments', message: 'arguments must be an object' } };
    }
    for (const key of Object.keys(args)) {
      if (key !== 'service' && key !== 'action') {
        return { ok: false, error: { code: 'unknown_field', message: 'unknown argument: ' + key } };
      }
    }
    if (typeof args.service !== 'string' || args.service.length === 0) {
      return { ok: false, error: { code: 'invalid_service', message: 'service is required' } };
    }
    const validated = { service: args.service };
    if (args.action !== undefined) {
      if (typeof args.action !== 'string' || args.action.length === 0) {
        return { ok: false, error: { code: 'invalid_action', message: 'action must be a string' } };
      }
      validated.action = args.action;
    }
    return { ok: true, value: validated };
  },
  serviceWriteSchema: Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: ['service', 'operation', 'operationId'],
    properties: Object.freeze({
      service: Object.freeze({ type: 'string', minLength: 1, maxLength: 64 }),
      operation: Object.freeze({ type: 'string', minLength: 1, maxLength: 64 }),
      operationId: Object.freeze({ type: 'string', minLength: 36, maxLength: 36 }),
    }),
  }),
  validateServiceWriteArgs(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return { ok: false, error: { code: 'invalid_arguments', message: 'arguments must be an object' } };
    }
    for (const key of Object.keys(args)) {
      if (['service', 'operation', 'operationId'].indexOf(key) < 0) {
        return { ok: false, error: { code: 'unknown_field', message: 'unknown argument: ' + key } };
      }
    }
    if (typeof args.service !== 'string' || !args.service) {
      return { ok: false, error: { code: 'invalid_service', message: 'service is required' } };
    }
    if (typeof args.operation !== 'string' || !args.operation) {
      return { ok: false, error: { code: 'invalid_operation', message: 'operation is required' } };
    }
    if (typeof args.operationId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(args.operationId)) {
      return { ok: false, error: { code: 'invalid_operationId', message: 'operationId must be a UUID' } };
    }
    return { ok: true,
      value: { service: args.service, operation: args.operation, operationId: args.operationId } };
  },
});

test('service_read posts the validated structured arguments and forwards the bounded text', async () => {
  await withLoopback(async (request, response) => {
    const body = JSON.parse(await readRequest(request));
    assert.equal(request.headers.authorization, 'Bearer service-secret');
    assert.deepEqual(body, { tool: SERVICE_READ, arguments: { service: 'harvest', action: 'status' } });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ text: 'harvest: idle' }));
  }, async (url) => {
    const server = createPlanMcpServer({
      env: { WAYFARER_PLAN_URL: url, WAYFARER_PLAN_TOKEN: 'service-secret' },
      services: FAKE_SERVICES,
      timeoutMs: 2000,
    });
    const listed = await rpc(server, 'tools/list', 'list-service');
    const service = listed.result.tools.find((tool) => tool.name === SERVICE_READ);
    assert.equal(service.inputSchema, FAKE_SERVICES.serviceSchema, 'the sibling schema is advertised');

    const response = await call(server, SERVICE_READ, { service: 'harvest', action: 'status' }, 'call-service');
    assert.equal(response.id, 'call-service');
    assert.deepEqual(response.result, { content: [{ type: 'text', text: 'harvest: idle' }] });
  });
});

test('service_read refuses invalid arguments before any request leaves the shim', async () => {
  let requests = 0;
  await withLoopback((request, response) => {
    requests += 1;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ text: 'should not be reached' }));
  }, async (url) => {
    const server = createPlanMcpServer({
      env: { WAYFARER_PLAN_URL: url, WAYFARER_PLAN_TOKEN: 'service-secret' },
      services: FAKE_SERVICES,
      timeoutMs: 500,
    });
    const rejected = [
      null, [], {}, { service: '' }, { service: 'harvest', action: 7 },
      { service: 'harvest', prompt: 'x' }, { prompt: 'x' },
    ];
    for (const args of rejected) {
      const response = await call(server, SERVICE_READ, args);
      assert.equal(response.error && response.error.code, -32602, `${JSON.stringify(args)} is refused`);
    }
    assert.equal(requests, 0, 'an invalid service argument never reaches the endpoint');
  });
});

test('service_read is wired to the real services schema and validator', async (t) => {
  const sibling = servicesModule;
  assert.equal(sibling.TOOL_NAME, SERVICE_READ, 'the shim and the sibling agree on the tool name');

  // A valid real call is found through the sibling's own validator, so this stays correct if the
  // service schema gains operations.
  const candidates = [
    { service: 'github', operation: 'repo', repository: 'octocat/Hello-World' },
    { service: 'github', operation: 'issues', repository: 'octocat/Hello-World' },
    { service: 'netlify', operation: 'sites' },
  ];
  let valid = null;
  for (const args of candidates) {
    const outcome = sibling.validateServiceArgs(args);
    if (outcome && outcome.ok === true) {
      valid = { args, value: outcome.value };
      break;
    }
  }
  if (!valid) t.diagnostic('no candidate service call validated; only refusal wiring was exercised');

  let requests = 0;
  await withLoopback(async (request, response) => {
    requests += 1;
    const body = JSON.parse(await readRequest(request));
    assert.equal(body.tool, SERVICE_READ);
    assert.deepEqual(body.arguments, valid.value, 'the exact validated service arguments are posted');
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ text: 'service ok' }));
  }, async (url) => {
    const server = createPlanMcpServer({
      env: { WAYFARER_PLAN_URL: url, WAYFARER_PLAN_TOKEN: 'real-sibling-token' },
      timeoutMs: 2000,
    });
    const listed = await rpc(server, 'tools/list', 'list-real');
    const service = listed.result.tools.find((tool) => tool.name === SERVICE_READ);
    assert.equal(service.inputSchema, sibling.serviceSchema, 'the real sibling schema is advertised');

    // A key the service schema does not allow is refused without reaching the endpoint.
    const refused = await call(server, SERVICE_READ, { service: 'github', operation: 'repo', prompt: 'x' });
    assert.equal(refused.error && refused.error.code, -32602);

    if (valid) {
      const response = await call(server, SERVICE_READ, valid.args);
      assert.deepEqual(response.result, { content: [{ type: 'text', text: 'service ok' }] });
      assert.equal(requests, 1, 'only the valid structured call reached the endpoint');
    } else {
      assert.equal(requests, 0);
    }
  });
});

test('service_write is advertised and callable only in Build mode', async () => {
  const WRITE_ARGS = { service: 'github', operation: 'pull_request_merge',
    operationId: '11111111-2222-4333-8444-555555555555' };
  await withLoopback(async (request, response) => {
    const body = JSON.parse(await readRequest(request));
    assert.equal(body.tool, SERVICE_WRITE);
    assert.deepEqual(body.arguments, WRITE_ARGS, 'the validated write arguments are posted verbatim');
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ text: 'merged' }));
  }, async (url) => {
    const build = createPlanMcpServer({
      env: { WAYFARER_PLAN_URL: url, WAYFARER_PLAN_TOKEN: 'write-secret', [MODE_ENV]: 'build' },
      services: FAKE_SERVICES, timeoutMs: 2000 });
    const listed = await rpc(build, 'tools/list', 'list-build');
    const expectedBuild = [...PLAN_NAMES, 'dsh_implement', SERVICE_WRITE];
    assertNames(BUILD_TOOL_NAMES, expectedBuild);
    assertNames(listed.result.tools.map(tool => tool.name), expectedBuild);
    const write = listed.result.tools.find(tool => tool.name === SERVICE_WRITE);
    assert.equal(write.inputSchema, FAKE_SERVICES.serviceWriteSchema, 'the sibling write schema is advertised');
    assert.equal(write.annotations.destructiveHint, true);

    const response = await call(build, SERVICE_WRITE, WRITE_ARGS, 'call-write');
    assert.deepEqual(response.result, { content: [{ type: 'text', text: 'merged' }] });

    // A malformed write never reaches the endpoint, exactly like a read.
    const refused = await call(build, SERVICE_WRITE, { service: 'github', operation: 'pull_request_merge' });
    assert.equal(refused.error && refused.error.code, -32602);
  });

  // The same shim in plan mode neither advertises nor accepts the write tool.
  const plan = createPlanMcpServer({ env: {}, services: FAKE_SERVICES, timeoutMs: 50 });
  const listedPlan = await rpc(plan, 'tools/list', 'list-plan');
  assertNames(listedPlan.result.tools.map(tool => tool.name), PLAN_NAMES);
  const refusedPlan = await call(plan, SERVICE_WRITE, WRITE_ARGS);
  assert.equal(refusedPlan.error && refusedPlan.error.code, -32602);
  assert.match(refusedPlan.error.message, /unknown tool/i);
});

test('claude_review is advertised in Plan and Build and relays the sibling validator', async () => {
  const FAKE_REVIEWS = {
    reviewSchema: { type: 'object', additionalProperties: false, required: ['prompt'],
      properties: { prompt: { type: 'string' } } },
    // The real validator returns a NORMALIZED value carrying internal keys the closed raw schema
    // (the backend's own validateReviewArgs) would reject. The shim must never forward this value.
    validateReviewArgs: args => (args && typeof args.prompt === 'string' && args.prompt.length > 0
      ? { ok: true, value: { prompt: args.prompt, files: args.files || [], model: 'claude-opus-5',
        requestedModel: null, fallbackAllowed: true, effort: null } }
      : { ok: false, error: { code: 'invalid_prompt', message: 'prompt required' } }),
  };
  await withLoopback(async (request, response) => {
    const body = JSON.parse(await readRequest(request));
    assert.equal(body.tool, CLAUDE_REVIEW);
    // The RAW allowed fields travel over MCP; the normalized value (requestedModel/fallbackAllowed/
    // effort) never does, or the backend's closed-schema re-validation would reject a valid review.
    assert.deepEqual(body.arguments, { prompt: 'audit this diff', files: ['cockpit-chat.cjs'] },
      'only the raw allowed fields are posted, never the normalized value');
    assert.equal(Object.prototype.hasOwnProperty.call(body.arguments, 'requestedModel'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(body.arguments, 'fallbackAllowed'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(body.arguments, 'effort'), false);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ text: 'REVIEW-TEXT' }));
  }, async (url) => {
    for (const mode of [undefined, 'build']) {
      const server = createPlanMcpServer({
        env: { WAYFARER_PLAN_URL: url, WAYFARER_PLAN_TOKEN: 'review-secret',
          ...(mode ? { [MODE_ENV]: mode } : {}) },
        reviews: FAKE_REVIEWS, timeoutMs: 2000 });
      const listed = await rpc(server, 'tools/list', `list-${mode || 'plan'}`);
      const names = listed.result.tools.map(tool => tool.name);
      assert.equal(names.includes(CLAUDE_REVIEW), true, `claude_review is advertised in ${mode || 'plan'} mode`);
      const definition = listed.result.tools.find(tool => tool.name === CLAUDE_REVIEW);
      assert.equal(definition.inputSchema, FAKE_REVIEWS.reviewSchema);
      assert.deepEqual(definition.annotations,
        { readOnlyHint: true, destructiveHint: false, openWorldHint: false });

      const answer = await call(server, CLAUDE_REVIEW,
        { prompt: 'audit this diff', files: ['cockpit-chat.cjs'] });
      assert.deepEqual(answer.result, { content: [{ type: 'text', text: 'REVIEW-TEXT' }] });
    }
  });

  // A rejected argument never reaches the endpoint.
  const blind = createPlanMcpServer({ env: {}, reviews: FAKE_REVIEWS, timeoutMs: 50 });
  const invalid = await call(blind, CLAUDE_REVIEW, { prompt: '' });
  assert.equal(invalid.error && invalid.error.code, -32602);
});

test('claude_review gets a 31-minute transport budget that outlasts the 30-minute runner', () => {
  assert.equal(CLAUDE_REVIEW_TIMEOUT_MS, 1860 * 1000);
  assert.equal(transportTimeoutFor(CLAUDE_REVIEW, {}), 1860 * 1000);
  assert.equal(transportTimeoutFor(CLAUDE_REVIEW, { reviewTimeoutMs: 12345 }), 12345);
  assert.ok(CLAUDE_REVIEW_TIMEOUT_MS > 30 * 60 * 1000);
});

test('review mode advertises exactly the two read-only helpers and nothing else', async () => {
  // The mode is carried in the spawned child's env (or an explicit option), never in a tool
  // argument; the backend is still the sole authority over what a live capability may call.
  for (const options of [{ env: { [MODE_ENV]: MODE_REVIEW } }, { mode: MODE_REVIEW }]) {
    const server = createPlanMcpServer({ ...options, timeoutMs: 50 });
    const listed = await rpc(server, 'tools/list', 'list-review');
    assert.deepEqual(listed.result.tools.map(tool => tool.name), REVIEW_TOOL_NAMES);
    assert.deepEqual(REVIEW_TOOL_NAMES, [FLASH_INSPECT, AGY_RESEARCH]);

    // Both helpers are callable (they fail honestly without a configured endpoint) ...
    for (const name of [FLASH_INSPECT, AGY_RESEARCH]) {
      const response = await call(server, name, { prompt: 'inspect' });
      assert.equal(response.result.isError, true);
      assert.match(response.result.content[0].text, /not configured/i);
    }
    // ... while every other tool — including a nested review and every write — is unknown here.
    for (const name of ['worker_dispatch', 'workspace_inspect', SERVICE_READ, SERVICE_WRITE, OPEN_ARTIFACT, CLAUDE_REVIEW]) {
      const response = await call(server, name, { prompt: 'x' });
      assert.equal(response.error && response.error.code, -32602, `${name} is unknown in review mode`);
      assert.match(response.error.message, /unknown tool/i);
    }
  }
});

test('the shim honors the review runner MCP_TOOL_TIMEOUT for its helper transport budget', async () => {
  // A helper call against a server that never answers must be cut off by the env-provided budget.
  await withLoopback((_request, _response) => { /* never responds */ }, async (url) => {
    const input = new PassThrough();
    const output = new PassThrough();
    let buffer = '';
    output.on('data', (chunk) => { buffer += chunk.toString('utf8'); });
    runStdio({
      input, output, timeoutMs: undefined,
      env: { WAYFARER_PLAN_URL: url, WAYFARER_PLAN_TOKEN: 'review-secret',
        [MODE_ENV]: MODE_REVIEW, [MCP_TOOL_TIMEOUT_ENV]: '60' },
    });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: FLASH_INSPECT, arguments: { prompt: 'inspect' } } })}\n`);
    for (let attempt = 0; attempt < 200 && !buffer.includes('\n'); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    input.end();
    const response = JSON.parse(buffer.split('\n')[0]);
    assert.equal(response.result.isError, true);
    assert.match(response.result.content[0].text, /timed out/i);
  });
});

test('service_write gets a 30-minute transport budget while read/research stay short', async () => {
  // Pure budget split: a write may wait on the parent's approval, everything else stays short.
  assert.equal(SERVICE_WRITE_TIMEOUT_MS, 30 * 60 * 1000);
  assert.equal(transportTimeoutFor(SERVICE_WRITE, {}), 30 * 60 * 1000);
  assert.equal(transportTimeoutFor(SERVICE_WRITE, { serviceWriteTimeoutMs: 12345 }), 12345);
  for (const tool of [FLASH_INSPECT, AGY_RESEARCH, SERVICE_READ, OPEN_ARTIFACT]) {
    assert.equal(transportTimeoutFor(tool, {}), DEFAULT_TIMEOUT_MS, `${tool} keeps the short default`);
  }
  assert.ok(DEFAULT_TIMEOUT_MS < SERVICE_WRITE_TIMEOUT_MS);

  // Wire proof without waiting minutes: the server answers after 150 ms. A write with a tiny short
  // budget but a larger per-write budget survives; a read on the same tiny budget is cut off.
  const WRITE_ARGS = { service: 'github', operation: 'pull_request_merge',
    operationId: '22222222-3333-4444-8555-666666666666' };
  await withLoopback(async (request, response) => {
    await readRequest(request);
    setTimeout(() => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ text: 'slow but fine' }));
    }, 150);
  }, async (url) => {
    const build = createPlanMcpServer({
      env: { WAYFARER_PLAN_URL: url, WAYFARER_PLAN_TOKEN: 'slow-secret', [MODE_ENV]: 'build' },
      services: FAKE_SERVICES, timeoutMs: 40, serviceWriteTimeoutMs: 600 });
    const write = await call(build, SERVICE_WRITE, WRITE_ARGS);
    assert.equal(write.result.content[0].text, 'slow but fine',
      'the write is not cut off by the short default budget');

    const read = await call(build, SERVICE_READ, { service: 'harvest', action: 'status' });
    assert.equal(read.result.isError, true);
    assert.match(read.result.content[0].text, /timed out/i, 'a read keeps the short budget');
  });
});

test('open_artifact posts the validated path in Plan and Build alike', async () => {
  await withLoopback(async (request, response) => {
    const body = JSON.parse(await readRequest(request));
    assert.equal(body.tool, OPEN_ARTIFACT);
    assert.deepEqual(body.arguments, { path: 'docs/report.md' });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ text: 'opened docs/report.md' }));
  }, async (url) => {
    for (const env of [
      { WAYFARER_PLAN_URL: url, WAYFARER_PLAN_TOKEN: 'artifact-secret' },
      { WAYFARER_PLAN_URL: url, WAYFARER_PLAN_TOKEN: 'artifact-secret', [MODE_ENV]: 'build' },
    ]) {
      const server = createPlanMcpServer({ env, timeoutMs: 2000 });
      const listed = await rpc(server, 'tools/list', 'list-artifact');
      assert.equal(listed.result.tools.some(tool => tool.name === OPEN_ARTIFACT), true);
      const response = await call(server, OPEN_ARTIFACT, { path: 'docs/report.md' });
      assert.equal(response.result.content[0].text, 'opened docs/report.md');
    }
  });
});


test('structured planning refusals explain the real limit without leaking backend diagnostics', async () => {
  let code = 'planning_budget';
  await withLoopback((request, response) => {
    request.resume();
    response.writeHead(429, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { code, message: 'PRIVATE-BACKEND-CANARY' } }));
  }, async url => {
    const server = createPlanMcpServer({ env: { WAYFARER_PLAN_URL: url, WAYFARER_PLAN_TOKEN: 'test' }, timeoutMs: 2000 });
    for (const [value, expected] of [
      ['planning_budget', /budget.*exhausted.*do not retry/i],
      ['planning_busy', /still running.*wait/i],
      ['planning_forbidden', /expired|authorize/i],
      ['__proto__', /HTTP 429/],
      ['constructor', /HTTP 429/],
      ['unknown', /HTTP 429/],
    ]) {
      code = value;
      const result = (await call(server, FLASH_INSPECT, { prompt: 'inspect' })).result;
      assert.equal(result.isError, true);
      assert.equal(typeof result.content[0].text, 'string');
      assert.match(result.content[0].text, expected);
      assert.doesNotMatch(result.content[0].text, /PRIVATE-BACKEND-CANARY|request failed/i);
    }
  });
});

test('session capacity refusal is actionable through the shim and does not leak backend text', async () => {
  await withLoopback((request, response) => {
    response.writeHead(409, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { code: 'session_limit', message: 'private backend detail' } }));
  }, async url => {
    const server = createPlanMcpServer({ env: { WAYFARER_PLAN_URL: url, WAYFARER_PLAN_TOKEN: 'mock' } });
    const response = await call(server, FLASH_INSPECT, { prompt: 'mock' });
    assert.equal(response.result.isError, true);
    assert.deepEqual(response.result.structuredContent, { serverError: { code: 'session_limit' } });
    assert.match(response.result.content[0].text, /^\[session_limit\]/);
    assert.match(response.result.content[0].text, /history limit.*preserved.*Archiving does not free capacity/);
    assert.doesNotMatch(response.result.content[0].text, /private backend detail/);
  });
});
