'use strict';
// READ-ONLY IS ENFORCED HERE, NOT CLAIMED. Both modes run the Codex role
// read-only (Build still orchestrates; the write-capable DSH worker does edits)
// because the cockpit policy makes Codex and Claude read-only. The session
// pins `sandbox: "read-only"` / `sandboxPolicy: {type:"readOnly"}`, routes
// approvals to the human (`approvalsReviewer: "user"`, never `auto_review`),
// and denies every request that would escalate beyond read-only even when the
// UI says "allow". Requests that are not escalations are still shown to the
// human through `onInteraction`; with no handler they fail closed.
const relay = require('../../chat/cockpit-relay.cjs');
const { trustedWriteRoots } = require('../../shared/execution-scope.cjs');
const { MODE, mcpToolName } = require('../../shared/planning-tools.cjs');
const { MODE_PLAN } = require('./protocol.cjs');

// Read-only orchestration constraints handed to the model. The runner owns the
// sandbox; this text keeps the model from wasting a turn on writes or on
// delegating to another agent. It is assembled from parts so the planning seam
// can drop ONLY the blanket MCP/agent ban it is authorized to relax, instead of
// appending a policy that contradicts a ban still in force.
const GUARD_READ_ONLY_POSTURE = [
  'You are running inside the Wayfarer cockpit as a read-only session.',
  'Never create, modify, move, or delete files; never install, build, or run write-capable commands;',
  'never request additional permissions and never modify user or runtime configuration.',
].join(' ');

// The unconditional delegation ban. It forbids subagents, every MCP tool, and
// handoffs and is used verbatim whenever the planning seam is absent.
const GUARD_DELEGATION_BAN = [
  'Do not spawn subagents or delegate to Claude, DeepSeek, Antigravity, or another Codex worker,',
  'do not call MCP tools, and do not create handoffs. Work directly and answer in plain text.',
].join(' ');

const GUARD_INSTRUCTIONS = [GUARD_READ_ONLY_POSTURE, GUARD_DELEGATION_BAN].join(' ');

// Used ONLY when the planning seam is approved. It keeps the read-only posture but replaces the
// blanket delegation ban with one that names the owned read-only helpers, constrains every
// other MCP/agent path and forbids recursion, so no contradictory "do not call MCP tools" rule is
// handed to the model. When the seam is absent the original GUARD_INSTRUCTIONS is used verbatim.
const PLANNING_GUARD_INSTRUCTIONS = [
  relay.INSTRUCTION,
  GUARD_READ_ONLY_POSTURE,
  'You own this turn as the orchestrator and remain responsible for the answer. Delegate bounded',
  'work only through the owned helpers named below: never spawn an arbitrary agent or subagent of',
  'your own, never call any other MCP server or tool, never create handoffs, and never start a nested',
  'reviewer. The Flash inspector and AGY researcher are leaf helpers that cannot delegate onward. The',
  'Claude reviewer is the one exception: it runs as its own bounded process and may request its',
  'scoped flash_inspect and agy_research checks, but it has no shell, write, service or nested-review',
  'path, so it cannot delegate further or become a second reviewer. Use these helpers to gather',
  'bounded evidence; the findings and the answer stay yours.',
  'Planning tools are enabled for this run: you may call the following owned MCP helpers plus chat_list, chat_read and chat_send,',
  `${mcpToolName('flash_inspect')} for bounded code/search analysis,`,
  `${mcpToolName('agy_research')} for public documentation research with`,
  'exact source citations, and',
  `${mcpToolName('service_read')} for read-only authenticated GitHub`,
  '(repositories, issues, pull requests, files and commits) and Netlify (sites and deploy status)',
  'lookups, and',
  `${mcpToolName('open_artifact')} to open one finished local file`,
  'inside this worktree in its desktop application, and',
  `${mcpToolName('claude_review')} to run one bounded read-only Opus`,
  'audit of a review packet you supply (a real Claude review of material already in this turn; that',
  'reviewer may request its own scoped flash_inspect and agy_research checks but has no shell, write,',
  'service or nested-review path). Prefer offloading nontrivial repository reading, service lookups or',
  'external research to these read-only helpers instead of doing it exhaustively inline; never edit',
  'with them, never fetch arbitrary unlisted web pages or run shell commands with them, and never',
  'spawn a general subagent or call any other MCP server or tool.',
].join(' ');

