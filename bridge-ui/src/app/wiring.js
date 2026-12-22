// Connects the page's controls to the actions they start.

import { renderComposer } from '../composer/composer.js';
import {
  buildModelOptions, setMode, syncEdits, syncEffort, syncWorktree, updateRouteLabel
} from '../composer/controls.js';
import { autosize, persistDraftNow, queueDraftSave } from '../composer/input.js';
import { config } from '../core/config.js';
import { KEY_DSH_WORKTREE } from '../core/constants.js';
import { el } from '../core/elements.js';
import { activeMeta } from '../core/session-view.js';
import { state } from '../core/state.js';
import { recall, store } from '../core/storage.js';
import { send } from '../delivery/send.js';
import { buildHeaderMove, buildHeaderRelay, closeHeaderMenu, toggleHeaderMenu } from '../header/menu.js';
import { setContext, setHelp, setMemory, setSidebar } from '../layout/drawers.js';
import { memoryPaneOpen } from '../layout/panes.js';
import { loadMemory, submitMemory } from '../memory/actions.js';
import { renderMemoryForm } from '../memory/view.js';
import { loadNativeSessions, renderNativeLibrary, setNativeProvider } from '../native/library.js';
import { setView } from '../native/view.js';
import { createProject } from '../projects/access.js';
import {
  branchFrom, cancelTurn, clearActive, renameActive, runSessionUpdate, startNewChat
} from '../session/actions.js';
import { pollNow, refreshSession, scheduleSessionPoll } from '../session/load.js';
import { renderSessions } from '../sidebar/sessions.js';
import { jumpToLatest, updateJumpButton } from '../thread/position.js';
import { wireShortcuts } from './shortcuts.js';

/* The jump control follows whichever transcript the reader is looking at and
   only ever appears once that column has scrolled away from its end. */
function bindJump(target, isActive) {
  if (!target) return;
  target.addEventListener('scroll', function () {
    if (isActive()) updateJumpButton(target);
  }, { passive: true });
}

/* Most controls are optional markup: a page without one simply lacks it. */
function onClick(control, handler) {
  if (control) control.onclick = handler;
}

function wireHelp() {
  onClick(el.help, function () { setHelp(!state.helpOpen); });
  onClick(el.helpClose, function () { setHelp(false); });
  if (!el.helpDialog) return;
  /* Every native close path (Escape, the close button, a backdrop click) lands
     here, so the state is read back from the element instead of assumed. */
  el.helpDialog.addEventListener('close', function () {
    state.helpOpen = false;
    if (el.help) el.help.setAttribute('aria-expanded', 'false');
  });
  /* A click on the dimmed backdrop closes the sheet, as a modal expects. */
  el.helpDialog.addEventListener('click', function (event) {
    if (event.target === el.helpDialog) setHelp(false);
  });
}

function wireLayout() {
  bindJump(el.thread, function () { return state.view !== 'native'; });
  bindJump(el.nativeThread, function () { return state.view === 'native'; });
  onClick(el.jump, jumpToLatest);
  wireHelp();
  /* The narrow drawer follows data-side and the desktop column follows the
     layout attribute, so the toggle folds whichever one is on screen. */
  el.sideToggle.onclick = function () {
    const narrow = typeof window.matchMedia === 'function' && window.matchMedia('(max-width:900px)').matches;
    const railOpen = narrow ? el.body.getAttribute('data-side') === 'open' : document.documentElement.getAttribute('data-wf-rail') !== 'collapsed';
    setSidebar(!railOpen, true);
  };
  el.scrim.onclick = function () { setSidebar(false); };
  el.contextToggle.onclick = function () { setContext(el.body.getAttribute('data-context') !== 'open'); };
  el.query.oninput = function () {
    state.query = el.query.value;
    renderSessions();
  };
}

function wireNativeHistory() {
  if (el.nativeInternal) el.nativeInternal.onchange = function () {
    /* One request to the same catalog with the internal class included: the
       list starts again from page one so the cursor can never mix the two. */
    state.nativeIncludeInternal = el.nativeInternal.checked === true;
    state.nativeSessions = [];
    state.nativeNextCursor = null;
    state.nativeLoaded = false;
    state.nativeError = '';
    renderNativeLibrary();
    loadNativeSessions({ reset: true });
  };
  onClick(el.viewWayfarer, function () { setView('wayfarer'); });
  onClick(el.viewNative, function () { setView('native'); });
  onClick(el.nativeBack, function () { setView('wayfarer'); });
  /* Starting a chat from either native surface reuses the one startNewChat
     path, so the draft of the conversation being left is still preserved. */
  onClick(el.nativeNewChatSidebar, startNewChat);
  onClick(el.nativeNewChatReader, startNewChat);
  onClick(el.nativeCodex, function () { setNativeProvider('codex'); });
  onClick(el.nativeClaude, function () { setNativeProvider('claude'); });
  onClick(el.nativeMore, function () { loadNativeSessions({}); });
  onClick(el.nativeRefresh, function () { loadNativeSessions({ reset: true }); });
}

