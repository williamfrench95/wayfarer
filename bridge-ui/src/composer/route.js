// What the composer controls currently ask for: route, effort, edits and boundary.

import { EFFORTS, EFFORT_PROVIDERS } from '../core/constants.js';
import { el } from '../core/elements.js';
import { isObject, text } from '../core/format.js';
import { state } from '../core/state.js';

/* In 1.8.10 a normal Build turn (Auto, or a manual Codex/Claude orchestrator)
   delegates local implementation to DSH itself, so it never sets allowEdits.
   This opt-in is only the legacy direct-DSH path: it appears exactly when the
   reader pins the DSH provider in Build, and it still requires the bridge to
   report a strictly write-capable DSH worker — readiness alone is not proof. */
function editsRoute() {
  return state.mode === 'build' && el.provider.value === 'dsh';
}

export function directDshRoute() {
  return editsRoute();
}

/* A worktree is meaningful whenever DSH runs the turn directly, in Plan or Build — unlike
   editsRoute() this does not require Build, since pointing a read-only DSH turn at a
   different repo is also useful. */
export function dshRoute() {
  return el.provider.value === 'dsh';
}

export function dshWriteCapable() {
  return isObject(state.capabilities) && state.capabilities.dshWriteCapable === true;
}

export function editsAvailable() {
  if (!editsRoute() || state.authStale || state.unavailable) return false;
  return dshWriteCapable();
}

export function editsOptIn() {
  return !!(editsAvailable() && el.allowEdits && el.allowEdits.checked === true);
}

/* One short, honest description of what a Build turn does about local edits,
   shared by the route label and the Context facts. null outside Build. The
   answers are grounded in the backend's per-provider `capabilities.build`
   facts (availability, boundary, approvals); an older backend without that
   field falls back to the write-capable DSH worker report, so a Build turn
   never promises implementation the bridge cannot do. */
const ORCHESTRATORS = ['auto', 'codex', 'claude'];

const BOUNDARY_TEXT = {
  'native-sandbox': 'native sandbox + approval prompts',
  'harness-permissions': 'harness permissions, no OS sandbox',
  'git-worktree': 'git worktree isolation only',
  'read-only': 'read-only'
};

export function orchestratorRoute() {
  return ORCHESTRATORS.indexOf(el.provider.value) >= 0;
}

export function buildFacts(provider) {
  const caps = isObject(state.capabilities) ? state.capabilities : {};
  const build = isObject(caps.build) ? caps.build : null;
  if (!build) return null;
  const key = provider === 'auto' ? 'codex' : provider;
  return isObject(build[key]) ? build[key] : null;
}

export function boundaryText(facts) {
  return facts && facts.boundary && BOUNDARY_TEXT[facts.boundary] ? BOUNDARY_TEXT[facts.boundary] : null;
}

export function editRouteText() {
  if (state.mode !== 'build') return null;
  if (directDshRoute()) {
    if (!editsAvailable()) return '· implementation unavailable: no write-capable DSH worker';
    return editsOptIn() ? '· DSH will edit this worktree this turn (git worktree isolation)' : '· allow DSH to edit this worktree';
  }
  const facts = buildFacts(el.provider.value);
  if (facts) {
    if (facts.available !== true) return '· implementation unavailable: ' + (facts.reason || 'not offered by this provider');
    const boundary = boundaryText(facts);
    return '· implementation available' + (boundary ? ' · ' + boundary : '');
  }
  if (orchestratorRoute()) {
    return dshWriteCapable()
      ? '· implementation available · DSH implements on request'
      : '· implementation unavailable: no write-capable DSH worker';
  }
  return '· implementation unavailable on this route';
}

/* The plain-language tooltip for that answer, naming the fact it is based on
   so a reader can tell why implementation is or is not offered. */
export function editRouteTitle() {
  if (state.mode !== 'build') return '';
  if (directDshRoute()) {
    return editsAvailable()
      ? 'Allow DSH to edit this worktree for the next Build turn. DSH is contained by its linked git worktree, not by a filesystem or network sandbox.'
      : 'Implementation unavailable: the bridge reports no write-capable DSH worker';
  }
  const facts = buildFacts(el.provider.value);
  if (facts) {
    if (facts.available !== true) return 'Implementation unavailable: ' + (facts.reason || 'this provider does not implement local edits');
    return 'Implementation available: ' + (boundaryText(facts) || 'see permissions') + (facts.note ? '. ' + facts.note : '')
      + (facts.approvals === 'relayed' ? '. Approval prompts appear here as cards; "Allow for session" remembers a rule for this chat only.' : '');
  }
  if (orchestratorRoute()) {
    return dshWriteCapable()
      ? 'Implementation available: DSH implements local edits on request in the selected worktree'
      : 'Implementation unavailable: the bridge reports no write-capable DSH worker';
  }
  return 'Implementation unavailable: this provider does not implement local edits';
}

export function worktreeValue() {
  return dshRoute() && el.worktree ? el.worktree.value.trim() || null : null;
}

export function currentRoute() {
  return {
    provider: el.provider.value || 'auto',
    model: el.model.value.trim() || null,
    mode: state.mode,
    worktree: worktreeValue()
  };
}

/* Effort is offered only where the bridge honours it: a manual Codex or Claude route.
   Auto, DSH, DeepSeek and AGY keep the control disabled and send no field at all. */
export function effortRoute() {
  return !!(el.effort && EFFORT_PROVIDERS.indexOf(el.provider.value) >= 0);
}

export function effortValue() {
  if (!effortRoute()) return '';
  const value = text(el.effort.value);
  return EFFORTS.indexOf(value) >= 0 ? value : '';
}

/* The bridge reports steering support on the active turn itself
   (activeTurn.steering = { available, provider, reason? }). This surface never
   guesses support from the provider name: a turn with no honest report, or one
   that reports available:false, keeps the send control disabled and shows the
   reason. When a turn is steerable and no question is pending, the one send
   button submits into that turn instead of starting a new one. */
export function modeHint() {
  if (state.mode !== 'build') return 'Plan · read-only · choose Build to implement in this worktree';
  const facts = el.provider ? buildFacts(el.provider.value) : null;
  if (facts) {
    return facts.available === true
      ? 'Build · implementation available · ' + (boundaryText(facts) || 'see permissions')
      : 'Build · implementation unavailable · ' + (facts.reason || 'not offered by this provider');
  }
  return dshWriteCapable()
    ? 'Build · implementation available · DSH implements on request'
    : 'Build · implementation unavailable · no write-capable DSH worker';
}
