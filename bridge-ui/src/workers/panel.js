// The Workers panel and its delegate form.

import { button, clear, node } from '../core/dom.js';
import { el } from '../core/elements.js';
import { isNumber, text } from '../core/format.js';
import { isSubagentSession } from '../core/session-view.js';
import { state } from '../core/state.js';
import { renderChildDetail, renderChildren } from './children.js';
import { WORKER_PROVIDERS, idleParent, idleReason, providerLabel, workerUnsupported } from './identity.js';
import { delegateTurn, loadChildren } from './requests.js';

function workerPanelBody() {
  if (el.workerBody && el.workerPanel && el.workerPanel.parentNode === el.context) return el.workerBody;
  if (!el.context) return null;
  const panel = node('div', 'wf-panel');
  const head = node('div', 'wf-panel-head');
  head.appendChild(node('span', 'wf-label', 'Subagent chats'));
  panel.appendChild(head);
  const body = node('div');
  panel.appendChild(body);
  el.context.insertBefore(panel, el.context.firstChild);
  el.workerPanel = panel;
  el.workerBody = body;
  el.delegateForm = null;
  el.delegateInput = null;
  el.delegateProvider = null;
  el.delegateButton = null;
  el.delegateNote = null;
  el.delegateError = null;
  el.delegateNotice = null;
  el.childrenHost = null;
  el.childHost = null;
  return body;
}

function workerComposer() {
  if (el.delegateForm) return el.delegateForm;
  const form = node('div');
  const row = node('div', 'wf-field');
  row.appendChild(node('span', 'wf-field-label', 'Delegate'));
  const input = document.createElement('input');
  input.className = 'wf-input';
  input.setAttribute('type', 'text');
  input.setAttribute('maxlength', '8000');
  input.setAttribute('autocomplete', 'off');
  input.setAttribute('spellcheck', 'true');
  input.setAttribute('placeholder', 'Task for a bounded subagent chat');
  input.setAttribute('aria-label', 'Task for the subagent chat');
  input.value = state.delegateText;
  input.oninput = function () {
    state.delegateText = input.value;
    renderDelegateControls();
  };
  const select = document.createElement('select');
  select.className = 'wf-select';
  select.setAttribute('aria-label', 'Subagent provider');
  for (const id of WORKER_PROVIDERS) {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = providerLabel(id);
    select.appendChild(option);
  }
  select.value = state.delegateProvider;
  select.onchange = function () {
    state.delegateProvider = select.value;
    renderDelegateControls();
  };
  const action = button('wf-btn primary', 'Delegate');
  action.onclick = function () { delegateTurn(); };
  row.appendChild(input);
  row.appendChild(select);
  row.appendChild(action);
  const note = node('p', 'wf-card-note', '');
  const failure = node('p', 'wf-card-error', '');
  const notice = node('p', 'wf-card-note', '');
  failure.hidden = true;
  notice.hidden = true;
  form.appendChild(row);
  form.appendChild(note);
  form.appendChild(failure);
  form.appendChild(notice);
  el.delegateForm = form;
  el.delegateInput = input;
  el.delegateProvider = select;
  el.delegateButton = action;
  el.delegateNote = note;
  el.delegateError = failure;
  el.delegateNotice = notice;
  return form;
}

export function renderDelegateControls() {
  if (!el.delegateInput) return;
  if (el.delegateInput.value !== state.delegateText) el.delegateInput.value = state.delegateText;
  if (el.delegateProvider && el.delegateProvider.value !== state.delegateProvider) el.delegateProvider.value = state.delegateProvider;
  const idle = idleParent();
  const ready = idle && !!text(state.delegateText).trim() && !state.delegating;
  el.delegateInput.disabled = !idle || state.delegating;
  el.delegateProvider.disabled = !idle || state.delegating;
  el.delegateButton.disabled = !ready;
  el.delegateNote.textContent = state.delegating
    ? 'Asking the bridge for a new subagent chat…'
    : idle
      ? 'The task opens a new child chat with the provider and its own history; it is not this transcript. Nothing runs from this page.'
      : idleReason();
  el.delegateError.textContent = state.delegateError || '';
  el.delegateError.hidden = !state.delegateError;
  el.delegateNotice.textContent = state.delegateNotice || '';
  el.delegateNotice.hidden = !state.delegateNotice;
}

export function renderWorkers() {
  const body = workerPanelBody();
  if (!body) return;
  const focused = !!el.delegateInput && document.activeElement === el.delegateInput;
  const selectionStart = focused && isNumber(el.delegateInput.selectionStart) ? el.delegateInput.selectionStart : null;
  const selectionEnd = focused && isNumber(el.delegateInput.selectionEnd) ? el.delegateInput.selectionEnd : null;
  clear(body);
  const nested = isSubagentSession();
  body.appendChild(node('p', 'wf-card-note',
    'A subagent chat is a real conversation of its own, recorded as a child of this one. This panel delegates a task, lists the children the bridge reports, and shows one child transcript here without importing it into this conversation.'));
  if (nested) {
    body.appendChild(node('p', 'wf-empty',
      'This conversation is itself a subagent chat, so it cannot start another one: a delegate tree stays one level deep. Open the parent conversation to delegate again.'));
    return;
  }
  body.appendChild(workerComposer());
  const host = node('div');
  el.childrenHost = host;
  body.appendChild(host);
  const detailHost = node('div');
  el.childHost = detailHost;
  body.appendChild(detailHost);
  renderChildren(host);
  renderChildDetail(detailHost);
  renderDelegateControls();
  if (focused && el.delegateInput) {
    el.delegateInput.value = state.delegateText;
    el.delegateInput.focus();
    if (selectionStart !== null && typeof el.delegateInput.setSelectionRange === 'function') {
      el.delegateInput.setSelectionRange(selectionStart, selectionEnd === null ? selectionStart : selectionEnd);
    }
  }
  if (state.children === null && !state.childrenBusy && !workerUnsupported()) loadChildren(true);
}