/* The Memory drawer shares the right-hand slot with Context, so it is opened
   and closed with the same one-at-a-time rule. Nothing is read until it is
   opened or Refresh is pressed, and nothing is written until a write control
   is pressed. */
function wireMemory() {
  function clearDraftError() {
    state.memoryDraftError = '';
    renderMemoryForm();
  }
  onClick(el.memoryToggle, function () { setMemory(!memoryPaneOpen()); });
  onClick(el.memoryClose, function () { setMemory(false); });
  onClick(el.memoryRefresh, function () { loadMemory({ clearNotice: true }); });
  if (el.memoryForm) el.memoryForm.onsubmit = function (event) { event.preventDefault(); submitMemory('remember'); };
  onClick(el.memoryPropose, function () { submitMemory('propose'); });
  if (el.memoryContent) el.memoryContent.addEventListener('input', clearDraftError);
  if (el.memoryScope) el.memoryScope.onchange = clearDraftError;
}

function wireSessionActions() {
  el.newChat.onclick = function () { setSidebar(false); startNewChat(); };
  el.newProject.onclick = createProject;
  el.pin.onclick = function () {
    const meta = activeMeta();
    if (!meta) return;
    runSessionUpdate(state.activeId, { pinned: !meta.pinned }, meta.pinned ? 'Unpinned' : 'Pinned');
  };
  el.rename.onclick = renameActive;
  el.archive.onclick = function () {
    const meta = activeMeta();
    if (!meta) return;
    runSessionUpdate(state.activeId, { archived: !meta.archived }, meta.archived ? 'Restored' : 'Archived');
  };
  el.clear.onclick = clearActive;
  onClick(el.branch, function () { branchFrom(''); });
  el.cancel.onclick = cancelTurn;
  /* More opens the action menu; any item press closes it after its own handler
     has run, and a press anywhere else dismisses it. */
  onClick(el.menuButton, function (event) { event.stopPropagation(); toggleHeaderMenu(); });
  if (el.actionHost) el.actionHost.addEventListener('click', function () { closeHeaderMenu(); });
  buildHeaderMove();
  buildHeaderRelay();
}

function wireRouteControls() {
  el.provider.onchange = function () {
    buildModelOptions();
    el.model.value = '';
    syncEdits();
    syncWorktree();
    syncEffort();
    updateRouteLabel();
  };
  el.model.oninput = updateRouteLabel;
  if (el.effort) el.effort.onchange = updateRouteLabel;
  el.modePlan.onclick = function () { setMode('plan'); };
  el.modeBuild.onclick = function () { setMode('build'); };
  if (el.allowEdits) el.allowEdits.onchange = function () {
    syncEdits();
    updateRouteLabel();
    renderComposer();
  };
  if (!el.worktree) return;
  /* Prefilled once at page load only, from this browser's own last-used value;
     never re-applied on later renders, so it never fights an in-progress edit or
     an intentional clear back to the chat's default worktree. */
  const recalledWorktree = recall(KEY_DSH_WORKTREE);
  if (recalledWorktree) el.worktree.value = recalledWorktree;
  el.worktree.addEventListener('input', function () {
    store(KEY_DSH_WORKTREE, el.worktree.value.trim() || null);
    updateRouteLabel();
  });
}

function wireMessageBox() {
  el.composer.onsubmit = function (event) {
    event.preventDefault();
    send();
  };
  el.input.addEventListener('input', function () {
    autosize();
    queueDraftSave();
    const steering = state.steering[state.activeId];
    if (steering && steering.draftValue !== el.input.value) steering.draftEdited = true;
    renderComposer();
  });
  el.input.addEventListener('keydown', function (event) {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      send();
    }
  });
}

function wirePage() {
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) { pollNow(); refreshSession({ keepScroll: true }); }
    else scheduleSessionPoll();
  });
  window.addEventListener('pagehide', persistDraftNow);
  window.addEventListener('beforeunload', persistDraftNow);
}

export function wireControls() {
  if (el.operations) el.operations.setAttribute('href', config.operations);
  wireLayout();
  wireNativeHistory();
  wireMemory();
  wireRouteControls();
  wireSessionActions();
  wireMessageBox();
  wireShortcuts();
  wirePage();
}
