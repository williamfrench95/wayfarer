// The project list.

import { config } from '../core/config.js';
import { button, clear, icon, node } from '../core/dom.js';
import { el } from '../core/elements.js';
import { text } from '../core/format.js';
import { state } from '../core/state.js';
import { showProjectAccess } from './access.js';
import { selectProject } from './actions.js';

export function renderProjects() {
  clear(el.projects);
  if (el.newProject) el.newProject.disabled = state.authStale || state.unavailable || !config.token;
  const counts = {};
  for (const session of state.sessions) {
    if (!session || session.archived || session.relation === 'subagent') continue;
    const key = text(session.projectId) || '';
    counts[key] = (counts[key] || 0) + 1;
  }
  const all = node('button', 'wf-project');
  all.type = 'button';
  all.setAttribute('aria-pressed', state.activeProject ? 'false' : 'true');
  all.appendChild(icon('compass'));
  all.appendChild(node('span', null, 'All conversations'));
  all.appendChild(node('span', 'wf-count', String(state.sessions.filter(function (s) { return s && !s.archived && s.relation !== 'subagent'; }).length)));
  all.onclick = function () { selectProject(null); };
  el.projects.appendChild(all);
  if (!state.projects.length) {
    el.projects.appendChild(node('p', 'wf-empty', state.projectsSupported ? 'No projects yet' : 'No project registry reported by this bridge yet.'));
    return;
  }
  for (const project of state.projects) {
    if (!project || !project.id) continue;
    const row = node('button', 'wf-project');
    row.type = 'button';
    row.setAttribute('aria-pressed', state.activeProject === project.id ? 'true' : 'false');
    row.appendChild(icon('folder'));
    row.appendChild(node('span', null, text(project.name || project.title || project.id)));
    row.appendChild(node('span', 'wf-count', String(counts[project.id] || 0)));
    row.onclick = (function (id) { return function () { selectProject(id); }; })(project.id);
    const projectRow = node('div', 'wf-project-access-row');
    projectRow.appendChild(row);
    const access = button('wf-icon-button', '⋯');
    access.setAttribute('aria-label', 'Development access for ' + project.name);
    access.title = 'Development access';
    access.hidden = state.capabilities.projectExecution !== true;
    access.onclick = (function (p) { return function () { showProjectAccess(p); }; })(project);
    projectRow.appendChild(access);
    el.projects.appendChild(projectRow);
  }
}