// The Build-mode posture. The orchestrator's own shell stays read-only; what changes is that the run
// owns the bounded local implementation helper (`dsh_implement`, which delegates a user-requested
// task to the verified write-capable DSH worker in this selected, isolated worktree) and the
// authenticated `service_write` helper, which performs only the exact GitHub/Netlify mutation the
// user requested after its own per-action approval. This is deliberately NOT the plain read-only
// blanket ban, which would contradict the tools the Build turn was actually handed.
const GUARD_BUILD_POSTURE = [
  'You are running inside the Wayfarer cockpit as a Build orchestration session.',
  'Your own shell stays read-only: never create, modify, move, or delete files yourself and never',
  'run write-capable commands of your own. You may implement bounded local work only by delegating',
  'it to the dsh_implement helper, which runs in this selected isolated worktree and is scoped to',
  'exactly the authorized task; it is not a whole-machine migration and cannot change launcher',
  'configuration. The other writes you may cause are the owned GitHub/Netlify service mutations the',
  'user explicitly asked for, and only through the authenticated service_write tool, which asks the',
  'user for an explicit per-action approval before anything is sent; never attempt an unsolicited,',
  'speculative or unrequested write or local change, and never try to bypass that approval.',
].join(' ');

const PLANNING_BUILD_GUARD_INSTRUCTIONS = [
  relay.INSTRUCTION,
  GUARD_BUILD_POSTURE,
  'You own this turn as the orchestrator and remain responsible for the result. Delegate bounded',
  'work only through the owned helpers named below: never spawn an arbitrary agent or subagent of',
  'your own, never call any other MCP server or tool, never create handoffs, and never start a nested',
  'reviewer. The Flash inspector and AGY researcher are leaf helpers that cannot delegate onward, and',
  'dsh_implement runs a leaf DSH worker scoped to exactly the authorized task. The Claude reviewer is',
  'the one exception: it runs as its own bounded process and may request its scoped flash_inspect and',
  'agy_research checks, but it has no shell, write, service or nested-review path, so it cannot',
  'delegate further or become a second reviewer. Use these helpers to gather bounded evidence; the',
  'findings and the result stay yours.',
  'Planning tools are enabled for this run: you may call the following owned MCP helpers plus chat_list, chat_read and chat_send,',
  `${mcpToolName('flash_inspect')} for bounded code/search analysis,`,
  `${mcpToolName('agy_research')} for public documentation research with`,
  'exact source citations,',
  `${mcpToolName('service_read')} for read-only authenticated GitHub`,
  '(repositories, issues, pull requests, files and commits) and Netlify (sites and deploy status)',
  'lookups,',
  `${mcpToolName('open_artifact')} to open one finished local file`,
  'inside this worktree in its desktop application, and',
  `${mcpToolName('claude_review')} to run one bounded read-only Opus`,
  'audit of a review packet you supply (a real Claude review of material already in this turn; that',
  'reviewer may request its own scoped flash_inspect and agy_research checks but has no shell, write,',
  'service or nested-review path), and',
  `${mcpToolName('dsh_implement')} to delegate a bounded,`,
  'user-requested local implementation or test task to the verified write-capable DSH worker in this',
  'selected isolated worktree (scoped to exactly that task - not a whole-machine migration, no',
  'launcher changes, no new checkout), and',
  `${mcpToolName('service_write')} for the one GitHub`,
  'pull-request create/update/merge or Netlify build the user explicitly requested, which asks for a',
  'per-action user approval before it sends anything. Prefer offloading nontrivial repository reading,',
  'service lookups or external research to the read-only helpers instead of doing it exhaustively',
  'inline; use dsh_implement only for the local implementation or tests the user asked for, and use',
  'service_write only for an explicit user-requested mutation, never to explore, never for an',
  'unrequested or speculative change, and never retry a write whose outcome is unknown. Never run',
  'shell commands or edit files with any helper of your own, never spawn a general subagent, and never',
  'call any other MCP server or tool.',
].join(' ');

