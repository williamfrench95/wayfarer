// Project creation and the access a project grants.

import { api } from '../core/api.js';
import { button, clear, node } from '../core/dom.js';
import { el } from '../core/elements.js';
import { errorText, isAuthError, isUnavailable } from '../core/errors.js';
import { text } from '../core/format.js';
import { render } from '../core/repaint.js';
import { activeMeta } from '../core/session-view.js';
import { state } from '../core/state.js';
import { markAuthStale, noteError, setStatus } from '../core/status.js';
import { loadProjects, selectProject } from './actions.js';

let executionChoice = null;

export function renderExecutionChoice() {
  if (!el.composer) return;
  const meta = activeMeta() || {};
  const project = state.projects.find(function (p) { return p.id === meta.projectId; });
  const configured = project && project.execution;
  if (!executionChoice) {
    executionChoice = node('div', 'wf-execution-choice');
    el.composer.appendChild(executionChoice);
  }
  clear(executionChoice);
  executionChoice.hidden = !configured;
  if (!configured) return;
  const label = node('label', null, 'Next message · workspace ');
  const select = node('select', 'wf-workspace-select');
  select.setAttribute('aria-label', 'Workspace for the next message');
  for (const workspace of configured.workspaces) {
    const option = node('option', null, workspace.label || workspace.id);
    option.value = workspace.id; select.appendChild(option);
  }
  select.value = meta.workspaceId || configured.defaultWorkspaceId;
  select.disabled = !!state.turn;
  select.onchange = async function () {
    select.disabled = true;
    try {
      const out = await api('/sessions/' + state.activeId, { method: 'PATCH', body: { workspaceId: select.value } });
      state.session = out.session; render();
    } catch (error) { noteError(errorText(error)); render(); }
  };
  label.appendChild(select); executionChoice.appendChild(label);
}

export function showProjectAccess(project) {
  const old = document.getElementById('wf-project-access-panel');
  if (old && old.parentNode) old.parentNode.removeChild(old);
  const panel = node('div', 'wf-project-access-panel');
  panel.id = 'wf-project-access-panel'; panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Project development access');
  panel.appendChild(node('h2', null, project.name + ' · Development access'));
  panel.appendChild(node('p', null, 'Build leads and workers use these isolated worktrees. Plan remains read-only. Access stays configured until revoked.'));
  const cfg = project.execution || {};
  function field(label, value, multiline) {
    const group = node('label', null, label);
    const input = node(multiline ? 'textarea' : 'input');
    input.value = value || ''; if (multiline) input.rows = 3;
    group.appendChild(input); panel.appendChild(group); return input;
  }
  const paths = field('Development worktrees — one full folder path per line', (cfg.workspaces || []).map(function (w) { return w.path; }).join('\n'), true);
  const root = field('Folder for newly created worktrees', cfg.repositories && cfg.repositories[0] && cfg.repositories[0].worktreeRoot, false);
  const caches = field('Permitted dependency-cache folders — one per line', (cfg.cacheRoots || []).join('\n'), true);
  const networkLabel = node('label', null, 'Allow development network access, including dependency downloads');
  const network = node('input'); network.type = 'checkbox'; network.checked = cfg.networkAccess !== false;
  networkLabel.appendChild(network); panel.appendChild(networkLabel);
  const status = node('p', 'wf-card-note'); panel.appendChild(status);
  const actions = node('div', 'wf-card-actions'); panel.appendChild(actions);
  const save = button('wf-btn primary', 'Trust these workspaces');
  const close = button('wf-btn', 'Close');
  close.onclick = function () { panel.parentNode.removeChild(panel); };
  const lines = function (input) { return input.value.split(/\r?\n/).map(function (p) { return p.trim(); }).filter(Boolean); };
  save.onclick = async function () {
    save.disabled = true;
    try {
      await api('/projects/' + project.id + '/access', { method: 'POST', body: {
        workspacePaths: lines(paths), worktreeRoot: root.value.trim(), cacheRoots: lines(caches), networkAccess: network.checked } });
      await loadProjects(); render(); status.textContent = 'Project development access saved.';
    } catch (error) { status.textContent = errorText(error); }
    save.disabled = false;
  };
  actions.appendChild(save); actions.appendChild(close);
  if (cfg.workspaces) {
    const revoke = button('wf-btn danger', 'Revoke access');
    revoke.onclick = async function () {
      revoke.disabled = true;
      try { await api('/projects/' + project.id + '/access', { method: 'POST', body: { revoke: true } });
        await loadProjects(); render(); status.textContent = 'Development access revoked. Existing files are unchanged.';
      } catch (error) { status.textContent = errorText(error); }
      revoke.disabled = false;
    };
    actions.appendChild(revoke);
    const repository = node('select');
    for (const repo of cfg.repositories) { const opt = node('option', null, repo.path); opt.value = repo.id; repository.appendChild(opt); }
    panel.appendChild(node('h3', null, 'Create an isolated worktree')); panel.appendChild(repository);
    const slug = field('Name (lowercase letters, numbers and hyphens)', '', false);
    const base = field('Starting Git ref', 'origin/main', false);
    const create = button('wf-btn', 'Create worktree'); panel.appendChild(create);
    create.onclick = async function () {
      create.disabled = true;
      try { await api('/projects/' + project.id + '/workspaces', { method: 'POST', body: {
        repositoryId: repository.value, slug: slug.value.trim(), baseRef: base.value.trim() } });
        await loadProjects(); render(); status.textContent = 'Worktree created and registered. Close this panel to choose it for your chat.';
      } catch (error) { status.textContent = errorText(error); }
      create.disabled = false;
    };
  }
  document.body.appendChild(panel); paths.focus();
}

export async function createProject() {
  let name = window.prompt('New project name');
  if (name === null) return;
  name = name.trim();
  if (!name) return;
  try {
    const out = await api('/projects', { method: 'POST', body: { name: name } });
    const project = out.project || (out.projects && out.projects[0]) || null;
    await loadProjects();
    if (project && project.id) selectProject(text(project.id));
    setStatus('', 'Project registry updated · ' + name);
  } catch (error) {
    if (isAuthError(error)) { markAuthStale(); return; }
    if (isUnavailable(error)) { noteError('This bridge build has no project registry yet.'); return; }
    noteError('Project refused · ' + errorText(error));
  }
}
