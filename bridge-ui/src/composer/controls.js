// Keeps the composer controls consistent with each other and with the route.

import { renderContext } from '../context/panel.js';
import { MODELS, PROVIDERS } from '../core/config.js';
import { MODES } from '../core/constants.js';
import { clear, node } from '../core/dom.js';
import { el } from '../core/elements.js';
import { text } from '../core/format.js';
import { renderComposer } from '../core/repaint.js';
import { state } from '../core/state.js';
import {
  currentRoute, directDshRoute, dshRoute, editRouteText, editRouteTitle, editsAvailable, effortRoute,
  modeHint, worktreeValue
} from './route.js';

export function setMode(mode) {
  state.mode = MODES.indexOf(mode) >= 0 ? mode : 'plan';
  el.modePlan.setAttribute('aria-pressed', state.mode === 'plan' ? 'true' : 'false');
  el.modeBuild.setAttribute('aria-pressed', state.mode === 'build' ? 'true' : 'false');
  if (el.hint) el.hint.textContent = modeHint();
  syncEdits();
  updateRouteLabel();
  renderComposer();
}

export function syncEdits() {
  if (!el.allowEdits) return;
  const available = editsAvailable();
  el.allowEdits.disabled = !available;
  if (!available) el.allowEdits.checked = false;
  if (el.editsRow) {
    el.editsRow.hidden = !directDshRoute();
    el.editsRow.className = 'wf-edits' + (available ? (el.allowEdits.checked ? ' wf-on' : '') : ' wf-off');
  }
  if (el.editsNote) {
    el.editsNote.textContent = state.mode !== 'build'
      ? 'Plan is read-only · choose Build to implement in this worktree'
      : !directDshRoute()
        ? 'Build implements through DSH on request; this control only applies when DSH is selected directly'
        : !editsAvailable()
          ? 'Run directly in DSH · allow DSH to edit this worktree · unavailable: no write-capable DSH worker is reported'
          : el.allowEdits.checked
            ? 'Run directly in DSH · allow DSH to edit this worktree · on for the next turn'
            : 'Run directly in DSH · allow DSH to edit this worktree · off by default';
    const note = text(el.editsNote.textContent);
    if (note) {
      if (el.editsRow) el.editsRow.setAttribute('title', note);
      el.allowEdits.setAttribute('title', note);
      el.allowEdits.setAttribute('aria-label', note);
    }
  }
}

export function syncWorktree() {
  if (!el.worktreeRow) return;
  el.worktreeRow.hidden = !dshRoute();
  if (el.worktreeNote) {
    el.worktreeNote.textContent = worktreeValue()
      ? 'Worktree · this turn runs in the path below instead of the chat’s default'
      : 'Worktree · default for this chat · paste an absolute path to run elsewhere';
  }
}

export function syncEffort() {
  if (!el.effort) return;
  el.effort.disabled = !effortRoute();
  if (el.effort.disabled) el.effort.value = '';
}

export function updateRouteLabel() {
  const route = currentRoute();
  const providerLabel = route.provider === 'auto' ? 'Automatic' : route.provider;
  const modelLabel = route.model || (route.provider === 'auto' ? '' : 'backend default');
  clear(el.route);
  el.route.appendChild(node('span', null, 'Route: '));
  el.route.appendChild(node('b', null, providerLabel + (modelLabel ? ' · ' + modelLabel : '') + ' · ' + route.mode));
  const editText = editRouteText();
  if (editText) {
    const editSpan = node('span', null, ' ' + editText);
    const editTitle = editRouteTitle();
    if (editTitle) {
      editSpan.setAttribute('title', editTitle);
      editSpan.setAttribute('aria-label', editTitle);
    }
    el.route.appendChild(editSpan);
  }
  if (route.worktree) {
    el.route.appendChild(node('span', null, ' · worktree: ' + route.worktree));
  }
  if (state.lastEffective && state.lastEffective.text) {
    el.route.appendChild(node('span', null, ' · last effective: ' + state.lastEffective.text));
  }
  renderContext();
}

export function buildProviderOptions() {
  const previous = el.provider.value;
  clear(el.provider);
  const caps = state.capabilities || {};
  for (const provider of PROVIDERS) {
    const option = document.createElement('option');
    option.value = provider.id;
    let available = true;
    if (provider.id !== 'auto') {
      const flag = caps[provider.id];
      available = provider.id === 'agy' || provider.id === 'dsh' ? flag === true : flag !== false;
    }
    option.disabled = !available;
    option.textContent = available && provider.note ? provider.label + ' · ' + provider.note : provider.label;
    el.provider.appendChild(option);
  }
  const wanted = previous || 'auto';
  el.provider.value = wanted;
  if (el.provider.value !== wanted) el.provider.value = 'auto';
  buildModelOptions();
  syncEdits();
  syncEffort();
}

export function buildModelOptions() {
  clear(el.modelOptions);
  const seen = {};
  const lists = [MODELS[el.provider.value] || []];
  for (const list of lists) {
    for (const name of list) {
      if (seen[name]) continue;
      seen[name] = true;
      const option = document.createElement('option');
      option.value = name;
      if (name.startsWith('entrim/')) option.label = 'Entrim · sends this task to api.entrim.ai';
      el.modelOptions.appendChild(option);
    }
  }
}
