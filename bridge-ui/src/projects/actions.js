// Loads the project list and selects a project.

import { renderContext } from '../context/panel.js';
import { api } from '../core/api.js';
import { KEY_PROJECT } from '../core/constants.js';
import { isAuthError } from '../core/errors.js';
import { isObject, text } from '../core/format.js';
import { render, renderProjects } from '../core/repaint.js';
import { state } from '../core/state.js';
import { markAuthStale } from '../core/status.js';
import { store } from '../core/storage.js';

export function selectProject(id) {
  state.activeProject = id || null;
  if (state.activeProject) store(KEY_PROJECT, state.activeProject); else store(KEY_PROJECT, null);
  render();
}

export function normaliseProjects(payload) {
  const raw = payload && (payload.projects || payload.items || payload.registry);
  if (Array.isArray(raw)) return raw.filter(isObject).map(function (project, index) {
    return { id: text(project.id || project.projectId || project.slug || ('project-' + (index + 1))), name: text(project.name || project.title || project.id),
      execution: isObject(project.execution) && Array.isArray(project.execution.workspaces) && Array.isArray(project.execution.repositories) ? project.execution : null };
  });
  return [];
}

export async function loadProjects() {
  try {
    const out = await api('/projects');
    state.projects = normaliseProjects(out);
    state.projectsSupported = true;
  } catch (error) {
    if (isAuthError(error)) { markAuthStale(); return; }
    /* A bridge without a project registry is a supported state: the rail
       degrades to "All conversations" and the projects panel says so. */
    state.projects = [];
    state.projectsSupported = false;
  }
  renderProjects();
  renderContext();
}
