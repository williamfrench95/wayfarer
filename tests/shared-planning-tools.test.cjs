'use strict';

// The planning tools are defined once and consumed by five modules. These tests pin the definition
// and prove that every consumer still advertises exactly it, in the order it always has.
const test = require('node:test');
const assert = require('node:assert/strict');
const shared = require('../src/shared/planning-tools.cjs');
const claude = require('../src/workers/cockpit-claude-interactive.cjs');
const codex = require('../src/workers/cockpit-codex-interactive.cjs');
const review = require('../src/workers/cockpit-claude-review.cjs');
const shim = require('../src/workers/cockpit-plan-mcp.cjs');

const RELAY = ['chat_list', 'chat_read', 'chat_send'];
const HELPERS = ['flash_inspect', 'agy_research'];
const LEAD = [...HELPERS, 'service_read', 'open_artifact', 'claude_review'];
const URL_OK = `http://127.0.0.1:4000${shared.SEAM_PATH}`;
const byName = names => [...names].sort();

test('every consumer advertises its pinned order', () => {
  const dispatch = ['worker_dispatch', 'workspace_inspect'];
  const mutations = ['dsh_implement', 'service_write'];
  const mcp = names => names.map(name => `mcp__wayfarer_plan__${name}`);

  assert.deepEqual(shim.TOOL_NAMES, [...RELAY, ...dispatch, ...LEAD]);
  assert.deepEqual(shim.BUILD_TOOL_NAMES, [...RELAY, ...dispatch, ...LEAD, ...mutations]);
  assert.deepEqual(codex.PLANNING_MCP_ENABLED_TOOLS, [...RELAY, ...LEAD, ...dispatch]);
  assert.deepEqual(codex.PLANNING_MCP_BUILD_ENABLED_TOOLS, [...RELAY, ...LEAD, ...dispatch, ...mutations]);
  assert.deepEqual(claude.PLANNING_MCP_TOOL_NAMES, mcp([...RELAY, ...LEAD, ...dispatch]));
  assert.deepEqual(claude.PLANNING_MCP_BUILD_TOOL_NAMES, mcp([...RELAY, ...LEAD, ...mutations, ...dispatch]));
});

test('every consumer agrees on the membership of each mode', () => {
  const strip = names => names.map(name => name.slice(shared.MCP_PREFIX.length));
  const consumers = {
    plan: [shim.TOOL_NAMES, codex.PLANNING_MCP_ENABLED_TOOLS, strip(claude.PLANNING_MCP_TOOL_NAMES)],
    build: [shim.BUILD_TOOL_NAMES, codex.PLANNING_MCP_BUILD_ENABLED_TOOLS, strip(claude.PLANNING_MCP_BUILD_TOOL_NAMES)],
    review: [shim.REVIEW_TOOL_NAMES, strip(review.PLANNING_TOOLS), strip(claude.PLANNING_MCP_REVIEW_TOOL_NAMES)],
  };
  for (const [mode, lists] of Object.entries(consumers)) {
    // The backend authorizes a call with this same function, so it is the reference.
    for (const names of lists) assert.deepEqual(byName(names), byName(shared.toolNamesFor(mode)), mode);
  }
});

test('the shim describes exactly the tools it lists', () => {
  for (const mode of Object.values(shared.MODE)) {
    const described = shim.toolDefinitions(undefined, mode).map(definition => definition.name);
    assert.deepEqual(byName(described), byName(shared.toolNamesFor(mode)), mode);
  }
});

test('mutating tools exist only in Build and a reviewer gets only the two helpers', () => {
  for (const name of ['dsh_implement', 'service_write']) assert.deepEqual(shared.PLANNING_TOOLS[name].modes, ['build']);
  assert.deepEqual(shared.toolNamesFor('review'), HELPERS);
  assert.deepEqual(shared.toolNamesFor('unknown'), []);
});

test('an order that drops, repeats or invents a tool is refused', () => {
  const order = shared.CANONICAL_ORDER;
  for (const broken of [order.slice(1), [...order.slice(1), order[1]], [...order, 'shell']]) {
    assert.throws(() => shared.toolNamesFor('plan', broken), /exactly once/);
  }
});

test('the shim always waits longer than the backend may take', () => {
  for (const [name, tool] of Object.entries(shared.PLANNING_TOOLS)) {
    if (tool.callMs !== null) assert.ok(tool.transportMs >= tool.callMs, name);
    assert.ok(['worker', 'service'].includes(tool.budget), name);
  }
});

test('the seam accepts only the loopback planning endpoint', () => {
  assert.deepEqual(shared.normalizeSeam({ url: ` ${URL_OK} `, token: 'capability', mode: 'build' }),
    { url: URL_OK, token: 'capability', mode: 'build' });
  assert.equal(shared.normalizeSeam({ url: URL_OK, token: 'capability', mode: 'root' }).mode, 'plan');
  for (const url of [undefined, '', 'not a url', URL_OK.replace('http:', 'https:'), URL_OK.replace('127.0.0.1', 'localhost'),
    URL_OK.replace('127.0.0.1', '127.0.0.1.example.com'), URL_OK.replace(':4000', ''), URL_OK.replace('//', '//user:pass@'),
    URL_OK + '/', URL_OK + '?x=1', URL_OK + '#x', URL_OK.replace('chat', 'ch\nat'), URL_OK + 'x'.repeat(600)]) {
    assert.equal(shared.parseSeamUrl(url), null, String(url));
    assert.throws(() => shim.validatePlanUrl(url), { code: 'invalid_url' });
  }
});

test('the seam token must be bounded, printable and free of spaces', () => {
  for (const token of [undefined, '', 'a b', 'a\nb', 'a\u0000b', 'caf\u00e9', 'x'.repeat(4097)]) {
    assert.equal(shared.isSeamToken(token), false);
    assert.equal(shared.normalizeSeam({ url: URL_OK, token }), null);
    assert.equal(review.normalizePlanningTools({ url: URL_OK, token }).code, 'invalid_planning_tools');
  }
});
