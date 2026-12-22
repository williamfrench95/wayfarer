'use strict';

// Provider-native session handles: validation, policy fingerprints and the resume watermark.

const { isUuid } = require('./values.cjs');

// --- Provider-native session continuity ------------------------------------------------------
// An interactive adapter may own a provider-native session (a Codex app-server thread, a Claude
// Agent SDK session) that outlives a single turn. The cockpit can never verify that thread
// directly, so it persists only the opaque id plus a message watermark, both bounded and
// re-validated on every read. Resuming is an optimisation and never a correctness requirement:
// whenever the handle is missing, malformed, or its watermark fell outside the retained history,
// the next turn starts a fresh native session from the bounded recent transcript instead of
// replaying an unknown delta into an established thread.
const NATIVE_PROVIDERS = Object.freeze(['codex', 'claude']);

// The governing-policy fingerprint a native handle carries. A provider-native thread is only ever
// resumed by a turn whose own governing policy matches the one that created the handle: a thread
// started under one tool/capability scope must never be resumed as if it still held another, and a
// legacy or mismatched handle starts a fresh bounded checkpoint instead. The version is bumped
// whenever that scope changes, so an old handle is reset rather than reinterpreted.
// Version 4 is the 1.8.10 bounded local implementation policy: the top-level Build surface now
// owns `dsh_implement` (a bounded local-worktree implementation/test delegation to the verified
// write-capable DSH worker), while Plan, the reviewer scopes, delegated children and forged
// capabilities keep the read-only rule. A handle minted under the earlier (v3) policy carries an
// old Build absolute prohibition, so it is refreshed from Wayfarer history instead of being
// resumed; the same conversation is retained and no native app session is deleted.
// Version 8 distinguishes initial sandbox grants from user-authorized scope additions.
// Old handles retain restrictive developer text; refresh the checkpoint on the next user turn.
const NATIVE_POLICY_VERSION = 8;

// `native-v<version>.<leaf|plan-orchestrator|build-orchestrator|review-orchestrator>.<parent|reviewer>.<top|child>`.
// The fingerprint is a fixed-shape, content-free token; it never carries a prompt, a path, a port
// or any other environment detail, so it stays stable across restarts and store reloads.
const NATIVE_POLICY_LIMIT = 128;

const NATIVE_POLICY_RE = /^native-v\d{1,3}\.(?:leaf|native-agent(?:-plan|-build)?|plan-orchestrator|build-orchestrator|review-orchestrator)\.(?:parent|reviewer)\.(?:top|child)(?:\.scope-[a-f0-9]{16})?$/;

/** A native id accepted only when it is a canonical UUID; otherwise null. */
const nativeIdOf = value => {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return isUuid(trimmed) ? trimmed.toLowerCase() : null;
};

/**
 * One validated native handle: a bounded id, a UUID watermark (or null), a timestamp and the
 * governing-policy fingerprint it was created under. A handle from an older store simply carries
 * no fingerprint (`null`), which reads as "not resumable under the current policy" rather than
 * being coerced into one that happens to match.
 */
function nativeHandleOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const id = nativeIdOf(value.id);
  if (!id) return null;
  const lastMessageId = isUuid(value.lastMessageId) ? value.lastMessageId : null;
  const updatedAt = Number.isFinite(value.updatedAt) && value.updatedAt > 0 ? Math.floor(value.updatedAt) : Date.now();
  const policy = typeof value.policy === 'string' && value.policy.length <= NATIVE_POLICY_LIMIT
    && NATIVE_POLICY_RE.test(value.policy) ? value.policy : null;
  return { id, lastMessageId, updatedAt, policy };
}

/** A validated provider-to-handle map; every malformed entry is dropped when data is read. */
function nativeHandlesOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const handles = {};
  for (const provider of NATIVE_PROVIDERS) {
    const handle = nativeHandleOf(value[provider]);
    if (handle) handles[provider] = handle;
  }
  return handles;
}

/** Drop one provider's handle so its next turn starts a fresh native session. */
function invalidateNativeHandle(session, provider) {
  if (!session || !session.nativeSessions || !Object.prototype.hasOwnProperty.call(session.nativeSessions, provider)) return false;
  delete session.nativeSessions[provider];
  return true;
}

/** Record the successful watermark: the provider has now seen up to the newest message. */
const advanceNativeWatermark = (session, provider, nativeId, policy) => {
  const id = nativeIdOf(nativeId);
  if (!id) return false;
  const last = session.messages.length ? session.messages[session.messages.length - 1].id : null;
  session.nativeSessions = session.nativeSessions && typeof session.nativeSessions === 'object' ? session.nativeSessions : {};
  session.nativeSessions[provider] = { id, lastMessageId: isUuid(last) ? last : null, updatedAt: Date.now(),
    ...(typeof policy === 'string' && NATIVE_POLICY_RE.test(policy) ? { policy } : {}) };
  return true;
};

module.exports = {
  NATIVE_PROVIDERS, NATIVE_POLICY_VERSION, NATIVE_POLICY_RE, nativeIdOf, nativeHandleOf, nativeHandlesOf,
  invalidateNativeHandle, advanceNativeWatermark,
};
