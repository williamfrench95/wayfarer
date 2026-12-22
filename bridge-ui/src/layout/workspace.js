// The workspace name and path in the rail.

import { el } from '../core/elements.js';
import { isObject } from '../core/format.js';

// Only the launch workspace reported by the backend defines this folder.
// Project/chat-group selection is organization and never changes it.
export function renderWorkspace(workspace) {
  if (!el.workspace || !el.workspaceName || !el.workspacePath) return;
  const valid = isObject(workspace)
    && (workspace.kind === 'backend' || workspace.kind === 'project')
    && typeof workspace.path === 'string' && workspace.path.trim().length > 0;
  const path = valid ? workspace.path : '';
  const parts = path.split(/[\\/]/).filter(Boolean);
  el.workspaceName.textContent = parts.length ? parts[parts.length - 1] : path;
  el.workspacePath.textContent = path;
  el.workspace.hidden = !valid;
}
