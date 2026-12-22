'use strict';
// Fail-closed classification of approval requests: anything that cannot be proven to stay
// inside the read-only sandbox is an escalation.
const { isObject } = require('../../shared/validate.cjs');

const READ_COMMAND_ACTIONS = new Set(['read', 'listFiles', 'list_files', 'search']);

/**
 * Would honoring this request move the session beyond the read-only sandbox?
 * Anything that cannot be proven to be a read is treated as an escalation.
 */
// Current app-server permission profiles use camelCase fileSystem and support
// both legacy read/write arrays and entries with access/path. Unknown fields
// are not treated as proof of read-only access. Denial is {permissions:{}};
// allowing returns exactly the requested profile with scope:'turn' (never session).
function permissionEscalates(profile) {
  if (!isObject(profile) || Object.keys(profile).some(k => !['fileSystem', 'network'].includes(k))) return true;
  const network = profile.network;
  if (network != null && (!isObject(network) || Object.keys(network).some(k => k !== 'enabled')
    || (network.enabled != null && network.enabled !== false))) return true;
  const fs = profile.fileSystem;
  if (fs == null) return false;
  if (!isObject(fs) || Object.keys(fs).some(k => !['read', 'write', 'entries', 'globScanMaxDepth'].includes(k))) return true;
  if (fs.write != null && (!Array.isArray(fs.write) || fs.write.length)) return true;
  if (fs.read != null && (!Array.isArray(fs.read) || fs.read.some(p => typeof p !== 'string'))) return true;
  return fs.entries != null && (!Array.isArray(fs.entries)
    || fs.entries.some(e => !isObject(e) || !['read', 'deny'].includes(e.access) || !isObject(e.path)));
}

function isEscalation(method, params) {
  const p = isObject(params) ? params : {};
  if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') return true;
  if (method === 'mcpServer/elicitation/request') return true;
  if (p.networkApprovalContext || p.proposedNetworkPolicyAmendments) return true;
  if (p.grantRoot) return true;
  if (p.additionalPermissions != null && permissionEscalates(p.additionalPermissions)) return true;
  if (method === 'item/permissions/requestApproval') {
    const profile = isObject(p.permissions) ? p.permissions : {};
    const fileSystem = isObject(profile.fileSystem) ? profile.fileSystem : null;
    if (fileSystem) {
      if (Array.isArray(fileSystem.write) && fileSystem.write.length) return true;
      const entries = Array.isArray(fileSystem.entries) ? fileSystem.entries : [];
      if (entries.some(entry => isObject(entry) && entry.access === 'write')) return true;
    }
    const network = isObject(profile.network) ? profile.network : null;
    if (network && network.enabled === true) return true;
    return false;
  }
  if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
    if (p.kind === 'writeStdin') return true;
    if (Array.isArray(p.proposedExecpolicyAmendment) && p.proposedExecpolicyAmendment.length) return true;
    const actions = Array.isArray(p.commandActions)
      ? p.commandActions.map(action => (isObject(action) ? action.type : null))
      : (Array.isArray(p.parsedCmd) ? p.parsedCmd.map(action => (isObject(action) ? action.type : null)) : null);
    if (!actions || !actions.length) return true;
    return actions.some(type => !READ_COMMAND_ACTIONS.has(type));
  }
  return false;
}

module.exports = {
  permissionEscalates,
  isEscalation,
};