function nativeInstructions(policy, mode, planningTools) {
  return [
    planningTools ? relay.INSTRUCTION : '',
    'You own this top-level Wayfarer session and remain responsible for its result.',
    'Use AGY-first delegation for suitable bounded work through the owned worker_dispatch tool when available.',
    'The lead may use direct tools when useful or when delegation is blocked; report unavailable worker paths honestly.',
    'Configured CLI integrations and native tools are preserved subject to their own authorization and approval controls. Do not claim all desktop-app plugins are inherited or available; report actual coverage and denied tools.',
    'Keep delegated reviewer and leaf scopes restricted: no recursive delegation or nested reviewers.',
    'The scoped Claude reviewer may use only its scoped flash_inspect and agy_research checks.',
    mode === MODE_PLAN
      ? 'Plan is read-only: no implementation, file edits, write-capable commands, service mutations or write-capable delegation. Do not request write escalation.'
      : 'Build may use authorized tools, edits and tests. The selected worktree is the initial sandbox write grant, not an absolute prohibition on user-authorized work elsewhere. When the task requires additional isolated workspaces or their Git metadata, inspect the exact paths and prefer requesting the exact reusable filesystem permissions with request_permissions when available, so the user can grant them for the native session. Use command approval when a narrower filesystem grant cannot cover the operation. Do not stop merely because those paths are outside the initial grant, and do not ask the user to repeat task authorization. Continue only after the native grant succeeds; never bypass approval or retry an unknown mutation.',
    'Preserve the protected roots, data/agent_config.json, user sessions, runtime state and the state of running desktop applications. Never revert another worker or change user configuration.',
    'Follow the user scope for commit, staging, deployment and external actions; Build mode alone does not authorize them.',
    'cwd is a working directory, not a sandbox. Native sandbox and approval controls govern shell access; MCP services enforce their own scopes.',
    'readRoots describe task context, not an enforced filesystem read boundary: ' + JSON.stringify(policy.readRoots) + '.',
    policy.trustedProject ? 'Persistent project scope ' + JSON.stringify({ workspaceId: policy.workspaceId, revision: policy.revision, writeRoots: trustedWriteRoots(policy), networkAccess: policy.networkAccess }) + '. Build grants these exact roots; Plan grants no writes. Native approval is required outside the grants.' : '',
    'Never modify these protected roots: ' + JSON.stringify(policy.protectedRoots) + '. These are policy exclusions; this SandboxPolicy cannot express per-path deny entries.',
    'Initial sandbox write roots for Build (additional task-scoped native approval may be requested): ' + JSON.stringify(policy.writeRoots) + '.',
    planningTools ? 'Owned Wayfarer tools include worker_dispatch, workspace_inspect, flash_inspect, agy_research, service_read, open_artifact and claude_review. The parent enforces mode and per-tool authorization.' : '',
    planningTools ? 'worker_dispatch accepts {task:string, kind:research|inspect|implement|test, expectedDeliverable?:string, workspaceId?:string}. Select workspaceId only from the parent-provided workspace list, never a raw path. Mode derives only from the parent capability and active turn; never supply a mode argument. Plan supports research/inspect only; Build supports all four kinds. workspace_inspect accepts {path:string, depth?:0..2, cursor?:string}.' : '',
    planningTools?.mode === MODE.build ? 'Owned service_write and dsh_implement are available for explicitly authorized tasks; preserve their per-action gates.' : '',
  ].filter(Boolean).join(' ');
}

module.exports = {
  GUARD_INSTRUCTIONS,
  PLANNING_GUARD_INSTRUCTIONS,
  GUARD_BUILD_POSTURE,
  PLANNING_BUILD_GUARD_INSTRUCTIONS,
  nativeInstructions,
};
