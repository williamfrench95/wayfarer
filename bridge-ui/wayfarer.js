/* Generated from bridge-ui/src/ by tools/build-ui.cjs. Edit the modules, then run npm run build. */
'use strict';
(() => {
  // bridge-ui/src/core/constants.js
  var MESSAGE_RENDER_LIMIT = 200;
  var INTERACTION_LIMIT = 12;
  var QUESTION_LIMIT = 12;
  var OPTION_LIMIT = 12;
  var DRAFT_LIMIT = 8e3;
  var ANSWER_TEXT_LIMIT = 200;
  var PROJECT_MOVE_LIMIT = 40;
  var DRAFT_COUNT_LIMIT = 30;
  var REQUEST_TIMEOUT_MS = 15e3;
  var POLL_BUSY_MS = 2e3;
  var POLL_IDLE_MS = 6e3;
  var POLL_HIDDEN_MS = 8e3;
  var LIST_MS = 1e4;
  var KEY_SESSION = "wayfarer.session";
  var KEY_PROJECT = "wayfarer.project";
  var KEY_DSH_WORKTREE = "wayfarer.dshWorktree";
  var KEY_DRAFTS = "wayfarer.drafts";
  var KEY_PENDING = "wayfarer.pending";
  var PENDING_LIMIT = 24;
  var PENDING_STEER_STATUS = ["sending", "waiting", "unknown", "accepted", "queued", "failed"];
  var PENDING_SEND_STATUS = ["sending", "waiting", "unknown", "accepted", "failed"];
  var KEY_VIEW = "wayfarer.view";
  var KEY_NATIVE_PROVIDER = "wayfarer.nativeProvider";
  var KEY_NATIVE_REF = "wayfarer.nativeRef";
  var KEY_SIDE_OPEN = "wayfarer.sideOpen";
  var NATIVE_LIMIT = 50;
  var NATIVE_PROVIDERS = ["codex", "claude"];
  var MODES = ["plan", "build"];
  var INTERACTION_FACT_LIMIT = 32;
  var EFFORTS = ["low", "medium", "high", "xhigh", "max"];
  var EFFORT_PROVIDERS = ["codex", "claude"];
  var MEMORY_META = "wayfarer-memory";
  var MEMORY_ROOT = "/dashboard/api/chat/memory";

  // bridge-ui/src/core/format.js
  function isObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }
  function isNumber(value) {
    return typeof value === "number" && Number.isFinite(value);
  }
  function text(value) {
    if (value === void 0 || value === null) return "";
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    try {
      return JSON.stringify(value);
    } catch (error) {
      return String(value);
    }
  }
  function clock(value) {
    if (!isNumber(value)) return "";
    const at = new Date(value);
    if (Number.isNaN(at.getTime())) return "";
    return at.toLocaleString();
  }
  function age(value) {
    if (!isNumber(value)) return "";
    const seconds = Math.max(0, Math.round((Date.now() - value) / 1e3));
    if (seconds < 60) return seconds + "s";
    if (seconds < 3600) return Math.round(seconds / 60) + "m";
    if (seconds < 86400) return Math.round(seconds / 3600) + "h";
    return Math.round(seconds / 86400) + "d";
  }
  function shortId(value) {
    const raw = text(value);
    return raw.length > 12 ? raw.slice(0, 8) + "…" : raw;
  }
  function titleOf(session) {
    if (!isObject(session)) return "";
    return text(session.title).trim() || "Untitled conversation";
  }
  function plural(count, word) {
    return count + " " + word + (count === 1 ? "" : "s");
  }

  // bridge-ui/src/core/config.js
  var PROVIDERS = [
    { id: "auto", label: "Automatic", note: "" },
    { id: "codex", label: "Codex", note: "plan and review" },
    { id: "claude", label: "Claude", note: "plan and review" },
    { id: "deepseek", label: "DeepSeek", note: "bounded worker" },
    { id: "agy", label: "AGY · Antigravity", note: "public research only" },
    { id: "dsh", label: "DSH", note: "implements in the worktree" }
  ];
  var MODELS = {
    codex: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6-astra", "gpt-6-luna"],
    claude: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5", "claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5"],
    deepseek: ["deepseek-flash", "deepseek-v4-pro"],
    agy: ["gemini-4-neon-medium", "gemini-4-carbon-medium", "gemini-helium-medium", "gemini-4-hydrogen-medium"],
    dsh: []
  };
  function adoptModels(published) {
    if (!published || typeof published !== "object") return;
    for (const provider in published) {
      if (Object.prototype.hasOwnProperty.call(published, provider) && Array.isArray(published[provider])) {
        MODELS[provider] = published[provider].filter(function(name) {
          return typeof name === "string" && name;
        });
      }
    }
  }
  function meta(name) {
    const node2 = document.querySelector('meta[name="' + name + '"]');
    return node2 ? String(node2.getAttribute("content") || "").trim() : "";
  }
  function cleanPath(value) {
    const raw = String(value == null ? "" : value).trim();
    if (!raw || raw.charAt(0) !== "/" || raw.indexOf("__") >= 0) return "";
    return raw.replace(/\/+$/, "");
  }
  function cleanToken(value) {
    const text2 = String(value == null ? "" : value).trim();
    if (!text2 || text2.indexOf("__") === 0 || text2.indexOf("__NONCE__") >= 0) return "";
    if (text2.length < 16) return "";
    return text2;
  }
  var config = (function() {
    const injected = window.__WAYFARER__ && typeof window.__WAYFARER__ === "object" ? window.__WAYFARER__ : {};
    let token = "";
    try {
      token = cleanToken(meta("dashboard-token"));
    } catch (error) {
      token = "";
    }
    if (!token) token = cleanToken(meta("csrf-token"));
    if (!token) token = cleanToken(injected.token);
    const base = cleanPath(injected.base) || cleanPath(meta("wayfarer-base")) || "/dashboard/api/chat";
    const ops = cleanPath(injected.operations) || cleanPath(meta("wayfarer-operations")) || "/dashboard?view=operations";
    const memory = cleanPath(injected.memory) || cleanPath(meta(MEMORY_META)) || MEMORY_ROOT;
    let route = String(injected.messageRoute || meta("wayfarer-message-route") || "").trim().toLowerCase();
    if (route !== "messages" && route !== "turns") route = "turns";
    return { token, base, operations: ops, memory, messageRoute: route };
  })();
  var MODEL_SHORT_LABELS = [
    { match: /astra/i, label: "Astra" },
    { match: /sol/i, label: "Sol" },
    { match: /fable/i, label: "Fable" },
    { match: /opus/i, label: "Opus" },
    { match: /sonnet/i, label: "Sonnet" },
    { match: /deepseek-v4-pro/i, label: "V4 Pro" },
    { match: /entrim\//i, label: "Entrim" },
    { match: /flash/i, label: "Flash" }
  ];
  function modelShortLabel(provider, model) {
    const name = text(model).trim();
    if (!name) return text(provider).trim();
    for (const rule of MODEL_SHORT_LABELS) if (rule.match.test(name)) return rule.label;
    return name;
  }

  // bridge-ui/src/core/elements.js
  var el = {
    body: document.getElementById("wf-body"),
    crumb: document.getElementById("wf-crumb"),
    workspace: document.getElementById("wf-workspace"),
    workspaceName: document.getElementById("wf-workspace-name"),
    workspacePath: document.getElementById("wf-workspace-path"),
    banner: document.getElementById("wf-banner"),
    bannerText: document.getElementById("wf-banner-text"),
    bannerAction: document.getElementById("wf-banner-action"),
    sideToggle: document.getElementById("wf-side-toggle"),
    scrim: document.getElementById("wf-scrim"),
    query: document.getElementById("wf-query"),
    provider: document.getElementById("wf-provider"),
    model: document.getElementById("wf-model"),
    modelOptions: document.getElementById("wf-model-options"),
    effort: document.getElementById("wf-effort"),
    modePlan: document.getElementById("wf-mode-plan"),
    modeBuild: document.getElementById("wf-mode-build"),
    contextToggle: document.getElementById("wf-context-toggle"),
    operations: document.getElementById("wf-operations"),
    help: document.getElementById("wf-help"),
    helpDialog: document.getElementById("wf-shortcuts"),
    helpClose: document.getElementById("wf-shortcuts-close"),
    jump: document.getElementById("wf-jump-latest"),
    projects: document.getElementById("wf-projects"),
    sessions: document.getElementById("wf-sessions"),
    pinned: document.getElementById("wf-pinned"),
    pinnedGroup: document.getElementById("wf-pinned-group"),
    recentGroup: document.getElementById("wf-recent-group"),
    archived: document.getElementById("wf-archived"),
    archivedGroup: document.getElementById("wf-archived-group"),
    newChat: document.getElementById("wf-new-chat"),
    newProject: document.getElementById("wf-new-project"),
    title: document.getElementById("wf-title"),
    parentBack: document.getElementById("wf-parent-back"),
    status: document.getElementById("wf-status"),
    pin: document.getElementById("wf-pin"),
    rename: document.getElementById("wf-rename"),
    archive: document.getElementById("wf-archive"),
    branch: document.getElementById("wf-branch"),
    cancel: document.getElementById("wf-cancel"),
    clear: document.getElementById("wf-clear"),
    menuButton: document.getElementById("wf-menu-button"),
    actionHost: document.getElementById("wf-action-host"),
    thread: document.getElementById("wf-thread"),
    composer: document.getElementById("wf-composer"),
    questionDock: null,
    questionDockHead: null,
    questionDockScroll: null,
    input: document.getElementById("wf-input"),
    send: document.getElementById("wf-send"),
    allowEdits: document.getElementById("wf-allow-edits"),
    editsRow: document.getElementById("wf-edits-row"),
    editsNote: document.getElementById("wf-edits-note"),
    worktree: document.getElementById("wf-worktree"),
    worktreeRow: document.getElementById("wf-worktree-row"),
    worktreeNote: document.getElementById("wf-worktree-note"),
    route: document.getElementById("wf-route"),
    hint: document.getElementById("wf-hint"),
    context: document.getElementById("wf-context"),
    sessionFacts: document.getElementById("wf-session-facts"),
    historyPreview: document.getElementById("wf-history-preview"),
    routeFacts: document.getElementById("wf-route-facts"),
    caps: document.getElementById("wf-caps"),
    main: document.getElementById("wf-main"),
    viewWayfarer: document.getElementById("wf-view-wayfarer"),
    viewNative: document.getElementById("wf-view-native"),
    viewWayfarerPane: document.getElementById("wf-view-wayfarer-pane"),
    viewNativePane: document.getElementById("wf-view-native-pane"),
    nativeCodex: document.getElementById("wf-native-codex"),
    nativeClaude: document.getElementById("wf-native-claude"),
    nativeInternal: document.getElementById("wf-native-internal"),
    nativeInternalRow: document.getElementById("wf-native-internal-row"),
    nativeRefresh: document.getElementById("wf-native-refresh"),
    nativeNote: document.getElementById("wf-native-note"),
    nativeSessions: document.getElementById("wf-native-sessions"),
    nativeMore: document.getElementById("wf-native-more"),
    nativeStatus: document.getElementById("wf-native-status"),
    nativeReader: document.getElementById("wf-native"),
    nativeBack: document.getElementById("wf-native-back"),
    nativeBadge: document.getElementById("wf-native-badge"),
    nativeTitle: document.getElementById("wf-native-title"),
    nativeSub: document.getElementById("wf-native-sub"),
    nativeTruncated: document.getElementById("wf-native-truncated"),
    nativeThread: document.getElementById("wf-native-thread"),
    nativeNewChatSidebar: document.getElementById("wf-native-new-chat-sidebar"),
    nativeNewChatReader: document.getElementById("wf-native-new-chat-reader"),
    /* Panels this script appends into the Context drawer at runtime. They are
       siblings of the three auto-rendered panels, so a poll that rewrites those
       can never take the selected trajectory away. */
    trajectoryPanel: null,
    trajectoryBody: null,
    nativePanel: null,
    nativeBody: null,
    workerPanel: null,
    workerBody: null,
    delegateForm: null,
    delegateInput: null,
    delegateProvider: null,
    delegateButton: null,
    delegateNote: null,
    delegateError: null,
    delegateNotice: null,
    childrenHost: null,
    childHost: null,
    /* The optional Memory inspector. Every one of these is optional too: a
       document without the drawer simply leaves them null and the panel's
       functions return before touching a node. */
    memoryToggle: document.getElementById("wf-memory-toggle"),
    memory: document.getElementById("wf-memory"),
    memoryStatus: document.getElementById("wf-memory-status"),
    memoryRoutes: document.getElementById("wf-memory-routes"),
    memoryRefresh: document.getElementById("wf-memory-refresh"),
    memoryClose: document.getElementById("wf-memory-close"),
    memorySent: document.getElementById("wf-memory-sent"),
    memoryRecords: document.getElementById("wf-memory-records"),
    memoryRecordsCount: document.getElementById("wf-memory-records-count"),
    memoryProposals: document.getElementById("wf-memory-proposals"),
    memoryProposalsCount: document.getElementById("wf-memory-proposals-count"),
    memoryForgotten: document.getElementById("wf-memory-forgotten"),
    memoryForgottenCount: document.getElementById("wf-memory-forgotten-count"),
    memoryWriteBox: document.getElementById("wf-memory-write-box"),
    memoryForm: document.getElementById("wf-memory-form"),
    memoryScope: document.getElementById("wf-memory-scope"),
    memoryContent: document.getElementById("wf-memory-content"),
    memorySource: document.getElementById("wf-memory-source"),
    memoryTarget: document.getElementById("wf-memory-target"),
    memoryFormNote: document.getElementById("wf-memory-form-note"),
    memoryRemember: document.getElementById("wf-memory-remember"),
    memoryPropose: document.getElementById("wf-memory-propose")
  };

  // bridge-ui/src/native/handles.js
  var UUID_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var ALNUM_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
  var RESUME_COMMAND = {
    codex: function(id) {
      return "codex resume " + id;
    },
    claude: function(id) {
      return "claude --resume " + id;
    }
  };
  var DEEP_LINK = {
    codex: function(id) {
      return "codex://threads/" + id;
    }
  };
  function safeNativeId(value) {
    const id = text(value).trim();
    return UUID_ID.test(id) || ALNUM_ID.test(id) ? id : "";
  }
  function resumeCommand(provider, id) {
    const make = RESUME_COMMAND[text(provider).toLowerCase()];
    const safe = safeNativeId(id);
    return make && safe ? make(safe) : "";
  }
  function deepLink(provider, id) {
    const make = DEEP_LINK[text(provider).toLowerCase()];
    const safe = safeNativeId(id);
    return make && safe ? make(safe) : "";
  }
  function normaliseNativeSessions(value) {
    let raw = [];
    if (Array.isArray(value)) raw = value.slice(0, 12);
    else if (isObject(value)) raw = Object.keys(value).slice(0, 12).map(function(provider) {
      const entry = value[provider];
      if (isObject(entry)) {
        const copy = { provider };
        for (const key in entry) copy[key] = entry[key];
        return copy;
      }
      return { provider, id: entry };
    });
    return raw.filter(isObject);
  }

  // bridge-ui/src/core/storage.js
  function store(key, value) {
    try {
      if (value === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, String(value));
    } catch (error) {
    }
  }
  function recall(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (error) {
      return null;
    }
  }

  // bridge-ui/src/delivery/pending-records.js
  function freezeRequest(raw) {
    if (!isObject(raw)) return null;
    const mode = text(raw.mode).trim().toLowerCase();
    if (MODES.indexOf(mode) < 0) return null;
    const provider = text(raw.provider).trim().slice(0, 60) || "auto";
    const model = raw.model === null || raw.model === void 0 || raw.model === "" ? null : text(raw.model).trim().slice(0, 120);
    const effort = text(raw.effort).trim().toLowerCase();
    const worktree = raw.worktree === null || raw.worktree === void 0 || raw.worktree === "" ? null : text(raw.worktree).trim().slice(0, 4096);
    return {
      provider,
      model: model || null,
      mode,
      effort: EFFORTS.indexOf(effort) >= 0 ? effort : null,
      allowEdits: raw.allowEdits === true,
      worktree: provider === "dsh" ? worktree || null : null
    };
  }
  function pendingRecord(raw, allowed) {
    if (!isObject(raw)) return null;
    const id = text(raw.id).trim();
    const body = typeof raw.text === "string" ? raw.text.slice(0, DRAFT_LIMIT) : "";
    const status = text(raw.status).toLowerCase().trim();
    if (!id || id.length > 80 || !body || allowed.indexOf(status) < 0) return null;
    const record = { id, text: body, status, at: isNumber(raw.at) ? raw.at : Date.now() };
    if (record.status === "sending") record.status = "waiting";
    const turnId = text(raw.expectedTurnId).trim();
    if (turnId) record.expectedTurnId = turnId;
    const error = text(raw.error).trim().slice(0, 400);
    if (error) record.error = error;
    record.request = freezeRequest(raw.request);
    if (!record.request) record.status = "waiting";
    const route = text(raw.route).trim().toLowerCase();
    if (route === "messages" || route === "turns") record.route = route;
    return record;
  }
  function restorePending(raw, allowed) {
    const out = {};
    if (!isObject(raw)) return out;
    for (const key of Object.keys(raw)) {
      const sessionId = text(key).trim();
      if (!sessionId || sessionId.length > 128 || sessionId.indexOf("__") === 0) continue;
      const record = pendingRecord(raw[key], allowed);
      if (record) out[sessionId] = record;
    }
    return out;
  }
  var pendingJournal = (function() {
    let value = { steering: {}, sends: {} };
    try {
      const parsed = JSON.parse(recall(KEY_PENDING) || "null");
      if (isObject(parsed)) {
        value.steering = restorePending(parsed.steering, PENDING_STEER_STATUS);
        value.sends = restorePending(parsed.sends, PENDING_SEND_STATUS);
      }
    } catch (error) {
      value = { steering: {}, sends: {} };
    }
    return value;
  })();

  // bridge-ui/src/core/state.js
  var state = {
    capabilities: null,
    sessions: [],
    expandedSessions: /* @__PURE__ */ Object.create(null),
    readPositions: /* @__PURE__ */ Object.create(null),
    restorePosition: null,
    projects: [],
    activeProject: recall(KEY_PROJECT) || null,
    activeId: recall(KEY_SESSION) || null,
    session: null,
    pending: [],
    pendingHint: false,
    answerDrafts: {},
    interactionErrors: {},
    statusOverride: null,
    turn: null,
    partial: "",
    query: "",
    mode: "plan",
    sending: false,
    submitting: {},
    /* Steering and normal-message submissions are kept per conversation so a
       switch, a reload or a retry after a network failure can never cross two
       conversations' requests or create a second write under a fresh id. Both
       maps are restored from the bounded browser journal at boot. */
    steering: pendingJournal.steering,
    pendingSend: pendingJournal.sends,
    /* Bumped whenever the conversation the reader is looking at changes, so an
       in-flight write can tell whether it still owns the view it started from. */
    viewGen: 0,
    authStale: false,
    unavailable: false,
    projectsSupported: false,
    lastError: "",
    lastEffective: null,
    listSeq: 0,
    openSeq: 0,
    listTimer: null,
    sessionTimer: null,
    listBusy: false,
    sessionBusy: false,
    openAbort: null,
    pollAbort: null,
    draftTimer: null,
    tickTimer: null,
    /* The selected trajectory and the native handoff are both per conversation;
       syncSessionScoped() clears them when the active id changes. */
    trajectoryFocus: null,
    /* The live-activity readout during a running turn: whether the reader
       expanded the bounded history, which reported-detail rows are open, and
       how far the history was scrolled. All three are keyed by turn id and kept
       on state, so a poll's rebuild restores exactly the reader's own view. */
    liveOpen: {},
    liveRowOpen: {},
    liveScroll: {},
    /* Which Context trajectory steps a reader has expanded, keyed by focus and
       step, so a live pane refresh does not fold them back up. */
    trajectorySteps: {},
    /* The one open rail row menu and the item focused inside it. Both survive
       the renderSessions() rebuild a poll or a search keystroke triggers. */
    rowMenuId: null,
    rowMenuFocus: 0,
    /* The inline project chooser inside that row menu, keyed by the session it
       is moving. It is menu-local: closing the menu forgets it. */
    rowMoveOpen: null,
    /* One in-flight project move at a time, so a double press cannot PATCH the
       same conversation twice. */
    moveBusy: false,
    handoff: {},
    handoffCopied: {},
    handoffError: {},
    handoffBusy: false,
    reclaimBusy: false,
    reclaimError: "",
    /* Subagent chats: the child list, the one child transcript shown inline,
       and the bounded delegate composer. All of it is per conversation. */
    children: null,
    childrenAt: 0,
    childrenBusy: false,
    childrenError: "",
    childrenUnsupported: false,
    childDetailId: null,
    childDetail: null,
    childPartial: "",
    childPending: [],
    childAbort: null,
    childBusy: false,
    childError: "",
    delegateText: "",
    delegateProvider: "deepseek",
    delegating: false,
    delegateError: "",
    delegateNotice: "",
    /* Native history library: the rail view, the provider filter, and the one
       read-only transcript the reader shows. None of it is written to storage
       beyond the view, the provider and the selected reference. */
    view: "wayfarer",
    nativeProvider: "codex",
    /* Genuine sourceKinds filtering is a backend decision; this is only the
       reader's request to include internal sessions, Codex only and off by
       default. No title is ever inspected to decide what is internal. */
    nativeIncludeInternal: false,
    sideOpen: false,
    helpOpen: false,
    /* The bridge's next-turn history preview rides the detail envelope. It is
       kept with the conversation id it arrived for, so switching conversations
       can never show one conversation's counts under another. */
    contextPreview: null,
    nativeSessions: [],
    nativeNextCursor: null,
    nativeSource: "",
    nativeAvailable: true,
    nativeError: "",
    nativeBusy: false,
    nativeLoaded: false,
    nativeSeq: 0,
    nativeAbort: null,
    nativeDetailProvider: null,
    nativeDetailId: null,
    nativeDetail: null,
    nativeDetailSource: "",
    nativeDetailTruncated: false,
    nativeDetailError: "",
    nativeDetailBusy: false,
    nativeDetailSeq: 0,
    nativeDetailAbort: null,
    /* Memory inspector. The drawer is read-only until the operator opens it or
       presses Refresh, and read-only until one of the write controls is
       pressed: no timer, no boot call and no turn ever writes here. `sent` is
       kept with the conversation id it arrived for, so switching conversations
       can never show one conversation's turn report under another. */
    memoryOpen: false,
    memoryBusy: false,
    memorySeq: 0,
    memoryAt: 0,
    memoryNotice: "",
    memoryError: "",
    memoryUnavailable: false,
    memoryDraftError: "",
    memorySent: null,
    memoryRecords: null,
    memoryProposals: null,
    /* The ledger publishes a forgotten count, not a forgotten list, so this is
       the count /snapshot reported; null means "not read yet". */
    memoryForgottenTotal: null,
    /* Per action: the exact route this build did not answer, or the refusal it
       returned. Kept apart from the data so a section can say what happened
       instead of showing a stale list as if it were fresh. */
    memoryGap: {},
    memoryIssue: {},
    /* A new question announces itself exactly once: interactionCard is a pure
       render, so the dock keeps a plain record of which pending ids it has already
       shown and drops the record for anything no longer pending. */
    pendingSeen: {}
  };

  // bridge-ui/src/core/session-view.js
  function turnStart(turn) {
    if (!isObject(turn)) return null;
    const times = [];
    if (isNumber(turn.startedAt)) times.push(turn.startedAt);
    for (const entry of Array.isArray(turn.trajectory) ? turn.trajectory : []) {
      if (isObject(entry) && isNumber(entry.startedAt)) times.push(entry.startedAt);
    }
    return times.length ? Math.min.apply(null, times) : null;
  }
  function messages() {
    const list = state.session && Array.isArray(state.session.messages) ? state.session.messages.filter(isObject) : [];
    return list.length > MESSAGE_RENDER_LIMIT ? list.slice(-MESSAGE_RENDER_LIMIT) : list;
  }
  function turnWaiting(turn) {
    if (!isObject(turn)) return false;
    if (turn.waitingForUser === true) return true;
    return text(turn.status).toLowerCase() === "waiting_for_user";
  }
  function findSession(id) {
    for (const session of state.sessions) if (session && session.id === id) return session;
    return null;
  }
  function activeMeta() {
    return state.session || findSession(state.activeId) || null;
  }
  function projectName(id) {
    if (!id) return "";
    for (const project of state.projects) if (project && project.id === id) return text(project.name || project.title || project.id);
    return text(id);
  }
  function nativeMeta() {
    return activeMeta() || {};
  }
  function nativeSessions() {
    return normaliseNativeSessions(nativeMeta().nativeSessions);
  }
  function nativeControl() {
    return text(nativeMeta().nativeControl).toLowerCase();
  }
  function externalControl() {
    return nativeControl() === "external";
  }
  function nativeEntryProvider(entry) {
    return text(entry.provider || entry.host || entry.kind).toLowerCase();
  }
  function nativeEntryReported(entry) {
    return text(entry.id || entry.sessionId || entry.nativeId || entry.uuid);
  }
  function nativeEntryId(entry) {
    return safeNativeId(nativeEntryReported(entry));
  }
  function hasNativeHandle(provider, id) {
    return nativeSessions().some(function(entry) {
      return nativeEntryProvider(entry) === provider && nativeEntryId(entry) === id;
    });
  }
  function isSubagentSession() {
    const meta2 = isObject(state.session) ? state.session : activeMeta();
    if (!isObject(meta2)) return false;
    return text(meta2.relation).toLowerCase() === "subagent";
  }
  function subagentParentId(session) {
    return session && session.relation === "subagent" ? text(session.parentSessionId).trim() : "";
  }

  // bridge-ui/src/core/drafts.js
  var drafts = (function() {
    let value = {};
    try {
      const raw = recall(KEY_DRAFTS);
      const parsed = raw ? JSON.parse(raw) : null;
      if (isObject(parsed)) {
        for (const key of Object.keys(parsed)) {
          const entry = parsed[key];
          const body = isObject(entry) ? entry.text : entry;
          if (typeof body === "string" && body) value[key] = { text: body.slice(0, DRAFT_LIMIT), at: isObject(entry) && isNumber(entry.at) ? entry.at : Date.now() };
        }
      }
    } catch (error) {
      value = {};
    }
    return value;
  })();
  function persistDrafts() {
    try {
      const keys = Object.keys(drafts);
      if (keys.length > DRAFT_COUNT_LIMIT) {
        keys.sort(function(a, b) {
          return (drafts[a].at || 0) - (drafts[b].at || 0);
        });
        while (keys.length > DRAFT_COUNT_LIMIT) delete drafts[keys.shift()];
      }
      store(KEY_DRAFTS, JSON.stringify(drafts));
    } catch (error) {
    }
  }
  function draftKey(id) {
    return id ? String(id) : "new";
  }
  function getDraft(id) {
    const entry = drafts[draftKey(id)];
    return entry && typeof entry.text === "string" ? entry.text : "";
  }
  function rememberDraft(id, value) {
    const key = draftKey(id);
    const body = String(value || "").slice(0, DRAFT_LIMIT);
    if (!body) delete drafts[key];
    else drafts[key] = { text: body, at: Date.now() };
  }
  function persistDraftsSoon() {
    clearTimeout(state.draftTimer);
    state.draftTimer = setTimeout(persistDrafts, 180);
  }
  function setDraft(id, value) {
    rememberDraft(id, value);
    persistDrafts();
  }

  // bridge-ui/src/composer/input.js
  function autosize() {
    el.input.style.height = "auto";
    el.input.style.height = Math.min(180, Math.max(40, el.input.scrollHeight)) + "px";
  }
  function persistDraftNow() {
    clearTimeout(state.draftTimer);
    setDraft(state.activeId, el.input.value);
  }
  function queueDraftSave() {
    rememberDraft(state.activeId, el.input.value);
    persistDraftsSoon();
  }
  function firstLine(value) {
    const line = String(value || "").split("\n")[0].trim();
    return line.length > 80 ? line.slice(0, 77) + "…" : line;
  }

  // bridge-ui/src/delivery/pending-journal.js
  function pendingCount() {
    return Object.keys(state.steering).length + Object.keys(state.pendingSend).length;
  }
  function recordSettled(record) {
    return !!record && record.status !== "sending" && record.status !== "waiting" && record.status !== "unknown";
  }
  function retireSettled() {
    const candidates = [];
    for (const key of Object.keys(state.steering)) if (recordSettled(state.steering[key])) candidates.push({ map: state.steering, key, at: state.steering[key].at || 0 });
    for (const sendKey of Object.keys(state.pendingSend)) if (recordSettled(state.pendingSend[sendKey])) candidates.push({ map: state.pendingSend, key: sendKey, at: state.pendingSend[sendKey].at || 0 });
    candidates.sort(function(a, b) {
      return a.at - b.at;
    });
    let retired = 0;
    for (const entry of candidates) {
      delete entry.map[entry.key];
      retired += 1;
    }
    return retired;
  }
  function journalHasRoom() {
    if (pendingCount() < PENDING_LIMIT) return true;
    return retireSettled() > 0 && pendingCount() < PENDING_LIMIT;
  }
  function journalFullText() {
    return "This browser is holding " + pendingCount() + " unconfirmed deliveries (limit " + PENDING_LIMIT + "). Resolve or discard one of them before sending again; your text is kept.";
  }
  function persistPending() {
    let payload;
    try {
      payload = JSON.stringify({ steering: state.steering, sends: state.pendingSend });
    } catch (error) {
      return false;
    }
    try {
      window.localStorage.setItem(KEY_PENDING, payload);
      return window.localStorage.getItem(KEY_PENDING) === payload;
    } catch (error) {
      return false;
    }
  }

  // bridge-ui/src/delivery/records.js
  function sendRecord(sessionId) {
    const id = text(sessionId === void 0 ? state.activeId : sessionId);
    if (!id) return null;
    return state.pendingSend[id] || null;
  }
  function sendUncertain(record) {
    return !!record && (record.status === "waiting" || record.status === "unknown");
  }
  function captureView() {
    return { gen: state.viewGen, id: state.activeId, view: state.view };
  }
  function viewOwned(token, sessionId) {
    return !!token && state.viewGen === token.gen && state.view === token.view && state.activeId === sessionId;
  }
  function viewStillMine(token) {
    return !!token && state.viewGen === token.gen && state.view === token.view;
  }
  function pendingLive(record) {
    return !!record && (record.status === "sending" || record.status === "accepted" || record.status === "waiting" || record.status === "unknown");
  }
  function dropSendRecord(sessionId, record) {
    const id = text(sessionId);
    if (!id) return;
    if (record && state.pendingSend[id] !== record) return;
    delete state.pendingSend[id];
    persistPending();
  }
  function dropSteerRecord(sessionId) {
    const id = text(sessionId);
    if (!id) return;
    delete state.steering[id];
    persistPending();
  }
  function reconcilePendingSends(session) {
    if (!isObject(session) || !session.id) return;
    const sessionId = text(session.id);
    const record = state.pendingSend[sessionId];
    if (!record) return;
    const messages2 = Array.isArray(session.messages) ? session.messages : [];
    function carriesId(entry) {
      if (!isObject(entry) || entry.role !== "user") return false;
      return text(entry.clientRequestId).trim() === text(record.id) || text(isObject(entry.steering) ? entry.steering.id : "").trim() === text(record.id);
    }
    let matched = messages2.some(carriesId);
    if (!matched) {
      const turn = isObject(session.activeTurn) ? session.activeTurn : isObject(session.turn) ? session.turn : null;
      if (turn && text(turn.clientRequestId).trim() === text(record.id)) {
        matched = messages2.some(function(entry) {
          return isObject(entry) && entry.role === "user" && text(entry.content).trim() === record.text.trim();
        });
      }
    }
    if (!matched && (record.status === "accepted" || record.status === "queued")) {
      let newest = "";
      for (let index = messages2.length - 1; index >= 0; index -= 1) {
        const entry = messages2[index];
        if (!isObject(entry) || entry.role !== "user") continue;
        newest = entry;
        break;
      }
      if (isObject(newest) && text(newest.content).trim() === record.text.trim() && (!isNumber(newest.createdAt) || !isNumber(record.at) || newest.createdAt >= record.at - 2e3)) {
        matched = true;
      }
    }
    if (!matched) return;
    delete state.pendingSend[sessionId];
    persistPending();
    if (state.activeId === sessionId && el.input.value.trim() === record.text.trim()) {
      el.input.value = "";
      setDraft(sessionId, "");
      autosize();
    }
  }
  function stableUuid() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === "function") return window.crypto.randomUUID();
    } catch (error) {
    }
    const bytes = new Uint8Array(16);
    try {
      if (window.crypto && typeof window.crypto.getRandomValues === "function") window.crypto.getRandomValues(bytes);
      else for (let index = 0; index < 16; index += 1) bytes[index] = Math.floor(Math.random() * 256);
    } catch (error) {
      for (let fallback = 0; fallback < 16; fallback += 1) bytes[fallback] = Math.floor(Math.random() * 256);
    }
    bytes[6] = bytes[6] & 15 | 64;
    bytes[8] = bytes[8] & 63 | 128;
    const hex = [];
    for (const byte of bytes) hex.push(("0" + byte.toString(16)).slice(-2));
    const joined = hex.join("");
    return joined.slice(0, 8) + "-" + joined.slice(8, 12) + "-" + joined.slice(12, 16) + "-" + joined.slice(16, 20) + "-" + joined.slice(20);
  }

  // bridge-ui/src/core/dom.js
  var NS = "http://www.w3.org/2000/svg";
  function node(tag, className, text2) {
    const created = document.createElement(tag);
    if (className) created.className = className;
    if (text2 !== void 0 && text2 !== null) created.textContent = String(text2);
    return created;
  }
  function icon(name) {
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("class", "wf-icon");
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS(NS, "use");
    use.setAttribute("href", "#wf-i-" + name);
    svg.appendChild(use);
    return svg;
  }
  function button(className, label, iconName) {
    const created = node("button", className);
    created.type = "button";
    if (iconName) created.appendChild(icon(iconName));
    if (label) created.appendChild(node("span", null, label));
    return created;
  }
  function clear(target) {
    while (target.firstChild) target.removeChild(target.firstChild);
  }
  function textNode(value) {
    return document.createTextNode(String(value));
  }

  // bridge-ui/src/delivery/steering.js
  function steeringInfo() {
    const turn = state.turn;
    if (!isObject(turn)) return { available: false, provider: "", reason: "" };
    const report = isObject(turn.steering) ? turn.steering : null;
    if (!report) return { available: false, provider: text(turn.provider), reason: "" };
    return {
      available: report.available === true,
      provider: text(report.provider || turn.provider),
      reason: text(report.reason)
    };
  }
  function steerable() {
    if (state.unavailable || !config.token || externalControl()) return false;
    if (!state.turn || state.pending.length || turnWaiting(state.turn)) return false;
    return steeringInfo().available === true;
  }
  function steeringDeliveryInfo(message) {
    const marker = isObject(message) && isObject(message.steering) ? message.steering : null;
    if (!marker) return null;
    const raw = text(marker.status).toLowerCase().trim();
    const status = raw === "accepted" || raw === "queued" || raw === "failed" || raw === "unknown" || raw === "pending" ? raw : "unknown";
    return {
      status,
      label: status === "accepted" ? "sent to running turn" : status === "queued" ? "queued" : status === "failed" ? "not sent" : "delivery unconfirmed",
      reason: text(marker.reason).trim()
    };
  }
  function steeringDeliveryNode(message) {
    const info = steeringDeliveryInfo(message);
    if (!info) return null;
    const delivery = node("span", "wf-msg-when", info.label);
    delivery.setAttribute("data-steering-delivery", info.status);
    if (info.reason) delivery.setAttribute("title", info.label + " · " + info.reason);
    return delivery;
  }
  function steeringReceiptsFrom(payload, session) {
    const envelope = isObject(payload) ? payload : {};
    let raw = envelope.steeringReceipts;
    if (!Array.isArray(raw) && isObject(session)) raw = session.steeringReceipts;
    return (Array.isArray(raw) ? raw : []).filter(isObject);
  }
  function reconcileSteeringReceipts(payload, session) {
    if (!isObject(session) || !session.id) return;
    const sessionId = text(session.id);
    const record = steeringRecord(sessionId);
    if (!record) return;
    const receipts = steeringReceiptsFrom(payload, session);
    let match = null;
    for (const receipt of receipts) {
      if (text(receipt.id) !== text(record.id)) continue;
      if (record.expectedTurnId && text(receipt.turnId) !== text(record.expectedTurnId)) continue;
      match = receipt;
    }
    if (!match) return;
    const raw = text(match.status).toLowerCase().trim();
    if (raw !== "accepted" && raw !== "queued" && raw !== "failed" && raw !== "unknown" && raw !== "pending") return;
    record.status = raw === "pending" ? "waiting" : raw;
    record.error = text(match.reason).trim();
    persistPending();
    if (record.status !== "accepted" && record.status !== "queued") return;
    if (/^Steering not confirmed/.test(text(state.lastError))) state.lastError = "";
    if (state.activeId !== sessionId || record.draftEdited) return;
    const submitted = typeof record.draftValue === "string" ? record.draftValue : record.text;
    if (el.input.value !== submitted) return;
    el.input.value = "";
    setDraft(sessionId, "");
    autosize();
  }
  function steeringRecord(sessionId) {
    const id = text(sessionId || state.activeId);
    if (!id) return null;
    return state.steering[id] || null;
  }
  function steerPending() {
    const record = steeringRecord();
    if (!record) return null;
    return record.status === "sending" || record.status === "waiting" || record.status === "unknown" ? record : null;
  }
  function steerRouteMissing(error) {
    if (!error) return false;
    if (error.status === 404 || error.status === 405 || error.status === 501) return true;
    return [
      "unsupported_action",
      "route_not_found",
      "unknown_action",
      "chat_not_found",
      "not_implemented",
      "steer_unavailable",
      "steering_unavailable"
    ].indexOf(text(error.code)) >= 0;
  }

  // bridge-ui/src/core/errors.js
  function ApiError(message, status, code) {
    const error = new Error(message);
    error.name = "ApiError";
    error.status = isNumber(status) ? status : 0;
    error.code = code || "";
    return error;
  }
  function errorText(error) {
    if (!error) return "Request failed.";
    if (error.status === 0 && /abort/i.test(String(error.name || ""))) return "Request aborted.";
    const parts = [];
    if (error.status) parts.push("HTTP " + error.status);
    if (error.code) parts.push(error.code);
    parts.push(error.message || "Request failed.");
    return parts.join(" · ");
  }
  function isAuthError(error) {
    return !!error && (error.status === 401 || error.status === 403) && error.code !== "chat_not_configured";
  }
  function isUnavailable(error) {
    if (!error) return false;
    return error.status === 404 || error.status === 503 || error.code === "chat_unavailable" || error.code === "chat_not_configured";
  }

  // bridge-ui/src/core/repaint.js
  var views = {};
  function registerViews(painters) {
    Object.assign(views, painters);
  }
  var render = (...args) => views.render(...args);
  var renderThread = (...args) => views.renderThread(...args);
  var renderComposer = (...args) => views.renderComposer(...args);
  var renderActions = (...args) => views.renderActions(...args);
  var renderSessions = (...args) => views.renderSessions(...args);
  var renderNativeLibrary = (...args) => views.renderNativeLibrary(...args);
  var renderWorkers = (...args) => views.renderWorkers(...args);
  var renderDelegateControls = (...args) => views.renderDelegateControls(...args);
  var renderMemory = (...args) => views.renderMemory(...args);
  var renderMemoryForm = (...args) => views.renderMemoryForm(...args);
  var renderProjects = (...args) => views.renderProjects(...args);
  var renderCrumb = (...args) => views.renderCrumb(...args);
  var renderNativeSessions = (...args) => views.renderNativeSessions(...args);

  // bridge-ui/src/core/polling.js
  function stopPolling() {
    clearTimeout(state.listTimer);
    clearTimeout(state.sessionTimer);
    if (state.pollAbort) state.pollAbort.abort();
    if (state.openAbort) state.openAbort.abort();
  }

  // bridge-ui/src/core/status.js
  function banner(message, actionLabel, action, kind) {
    if (!message) {
      el.banner.hidden = true;
      el.bannerText.textContent = "";
      el.bannerAction.hidden = true;
      el.bannerAction.onclick = null;
      return;
    }
    el.banner.hidden = false;
    clear(el.bannerText);
    if (kind) el.bannerText.appendChild(node("b", null, kind + " "));
    el.bannerText.appendChild(node("span", null, message));
    if (actionLabel && action) {
      el.bannerAction.hidden = false;
      el.bannerAction.textContent = actionLabel;
      el.bannerAction.onclick = action;
    } else {
      el.bannerAction.hidden = true;
      el.bannerAction.onclick = null;
    }
  }
  function markAuthStale(message) {
    if (state.authStale) return;
    state.authStale = true;
    stopPolling();
    persistDraftNow();
    banner(
      message || "The running bridge issued a new per-process token, so this page holds an older one.",
      "Reload to reconnect",
      function() {
        window.location.reload();
      },
      "Session expired."
    );
    renderStatus();
    renderComposer();
  }
  function markUnavailable(message) {
    state.unavailable = true;
    stopPolling();
    banner(message, null, null, "Chat backend unavailable.");
    renderStatus();
  }
  function noteError(message) {
    state.lastError = message || "";
    renderStatus();
  }
  function setStatus(kind, message) {
    state.statusOverride = message ? { cls: kind || "", text: message } : null;
    renderStatus();
  }
  function statusLine() {
    if (state.authStale) return { cls: "error", text: "Reload to reconnect" };
    if (state.unavailable) return { cls: "error", text: "Chat backend unavailable" };
    if (externalControl()) return { cls: "waiting", text: "Controlled outside the dashboard · reclaim to send again" };
    if (state.pending.length) return { cls: "waiting", text: "Waiting for your answer · nothing is sent until you choose" };
    if (state.pendingHint && !state.turn) return { cls: "waiting", text: "This conversation is waiting for your answer · reopen it to load the question" };
    if (turnWaiting(state.turn)) return { cls: "waiting", text: "Turn waiting for your answer · nothing is sent until you choose" };
    if (state.turn) {
      const started = turnStart(state.turn);
      const elapsed = isNumber(started) ? Math.max(0, Math.round((Date.now() - started) / 1e3)) + "s elapsed" : "running";
      return { cls: "busy", text: "Turn " + text(state.turn.status || "running") + " · " + elapsed + " · runs server-side" };
    }
    if (state.sending) return { cls: "busy", text: "Sending…" };
    if (sendUncertain(sendRecord())) return { cls: "waiting", text: "Delivery unconfirmed · the bridge has not confirmed this send · not retried automatically" };
    if (sendRecord() && sendRecord().status === "accepted") return { cls: "busy", text: "Accepted by bridge · waiting for the server history to carry it" };
    if (state.lastError) return { cls: "error", text: state.lastError };
    if (state.statusOverride) return state.statusOverride;
    if (state.session) return { cls: "", text: "Idle · server history loaded" };
    return { cls: "", text: "Ready" };
  }
  function renderStatus() {
    const line = statusLine();
    clear(el.status);
    el.status.className = "wf-status " + line.cls;
    el.status.appendChild(node("span", "wf-dot"));
    el.status.appendChild(node("span", null, line.text));
    if (state.turn && state.turn.mode) {
      const runningScope = node("span", "wf-running-scope", "Current: " + state.turn.mode + (state.turn.workspace ? " · " + (state.turn.workspace.label || state.turn.workspace.id) : ""));
      if (state.turn.workspace) runningScope.title = state.turn.workspace.path;
      el.status.appendChild(runningScope);
    }
  }

  // bridge-ui/src/core/api.js
  var TOKEN_META = "dashboard-token";
  var tokenRefresh = null;
  function adoptToken(value) {
    const token = cleanToken(value);
    if (!token) return "";
    config.token = token;
    if (!config.base) config.base = cleanPath(meta("wayfarer-base")) || "/dashboard/api/chat";
    try {
      const node2 = document.querySelector('meta[name="' + TOKEN_META + '"]');
      if (node2 && typeof node2.setAttribute === "function") node2.setAttribute("content", token);
    } catch (error) {
    }
    return token;
  }
  function refreshToken() {
    if (tokenRefresh) return tokenRefresh;
    tokenRefresh = (async function() {
      let response;
      try {
        response = await fetch("/dashboard", {
          method: "GET",
          headers: { accept: "text/html" },
          cache: "no-store",
          credentials: "same-origin",
          redirect: "error"
        });
      } catch (error) {
        return "";
      }
      if (!response || !response.ok) return "";
      let html = "";
      try {
        html = await response.text();
      } catch (error) {
        return "";
      }
      let found = "";
      try {
        const parsed = new DOMParser().parseFromString(String(html || ""), "text/html");
        const node2 = parsed && typeof parsed.querySelector === "function" ? parsed.querySelector('meta[name="' + TOKEN_META + '"]') : null;
        found = node2 ? node2.getAttribute("content") : "";
      } catch (error) {
        return "";
      }
      return adoptToken(found);
    })();
    const pending = tokenRefresh;
    const release = function() {
      if (tokenRefresh === pending) tokenRefresh = null;
    };
    pending.then(release, release);
    return pending;
  }
  function markAuthFresh() {
    if (!state.authStale) return;
    state.authStale = false;
    if (!state.unavailable && !state.lastError) banner("");
    renderStatus();
    renderComposer();
  }
  function timeoutSignal(outer) {
    const controller = new AbortController();
    function abort() {
      controller.abort();
    }
    if (outer) {
      if (outer.aborted) controller.abort();
      else outer.addEventListener("abort", abort, { once: true });
    }
    const timer = setTimeout(function() {
      controller.abort();
    }, REQUEST_TIMEOUT_MS);
    return {
      signal: controller.signal,
      done: function() {
        clearTimeout(timer);
        if (outer) outer.removeEventListener("abort", abort);
      }
    };
  }
  async function transport(url, options) {
    const settings = options || {};
    if (!config.token) throw ApiError("This page has no dashboard token. Reload it from the bridge.", 0, "token_missing");
    let refreshed = false;
    for (; ; ) {
      const headers = { "x-dashboard-token": config.token, accept: "application/json" };
      let body;
      if (settings.body !== void 0 && settings.body !== null) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(settings.body);
      }
      const guard = timeoutSignal(settings.signal);
      let response;
      try {
        response = await fetch(url, {
          method: settings.method || "GET",
          headers,
          body,
          cache: "no-store",
          credentials: "omit",
          redirect: "error",
          signal: guard.signal
        });
      } catch (error) {
        guard.done();
        if (error && error.name === "AbortError") {
          const reason = settings.signal && settings.signal.aborted ? "aborted" : "timeout";
          throw ApiError(reason === "timeout" ? "The bridge did not answer in time." : "Request cancelled.", 0, reason);
        }
        throw ApiError("The bridge is not reachable from this page.", 0, "network");
      }
      guard.done();
      let payload = {};
      try {
        payload = await response.json();
      } catch (error) {
        payload = {};
      }
      if (response.ok) {
        markAuthFresh();
        return payload;
      }
      const detail = isObject(payload) && isObject(payload.error) ? payload.error : {};
      const failure = ApiError(text(detail.message) || "Request failed with HTTP " + response.status + ".", response.status, text(detail.code));
      if (refreshed || !isAuthError(failure) || settings.signal && settings.signal.aborted) throw failure;
      refreshed = true;
      const next = await refreshToken();
      if (!next) throw failure;
    }
  }
  function api(path, options) {
    return transport(config.base + path, options);
  }

  // bridge-ui/src/composer/route.js
  function editsRoute() {
    return state.mode === "build" && el.provider.value === "dsh";
  }
  function directDshRoute() {
    return editsRoute();
  }
  function dshRoute() {
    return el.provider.value === "dsh";
  }
  function dshWriteCapable() {
    return isObject(state.capabilities) && state.capabilities.dshWriteCapable === true;
  }
  function editsAvailable() {
    if (!editsRoute() || state.authStale || state.unavailable) return false;
    return dshWriteCapable();
  }
  function editsOptIn() {
    return !!(editsAvailable() && el.allowEdits && el.allowEdits.checked === true);
  }
  var ORCHESTRATORS = ["auto", "codex", "claude"];
  var BOUNDARY_TEXT = {
    "native-sandbox": "native sandbox + approval prompts",
    "harness-permissions": "harness permissions, no OS sandbox",
    "git-worktree": "git worktree isolation only",
    "read-only": "read-only"
  };
  function orchestratorRoute() {
    return ORCHESTRATORS.indexOf(el.provider.value) >= 0;
  }
  function buildFacts(provider) {
    const caps = isObject(state.capabilities) ? state.capabilities : {};
    const build = isObject(caps.build) ? caps.build : null;
    if (!build) return null;
    const key = provider === "auto" ? "codex" : provider;
    return isObject(build[key]) ? build[key] : null;
  }
  function boundaryText(facts) {
    return facts && facts.boundary && BOUNDARY_TEXT[facts.boundary] ? BOUNDARY_TEXT[facts.boundary] : null;
  }
  function editRouteText() {
    if (state.mode !== "build") return null;
    if (directDshRoute()) {
      if (!editsAvailable()) return "· implementation unavailable: no write-capable DSH worker";
      return editsOptIn() ? "· DSH will edit this worktree this turn (git worktree isolation)" : "· allow DSH to edit this worktree";
    }
    const facts = buildFacts(el.provider.value);
    if (facts) {
      if (facts.available !== true) return "· implementation unavailable: " + (facts.reason || "not offered by this provider");
      const boundary = boundaryText(facts);
      return "· implementation available" + (boundary ? " · " + boundary : "");
    }
    if (orchestratorRoute()) {
      return dshWriteCapable() ? "· implementation available · DSH implements on request" : "· implementation unavailable: no write-capable DSH worker";
    }
    return "· implementation unavailable on this route";
  }
  function editRouteTitle() {
    if (state.mode !== "build") return "";
    if (directDshRoute()) {
      return editsAvailable() ? "Allow DSH to edit this worktree for the next Build turn. DSH is contained by its linked git worktree, not by a filesystem or network sandbox." : "Implementation unavailable: the bridge reports no write-capable DSH worker";
    }
    const facts = buildFacts(el.provider.value);
    if (facts) {
      if (facts.available !== true) return "Implementation unavailable: " + (facts.reason || "this provider does not implement local edits");
      return "Implementation available: " + (boundaryText(facts) || "see permissions") + (facts.note ? ". " + facts.note : "") + (facts.approvals === "relayed" ? '. Approval prompts appear here as cards; "Allow for session" remembers a rule for this chat only.' : "");
    }
    if (orchestratorRoute()) {
      return dshWriteCapable() ? "Implementation available: DSH implements local edits on request in the selected worktree" : "Implementation unavailable: the bridge reports no write-capable DSH worker";
    }
    return "Implementation unavailable: this provider does not implement local edits";
  }
  function worktreeValue() {
    return dshRoute() && el.worktree ? el.worktree.value.trim() || null : null;
  }
  function currentRoute() {
    return {
      provider: el.provider.value || "auto",
      model: el.model.value.trim() || null,
      mode: state.mode,
      worktree: worktreeValue()
    };
  }
  function effortRoute() {
    return !!(el.effort && EFFORT_PROVIDERS.indexOf(el.provider.value) >= 0);
  }
  function effortValue() {
    if (!effortRoute()) return "";
    const value = text(el.effort.value);
    return EFFORTS.indexOf(value) >= 0 ? value : "";
  }
  function modeHint() {
    if (state.mode !== "build") return "Plan · read-only · choose Build to implement in this worktree";
    const facts = el.provider ? buildFacts(el.provider.value) : null;
    if (facts) {
      return facts.available === true ? "Build · implementation available · " + (boundaryText(facts) || "see permissions") : "Build · implementation unavailable · " + (facts.reason || "not offered by this provider");
    }
    return dshWriteCapable() ? "Build · implementation available · DSH implements on request" : "Build · implementation unavailable · no write-capable DSH worker";
  }

  // bridge-ui/src/context/panel.js
  function renderContext() {
    if (!el.sessionFacts) return;
    fillFacts(el.sessionFacts, [
      ["conversation", state.activeId ? text(state.activeId) : "—"],
      ["title", titleOf(activeMeta()) || "—"],
      ["project", projectName(activeMeta() && activeMeta().projectId) || "unassigned"],
      ["state", state.turn ? "turn " + text(state.turn.status || "running") : state.pending.length ? "waiting for you" : "idle"],
      ["pinned", activeMeta() && activeMeta().pinned ? "yes" : "no"],
      ["archived", activeMeta() && activeMeta().archived ? "yes" : "no"],
      ["messages", state.session && Array.isArray(state.session.messages) ? String(state.session.messages.length) : "—"],
      ["updated", isNumber(activeMeta() && activeMeta().updatedAt) ? clock(activeMeta().updatedAt) : "—"]
    ]);
    renderHistoryPreview();
    const route = currentRoute();
    fillFacts(el.routeFacts, [
      ["requested provider", route.provider],
      ["requested model", route.model || "backend default"],
      ["mode", route.mode],
      ["worktree edits", route.mode !== "build" ? "none; plan is read-only" : directDshRoute() ? editsAvailable() ? editsOptIn() ? "allowed · this turn runs directly in DSH · git worktree isolation only" : "allow DSH to edit this worktree" : "implementation unavailable · no write-capable DSH worker is reported" : buildFacts(el.provider.value) ? buildFacts(el.provider.value).available === true ? "implementation available · " + (boundaryText(buildFacts(el.provider.value)) || "see permissions") : "implementation unavailable · " + (buildFacts(el.provider.value).reason || "not offered by this provider") : orchestratorRoute() ? dshWriteCapable() ? "implementation available · DSH implements on request in the selected worktree" : "implementation unavailable · no write-capable DSH worker is reported" : "implementation unavailable on this route"],
      ["service writes", route.mode === "build" ? "Build only · each write needs a persisted approval" : "none; plan is read-only"],
      ["last effective route", state.lastEffective && state.lastEffective.text ? state.lastEffective.text : "not reported yet"],
      ["api base", config.base]
    ]);
    if (el.caps) {
      clear(el.caps);
      const caps = state.capabilities;
      if (!caps) {
        el.caps.appendChild(node("li", null, "The bridge has not reported provider capabilities yet."));
      } else {
        for (const provider of PROVIDERS) {
          if (provider.id === "auto") continue;
          const flag = caps[provider.id];
          const available = provider.id === "agy" || provider.id === "dsh" ? flag === true : flag !== false;
          let label = provider.label + " — " + (available ? "reported available" : "reported unavailable") + " · " + provider.note;
          if (provider.id === "dsh" && available) {
            label += dshWriteCapable() ? " · reports a write-capable worker for direct edits" : " · no write-capable worker reported for direct edits";
          }
          el.caps.appendChild(node("li", null, label));
        }
      }
    }
    renderNativeSessions();
  }
  function boundedPreviewLine(value, cap) {
    const body = text(value).replace(/\s+/g, " ").trim();
    if (!body) return "";
    return body.length > cap ? body.slice(0, cap - 1) + "…" : body;
  }
  function renderHistoryPreview() {
    if (!el.historyPreview) return;
    const held = state.contextPreview;
    const context = held && held.sessionId === state.activeId && isObject(held.context) ? held.context : null;
    if (!context) {
      clear(el.historyPreview);
      el.historyPreview.hidden = true;
      return;
    }
    const included = isNumber(context.messagesIncluded) ? context.messagesIncluded : null;
    const omitted = isNumber(context.messagesOmitted) ? context.messagesOmitted : 0;
    const basis = isNumber(context.basisMessages) ? context.basisMessages : null;
    const characters = isNumber(context.characters) ? context.characters : null;
    const limit = isNumber(context.limit) ? context.limit : null;
    const raw = text(context.source).trim();
    const source = raw === "native-resume" ? "native resume" : raw === "recent-history" ? "recent history" : boundedPreviewLine(raw, 40) || "reported by the bridge";
    const lines = [
      source + (included === null ? "" : " · " + plural(included, "message") + " included") + (characters === null ? "" : " · " + characters + " characters" + (limit === null ? "" : " of " + limit + " budget")),
      "resume basis " + (basis === null ? "not reported" : plural(basis, "message")) + (omitted > 0 ? " · " + plural(omitted, "older message") + " left out" : "") + (isNumber(context.messageWindow) ? " · window " + context.messageWindow : "")
    ];
    if (context.resumeAbandoned === true) {
      lines.push("the earlier resume was abandoned, so the next turn starts from what is counted here");
    }
    const caveat = boundedPreviewLine(context.caveat, 180);
    if (caveat && lines.length < 3) lines.push(caveat);
    clear(el.historyPreview);
    el.historyPreview.appendChild(node("span", "wf-label", "Next-turn history preview"));
    for (const line of lines.slice(0, 3)) el.historyPreview.appendChild(node("span", "wf-history-row", line));
    el.historyPreview.appendChild(node("span", "wf-history-row", "the draft in the composer is not included · it is added only when you send"));
    el.historyPreview.hidden = false;
  }
  function fillFacts(target, rows) {
    clear(target);
    for (const row of rows) {
      target.appendChild(node("dt", null, row[0]));
      target.appendChild(node("dd", null, text(row[1])));
    }
  }

  // bridge-ui/src/projects/actions.js
  function selectProject(id) {
    state.activeProject = id || null;
    if (state.activeProject) store(KEY_PROJECT, state.activeProject);
    else store(KEY_PROJECT, null);
    render();
  }
  function normaliseProjects(payload) {
    const raw = payload && (payload.projects || payload.items || payload.registry);
    if (Array.isArray(raw)) return raw.filter(isObject).map(function(project, index) {
      return {
        id: text(project.id || project.projectId || project.slug || "project-" + (index + 1)),
        name: text(project.name || project.title || project.id),
        execution: isObject(project.execution) && Array.isArray(project.execution.workspaces) && Array.isArray(project.execution.repositories) ? project.execution : null
      };
    });
    return [];
  }
  async function loadProjects() {
    try {
      const out = await api("/projects");
      state.projects = normaliseProjects(out);
      state.projectsSupported = true;
    } catch (error) {
      if (isAuthError(error)) {
        markAuthStale();
        return;
      }
      state.projects = [];
      state.projectsSupported = false;
    }
    renderProjects();
    renderContext();
  }

  // bridge-ui/src/projects/access.js
  var executionChoice = null;
  function renderExecutionChoice() {
    if (!el.composer) return;
    const meta2 = activeMeta() || {};
    const project = state.projects.find(function(p) {
      return p.id === meta2.projectId;
    });
    const configured = project && project.execution;
    if (!executionChoice) {
      executionChoice = node("div", "wf-execution-choice");
      el.composer.appendChild(executionChoice);
    }
    clear(executionChoice);
    executionChoice.hidden = !configured;
    if (!configured) return;
    const label = node("label", null, "Next message · workspace ");
    const select = node("select", "wf-workspace-select");
    select.setAttribute("aria-label", "Workspace for the next message");
    for (const workspace of configured.workspaces) {
      const option = node("option", null, workspace.label || workspace.id);
      option.value = workspace.id;
      select.appendChild(option);
    }
    select.value = meta2.workspaceId || configured.defaultWorkspaceId;
    select.disabled = !!state.turn;
    select.onchange = async function() {
      select.disabled = true;
      try {
        const out = await api("/sessions/" + state.activeId, { method: "PATCH", body: { workspaceId: select.value } });
        state.session = out.session;
        render();
      } catch (error) {
        noteError(errorText(error));
        render();
      }
    };
    label.appendChild(select);
    executionChoice.appendChild(label);
  }
  function showProjectAccess(project) {
    const old = document.getElementById("wf-project-access-panel");
    if (old && old.parentNode) old.parentNode.removeChild(old);
    const panel = node("div", "wf-project-access-panel");
    panel.id = "wf-project-access-panel";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Project development access");
    panel.appendChild(node("h2", null, project.name + " · Development access"));
    panel.appendChild(node("p", null, "Build leads and workers use these isolated worktrees. Plan remains read-only. Access stays configured until revoked."));
    const cfg = project.execution || {};
    function field(label, value, multiline) {
      const group = node("label", null, label);
      const input = node(multiline ? "textarea" : "input");
      input.value = value || "";
      if (multiline) input.rows = 3;
      group.appendChild(input);
      panel.appendChild(group);
      return input;
    }
    const paths = field("Development worktrees — one full folder path per line", (cfg.workspaces || []).map(function(w) {
      return w.path;
    }).join("\n"), true);
    const root = field("Folder for newly created worktrees", cfg.repositories && cfg.repositories[0] && cfg.repositories[0].worktreeRoot, false);
    const caches = field("Permitted dependency-cache folders — one per line", (cfg.cacheRoots || []).join("\n"), true);
    const networkLabel = node("label", null, "Allow development network access, including dependency downloads");
    const network = node("input");
    network.type = "checkbox";
    network.checked = cfg.networkAccess !== false;
    networkLabel.appendChild(network);
    panel.appendChild(networkLabel);
    const status = node("p", "wf-card-note");
    panel.appendChild(status);
    const actions = node("div", "wf-card-actions");
    panel.appendChild(actions);
    const save = button("wf-btn primary", "Trust these workspaces");
    const close = button("wf-btn", "Close");
    close.onclick = function() {
      panel.parentNode.removeChild(panel);
    };
    const lines = function(input) {
      return input.value.split(/\r?\n/).map(function(p) {
        return p.trim();
      }).filter(Boolean);
    };
    save.onclick = async function() {
      save.disabled = true;
      try {
        await api("/projects/" + project.id + "/access", { method: "POST", body: {
          workspacePaths: lines(paths),
          worktreeRoot: root.value.trim(),
          cacheRoots: lines(caches),
          networkAccess: network.checked
        } });
        await loadProjects();
        render();
        status.textContent = "Project development access saved.";
      } catch (error) {
        status.textContent = errorText(error);
      }
      save.disabled = false;
    };
    actions.appendChild(save);
    actions.appendChild(close);
    if (cfg.workspaces) {
      const revoke = button("wf-btn danger", "Revoke access");
      revoke.onclick = async function() {
        revoke.disabled = true;
        try {
          await api("/projects/" + project.id + "/access", { method: "POST", body: { revoke: true } });
          await loadProjects();
          render();
          status.textContent = "Development access revoked. Existing files are unchanged.";
        } catch (error) {
          status.textContent = errorText(error);
        }
        revoke.disabled = false;
      };
      actions.appendChild(revoke);
      const repository = node("select");
      for (const repo of cfg.repositories) {
        const opt = node("option", null, repo.path);
        opt.value = repo.id;
        repository.appendChild(opt);
      }
      panel.appendChild(node("h3", null, "Create an isolated worktree"));
      panel.appendChild(repository);
      const slug = field("Name (lowercase letters, numbers and hyphens)", "", false);
      const base = field("Starting Git ref", "origin/main", false);
      const create = button("wf-btn", "Create worktree");
      panel.appendChild(create);
      create.onclick = async function() {
        create.disabled = true;
        try {
          await api("/projects/" + project.id + "/workspaces", { method: "POST", body: {
            repositoryId: repository.value,
            slug: slug.value.trim(),
            baseRef: base.value.trim()
          } });
          await loadProjects();
          render();
          status.textContent = "Worktree created and registered. Close this panel to choose it for your chat.";
        } catch (error) {
          status.textContent = errorText(error);
        }
        create.disabled = false;
      };
    }
    document.body.appendChild(panel);
    paths.focus();
  }
  async function createProject() {
    let name = window.prompt("New project name");
    if (name === null) return;
    name = name.trim();
    if (!name) return;
    try {
      const out = await api("/projects", { method: "POST", body: { name } });
      const project = out.project || out.projects && out.projects[0] || null;
      await loadProjects();
      if (project && project.id) selectProject(text(project.id));
      setStatus("", "Project registry updated · " + name);
    } catch (error) {
      if (isAuthError(error)) {
        markAuthStale();
        return;
      }
      if (isUnavailable(error)) {
        noteError("This bridge build has no project registry yet.");
        return;
      }
      noteError("Project refused · " + errorText(error));
    }
  }

  // bridge-ui/src/composer/controls.js
  function setMode(mode) {
    state.mode = MODES.indexOf(mode) >= 0 ? mode : "plan";
    el.modePlan.setAttribute("aria-pressed", state.mode === "plan" ? "true" : "false");
    el.modeBuild.setAttribute("aria-pressed", state.mode === "build" ? "true" : "false");
    if (el.hint) el.hint.textContent = modeHint();
    syncEdits();
    updateRouteLabel();
    renderComposer();
  }
  function syncEdits() {
    if (!el.allowEdits) return;
    const available = editsAvailable();
    el.allowEdits.disabled = !available;
    if (!available) el.allowEdits.checked = false;
    if (el.editsRow) {
      el.editsRow.hidden = !directDshRoute();
      el.editsRow.className = "wf-edits" + (available ? el.allowEdits.checked ? " wf-on" : "" : " wf-off");
    }
    if (el.editsNote) {
      el.editsNote.textContent = state.mode !== "build" ? "Plan is read-only · choose Build to implement in this worktree" : !directDshRoute() ? "Build implements through DSH on request; this control only applies when DSH is selected directly" : !editsAvailable() ? "Run directly in DSH · allow DSH to edit this worktree · unavailable: no write-capable DSH worker is reported" : el.allowEdits.checked ? "Run directly in DSH · allow DSH to edit this worktree · on for the next turn" : "Run directly in DSH · allow DSH to edit this worktree · off by default";
      const note = text(el.editsNote.textContent);
      if (note) {
        if (el.editsRow) el.editsRow.setAttribute("title", note);
        el.allowEdits.setAttribute("title", note);
        el.allowEdits.setAttribute("aria-label", note);
      }
    }
  }
  function syncWorktree() {
    if (!el.worktreeRow) return;
    el.worktreeRow.hidden = !dshRoute();
    if (el.worktreeNote) {
      el.worktreeNote.textContent = worktreeValue() ? "Worktree · this turn runs in the path below instead of the chat’s default" : "Worktree · default for this chat · paste an absolute path to run elsewhere";
    }
  }
  function syncEffort() {
    if (!el.effort) return;
    el.effort.disabled = !effortRoute();
    if (el.effort.disabled) el.effort.value = "";
  }
  function updateRouteLabel() {
    const route = currentRoute();
    const providerLabel2 = route.provider === "auto" ? "Automatic" : route.provider;
    const modelLabel = route.model || (route.provider === "auto" ? "" : "backend default");
    clear(el.route);
    el.route.appendChild(node("span", null, "Route: "));
    el.route.appendChild(node("b", null, providerLabel2 + (modelLabel ? " · " + modelLabel : "") + " · " + route.mode));
    const editText = editRouteText();
    if (editText) {
      const editSpan = node("span", null, " " + editText);
      const editTitle = editRouteTitle();
      if (editTitle) {
        editSpan.setAttribute("title", editTitle);
        editSpan.setAttribute("aria-label", editTitle);
      }
      el.route.appendChild(editSpan);
    }
    if (route.worktree) {
      el.route.appendChild(node("span", null, " · worktree: " + route.worktree));
    }
    if (state.lastEffective && state.lastEffective.text) {
      el.route.appendChild(node("span", null, " · last effective: " + state.lastEffective.text));
    }
    renderContext();
  }
  function buildProviderOptions() {
    const previous = el.provider.value;
    clear(el.provider);
    const caps = state.capabilities || {};
    for (const provider of PROVIDERS) {
      const option = document.createElement("option");
      option.value = provider.id;
      let available = true;
      if (provider.id !== "auto") {
        const flag = caps[provider.id];
        available = provider.id === "agy" || provider.id === "dsh" ? flag === true : flag !== false;
      }
      option.disabled = !available;
      option.textContent = available && provider.note ? provider.label + " · " + provider.note : provider.label;
      el.provider.appendChild(option);
    }
    const wanted = previous || "auto";
    el.provider.value = wanted;
    if (el.provider.value !== wanted) el.provider.value = "auto";
    buildModelOptions();
    syncEdits();
    syncEffort();
  }
  function buildModelOptions() {
    clear(el.modelOptions);
    const seen = {};
    const lists = [MODELS[el.provider.value] || []];
    for (const list of lists) {
      for (const name of list) {
        if (seen[name]) continue;
        seen[name] = true;
        const option = document.createElement("option");
        option.value = name;
        if (name.startsWith("entrim/")) option.label = "Entrim · sends this task to api.entrim.ai";
        el.modelOptions.appendChild(option);
      }
    }
  }

  // bridge-ui/src/composer/hint.js
  function steeringNote(record) {
    if (!record) return "";
    if (record.status === "sending") return "Steering · sending to the running provider";
    if (record.status === "waiting") return "Steering not confirmed · waiting for the bridge · press send to retry the same request";
    if (record.status === "unknown") return "Steering delivery unconfirmed · not retried automatically · press send to retry the same request";
    if (record.status === "failed") return "Steering failed · " + (record.error || "the bridge refused it") + " · your message is kept";
    if (record.status === "accepted") return "Steering accepted by the provider · the running turn takes it";
    if (record.status === "queued") return "Steering queued by the provider · the receipt proves queuing only";
    return "";
  }
  function syncHint(steer, waiting) {
    if (!el.hint) return;
    const record = steeringRecord();
    const note = steeringNote(record);
    if (el.hint.classList) {
      el.hint.classList.remove("wf-steer-note", "wf-steer-error");
    } else {
      el.hint.className = "wf-hint";
    }
    if (note && (waiting || record.status === "failed" || record.status === "accepted" || record.status === "queued")) {
      if (el.hint.classList) el.hint.classList.add(record.status === "failed" ? "wf-steer-error" : "wf-steer-note");
      el.hint.textContent = note;
      return;
    }
    const turnRecord = sendRecord();
    if (sendUncertain(turnRecord)) {
      if (el.hint.classList) el.hint.classList.add("wf-steer-note");
      el.hint.textContent = "Delivery unconfirmed · not retried automatically · press send to retry the same request, or discard it";
      return;
    }
    if (turnRecord && turnRecord.status === "accepted" && !state.turn) {
      if (el.hint.classList) el.hint.classList.add("wf-steer-note");
      el.hint.textContent = "Accepted by bridge · waiting for the server history to carry this message";
      return;
    }
    if (steer) {
      const info = steeringInfo();
      if (el.hint.classList) el.hint.classList.add("wf-steer-note");
      el.hint.textContent = "Sends to the running provider" + (info.provider ? " · " + info.provider : "") + " · steers the current turn, no new turn";
      return;
    }
    if (state.turn && !state.pending.length && !turnWaiting(state.turn) && !steeringInfo().available) {
      const reason = steeringInfo().reason;
      if (el.hint.classList) el.hint.classList.add("wf-steer-note");
      el.hint.textContent = reason ? "Steering unavailable for this running turn · " + reason : "This running provider does not accept steering here · stop it or wait for the turn to finish";
      return;
    }
    el.hint.textContent = modeHint();
  }

  // bridge-ui/src/composer/composer.js
  function renderComposer2() {
    renderExecutionChoice();
    const busy = !!state.turn;
    const blocked = state.unavailable || !config.token || externalControl() || state.handoffBusy || state.reclaimBusy;
    const steer = !blocked && steerable();
    const waiting = !!steerPending();
    const retry = sendUncertain(sendRecord(state.activeId || "new")) || waiting;
    el.send.disabled = blocked || state.sending || !el.input.value.trim() || busy && !steer && !retry;
    el.send.title = steer ? "Steer current turn" : "Send message";
    el.send.setAttribute("aria-label", steer ? "Steer current turn" : "Send message");
    if (el.composer && el.composer.classList) el.composer.classList.toggle("wf-steer", steer);
    el.input.disabled = false;
    el.input.setAttribute("aria-busy", state.sending ? "true" : "false");
    syncEdits();
    syncWorktree();
    syncEffort();
    syncHint(steer, waiting);
  }

  // bridge-ui/src/memory/routes.js
  var MEMORY_GET_ROUTES = {
    records: "list",
    proposals: "proposals",
    forgotten: "snapshot"
  };
  var MEMORY_POST_VERBS = {
    remember: "remember",
    propose: "propose",
    accept: "accept",
    reject: "reject",
    forget: "forget"
  };
  var MEMORY_SCOPES = ["global_preference", "project_fact", "session_state", "provider_resume"];
  var MEMORY_CONTENT_LIMIT = 4e3;
  var MEMORY_LIST_LIMIT = 50;
  var MEMORY_SECTION_LIMIT = 40;
  var MEMORY_ITEM_CHARS = 600;
  var MEMORY_DEFAULT_SOURCE = "operator";
  var MEMORY_PROVIDERS = ["codex", "claude", "deepseek", "agy", "dsh"];
  var MEMORY_ABSENT_CODES = [
    "memory_unavailable",
    "memory_not_configured",
    "memory_disabled",
    "not_implemented",
    "unsupported_action",
    "unknown_action",
    "chat_not_found",
    "route_not_found",
    "no_memory_api",
    "memory_api_missing"
  ];
  function memoryReady() {
    return !!(el.memory && el.memoryStatus && el.memorySent);
  }
  function memoryRoot() {
    return config.memory || MEMORY_ROOT;
  }
  function memoryQuery(params) {
    const query = [], extra = params || {};
    for (const key of Object.keys(extra)) {
      const value = extra[key];
      if (value === void 0 || value === null || value === "") continue;
      query.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(value)));
    }
    return query.join("&");
  }
  function memoryGetPath(action, params) {
    const segment = MEMORY_GET_ROUTES[action] || "";
    const path = segment ? memoryRoot() + "/" + segment : memoryRoot();
    const query = memoryQuery(params);
    return query ? path + "?" + query : path;
  }
  function memoryPostPath(verb) {
    return memoryRoot() + "/" + encodeURIComponent(MEMORY_POST_VERBS[verb] || verb);
  }
  function memoryRouteTable() {
    const gets = [], posts = [];
    for (const action of Object.keys(MEMORY_GET_ROUTES)) gets.push("/" + MEMORY_GET_ROUTES[action]);
    for (const verb of Object.keys(MEMORY_POST_VERBS)) posts.push("/" + MEMORY_POST_VERBS[verb]);
    return memoryRoot() + " · GET " + gets.join(" | ") + " · POST " + posts.join(" | ");
  }
  function memoryRequest(path, settings) {
    return transport(path, settings);
  }
  function memoryAbsent(error) {
    if (!error) return "";
    if (error.status === 404 || error.status === 405 || error.status === 501 || error.status === 503) return errorText(error);
    if (MEMORY_ABSENT_CODES.indexOf(text(error.code)) >= 0) return errorText(error);
    return "";
  }

  // bridge-ui/src/memory/model.js
  function memoryPayloadGap(payload) {
    if (!isObject(payload)) return "";
    if (payload.available === false) return text(payload.reason || payload.detail || "the bridge reports no memory store");
    if (payload.disabled === true) return text(payload.reason || "memory is switched off in this bridge build");
    if (isObject(payload.memory) && payload.memory.available === false) {
      return text(payload.memory.code || payload.memory.reason || "the bridge reports no memory store");
    }
    const code = isObject(payload.error) ? text(payload.error.code) : "";
    if (MEMORY_ABSENT_CODES.indexOf(code) >= 0) return text(payload.error.message) || code;
    return "";
  }
  function memoryProblem(payload, error) {
    if (error) return errorText(error);
    if (!isObject(payload)) return "";
    if (isObject(payload.error)) return text(payload.error.code) + (text(payload.error.message) ? " · " + text(payload.error.message) : "");
    if (payload.ok === false) return text(payload.reason || payload.message || "the route refused the request");
    return "";
  }
  function memoryRows(payload, keys) {
    if (!isObject(payload)) return [];
    for (const key of keys) if (Array.isArray(payload[key])) return payload[key].filter(isObject);
    return [];
  }
  function memoryRowId(row) {
    if (!isObject(row)) return "";
    return text(row.id || row.memoryId || row.proposalId || row.rowId).trim();
  }
  function memoryText(row) {
    if (!isObject(row)) return "";
    let value = "";
    for (const key of ["content", "text", "value"]) {
      if (row[key] === void 0 || row[key] === null) continue;
      value = row[key];
      break;
    }
    return text(value).trim();
  }
  function memoryScopeOf(row) {
    return isObject(row) ? text(row.scope || row.kind).trim() : "";
  }
  function memorySourceOf(row) {
    return isObject(row) ? text(row.source || row.provenance || row.origin).trim() : "";
  }
  function memoryPreview(value) {
    const body = text(value);
    if (body.length <= MEMORY_ITEM_CHARS) return body;
    return body.slice(0, MEMORY_ITEM_CHARS) + "… (" + (body.length - MEMORY_ITEM_CHARS) + " more characters are not shown here)";
  }
  function memoryGroups(rows, keyOf) {
    const groups = [];
    const index = {};
    for (const row of rows) {
      const key = keyOf(row) || "unspecified";
      if (!index[key]) {
        index[key] = { key, rows: [] };
        groups.push(index[key]);
      }
      index[key].rows.push(row);
    }
    return groups;
  }
  function memorySentReport(payload) {
    if (!isObject(payload)) return null;
    for (const key of ["sent", "lastTurn", "lastSent", "turn", "report"]) {
      if (isObject(payload[key])) return payload[key];
    }
    if (isObject(payload.sections) || isNumber(payload.estimatedTokens) || Array.isArray(payload.omissions) || Array.isArray(payload.memoryIds)) return payload;
    return null;
  }
  function memorySections(report) {
    return isObject(report) && Array.isArray(report.sections) ? report.sections.filter(isObject) : [];
  }
  function memoryOmissions(report) {
    if (!isObject(report)) return [];
    if (Array.isArray(report.omissions)) return report.omissions.filter(isObject);
    if (Array.isArray(report.omitted)) return report.omitted.filter(isObject);
    return [];
  }
  function memorySentIds(report) {
    const ids = [];
    function add(value) {
      const id = text(value).trim();
      if (id && ids.indexOf(id) < 0) ids.push(id);
    }
    if (isObject(report) && Array.isArray(report.memoryIds)) {
      for (const value of report.memoryIds) add(value);
      return ids;
    }
    for (const section of memorySections(report)) {
      if (!Array.isArray(section.memoryIds)) continue;
      for (const listed of section.memoryIds) add(listed);
    }
    return ids;
  }
  function memoryOmittedCount(report) {
    if (!isObject(report)) return 0;
    if (isNumber(report.omittedCount)) return report.omittedCount;
    if (isNumber(report.omitted)) return report.omitted;
    const listed = memoryOmissions(report).length;
    if (listed) return listed;
    if (isObject(report.truncation)) {
      if (isNumber(report.truncation.droppedCount)) return report.truncation.droppedCount;
      if (report.truncation.truncated === true) return 1;
    }
    return 0;
  }
  function memoryGapNote(route) {
    return node(
      "p",
      "wf-memory-empty wf-memory-bad",
      "This bridge build did not answer " + route + ". Nothing was read here, and nothing can be written from this panel."
    );
  }
  function memoryIssueNote(message) {
    return node("p", "wf-memory-empty wf-memory-bad", message);
  }
  function memorySectionNote(key) {
    if (state.memoryGap[key]) return memoryGapNote(state.memoryGap[key]);
    if (state.memoryIssue[key]) return memoryIssueNote(state.memoryIssue[key]);
    return null;
  }

  // bridge-ui/src/memory/actions.js
  async function loadMemory(options) {
    const settings = options || {};
    if (!memoryReady()) return;
    state.memorySeq += 1;
    const seq = state.memorySeq;
    state.memoryBusy = true;
    if (!settings.keepError) state.memoryError = "";
    if (settings.clearNotice) state.memoryNotice = "";
    state.memoryDraftError = "";
    state.memoryGap = {};
    state.memoryIssue = {};
    state.memoryUnavailable = false;
    renderMemory();
    state.memorySent = {
      at: Date.now(),
      sessionId: state.activeId ? text(state.activeId) : null,
      report: memorySentReport(state.turn && state.turn.memory ? state.turn.memory : null)
    };
    const jobs = [
      { key: "records", path: memoryGetPath("records", { limit: MEMORY_LIST_LIMIT }) },
      { key: "proposals", path: memoryGetPath("proposals", { status: "pending", limit: MEMORY_LIST_LIMIT }) },
      /* /snapshot is the only route that reports forgotten records: as a count. */
      { key: "forgotten", path: memoryGetPath("forgotten") }
    ];
    const answers = await Promise.all(jobs.map(function(job) {
      return memoryRequest(job.path, { method: "GET" }).then(
        function(payload) {
          return { key: job.key, path: job.path, payload };
        },
        function(error) {
          return { key: job.key, path: job.path, error };
        }
      );
    }));
    if (seq !== state.memorySeq || !memoryReady()) return;
    const gaps = {};
    const issues = {};
    let stale = false;
    for (const answer of answers) {
      const gap = memoryPayloadGap(answer.payload) || memoryAbsent(answer.error);
      if (gap) {
        gaps[answer.key] = gap + " · " + answer.path;
        continue;
      }
      const problem = memoryProblem(answer.payload, answer.error);
      if (problem) {
        issues[answer.key] = problem + " · " + answer.path;
        if (isAuthError(answer.error)) stale = true;
        continue;
      }
      if (answer.key === "records") {
        state.memoryRecords = memoryRows(answer.payload, ["memories", "records", "items", "rows"]);
      } else if (answer.key === "proposals") {
        state.memoryProposals = memoryRows(answer.payload, ["proposals", "items", "rows"]);
      } else {
        const snapshot = isObject(answer.payload) && isObject(answer.payload.snapshot) ? answer.payload.snapshot : null;
        const memoryState = snapshot && isObject(snapshot.memory) ? snapshot.memory : null;
        state.memoryForgottenTotal = memoryState && isNumber(memoryState.forgotten) ? memoryState.forgotten : 0;
      }
    }
    state.memoryGap = gaps;
    state.memoryIssue = issues;
    state.memoryAt = Date.now();
    state.memoryUnavailable = Object.keys(gaps).length === jobs.length;
    state.memoryBusy = false;
    if (stale) markAuthStale();
    renderMemory();
  }
  async function memoryWrite(verb, body, message) {
    if (!memoryReady() || state.memoryBusy || state.memoryUnavailable) return false;
    state.memoryBusy = true;
    state.memoryError = "";
    state.memoryNotice = "";
    state.memoryDraftError = "";
    renderMemory();
    const route = memoryPostPath(verb);
    let written = "";
    let ok = false;
    try {
      const out = await memoryRequest(route, { method: "POST", body });
      const gap = memoryPayloadGap(out);
      const problem = gap ? "" : memoryProblem(out, null);
      if (gap) {
        state.memoryUnavailable = true;
        state.memoryError = "Nothing was written · " + gap + " · POST " + route;
      } else if (problem) {
        state.memoryError = "Nothing was written · " + problem + " · POST " + route;
      } else {
        ok = true;
        written = memoryWrittenId(out);
      }
    } catch (error) {
      const absent = memoryAbsent(error);
      if (absent) {
        state.memoryUnavailable = true;
        state.memoryError = "Nothing was written · " + absent + " · POST " + route;
      } else {
        state.memoryError = "Nothing was written · " + errorText(error) + " · POST " + route;
        if (isAuthError(error)) markAuthStale();
      }
    }
    state.memoryBusy = false;
    if (ok) state.memoryNotice = message + (written ? " · " + written : "");
    if (state.memoryUnavailable) renderMemory();
    else await loadMemory({ keepError: true });
    return ok;
  }
  function memoryWrittenId(payload) {
    if (!isObject(payload)) return "";
    const direct = text(payload.memoryId).trim();
    if (direct) return direct;
    for (const key of ["memory", "record", "row", "proposal"]) {
      const id = memoryRowId(payload[key]);
      if (id) return id;
    }
    return "";
  }
  function memoryProvider() {
    if (isObject(state.turn) && text(state.turn.provider).trim()) return text(state.turn.provider).trim();
    const list = state.session && Array.isArray(state.session.messages) ? state.session.messages : [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (isObject(list[i]) && text(list[i].provider).trim()) return text(list[i].provider).trim();
    }
    return "";
  }
  function memoryDraftBody(raw) {
    const content = String(raw === void 0 || raw === null ? "" : raw);
    if (!content.trim()) return { error: "Write the fact first: nothing is sent while the content field is empty." };
    if (content.length > MEMORY_CONTENT_LIMIT) {
      return { error: "The ledger stores at most " + MEMORY_CONTENT_LIMIT + " characters; this draft is " + content.length + "." };
    }
    const scope = el.memoryScope ? text(el.memoryScope.value).trim() : "";
    if (MEMORY_SCOPES.indexOf(scope) < 0) return { error: "Choose one of the four ledger scopes." };
    const body = { scope, content };
    body.source = (el.memorySource ? text(el.memorySource.value).trim() : "") || MEMORY_DEFAULT_SOURCE;
    const sessionId = state.activeId ? text(state.activeId).trim() : "";
    const meta2 = activeMeta();
    const projectId = meta2 ? text(meta2.projectId).trim() : "";
    if (scope === "session_state") {
      if (!sessionId) return { error: "Session state needs an open conversation; open one first." };
      body.sessionId = sessionId;
    } else if (scope === "project_fact") {
      if (!projectId) return { error: "A project fact needs a project; this conversation reports none." };
      body.projectId = projectId;
    } else if (scope === "provider_resume") {
      const provider = memoryProvider();
      if (!provider) return { error: "A provider resume point needs the provider this conversation used; none is reported yet." };
      if (MEMORY_PROVIDERS.indexOf(provider) < 0) return { error: "The reported provider " + provider + " is not one the ledger scopes." };
      body.provider = provider;
    }
    return { body };
  }
  async function submitMemory(verb) {
    if (!memoryReady()) return;
    const drafted = memoryDraftBody(el.memoryContent ? el.memoryContent.value : "");
    if (drafted.error) {
      state.memoryDraftError = drafted.error;
      renderMemoryForm();
      return;
    }
    const body = Object.assign({}, drafted.body, {
      /* A direct Remember is the operator's own statement; a proposal is a
         candidate that waits for review, and is never confirmed by itself. */
      userConfirmed: verb === "remember"
    });
    const ok = await memoryWrite(verb, body, verb === "remember" ? "Remembered · " + body.scope : "Proposed · " + body.scope + " · it waits for review");
    if (ok && verb === "remember") {
      if (el.memoryContent) el.memoryContent.value = "";
      renderMemoryForm();
    }
  }
  function reviewMemoryProposal(row, verb) {
    const id = memoryRowId(row);
    if (!id) return;
    const message = verb === "accept" ? "Accepted the proposal · the record is stored" : "Rejected the proposal · it stays in the audit";
    memoryWrite(verb, { memoryId: id }, message);
  }
  function forgetMemory(row) {
    const id = memoryRowId(row);
    if (!id) return;
    const question = "Forget " + id + "? The record and its content stay in the ledger as forgotten; it is removed from what a turn is offered.";
    if (typeof window.confirm === "function" && !window.confirm(question)) return;
    memoryWrite("forget", { memoryId: id, reason: "forgotten from the dashboard" }, "Forgot " + id);
  }

  // bridge-ui/src/core/envelope.js
  function pendingFrom(payload, session) {
    const envelope = isObject(payload) ? payload : {};
    let raw = envelope.pendingInteractions;
    if (!Array.isArray(raw) && isObject(session)) raw = session.pendingInteractions;
    if (!Array.isArray(raw) && isObject(session) && isObject(session.turn) && Array.isArray(session.turn.pendingInteractions)) {
      raw = session.turn.pendingInteractions;
    }
    if (!Array.isArray(raw) && Array.isArray(envelope.interactions)) {
      raw = envelope.interactions.filter(function(entry) {
        return isObject(entry) && entry.status === "pending";
      });
    }
    return (Array.isArray(raw) ? raw : []).filter(isObject).slice(0, INTERACTION_LIMIT);
  }
  function partialFrom(payload, session, turn) {
    const envelope = isObject(payload) ? payload : {};
    if (typeof envelope.partialText === "string") return envelope.partialText;
    if (isObject(session)) {
      if (typeof session.partial === "string") return session.partial;
      if (typeof session.streamText === "string") return session.streamText;
      if (typeof session.partialText === "string") return session.partialText;
    }
    if (isObject(turn)) {
      if (typeof turn.partialText === "string") return turn.partialText;
      if (typeof turn.partial === "string") return turn.partial;
    }
    return "";
  }

  // bridge-ui/src/layout/panes.js
  function memoryPaneOpen() {
    return !!(el.memory && el.memory.hidden === false && el.body && el.body.getAttribute("data-memory") === "open");
  }
  function contextPaneOpen() {
    return !!el.context && !el.context.hidden && !!el.body && el.body.getAttribute("data-context") === "open";
  }

  // bridge-ui/src/layout/workspace.js
  function renderWorkspace(workspace) {
    if (!el.workspace || !el.workspaceName || !el.workspacePath) return;
    const valid = isObject(workspace) && (workspace.kind === "backend" || workspace.kind === "project") && typeof workspace.path === "string" && workspace.path.trim().length > 0;
    const path = valid ? workspace.path : "";
    const parts = path.split(/[\\/]/).filter(Boolean);
    el.workspaceName.textContent = parts.length ? parts[parts.length - 1] : path;
    el.workspacePath.textContent = path;
    el.workspace.hidden = !valid;
  }

  // bridge-ui/src/sidebar/tree.js
  function sessionMatches(session) {
    const needle = state.query.trim().toLowerCase();
    return !needle || (titleOf(session) + " " + text(session.id)).toLowerCase().indexOf(needle) >= 0;
  }
  function sessionTree() {
    const byId = new Map(state.sessions.map(function(session) {
      return [session.id, session];
    }));
    const children = /* @__PURE__ */ new Map(), roots = [], detached = [];
    for (const session of state.sessions) {
      if (session.relation !== "subagent") {
        roots.push(session);
        continue;
      }
      const parentId = subagentParentId(session), seen = /* @__PURE__ */ new Set([session.id]);
      let cursor = session;
      let linked = !!parentId && byId.has(parentId);
      while (linked && subagentParentId(cursor)) {
        const nextId = subagentParentId(cursor);
        if (seen.has(nextId) || !byId.has(nextId)) {
          linked = false;
          break;
        }
        seen.add(nextId);
        cursor = byId.get(nextId);
      }
      if (!linked || cursor.relation === "subagent") {
        detached.push(session);
        continue;
      }
      if (!children.has(parentId)) children.set(parentId, []);
      children.get(parentId).push(session);
    }
    function matches(session) {
      return sessionMatches(session) || (children.get(session.id) || []).some(matches);
    }
    return { roots, detached, children, matches };
  }
  function visibleSessions(tree, archived) {
    return tree.roots.filter(function(session) {
      return !!session.archived === !!archived && (!state.activeProject || session.projectId === state.activeProject) && tree.matches(session);
    });
  }
  function expandSessionAncestors(session) {
    const seen = /* @__PURE__ */ new Set();
    while (session) {
      const parentId = subagentParentId(session);
      if (!parentId || seen.has(parentId)) break;
      seen.add(parentId);
      state.expandedSessions[parentId] = true;
      session = findSession(parentId);
    }
  }

  // bridge-ui/src/workers/identity.js
  var WORKER_PROVIDERS = ["deepseek", "agy", "codex", "claude"];
  function providerLabel(id) {
    for (const provider of PROVIDERS) if (provider.id === id) return provider.label;
    return id;
  }
  var WORKER_FAMILY = { deepseek: "Flash", agy: "AGY", codex: "Codex", claude: "Claude" };
  var WORKER_MODELS = {
    deepseek: [{ match: /deepseek-v4-pro/i, label: "V4 Pro" }],
    codex: [
      { match: /astra/i, label: "Astra" },
      { match: /luna/i, label: "Luna" },
      { match: /sol/i, label: "Sol" }
    ],
    claude: [
      { match: /opus/i, label: "Opus" },
      { match: /sonnet/i, label: "Sonnet" },
      { match: /fable/i, label: "Fable" }
    ]
  };
  function workerIdentity(provider, model) {
    const key = text(provider).toLowerCase();
    const name = text(model).trim();
    const rules = WORKER_MODELS[key] || [];
    for (const rule of rules) if (rule.match.test(name)) return { provider: key, model: name, label: rule.label };
    return { provider: key, model: name, label: WORKER_FAMILY[key] || (key || "worker") };
  }
  function childIdentity(summary, detail) {
    let provider = text(detail && detail.job && detail.job.provider || detail && detail.provider || summary && summary.provider);
    let model = text(detail && detail.model || summary && summary.model);
    if (!provider || !model) {
      const turn = isObject(detail && detail.activeTurn) ? detail.activeTurn : isObject(detail && detail.turn) ? detail.turn : null;
      if (isObject(turn)) {
        provider = provider || text(turn.provider);
        model = model || text(turn.model);
      }
    }
    if ((!provider || !model) && isObject(detail)) {
      const own = childMessages(detail, childContextCount(detail, summary));
      for (let index = own.length - 1; index >= 0; index -= 1) {
        if (text(own[index].role) !== "assistant") continue;
        provider = provider || text(own[index].provider);
        model = model || text(own[index].model);
        if (provider && model) break;
      }
    }
    return workerIdentity(provider, model);
  }
  function workerUnsupported() {
    return state.childrenUnsupported === true;
  }
  function idleParent() {
    if (!state.session || !state.activeId) return false;
    if (state.authStale || state.unavailable || !config.token) return false;
    if (state.sending || state.turn || state.pending.length) return false;
    if (externalControl() || isSubagentSession() || workerUnsupported()) return false;
    return true;
  }
  function idleReason() {
    if (!state.session || !state.activeId) return "Open a conversation to delegate a bounded task to a subagent chat.";
    if (state.authStale || state.unavailable || !config.token) return "The bridge is not reachable with this page token, so nothing can be delegated.";
    if (externalControl()) return "This conversation is controlled by its provider, so the dashboard will not send. Reclaim it first.";
    if (state.turn || state.sending) return "A turn is running in this conversation; delegate when it finishes.";
    if (state.pending.length) return "This conversation is waiting for your answer; delegate after you answer.";
    if (workerUnsupported()) return "This bridge build does not expose the subagent chat route yet, so no task can be delegated from here.";
    return "";
  }
  function childContextCount(detail, summary) {
    if (isNumber(summary && summary.contextMessageCount)) return Math.max(0, summary.contextMessageCount);
    if (isNumber(detail && detail.contextMessageCount)) return Math.max(0, detail.contextMessageCount);
    return 0;
  }
  function childMessages(detail, count) {
    const list = Array.isArray(detail.messages) ? detail.messages.filter(isObject) : [];
    return list.slice(Math.max(0, count || 0));
  }
  function normaliseChildren(payload) {
    const raw = payload && (payload.children || payload.sessions || payload.items);
    if (!Array.isArray(raw)) return [];
    return raw.filter(isObject).map(function(entry) {
      return {
        id: text(entry.id || entry.sessionId),
        title: text(entry.title || entry.name).trim(),
        job: isObject(entry.job) ? entry.job : null,
        status: text((isObject(entry.job) ? entry.job.state : "") || entry.status || (isObject(entry.activeTurn) ? entry.activeTurn.status : "") || (isObject(entry.turn) ? entry.turn.status : "")).trim(),
        provider: text((isObject(entry.job) ? entry.job.provider : "") || entry.provider).trim(),
        model: text(entry.model).trim(),
        relation: text(entry.relation).trim(),
        updatedAt: isNumber(entry.updatedAt) ? entry.updatedAt : null,
        contextMessageCount: isNumber(entry.contextMessageCount) ? Math.max(0, entry.contextMessageCount) : 0
      };
    }).filter(function(entry) {
      return entry.id;
    });
  }
  function childrenRunning() {
    return (state.children || []).some(function(entry) {
      return /queue|run|busy|accept|wait|start|pend|working/i.test(text(entry.status));
    });
  }

  // bridge-ui/src/workers/requests.js
  async function loadChildren(force) {
    if (!state.activeId || workerUnsupported() || isSubagentSession()) return;
    if (state.childrenBusy || state.authStale || state.unavailable) return;
    if (!force && Date.now() - state.childrenAt < LIST_MS) return;
    const seq = state.openSeq;
    state.childrenBusy = true;
    try {
      const out = await api("/sessions/" + encodeURIComponent(state.activeId) + "/children");
      if (seq !== state.openSeq) return;
      state.children = normaliseChildren(out);
      state.childrenError = "";
      state.childrenUnsupported = false;
      state.childrenAt = Date.now();
    } catch (error) {
      if (seq !== state.openSeq) return;
      if (isAuthError(error)) {
        markAuthStale();
        return;
      }
      if (error.status === 404 || error.status === 405 || error.code === "unsupported") {
        state.childrenUnsupported = true;
        state.children = [];
      } else {
        state.childrenError = "Subagent chats unavailable · " + errorText(error);
        state.children = [];
      }
      state.childrenAt = Date.now();
    } finally {
      state.childrenBusy = false;
      renderWorkers();
    }
  }
  async function loadChildDetail(id, options) {
    const settings = isObject(options) ? options : {};
    const refresh = settings.refresh === true;
    const childId = text(id);
    if (!childId) return;
    const sameSelected = state.childDetailId === childId;
    if (!refresh && sameSelected && isObject(state.childDetail)) {
      if (state.childAbort) state.childAbort.abort();
      state.childAbort = null;
      state.childDetailId = null;
      state.childDetail = null;
      state.childPartial = "";
      state.childPending = [];
      state.childBusy = false;
      state.childError = "";
      renderWorkers();
      return;
    }
    if (refresh && state.childBusy) return;
    if (state.childAbort) state.childAbort.abort();
    const controller = new AbortController();
    state.childAbort = controller;
    state.childDetailId = childId;
    if (!refresh || !sameSelected) {
      state.childDetail = null;
      state.childPartial = "";
      state.childPending = [];
    }
    state.childError = "";
    state.childBusy = true;
    renderWorkers();
    const seq = state.openSeq;
    try {
      const out = await api(
        "/sessions/" + encodeURIComponent(childId) + "?limit=" + MESSAGE_RENDER_LIMIT,
        { signal: controller.signal }
      );
      if (state.childAbort !== controller || controller.signal.aborted) return;
      if (seq !== state.openSeq || state.childDetailId !== childId) return;
      const session = isObject(out) && isObject(out.session) ? out.session : isObject(out) ? out : null;
      state.childDetail = session;
      state.childPartial = partialFrom(out, session, session && (session.turn || session.activeTurn));
      state.childPending = pendingFrom(out, session);
    } catch (error) {
      if (error.code === "aborted") return;
      if (state.childAbort !== controller || controller.signal.aborted) return;
      if (seq !== state.openSeq || state.childDetailId !== childId) return;
      if (isAuthError(error)) {
        markAuthStale();
        return;
      }
      if (error.status === 404 || !refresh || !isObject(state.childDetail)) {
        state.childDetail = null;
        state.childPartial = "";
        state.childPending = [];
      }
      state.childError = error.status === 404 ? "That subagent chat is no longer on the server." : "Could not open that subagent chat · " + errorText(error);
    } finally {
      if (state.childAbort === controller) {
        state.childBusy = false;
        state.childAbort = null;
      }
      if (state.childDetailId === childId) renderWorkers();
    }
  }
  async function delegateTurn() {
    const value = text(state.delegateText).trim();
    if (!value || state.delegating || !idleParent()) return;
    state.delegating = true;
    state.delegateError = "";
    state.delegateNotice = "";
    renderDelegateControls();
    try {
      const out = await api(
        "/sessions/" + encodeURIComponent(state.activeId) + "/children",
        { method: "POST", body: { text: value, provider: state.delegateProvider } }
      );
      const child = isObject(out) && isObject(out.session) ? out.session : null;
      state.delegateText = "";
      state.delegateNotice = "Delegated" + (child && child.id ? " to " + shortId(child.id) : "") + (text(out && out.turnId) ? " · turn " + shortId(out.turnId) : "") + " · it runs in its own chat, never in this transcript.";
      state.children = null;
      if (child && child.id) state.childDetailId = text(child.id);
      state.childDetail = null;
      state.childError = "";
    } catch (error) {
      if (isAuthError(error)) {
        markAuthStale();
        return;
      }
      if (error.status === 404 || error.status === 405) {
        state.childrenUnsupported = true;
        state.delegateError = "This bridge build does not expose the subagent chat route yet, so nothing was delegated.";
      } else {
        state.delegateError = "Delegation refused · " + errorText(error);
      }
    } finally {
      state.delegating = false;
      renderWorkers();
      if (!state.delegateError) {
        loadChildren(true);
        if (state.childDetailId) loadChildDetail(state.childDetailId, { refresh: true });
      }
    }
  }

  // bridge-ui/src/session/effective-route.js
  function effectiveRoute(message) {
    if (!isObject(message)) return null;
    if (!message.provider && !message.model) return null;
    return { text: [text(message.provider), text(message.model)].filter(Boolean).join(" · ") };
  }
  function trackEffective() {
    const list = messages();
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const found = effectiveRoute(list[index]);
      if (found) {
        state.lastEffective = found;
        return;
      }
    }
  }

  // bridge-ui/src/session/load.js
  function pruneAnswerState(payload) {
    if (!isObject(payload)) return;
    const list = Array.isArray(payload.interactions) ? payload.interactions : isObject(payload.session) && Array.isArray(payload.session.interactions) ? payload.session.interactions : [];
    for (const entry of list) {
      if (!isObject(entry) || entry.status === "pending") continue;
      const id = text(entry.id);
      if (!id) continue;
      delete state.answerDrafts[id];
      delete state.interactionErrors[id];
    }
  }
  function applyPayload(payload, options) {
    const envelope = isObject(payload) ? payload : {};
    const session = isObject(envelope.session) ? envelope.session : envelope;
    if (isObject(session) && (session.id || Array.isArray(session.messages))) {
      state.session = session;
      if (session.id) state.activeId = text(session.id);
      state.turn = session.turn || session.activeTurn || null;
      reconcileSteeringReceipts(envelope, session);
      reconcilePendingSends(session);
    }
    state.pending = pendingFrom(envelope, state.session);
    state.partial = partialFrom(envelope, state.session, state.turn);
    if (isObject(envelope.context)) state.contextPreview = { sessionId: state.activeId, context: envelope.context };
    pruneAnswerState(envelope);
    const known = findSession(state.activeId);
    state.pendingHint = !!(known && !state.turn && !state.pending.length && isNumber(known.pending) && known.pending > 0);
    trackEffective();
    updateRouteLabel();
    render();
    scheduleSessionPoll();
  }
  function applySession(session, options) {
    applyPayload(isObject(session) ? { session } : {}, options);
  }
  function normaliseSessions(payload) {
    const raw = payload && (payload.sessions || payload.items);
    if (!Array.isArray(raw)) return [];
    return raw.filter(isObject).map(function(session) {
      return {
        id: text(session.id),
        title: text(session.title),
        updatedAt: isNumber(session.updatedAt) ? session.updatedAt : null,
        projectId: session.projectId ? text(session.projectId) : null,
        workspaceId: session.workspaceId ? text(session.workspaceId) : null,
        parentSessionId: session.parentSessionId ? text(session.parentSessionId) : null,
        relation: session.relation === "subagent" ? "subagent" : null,
        pinned: session.pinned === true,
        archived: session.archived === true,
        mode: session.mode ? text(session.mode) : null,
        pending: isNumber(session.pending) ? session.pending : session.pending === true ? 1 : 0
      };
    }).filter(function(session) {
      return session.id;
    });
  }
  async function loadSessions() {
    if (state.listBusy || state.authStale) return;
    state.listBusy = true;
    state.listSeq += 1;
    try {
      const out = await api("/sessions");
      renderWorkspace(out.workspace);
      if (out.capabilities && out.capabilities !== state.capabilities) {
        state.capabilities = out.capabilities;
        adoptModels(out.capabilities.models);
        buildProviderOptions();
      } else if (out.capabilities) {
        state.capabilities = out.capabilities;
      }
      state.sessions = normaliseSessions(out);
      if (Array.isArray(out.projects)) {
        state.projects = normaliseProjects(out);
        state.projectsSupported = true;
      }
      renderSessions();
      renderProjects();
      renderCrumb();
      renderActions();
      renderContext();
    } catch (error) {
      if (isAuthError(error)) {
        markAuthStale();
        return;
      }
      if (isUnavailable(error)) {
        markUnavailable("This bridge build does not expose the conversation API yet.");
        return;
      }
      noteError("Conversation list unavailable · " + errorText(error));
    } finally {
      state.listBusy = false;
      scheduleList();
    }
  }
  async function openSession(id) {
    if (!id) return;
    if (state.activeId === id && state.session) {
      scheduleSessionPoll();
      return;
    }
    if (state.session) persistDraftNow();
    if (state.activeId && state.session) state.readPositions[state.activeId] = el.thread.scrollTop;
    state.restorePosition = Object.hasOwn(state.readPositions, id) ? { id, top: state.readPositions[id] } : null;
    state.openSeq += 1;
    const seq = state.openSeq;
    if (state.openAbort) state.openAbort.abort();
    const controller = new AbortController();
    state.openAbort = controller;
    state.activeId = text(id);
    state.viewGen += 1;
    state.session = null;
    state.turn = null;
    state.pending = [];
    state.pendingHint = false;
    state.interactionErrors = {};
    state.partial = "";
    state.lastError = "";
    store(KEY_SESSION, state.activeId);
    el.input.value = getDraft(state.activeId);
    autosize();
    render();
    setStatus("busy", "Loading conversation…");
    try {
      const out = await api("/sessions/" + encodeURIComponent(state.activeId) + "?limit=" + MESSAGE_RENDER_LIMIT, { signal: controller.signal });
      if (seq !== state.openSeq) return;
      expandSessionAncestors(out.session);
      applyPayload(out, { keepScroll: true });
      if (!state.turn && !state.pending.length && !state.lastError) setStatus("", "Idle · server history loaded");
      renderStatus();
    } catch (error) {
      if (seq !== state.openSeq) return;
      if (error.code === "aborted") return;
      if (isAuthError(error)) {
        markAuthStale();
        return;
      }
      if (isUnavailable(error)) {
        markUnavailable("This bridge build does not expose the conversation API yet.");
        return;
      }
      if (error.status === 404) {
        noteError("That conversation is no longer on the server.");
        state.session = null;
        state.activeId = null;
        state.viewGen += 1;
        store(KEY_SESSION, null);
        render();
        loadSessions();
        return;
      }
      noteError("Could not open this conversation · " + errorText(error));
    } finally {
      if (seq === state.openSeq) state.openAbort = null;
    }
  }
  async function refreshSession(options) {
    if (!state.activeId || state.authStale) return;
    if (state.view === "native") return;
    if (state.sessionBusy) return;
    if (state.openAbort) state.openAbort.abort();
    state.sessionBusy = true;
    const seq = state.openSeq;
    const controller = new AbortController();
    state.pollAbort = controller;
    try {
      const out = await api("/sessions/" + encodeURIComponent(state.activeId) + "?limit=" + MESSAGE_RENDER_LIMIT, { signal: controller.signal });
      if (seq !== state.openSeq) return;
      const keep = options && options.keepScroll;
      applyPayload(out, { keepScroll: keep });
      if (state.children !== null && !workerUnsupported() && !isSubagentSession()) {
        loadChildren(childrenRunning() || !!state.childDetailId);
      }
      if (!state.turn && !state.pending.length && !state.lastError) setStatus("", "Idle · server history loaded");
    } catch (error) {
      if (seq !== state.openSeq || error.code === "aborted") return;
      if (isAuthError(error)) {
        markAuthStale();
        return;
      }
      if (isUnavailable(error)) {
        markUnavailable("This bridge build does not expose the conversation API yet.");
        return;
      }
      noteError("Poll failed · " + errorText(error));
    } finally {
      state.sessionBusy = false;
    }
  }
  function refreshSelectedChild() {
    if (!state.childDetailId || !contextPaneOpen() || state.childBusy) return Promise.resolve();
    return loadChildDetail(state.childDetailId, { refresh: true });
  }
  function scheduleSessionPoll() {
    clearTimeout(state.sessionTimer);
    if (state.authStale || state.unavailable || !state.activeId) return;
    if (state.view === "native") return;
    const unresolved = state.turn || state.pending.length || !!steerPending() || sendUncertain(sendRecord());
    const interval = unresolved ? POLL_BUSY_MS : document.hidden ? POLL_HIDDEN_MS : POLL_IDLE_MS;
    state.sessionTimer = setTimeout(function() {
      refreshSession({ keepScroll: true }).then(function() {
        return refreshSelectedChild();
      }).then(scheduleSessionPoll, scheduleSessionPoll);
    }, interval);
  }
  function scheduleList() {
    clearTimeout(state.listTimer);
    if (state.authStale || state.unavailable) return;
    state.listTimer = setTimeout(function() {
      loadSessions();
    }, LIST_MS);
  }
  function pollNow() {
    scheduleSessionPoll();
    scheduleList();
  }

  // bridge-ui/src/layout/drawers.js
  function setMemory(open) {
    const next = !!open;
    if (!el.memory || !el.memoryToggle) return;
    state.memoryOpen = next;
    if (next && el.body && el.body.getAttribute("data-context") === "open") {
      setContext(false);
    }
    if (el.body) el.body.setAttribute("data-memory", next ? "open" : "closed");
    el.memoryToggle.setAttribute("aria-pressed", next ? "true" : "false");
    el.memoryToggle.setAttribute("aria-expanded", next ? "true" : "false");
    el.memory.hidden = !next;
    if (next) {
      renderMemory();
      if (typeof el.memory.focus === "function") el.memory.focus();
      loadMemory({ clearNotice: true });
      return;
    }
    const active = document.activeElement;
    if (active && typeof el.memory.contains === "function" && el.memory.contains(active)) el.memoryToggle.focus();
  }
  function setSidebar(open, explicit) {
    state.sideOpen = !!open;
    if (explicit) {
      store(KEY_SIDE_OPEN, state.sideOpen ? "1" : "0");
      if (state.sideOpen) document.documentElement.removeAttribute("data-wf-rail");
      else document.documentElement.setAttribute("data-wf-rail", "collapsed");
    }
    el.body.setAttribute("data-side", open ? "open" : "closed");
    el.sideToggle.setAttribute("aria-pressed", open ? "true" : "false");
    el.sideToggle.setAttribute("aria-expanded", open ? "true" : "false");
    el.scrim.setAttribute("aria-hidden", open ? "false" : "true");
  }
  function setContext(open) {
    if (open && memoryPaneOpen()) setMemory(false);
    el.body.setAttribute("data-context", open ? "open" : "closed");
    el.contextToggle.setAttribute("aria-pressed", open ? "true" : "false");
    el.context.hidden = !open;
    if (open) refreshSelectedChild();
  }
  function setHelp(open) {
    const dialog = el.helpDialog;
    if (!dialog) return;
    const next = !!open;
    state.helpOpen = next;
    if (el.help) el.help.setAttribute("aria-expanded", next ? "true" : "false");
    if (next && !dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
      if (el.helpClose) el.helpClose.focus();
    } else if (!next && dialog.open) {
      if (typeof dialog.close === "function") dialog.close();
      else dialog.removeAttribute("open");
    }
  }
  function isEditableTarget(target) {
    if (!target || !target.tagName) return false;
    const tag = String(target.tagName).toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return true;
    return target.isContentEditable === true;
  }

  // bridge-ui/src/native/library-model.js
  function nativeProviderValue(value) {
    const id = text(value).toLowerCase();
    return NATIVE_PROVIDERS.indexOf(id) >= 0 ? id : "codex";
  }
  function nativeProviderTitle(provider) {
    return nativeProviderValue(provider) === "claude" ? "Claude" : "Codex";
  }
  function nativeNormaliseProject(value) {
    const raw = isObject(value) ? value : {};
    return {
      id: text(raw.id || raw.projectId || raw.slug),
      name: text(raw.name || raw.title),
      path: text(raw.path || raw.cwd || raw.directory),
      source: text(raw.source).toLowerCase()
    };
  }
  function nativeNormaliseSession(entry) {
    const raw = isObject(entry) ? entry : {};
    const id = text(raw.id || raw.sessionId);
    if (!id) return null;
    return {
      id,
      provider: nativeProviderValue(raw.provider || state.nativeProvider),
      title: text(raw.title || raw.name).trim(),
      project: nativeNormaliseProject(raw.project),
      updatedAt: isNumber(raw.updatedAt) ? raw.updatedAt : null,
      status: text(raw.status).trim(),
      linkedSessionId: text(raw.linkedSessionId).trim() || null
    };
  }
  function nativeSessionKey(entry) {
    return entry.provider + ":" + entry.id;
  }
  function nativeProjectKey(entry) {
    return entry.project && (entry.project.id || entry.project.name || entry.project.path) || "";
  }
  function nativeGroupNote() {
    return "Grouped by the working directory the bridge reported. That is a directory grouping on this page, not a sync of any native app project list.";
  }
  function nativeSelectedRef() {
    if (!state.nativeDetailProvider || !state.nativeDetailId) return "";
    return nativeProviderValue(state.nativeDetailProvider) + ":" + text(state.nativeDetailId);
  }
  function nativeGroups() {
    const groups = [];
    const byKey = {};
    for (const entry of state.nativeSessions) {
      const key = nativeProjectKey(entry);
      if (!Object.prototype.hasOwnProperty.call(byKey, key)) {
        byKey[key] = { key, project: entry.project, sessions: [] };
        groups.push(byKey[key]);
      }
      byKey[key].sessions.push(entry);
    }
    return groups;
  }
  function nativeListErrorText(error) {
    if (error && (error.status === 404 || error.status === 405)) return "This bridge build does not expose the native session route yet.";
    if (error && error.status === 503) return "The bridge cannot read native sessions right now.";
    return "Native sessions unavailable · " + errorText(error);
  }
  function nativeDetailErrorText(error) {
    if (error && (error.status === 404 || error.status === 405)) return "This bridge build does not expose that native session.";
    return "Could not read this native session · " + errorText(error);
  }
  function mergeNativeSessions(list) {
    const seen = {};
    for (const entry of state.nativeSessions) seen[nativeSessionKey(entry)] = true;
    for (const next of list) {
      const key = nativeSessionKey(next);
      if (seen[key]) continue;
      seen[key] = true;
      state.nativeSessions.push(next);
    }
  }

  // bridge-ui/src/markdown/highlight.js
  var HIGHLIGHT_LIMIT = 2e4;
  var KEYWORD_TOKEN = /^(?:abstract|and|as|assert|async|await|break|case|catch|class|const|continue|def|del|do|done|elif|else|elseif|end|enum|except|export|extends|false|fi|finally|fn|for|from|function|global|go|if|import|in|interface|is|lambda|let|local|match|module|namespace|new|nil|none|null|of|or|package|pass|print|private|protected|public|raise|readonly|return|self|static|struct|super|switch|then|this|throw|trait|true|try|type|typeof|unless|until|use|var|void|while|with|yield)$/i;
  var NUMBER_TOKEN = /^(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/;
  var WORD_TOKEN = /^[A-Za-z_$][A-Za-z0-9_$]*/;
  function highlightCode(target, source) {
    const value = text(source);
    if (value.length > HIGHLIGHT_LIMIT) {
      target.appendChild(textNode(value));
      return;
    }
    let plain = "";
    let index = 0;
    let lineStart = true;
    function flush() {
      if (plain) {
        target.appendChild(textNode(plain));
        plain = "";
      }
    }
    function push(className, chunk) {
      flush();
      target.appendChild(node("span", className, chunk));
    }
    while (index < value.length) {
      const char = value.charAt(index);
      const pair = value.substr(index, 2);
      if (char === "\n") {
        plain += char;
        index += 1;
        lineStart = true;
        continue;
      }
      if (pair === "//" || char === "#" && (lineStart || /\s/.test(value.charAt(index - 1)))) {
        let lineEnd = value.indexOf("\n", index);
        if (lineEnd < 0) lineEnd = value.length;
        push("wf-tok-c", value.slice(index, lineEnd));
        index = lineEnd;
        continue;
      }
      if (pair === "/*") {
        const close = value.indexOf("*/", index + 2);
        const stop = close < 0 ? value.length : close + 2;
        push("wf-tok-c", value.slice(index, stop));
        index = stop;
        lineStart = false;
        continue;
      }
      if (char === '"' || char === "'" || char === "`") {
        let cursor = index + 1;
        while (cursor < value.length) {
          const step = value.charAt(cursor);
          if (step === "\\") {
            cursor += 2;
            continue;
          }
          if (step === char) {
            cursor += 1;
            break;
          }
          if (step === "\n" && char !== "`") break;
          cursor += 1;
        }
        push("wf-tok-s", value.slice(index, cursor));
        index = cursor;
        lineStart = false;
        continue;
      }
      const number = NUMBER_TOKEN.exec(value.slice(index));
      if (number && !/[0-9A-Za-z_$]/.test(value.charAt(index - 1))) {
        push("wf-tok-n", number[0]);
        index += number[0].length;
        lineStart = false;
        continue;
      }
      const word = WORD_TOKEN.exec(value.slice(index));
      if (word) {
        if (KEYWORD_TOKEN.test(word[0])) push("wf-tok-k", word[0]);
        else plain += word[0];
        index += word[0].length;
        lineStart = false;
        continue;
      }
      plain += char;
      lineStart = false;
      index += 1;
    }
    flush();
  }

  // bridge-ui/src/markdown/inline.js
  var LINK_SYNTAX = /^\[([^\]\n]*)\]\(\s*([^()\s]+)\s*\)/;
  var IMAGE_SYNTAX = /^!\[([^\]\n]*)\]\(\s*([^()\s]+)\s*\)/;
  var SAFE_URL = /^https?:\/\/[^\s<>"'\\]+$/i;
  var BARE_URL = /^https?:\/\/[^\s<>"'\\]+/i;
  function safeHref(value) {
    const href = text(value).trim();
    return SAFE_URL.test(href) ? href : "";
  }
  function anchorTo(href, label) {
    const anchor = document.createElement("a");
    anchor.setAttribute("href", href);
    anchor.setAttribute("target", "_blank");
    anchor.setAttribute("rel", "noopener noreferrer");
    appendInline(anchor, label || href, true);
    return anchor;
  }
  function readCode(value, index) {
    const close = value.indexOf("`", index + 1);
    if (close <= index + 1) return null;
    return { element: node("code", "wf-md-code", value.slice(index + 1, close)), end: close + 1 };
  }
  function readImage(value, index) {
    const image = IMAGE_SYNTAX.exec(value.slice(index));
    if (!image) return null;
    return {
      element: node("span", "wf-md-muted", "[image not shown: " + (image[1] || "unlabelled") + "]"),
      end: index + image[0].length
    };
  }
  function readStrong(value, index, insideLink) {
    const mark = value.charAt(index);
    if (value.charAt(index + 1) !== mark) return null;
    const close = value.indexOf(mark + mark, index + 2);
    if (close <= index + 2) return null;
    const strong = node("strong");
    appendInline(strong, value.slice(index + 2, close), insideLink);
    return { element: strong, end: close + 2 };
  }
  function readEmphasis(value, index, insideLink) {
    const mark = value.charAt(index);
    const close = value.indexOf(mark, index + 1);
    const emphasis = close > index + 1 ? value.slice(index + 1, close) : "";
    const insideWord = mark === "_" && (/[0-9A-Za-z]/.test(value.charAt(index - 1)) || /[0-9A-Za-z]/.test(value.charAt(close + 1)));
    if (!emphasis || emphasis.indexOf("\n") >= 0 || insideWord) return null;
    const em = node("em");
    appendInline(em, emphasis, insideLink);
    return { element: em, end: close + 1 };
  }
  function readLink(value, index, insideLink) {
    const match = insideLink ? null : LINK_SYNTAX.exec(value.slice(index));
    if (!match) return null;
    const href = safeHref(match[2]);
    return {
      element: href ? anchorTo(href, match[1]) : node("span", "wf-md-muted", (match[1] || "") + " (" + text(match[2]) + ")"),
      end: index + match[0].length
    };
  }
  function readBareUrl(value, index, insideLink) {
    if (insideLink || /[0-9A-Za-z_/]/.test(value.charAt(index - 1))) return null;
    const bare = BARE_URL.exec(value.slice(index));
    if (!bare) return null;
    const href = bare[0].replace(/[.,;:!?]+$/, "");
    return { element: anchorTo(href, href), end: index + href.length };
  }
  var INLINE_READERS = {
    "`": [readCode],
    "!": [readImage],
    "*": [readStrong, readEmphasis],
    "_": [readStrong, readEmphasis],
    "[": [readLink],
    "h": [readBareUrl]
  };
  function readInline(value, index, insideLink) {
    for (const read of INLINE_READERS[value.charAt(index)] || []) {
      const found = read(value, index, insideLink);
      if (found) return found;
    }
    return null;
  }
  function appendInline(target, source, insideLink) {
    const value = text(source);
    let plain = "";
    let index = 0;
    function flush() {
      if (plain) {
        target.appendChild(textNode(plain));
        plain = "";
      }
    }
    while (index < value.length) {
      const found = readInline(value, index, insideLink);
      if (found) {
        flush();
        target.appendChild(found.element);
        index = found.end;
      } else {
        plain += value.charAt(index);
        index += 1;
      }
    }
    flush();
  }

  // bridge-ui/src/markdown/blocks.js
  var FENCE_OPEN = /^\s*```\s*([\w+#.-]*)\s*$/;
  var FENCE_CLOSE = /^\s*```\s*$/;
  var HEADING_LINE = /^(#{1,6})\s+(.*)$/;
  var QUOTE_LINE = /^\s*>\s?(.*)$/;
  var RULE_LINE = /^\s*([-*_])(\s*\1){2,}\s*$/;
  var BULLET_LINE = /^(\s*)[-*+]\s+(.*)$/;
  var NUMBER_LINE = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
  var TASK_BOX = /^\[([ xX])\]\s+(.*)$/;
  var TABLE_DIVIDER = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;
  function copyAction(target, value, idle, blocked) {
    target.onclick = async function() {
      try {
        await navigator.clipboard.writeText(value);
        target.textContent = "Copied";
      } catch (error) {
        target.textContent = blocked;
      }
      setTimeout(function() {
        target.textContent = idle;
      }, 1800);
    };
    return target;
  }
  function codeBlock(lang, source) {
    const box = node("div", "wf-code");
    const head = node("div", "wf-code-head");
    head.appendChild(node("span", null, text(lang).trim() || "code"));
    head.appendChild(copyAction(button("wf-link", "Copy"), source, "Copy", "Copy blocked — select the block"));
    const pre = node("pre");
    const code = node("code");
    highlightCode(code, source);
    pre.appendChild(code);
    box.appendChild(head);
    box.appendChild(pre);
    return box;
  }
  function listMarkerOf(line) {
    let match = BULLET_LINE.exec(line);
    if (match) return { ordered: false, indent: match[1].length, body: match[2] };
    match = NUMBER_LINE.exec(line);
    if (match) return { ordered: true, indent: match[1].length, body: match[3] };
    return null;
  }
  function listBlock(items, ordered) {
    const list = node(ordered ? "ol" : "ul", "wf-msg-body wf-md-list");
    let current = list;
    let nested = false;
    for (const item of items) {
      if (item.indent >= 2) {
        if (!nested && list.lastChild) {
          const inner = node("ul", "wf-md-list");
          list.lastChild.appendChild(inner);
          current = inner;
          nested = true;
        }
      } else {
        current = list;
        nested = false;
      }
      const task = TASK_BOX.exec(item.body);
      const row = node("li");
      if (task) {
        row.className = "wf-md-task";
        const box = document.createElement("input");
        box.setAttribute("type", "checkbox");
        box.disabled = true;
        box.checked = task[1].toLowerCase() === "x";
        row.appendChild(box);
        row.appendChild(textNode(" "));
      }
      appendInline(row, task ? task[2] : item.body);
      current.appendChild(row);
    }
    return list;
  }
  function tableCells(line) {
    const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
    return trimmed.split("|").map(function(cell) {
      return cell.trim();
    });
  }
  function tableStartAt(lines, index) {
    return lines[index].indexOf("|") >= 0 && index + 1 < lines.length && TABLE_DIVIDER.test(lines[index + 1]);
  }
  function tableBlock(head, rows) {
    const table = node("table", "wf-md-table");
    const header = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const cell of head) headRow.appendChild(node("th", null, cell));
    header.appendChild(headRow);
    table.appendChild(header);
    const body = document.createElement("tbody");
    for (const row of rows) {
      const line = document.createElement("tr");
      for (const value of row) line.appendChild(node("td", null, value));
      body.appendChild(line);
    }
    table.appendChild(body);
    return table;
  }
  function renderRich(container, value) {
    const lines = String(value === void 0 || value === null ? "" : value).split(/\r?\n/);
    let index = 0;
    while (index < lines.length) {
      const line = lines[index];
      if (!line.trim()) {
        index += 1;
        continue;
      }
      const fence = FENCE_OPEN.exec(line);
      if (fence) {
        const body = [];
        index += 1;
        while (index < lines.length && !FENCE_CLOSE.test(lines[index])) {
          body.push(lines[index]);
          index += 1;
        }
        if (index < lines.length) index += 1;
        container.appendChild(codeBlock(fence[1], body.join("\n")));
        continue;
      }
      const heading = HEADING_LINE.exec(line);
      if (heading) {
        const depth = heading[1].length;
        const tag = depth <= 1 ? "h3" : depth === 2 ? "h4" : "h5";
        const title = node(tag, "wf-md-h");
        appendInline(title, heading[2]);
        container.appendChild(title);
        index += 1;
        continue;
      }
      if (tableStartAt(lines, index)) {
        const head = tableCells(line);
        const rows = [];
        index += 2;
        while (index < lines.length && lines[index].indexOf("|") >= 0 && !TABLE_DIVIDER.test(lines[index])) {
          rows.push(tableCells(lines[index]));
          index += 1;
        }
        container.appendChild(tableBlock(head, rows));
        continue;
      }
      const marker = listMarkerOf(line);
      if (marker) {
        const items = [];
        while (index < lines.length) {
          const next = listMarkerOf(lines[index]);
          if (!next || next.ordered !== marker.ordered) break;
          items.push(next);
          index += 1;
        }
        container.appendChild(listBlock(items, marker.ordered));
        continue;
      }
      if (QUOTE_LINE.test(line)) {
        const quoted = [];
        while (index < lines.length && QUOTE_LINE.test(lines[index])) {
          quoted.push(QUOTE_LINE.exec(lines[index])[1]);
          index += 1;
        }
        const quote = node("blockquote", "wf-md-quote");
        renderRich(quote, quoted.join("\n"));
        container.appendChild(quote);
        continue;
      }
      if (RULE_LINE.test(line)) {
        container.appendChild(document.createElement("hr"));
        index += 1;
        continue;
      }
      const paragraph = [line];
      index += 1;
      while (index < lines.length && lines[index].trim() && !FENCE_OPEN.test(lines[index]) && !HEADING_LINE.test(lines[index]) && !QUOTE_LINE.test(lines[index]) && !RULE_LINE.test(lines[index]) && !listMarkerOf(lines[index]) && !tableStartAt(lines, index)) {
        paragraph.push(lines[index]);
        index += 1;
      }
      const bodyNode = node("p", "wf-msg-body");
      appendInline(bodyNode, paragraph.join("\n"));
      container.appendChild(bodyNode);
    }
  }

  // bridge-ui/src/thread/position.js
  function lastMessageId() {
    const list = messages();
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const id = text(list[index].id).trim();
      if (id) return id;
    }
    return "";
  }
  function threadScroll() {
    if (state.view === "native") return el.nativeThread;
    return el.thread;
  }
  function nearBottom(target) {
    if (!target) return true;
    return target.scrollHeight - target.scrollTop - target.clientHeight < 80;
  }
  function updateJumpButton(target) {
    if (!el.jump) return;
    const away = !!target && target.scrollHeight - target.clientHeight > 4 && !nearBottom(target);
    el.jump.hidden = !away;
  }
  function jumpToLatest() {
    const target = threadScroll();
    if (target) target.scrollTop = target.scrollHeight;
    updateJumpButton(target);
  }
  function placeScrollTop(target, top) {
    const previous = target.style.scrollBehavior;
    target.style.scrollBehavior = "auto";
    target.scrollTop = top;
    target.style.scrollBehavior = previous;
  }

  // bridge-ui/src/native/reader.js
  function nativeMessageNode(message) {
    const role = text(message.role || message.author || "message");
    const kind = role === "user" ? "user" : "";
    const wrapper = node("article", "wf-msg" + (kind ? " wf-msg-" + kind : ""));
    wrapper.appendChild(node("div", "wf-msg-head", role === "user" ? "You" : role === "assistant" ? "Assistant" : role));
    renderRich(wrapper, message.content);
    return wrapper;
  }
  function nativeProvenance(detail, provider) {
    const box = node("div", "wf-msg-tools");
    const id = safeNativeId(detail.id || state.nativeDetailId);
    if (!id) return box;
    if (provider === "codex") {
      const link = deepLink("codex", id);
      if (link) {
        const anchor = node("a", "wf-btn ghost", "Open in Codex");
        anchor.setAttribute("href", link);
        anchor.setAttribute("rel", "noopener");
        box.appendChild(anchor);
        box.appendChild(node("span", "wf-card-note", "Opens the Codex app for this thread. This page never follows the link by itself."));
      }
      return box;
    }
    const command = resumeCommand("claude", id);
    if (command) {
      box.appendChild(node("code", null, command));
      box.appendChild(textNode(" "));
      box.appendChild(copyAction(button("wf-link", "Copy resume command"), command, "Copy resume command", "Copy blocked — select the command"));
      box.appendChild(node("span", "wf-card-note", "Copy-only: the Claude desktop import is unverified, so no link is offered."));
    }
    return box;
  }
  var readerStamp = "";
  var readerSessionKey = "";
  function renderNativeReader() {
    const reading = state.view === "native" && !!state.nativeDetailId;
    if (el.main) el.main.hidden = reading;
    if (el.nativeReader) el.nativeReader.hidden = !reading;
    if (el.nativeTruncated) el.nativeTruncated.hidden = true;
    if (!reading || !el.nativeReader) {
      readerStamp = "";
      readerSessionKey = "";
      return;
    }
    const stamp = text(state.nativeDetailProvider) + ":" + text(state.nativeDetailId) + ":" + (state.nativeDetailBusy ? "1" : "0") + ":" + (state.nativeDetail ? "1" : "0") + ":" + (state.nativeDetailTruncated ? "1" : "0") + ":" + text(state.nativeDetailError);
    if (stamp === readerStamp) return;
    readerStamp = stamp;
    const detail = isObject(state.nativeDetail) ? state.nativeDetail : null;
    const provider = nativeProviderValue(state.nativeDetailProvider);
    const project = nativeNormaliseProject(detail ? detail.project : null);
    if (el.nativeBadge) el.nativeBadge.textContent = "Read-only preview";
    if (el.nativeTitle) el.nativeTitle.textContent = nativeReaderTitle(provider, detail);
    if (el.nativeSub) {
      const source = text(state.nativeDetailSource) || (detail ? text(detail.source) : "");
      const parts = [nativeProviderTitle(provider)];
      parts.push(source ? "source " + source : "source not reported");
      if (project.name || project.path) parts.push("project " + (project.name || project.path));
      if (project.name && project.path) parts.push(project.path);
      el.nativeSub.textContent = parts.join(" · ");
    }
    if (el.nativeTruncated) {
      el.nativeTruncated.hidden = !state.nativeDetailTruncated;
      el.nativeTruncated.textContent = state.nativeDetailTruncated ? "Preview only · the bridge capped this read, so older messages or longer text are not shown here. Nothing was imported or changed." : "";
    }
    if (!el.nativeThread) return;
    const thisSession = text(state.nativeDetailProvider) + ":" + text(state.nativeDetailId);
    const sameSession = thisSession === readerSessionKey;
    readerSessionKey = thisSession;
    const fromBottom = sameSession ? nearBottom(el.nativeThread) : true;
    const keepTop = el.nativeThread.scrollTop;
    clear(el.nativeThread);
    el.nativeThread.appendChild(node(
      "p",
      "wf-card-note",
      "Read-only preview. Open in the app, or start a new Wayfarer chat."
    ));
    if (state.nativeDetailBusy && !detail) {
      el.nativeThread.appendChild(node("p", "wf-thread-empty", "Loading the native transcript…"));
      return;
    }
    if (state.nativeDetailError) {
      const failure = node("div", "wf-card wf-native-failure");
      failure.appendChild(node("p", "wf-card-error", state.nativeDetailError));
      const again = button("wf-btn ghost", "Try again");
      again.onclick = function() {
        openNativeSession(state.nativeDetailProvider, state.nativeDetailId);
      };
      failure.appendChild(again);
      el.nativeThread.appendChild(failure);
      return;
    }
    if (!detail) {
      el.nativeThread.appendChild(node("p", "wf-thread-empty", "Pick a session from the list to read its transcript."));
      return;
    }
    const list = Array.isArray(detail.messages) ? detail.messages.filter(isObject) : [];
    if (!list.length) el.nativeThread.appendChild(node("p", "wf-thread-empty", "The bridge returned no messages for this session."));
    for (const message of list) el.nativeThread.appendChild(nativeMessageNode(message));
    const provenance = nativeProvenance(detail, provider);
    if (provenance.firstChild) el.nativeThread.appendChild(provenance);
    if (fromBottom) el.nativeThread.scrollTop = el.nativeThread.scrollHeight;
    else {
      el.nativeThread.scrollTop = keepTop;
      updateJumpButton(el.nativeThread);
    }
  }
  async function openNativeSession(provider, id) {
    const providerId = nativeProviderValue(provider);
    const nativeId = text(id).trim();
    if (!nativeId) return;
    setSidebar(false);
    setContext(false);
    state.nativeProvider = providerId;
    store(KEY_NATIVE_PROVIDER, providerId);
    state.nativeDetailProvider = providerId;
    state.nativeDetailId = nativeId;
    store(KEY_NATIVE_REF, providerId + ":" + nativeId);
    state.nativeDetail = null;
    state.nativeDetailSource = "";
    state.nativeDetailTruncated = false;
    state.nativeDetailError = "";
    state.nativeDetailBusy = true;
    state.nativeDetailSeq += 1;
    const seq = state.nativeDetailSeq;
    if (state.nativeDetailAbort) state.nativeDetailAbort.abort();
    const controller = new AbortController();
    state.nativeDetailAbort = controller;
    readerStamp = "";
    renderNativeLibrary();
    renderNativeReader();
    try {
      const out = await api(
        "/native-sessions/" + encodeURIComponent(providerId) + "/" + encodeURIComponent(nativeId),
        { signal: controller.signal }
      );
      if (seq !== state.nativeDetailSeq) return;
      const payload = isObject(out) ? out : {};
      const session = isObject(payload.session) ? payload.session : isObject(out) ? out : null;
      state.nativeDetail = isObject(session) ? session : null;
      state.nativeDetailSource = text(payload.source || (isObject(session) ? session.source : ""));
      state.nativeDetailTruncated = payload.truncated === true;
      state.nativeProvider = nativeProviderValue(isObject(session) && session.provider || providerId);
    } catch (error) {
      if (seq !== state.nativeDetailSeq) return;
      if (error.code === "aborted") return;
      if (isAuthError(error)) {
        markAuthStale();
        return;
      }
      state.nativeDetail = null;
      state.nativeDetailError = nativeDetailErrorText(error);
    } finally {
      if (seq === state.nativeDetailSeq) {
        state.nativeDetailBusy = false;
        state.nativeDetailAbort = null;
        readerStamp = "";
        renderNativeLibrary();
        renderNativeReader();
      }
    }
  }
  function nativeReaderTitle(provider, detail) {
    const named = detail ? text(detail.title || detail.name).trim() : "";
    if (named) return named;
    const id = text(state.nativeDetailId).trim();
    for (const session of state.nativeSessions) {
      if (session && session.provider === provider && session.id === id && session.title) return session.title;
    }
    return nativeProviderTitle(provider) + " session " + shortId(state.nativeDetailId);
  }
  function forgetPaintedReader() {
    readerStamp = "";
  }

  // bridge-ui/src/native/library.js
  function nativeRow(entry) {
    const row = node("button", "wf-item wf-native-row");
    row.type = "button";
    row.setAttribute("aria-current", nativeSessionKey(entry) === nativeSelectedRef() ? "true" : "false");
    const name = entry.title || "Session " + shortId(entry.id);
    row.setAttribute("aria-label", name);
    row.title = name;
    const title = node("span", "wf-native-row-title", name);
    title.title = name;
    title.setAttribute("aria-label", name);
    row.appendChild(title);
    const status = node("span", "wf-native-row-status");
    const statusText = nativeProviderTitle(entry.provider) + (entry.status ? " · " + entry.status : "");
    status.title = statusText;
    status.setAttribute("aria-label", statusText);
    row.appendChild(status);
    row.appendChild(node("span", "wf-item-when", isNumber(entry.updatedAt) ? age(entry.updatedAt) : ""));
    row.onclick = /* @__PURE__ */ (function(provider, id) {
      return function() {
        openNativeSession(provider, id);
      };
    })(entry.provider, entry.id);
    return row;
  }
  function nativeGroupNode(group) {
    const box = node("div", "wf-group wf-native-group");
    const head = node("div", "wf-native-group-head");
    const project = group.project || {};
    const name = project.name || project.path || (project.source ? "Reported source: " + project.source : "") || "Project not reported by the bridge";
    head.appendChild(node("span", "wf-label", text(name)));
    if (project.path && project.path !== name) {
      head.appendChild(node("span", "wf-native-path", text(project.path)));
    }
    box.appendChild(head);
    for (const entry of group.sessions) box.appendChild(nativeRow(entry));
    return box;
  }
  function renderNativeMore() {
    if (!el.nativeMore) return;
    el.nativeMore.hidden = !state.nativeNextCursor || state.nativeBusy;
    el.nativeMore.disabled = state.nativeBusy;
  }
  function renderNativeStatus(kind, message, retry) {
    if (!el.nativeStatus) return;
    clear(el.nativeStatus);
    el.nativeStatus.hidden = !message && !retry;
    el.nativeStatus.className = "wf-empty" + (kind === "error" ? " wf-native-error" : "");
    if (message) el.nativeStatus.appendChild(node("span", null, message));
    if (retry) {
      const again = button("wf-link", "Try again");
      again.onclick = retry;
      el.nativeStatus.appendChild(again);
    }
  }
  function renderNativeLibrary2() {
    if (el.viewWayfarer) el.viewWayfarer.setAttribute("aria-pressed", state.view === "wayfarer" ? "true" : "false");
    if (el.viewNative) el.viewNative.setAttribute("aria-pressed", state.view === "native" ? "true" : "false");
    if (el.viewWayfarerPane) el.viewWayfarerPane.hidden = state.view !== "wayfarer";
    if (el.viewNativePane) el.viewNativePane.hidden = state.view !== "native";
    if (el.nativeCodex) el.nativeCodex.setAttribute("aria-pressed", state.nativeProvider === "codex" ? "true" : "false");
    if (el.nativeClaude) el.nativeClaude.setAttribute("aria-pressed", state.nativeProvider === "claude" ? "true" : "false");
    if (el.nativeInternalRow) el.nativeInternalRow.hidden = state.nativeProvider !== "codex";
    if (el.nativeInternal) {
      el.nativeInternal.checked = state.nativeIncludeInternal === true;
      el.nativeInternal.disabled = state.nativeBusy;
    }
    if (!el.nativeSessions) return;
    clear(el.nativeSessions);
    if (el.nativeNote) el.nativeNote.textContent = nativeGroupNote();
    const groups = nativeGroups();
    for (const group of groups) el.nativeSessions.appendChild(nativeGroupNode(group));
    const retry = function() {
      loadNativeSessions({ reset: true });
    };
    if (state.nativeBusy && !state.nativeLoaded) renderNativeStatus("busy", "Loading native sessions…", null);
    else if (state.nativeAvailable === false) renderNativeStatus("empty", state.nativeError || "This bridge does not expose a native session library yet.", null);
    else if (state.nativeError) renderNativeStatus("error", state.nativeError, retry);
    else if (state.nativeLoaded && !groups.length) renderNativeStatus("empty", "No native " + nativeProviderTitle(state.nativeProvider) + " sessions were found on this computer.", null);
    else renderNativeStatus("", "", null);
    renderNativeMore();
  }
  async function loadNativeSessions(options) {
    const settings = isObject(options) ? options : {};
    const reset = settings.reset === true;
    if (state.nativeBusy || state.authStale || state.unavailable) return;
    if (reset) {
      state.nativeSessions = [];
      state.nativeNextCursor = null;
      state.nativeError = "";
      state.nativeLoaded = false;
    }
    state.nativeBusy = true;
    state.nativeSeq += 1;
    const seq = state.nativeSeq;
    if (state.nativeAbort) state.nativeAbort.abort();
    const controller = new AbortController();
    state.nativeAbort = controller;
    renderNativeLibrary2();
    try {
      let query = "provider=" + encodeURIComponent(state.nativeProvider) + "&limit=" + NATIVE_LIMIT;
      if (state.nativeIncludeInternal && state.nativeProvider === "codex") query += "&includeInternal=true";
      if (!reset && state.nativeNextCursor) query += "&cursor=" + encodeURIComponent(state.nativeNextCursor);
      const out = await api("/native-sessions?" + query, { signal: controller.signal });
      if (seq !== state.nativeSeq) return;
      const payload = isObject(out) ? out : {};
      const raw = Array.isArray(payload.sessions) ? payload.sessions : Array.isArray(payload.items) ? payload.items : [];
      mergeNativeSessions(raw.map(nativeNormaliseSession).filter(Boolean));
      state.nativeNextCursor = text(payload.nextCursor).trim() || null;
      state.nativeSource = text(payload.source);
      state.nativeAvailable = payload.available === false ? false : true;
      state.nativeError = state.nativeAvailable === false ? text(payload.error && payload.error.message) || text(payload.error) : "";
      state.nativeLoaded = true;
    } catch (error) {
      if (seq !== state.nativeSeq) return;
      if (error.code === "aborted") return;
      if (isAuthError(error)) {
        markAuthStale();
        return;
      }
      state.nativeError = nativeListErrorText(error);
      state.nativeLoaded = true;
    } finally {
      if (seq === state.nativeSeq) {
        state.nativeBusy = false;
        state.nativeAbort = null;
        renderNativeLibrary2();
      }
    }
  }
  function setNativeProvider(provider) {
    const next = nativeProviderValue(provider);
    if (next === state.nativeProvider) {
      renderNativeLibrary2();
      return;
    }
    state.nativeProvider = next;
    store(KEY_NATIVE_PROVIDER, next);
    state.nativeSessions = [];
    state.nativeNextCursor = null;
    state.nativeLoaded = false;
    state.nativeError = "";
    state.nativeAvailable = true;
    if (state.nativeAbort) state.nativeAbort.abort();
    state.nativeAbort = null;
    state.nativeBusy = false;
    state.nativeSeq += 1;
    renderNativeLibrary2();
    loadNativeSessions({ reset: true });
  }

  // bridge-ui/src/native/view.js
  function restoreComposer() {
    el.input.value = getDraft(state.activeId);
    autosize();
    renderComposer();
  }
  function applyStoredView() {
    state.view = recall(KEY_VIEW) === "native" ? "native" : "wayfarer";
    state.nativeProvider = nativeProviderValue(recall(KEY_NATIVE_PROVIDER) || "codex");
    const ref = text(recall(KEY_NATIVE_REF)).trim();
    const at = ref.indexOf(":");
    if (at <= 0) return;
    const provider = nativeProviderValue(ref.slice(0, at));
    const id = ref.slice(at + 1).trim();
    if (!id) return;
    state.nativeProvider = provider;
    state.nativeDetailProvider = provider;
    state.nativeDetailId = id;
  }
  function setView(view) {
    const next = view === "native" ? "native" : "wayfarer";
    if (next === state.view) {
      renderNativeLibrary();
      renderNativeReader();
      return;
    }
    state.view = next;
    state.viewGen += 1;
    store(KEY_VIEW, next);
    forgetPaintedReader();
    if (next === "native") {
      if (!state.nativeLoaded && !state.nativeBusy) loadNativeSessions({ reset: true });
    } else {
      restoreComposer();
      if (state.activeId) refreshSession({ keepScroll: true });
    }
    render();
  }

  // bridge-ui/src/thread/usage.js
  function activityValue(value, limit) {
    const raw = typeof value === "string" ? value : "";
    return raw.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, limit);
  }
  function providerUsageOf(source) {
    if (!isObject(source) || !isObject(source.providerUsage)) return null;
    const raw = source.providerUsage;
    let mode = activityValue(raw.usageMode, 24).toLowerCase();
    if (mode !== "credits" && mode !== "included" && mode !== "unknown") mode = "unknown";
    const status = activityValue(raw.status, 24).toLowerCase();
    const limitType = activityValue(raw.limitType, 32);
    const usedPercent = isNumber(raw.usedPercent) && raw.usedPercent >= 0 && raw.usedPercent <= 100 ? raw.usedPercent : null;
    const resetsAt = isNumber(raw.resetsAt) && raw.resetsAt > 0 ? raw.resetsAt : null;
    if (!status && !limitType && usedPercent === null && resetsAt === null && mode === "unknown") return null;
    return { mode, status, limitType, usedPercent, resetsAt };
  }
  function usageLabel(usage) {
    if (usage.mode === "credits") return "Credits";
    if (usage.mode === "included") return "Included";
    return "Usage unknown";
  }
  function usageEvidence(usage) {
    const parts = ["mode " + usage.mode];
    if (usage.status) parts.push("status " + usage.status);
    if (usage.limitType) parts.push("limit " + usage.limitType);
    if (usage.usedPercent !== null) parts.push(usage.usedPercent + "% used");
    if (usage.resetsAt !== null) parts.push("resets " + clock(usage.resetsAt));
    return "Provider usage · " + parts.join(" · ");
  }
  function usageBadge(usage) {
    if (!usage) return null;
    const badge = node("span", "wf-usage wf-usage-" + usage.mode, usageLabel(usage));
    badge.setAttribute("title", usageEvidence(usage));
    badge.setAttribute("aria-label", usageEvidence(usage));
    return badge;
  }
  function lastProviderUsage(steps) {
    for (let index = steps.length - 1; index >= 0; index -= 1) {
      const usage = providerUsageOf(steps[index]);
      if (usage) return usage;
    }
    return null;
  }

  // bridge-ui/src/thread/activity.js
  var STEP_ACTIVITY_LIMIT = 60;
  var ACTIVITY_PHASES = ["starting", "thinking", "tool", "running", "waiting", "completed"];
  function activityText(value, limit) {
    const raw = typeof value === "string" ? value : "";
    return raw.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim().slice(0, limit);
  }
  function activityPhase(value) {
    const phase = activityValue(value, 24).toLowerCase();
    return ACTIVITY_PHASES.indexOf(phase) >= 0 ? phase : "";
  }
  var CHILD_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  function activityChildSessionId(value) {
    const raw = activityValue(value, 64);
    return CHILD_SESSION_ID.test(raw) ? raw.toLowerCase() : "";
  }
  function activityChildProvider(value) {
    const raw = activityValue(value, 16).toLowerCase();
    return raw === "deepseek" || raw === "agy" || raw === "dsh" ? raw : "";
  }
  function activityRow(entry) {
    if (!isObject(entry)) return null;
    const phase = activityPhase(entry.phase);
    const tool = activityValue(isObject(entry.tool) ? entry.tool.name : entry.tool, 64);
    if (!phase && !tool) return null;
    return {
      phase: phase || "tool",
      status: activityValue(entry.status, 24),
      tool,
      toolId: activityValue(isObject(entry.tool) ? entry.tool.id : "", 128),
      at: isNumber(entry.at) ? entry.at : null,
      durationMs: isNumber(entry.durationMs) && entry.durationMs >= 0 ? entry.durationMs : null,
      model: activityValue(entry.model, 64),
      seq: isNumber(entry.seq) && entry.seq >= 0 ? entry.seq : null,
      outcome: activityValue(entry.outcome, 24),
      heartbeat: entry.heartbeat === true,
      /* Optional, grounded fields the backend may attach: a bounded summary, a
         bounded detail rendered through the safe Markdown formatter, and the
         id of the parent event when this one was reported by a child/subagent. */
      summary: activityText(entry.summary, 300),
      detail: activityText(entry.detail, 2e3),
      parentId: activityValue(entry.parentId || entry.parent_id, 128),
      /* Trusted planning-delegation metadata. The backend reports the child
         session id and the provider that actually ran; both are validated here
         before the row can offer any link. */
      childSessionId: activityChildSessionId(entry.childSessionId || entry.child_session_id),
      childProvider: activityChildProvider(entry.provider),
      /* The provider's own rate-limit reading, when this event reported one. */
      providerUsage: providerUsageOf(entry)
    };
  }
  function activityRows(step) {
    const raw = Array.isArray(step.activity) ? step.activity : [];
    const rows = [];
    for (const entry of raw) {
      const row = activityRow(entry);
      if (row) rows.push(row);
    }
    return rows;
  }
  var TOOL_LABELS = {
    bash: "Bash",
    shell: "Shell",
    sh: "Shell",
    terminal: "Terminal",
    read: "Read",
    read_file: "Read file",
    view: "Read file",
    view_file: "Read file",
    cat: "Read file",
    write: "Write file",
    write_file: "Write file",
    create_file: "Write file",
    notebookedit: "Edit notebook",
    edit: "Edit file",
    edit_file: "Edit file",
    multiedit: "Edit file",
    str_replace: "Edit file",
    apply_patch: "Edit files",
    patch: "Edit files",
    glob: "Find files",
    list: "List files",
    ls: "List files",
    grep: "Search text",
    rg: "Search text",
    ripgrep: "Search text",
    search: "Search",
    webfetch: "Fetch URL",
    fetch: "Fetch URL",
    web_search: "Web search",
    websearch: "Web search",
    task: "Subagent",
    agent: "Subagent",
    subagent: "Subagent",
    dispatch_agent: "Subagent",
    todowrite: "Plan update",
    todo: "Plan update",
    /* Owned planning-hub MCP tools: named exactly as the owned server exposes
       them, so the compact row carries a human label. flash_inspect/agy_research
       are the read-only helpers; dsh_implement is the Build-only bounded local
       implementation delegation the orchestrator owns, labelled the same way so
       it reads as the helper (with its DSH child chip) and not a raw tool id. */
    mcp__wayfarer_plan__flash_inspect: "Flash inspection",
    mcp__wayfarer_plan__agy_research: "AGY research",
    mcp__wayfarer_plan__dsh_implement: "DSH implementation",
    dsh_implement: "DSH implementation"
  };
  function toolLabel(name) {
    const raw = text(name).trim();
    if (!raw) return "";
    const known = TOOL_LABELS[raw.toLowerCase()];
    if (known) return known;
    return raw.replace(/[_\-.]+/g, " ").replace(/\s+/g, " ").trim().replace(/\b[a-z]/g, function(character) {
      return character.toUpperCase();
    });
  }

  // bridge-ui/src/thread/live-events.js
  var STATE_TERMINAL_ERROR = /error|fail|quota|reject|timeout|interrupt|cancel/;
  function liveStateOf(row) {
    const status = String(row.outcome || row.status || "").toLowerCase();
    if (STATE_TERMINAL_ERROR.test(status)) return "error";
    if (status === "end" || status === "ok" || status === "completed") return "done";
    if (row.phase === "completed") return "done";
    return "running";
  }
  var STATUS_WORDS = {
    start: "running",
    running: "running",
    starting: "starting",
    thinking: "thinking",
    waiting: "waiting",
    end: "done",
    ok: "done",
    completed: "done",
    error: "failed",
    failed: "failed",
    quota: "quota",
    rejected: "rejected",
    cancelled: "cancelled",
    canceled: "cancelled",
    timeout: "timed out",
    interrupted: "interrupted"
  };
  function liveStatusWord(row) {
    const status = String(row.outcome || row.status || "").toLowerCase();
    if (STATUS_WORDS[status]) return STATUS_WORDS[status];
    return row.phase === "tool" || row.phase === "running" ? "running" : row.phase;
  }
  var PHASE_LABELS = { starting: "Starting", thinking: "Thinking", waiting: "Waiting", completed: "Completed" };
  var TOOL_STATE_WORDS = {
    start: true,
    end: true,
    ok: true,
    completed: true,
    running: true,
    error: true,
    failed: true,
    quota: true,
    rejected: true,
    cancelled: true,
    canceled: true,
    timeout: true,
    interrupted: true
  };
  function liveHasToolState(row) {
    return !!row.tool && TOOL_STATE_WORDS[String(row.outcome || row.status || "").toLowerCase()] === true;
  }
  function liveRowLabel(row) {
    if (row.phase === "thinking" && !liveHasToolState(row)) return "Thinking";
    if (row.tool) return toolLabel(row.tool);
    return PHASE_LABELS[row.phase] || "Working";
  }
  function liveIsSubagent(row) {
    return !!row.parentId || /subagent|dispatch_agent|^task$/i.test(row.tool || "");
  }
  var LIVE_ROW_LIMIT = 4;
  var LIVE_LOG_LIMIT = 240;
  function liveEvents(turn) {
    const steps = Array.isArray(turn && turn.trajectory) ? turn.trajectory.filter(isObject) : [];
    const events = [];
    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index];
      let rows = activityRows(step);
      if (!rows.length) {
        const fallback = activityRow({
          phase: step.phase,
          status: step.status,
          model: step.model,
          at: step.startedAt,
          durationMs: step.durationMs
        });
        if (fallback) rows = [fallback];
      }
      for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
        events.push({ step, row: rows[rowIndex] });
      }
    }
    return events;
  }
  function liveEventKey(event) {
    const row = event.row;
    return [
      row.seq === null ? "" : row.seq,
      row.at === null ? "" : row.at,
      row.phase,
      row.status,
      row.tool,
      row.toolId,
      row.status === "start" ? "s" : ""
    ].join("|");
  }
  function compactLive(events) {
    const kept = [];
    const seenToolIds = {};
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event.row.heartbeat) continue;
      const toolId = event.row.toolId;
      if (toolId) {
        if (seenToolIds[toolId]) continue;
        seenToolIds[toolId] = true;
      }
      const label = liveRowLabel(event.row);
      const state2 = liveStateOf(event.row);
      const newer = kept.length ? kept[kept.length - 1] : null;
      if (newer && !toolId && !newer.event.row.toolId && newer.label === label && newer.state === state2) continue;
      kept.push({ event, label, state: state2 });
    }
    kept.reverse();
    const out = [];
    for (let keptIndex = 0; keptIndex < kept.length; keptIndex += 1) out.push(kept[keptIndex].event);
    return out;
  }
  function liveLastProgress(turn) {
    let latest = null;
    const steps = Array.isArray(turn && turn.trajectory) ? turn.trajectory : [];
    for (const step of steps) {
      for (const at of [step && step.lastProgressAt, step && step.startedAt]) {
        if (isNumber(at) && (latest === null || at > latest)) latest = at;
      }
    }
    return latest;
  }

  // bridge-ui/src/thread/activity-row.js
  function activityRowNode(row) {
    const item = node("div", "wf-step");
    const head = node("div", "wf-msg-head");
    head.appendChild(node("span", null, [
      liveRowLabel(row),
      liveStatusWord(row),
      row.model,
      row.toolId ? "id " + row.toolId : "",
      isNumber(row.at) ? clock(row.at) : "",
      isNumber(row.durationMs) ? (row.durationMs / 1e3).toFixed(1) + "s" : ""
    ].filter(Boolean).join(" · ")));
    const badge = usageBadge(row.providerUsage);
    if (badge) head.appendChild(badge);
    const child = childSessionChip(row);
    if (child) head.appendChild(child);
    item.appendChild(head);
    if (row.summary) item.appendChild(node("p", "wf-live-summary", row.summary));
    if (row.detail) {
      const body = node("div", "wf-live-detail-body");
      renderRich(body, row.detail);
      item.appendChild(body);
    }
    if (row.parentId) item.appendChild(node("p", "wf-live-parent", "Reported by " + row.parentId));
    return item;
  }
  var CHILD_PROVIDER_LABELS = { deepseek: "Flash", agy: "AGY", dsh: "DSH" };
  function childSessionChip(row) {
    if (!row.childSessionId) return null;
    const label = CHILD_PROVIDER_LABELS[row.childProvider] || modelShortLabel("", row.model) || "Child";
    const chip = node("button", "wf-live-child", label);
    chip.type = "button";
    const title = "Open child session " + row.childSessionId + (row.model ? " · " + text(row.model) : "");
    chip.setAttribute("title", title);
    chip.setAttribute("aria-label", title);
    chip.onclick = function() {
      openSession(row.childSessionId);
    };
    return chip;
  }

  // bridge-ui/src/thread/steps.js
  function activityNode(step, rows) {
    if (!rows.length) return null;
    const hidden = rows.length > STEP_ACTIVITY_LIMIT ? rows.length - STEP_ACTIVITY_LIMIT : 0;
    const shown = hidden ? rows.slice(hidden) : rows;
    const phase = activityPhase(step.phase);
    const box = node("div", "wf-activity");
    box.appendChild(node(
      "p",
      "wf-card-note",
      "Live activity · " + shown.length + (shown.length === 1 ? " event" : " events") + (phase ? " · current phase " + phase : "") + (isNumber(step.lastProgressAt) ? " · last progress " + clock(step.lastProgressAt) : "") + (hidden ? " · " + hidden + " earlier event" + (hidden === 1 ? "" : "s") + " not shown" : "")
    ));
    const list = node("div", "wf-steps");
    for (const row of shown) list.appendChild(activityRowNode(row));
    box.appendChild(list);
    return box;
  }
  function stepNode(step, openKey) {
    const details = node("details", "wf-step");
    if (openKey) {
      details.open = state.trajectorySteps[openKey] === true;
      details.addEventListener("toggle", function() {
        state.trajectorySteps[openKey] = details.open === true;
      });
    }
    const rows = activityRows(step);
    const label = text(step.label || step.model || step.phase || "step");
    const summary = [
      label,
      step.model && step.model !== label ? text(step.model) : "",
      text(step.status),
      isNumber(step.durationMs) ? (step.durationMs / 1e3).toFixed(1) + "s" : "",
      rows.length ? rows.length + " activity" : ""
    ].filter(Boolean).join(" · ");
    const summaryNode = node("summary", null, summary);
    const usage = usageBadge(providerUsageOf(step));
    if (usage) summaryNode.appendChild(usage);
    details.appendChild(summaryNode);
    const body = node("dl");
    const fields = ["id", "model", "status", "startedAt", "durationMs", "detail", "error", "kind"];
    for (const key of fields) {
      const value = step[key];
      if (value === void 0 || value === null || value === "") continue;
      body.appendChild(node("dt", null, key));
      body.appendChild(node("dd", null, key === "startedAt" ? clock(value) : text(value)));
    }
    if (body.firstChild) details.appendChild(body);
    const activity = activityNode(step, rows);
    if (activity) details.appendChild(activity);
    return details;
  }
  var CHILD_FIELDS = ["messages", "childMessages", "transcript", "childTranscript", "childChat"];
  function stepChildChat(step) {
    for (const field of CHILD_FIELDS) {
      const raw = step[field];
      if (!Array.isArray(raw)) continue;
      const list = raw.filter(function(entry) {
        return isObject(entry) && (typeof entry.content === "string" || typeof entry.text === "string" || typeof entry.message === "string");
      });
      if (list.length) return { field, list };
    }
    return null;
  }
  function childChatNode(entry) {
    const box = node("div", "wf-step");
    const role = text(entry.role || entry.author || entry.type || "entry");
    const meta2 = [
      role,
      text(entry.provider),
      text(entry.model),
      isNumber(entry.createdAt) ? clock(entry.createdAt) : ""
    ].filter(Boolean).join(" · ");
    box.appendChild(node("div", "wf-msg-head", meta2));
    const content = typeof entry.content === "string" ? entry.content : typeof entry.text === "string" ? entry.text : text(entry.message);
    renderRich(box, content);
    return box;
  }

  // bridge-ui/src/thread/timeline.js
  function threadTimeline(list, turn, partial) {
    const result = [], turnId = turn && text(turn.id);
    let pending = [];
    function flush(reply, live) {
      const content = live ? partial : text(reply.content);
      let cursor = 0;
      const valid = pending.length && pending.every(function(entry) {
        const offset = entry.steering.assistantOffset;
        if (!Number.isInteger(offset) || offset < cursor || offset > content.length) return false;
        cursor = offset;
        return true;
      });
      cursor = 0;
      if (!valid) {
        pending.forEach(function(entry) {
          result.push({ message: entry });
        });
      } else {
        pending.forEach(function(entry) {
          const offset = entry.steering.assistantOffset;
          if (offset > cursor) result.push({ segment: content.slice(cursor, offset), live: false });
          result.push({ message: entry });
          cursor = offset;
        });
      }
      if (live) {
        if (content.slice(cursor)) result.push({ segment: content.slice(cursor), live: true });
      } else result.push({ message: Object.assign({}, reply, { content: content.slice(cursor) }) });
      pending = [];
    }
    list.forEach(function(entry) {
      if (entry.role === "user" && entry.steering && entry.steering.turnId) {
        if (pending.length && pending[0].steering.turnId !== entry.steering.turnId) {
          pending.forEach(function(old) {
            result.push({ message: old });
          });
          pending = [];
        }
        pending.push(entry);
        return;
      }
      if (entry.role === "assistant" && pending.length && entry.turnId === pending[0].steering.turnId) {
        flush(entry, false);
        return;
      }
      pending.forEach(function(old) {
        result.push({ message: old });
      });
      pending = [];
      result.push({ message: entry });
    });
    if (pending.length && turnId && pending[0].steering.turnId === turnId) flush(null, true);
    else {
      pending.forEach(function(entry) {
        result.push({ message: entry });
      });
      if (partial) result.push({ segment: partial, live: true });
    }
    return result;
  }
  function streamingNode(value, live) {
    const wrapper = node("article", "wf-msg wf-msg-assistant");
    wrapper.appendChild(node("div", "wf-msg-head", live === false ? "Assistant" : "Assistant · streaming"));
    const body = node("div", "wf-stream");
    renderRich(body, value);
    if (live !== false) body.appendChild(node("span", "wf-caret"));
    wrapper.appendChild(body);
    return wrapper;
  }

  // bridge-ui/src/workers/children.js
  function childSummary(id) {
    for (const entry of state.children || []) if (entry.id === id) return entry;
    return null;
  }
  function workerJobNode(job) {
    if (!isObject(job)) return null;
    const states = ["queued", "running", "finished", "blocked", "budget-paused", "interrupted"];
    const known = states.indexOf(job.state) >= 0;
    const label = known ? job.state : "state not reported";
    const bits = ["Worker job", label];
    if (typeof job.kind === "string" && job.kind) bits.push(job.kind);
    if (typeof job.mode === "string" && job.mode) bits.push(job.mode);
    if (typeof job.provider === "string" && job.provider) bits.push(providerLabel(job.provider));
    if (Array.isArray(job.attempts)) bits.push(job.attempts.length + (job.attempts.length === 1 ? " attempt" : " attempts"));
    const box = node("div", "wf-step");
    box.setAttribute("data-worker-job", typeof job.id === "string" ? job.id : "reported");
    box.setAttribute("data-worker-state", label);
    if (job.worktree) box.appendChild(node("div", "wf-card-note", "Workspace: " + job.worktree));
    box.appendChild(node("div", "wf-msg-head", bits.join(" · ")));
    if (job.state === "finished") box.appendChild(node(
      "p",
      "wf-card-note",
      "Worker run finished; whether the task goal was achieved still needs review."
    ));
    if (typeof job.recovery === "string" && job.recovery.trim()) {
      const recovery = node("p", "wf-card-note", "Recovery: " + job.recovery);
      recovery.setAttribute("data-worker-recovery", "true");
      box.appendChild(recovery);
    }
    return box;
  }
  function childStatusText(detail, count) {
    if (isObject(detail.job)) return (count ? count + " parent context messages imported" : "No parent context imported") + (isNumber(detail.updatedAt) ? " · updated " + age(detail.updatedAt) : "");
    let status = text(detail.status).trim();
    if (!status && isObject(detail.turn)) status = text(detail.turn.status);
    if (!status && isObject(detail.activeTurn)) status = text(detail.activeTurn.status);
    if (!status) status = "idle";
    return "status " + status + (count ? " · " + count + " message" + (count === 1 ? "" : "s") + " imported from this conversation" : "") + (isNumber(detail.updatedAt) ? " · updated " + age(detail.updatedAt) : "");
  }
  function childMessageNode(message) {
    const role = text(message.role || "assistant");
    const kind = role === "user" ? "user" : /error|notice/.test(role) ? role : "";
    const wrapper = node("article", "wf-msg" + (kind ? " wf-msg-" + kind : ""));
    const meta2 = [
      role === "user" ? "You" : role === "assistant" ? "Subagent" : role,
      text(message.provider),
      text(message.model),
      isNumber(message.createdAt) ? clock(message.createdAt) : ""
    ].filter(Boolean).join(" · ");
    wrapper.appendChild(node("div", "wf-msg-head", meta2));
    renderRich(wrapper, message.content);
    const steps = Array.isArray(message.trajectory) ? message.trajectory.filter(isObject) : [];
    if (steps.length) {
      const list = node("div", "wf-steps");
      for (const step of steps) list.appendChild(stepNode(step));
      wrapper.appendChild(list);
    }
    return wrapper;
  }
  function childRow(entry) {
    const row = node("div", "wf-step");
    const identity = workerIdentity(entry.provider, entry.model);
    const title = entry.title || shortId(entry.id) || "Subagent chat";
    const open = button("wf-btn ghost", identity.label + " · " + title);
    open.setAttribute("aria-pressed", state.childDetailId === entry.id ? "true" : "false");
    open.onclick = function() {
      loadChildDetail(entry.id, { toggle: true });
    };
    row.appendChild(open);
    row.appendChild(node("div", "wf-msg-head", [
      entry.status || "reported",
      entry.provider,
      entry.model,
      isNumber(entry.updatedAt) ? "updated " + age(entry.updatedAt) : ""
    ].filter(Boolean).join(" · ")));
    row.appendChild(node("p", "wf-card-note", (entry.contextMessageCount ? entry.contextMessageCount + " message" + (entry.contextMessageCount === 1 ? "" : "s") + " of this conversation were imported as context · " : "No parent context was imported · ") + text(entry.id)));
    return row;
  }
  function renderChildren(host) {
    if (workerUnsupported()) {
      host.appendChild(node(
        "p",
        "wf-card-note",
        "This bridge build does not expose the subagent chat route yet, so no task can be delegated from here."
      ));
      return;
    }
    if (state.childrenError) host.appendChild(node("p", "wf-card-error", state.childrenError));
    if (state.children === null || state.childrenBusy) {
      host.appendChild(node("p", "wf-card-note", "Reading the subagent chats recorded for this conversation…"));
      return;
    }
    if (!state.children.length) {
      host.appendChild(node("p", "wf-empty", "No subagent chat has been started from this conversation yet."));
      return;
    }
    for (const entry of state.children) host.appendChild(childRow(entry));
  }
  function renderChildDetail(host) {
    if (!state.childDetailId) return;
    const detail = state.childDetail;
    if (state.childBusy && !isObject(detail)) {
      host.appendChild(node("p", "wf-card-note", "Opening that subagent chat…"));
      return;
    }
    if (state.childError) host.appendChild(node("p", "wf-card-error", state.childError));
    if (!isObject(detail)) return;
    const count = childContextCount(detail, childSummary(state.childDetailId));
    const pending = Array.isArray(state.childPending) ? state.childPending : [];
    const head = node("div", "wf-panel-head");
    head.appendChild(node("span", "wf-label", childIdentity(childSummary(state.childDetailId), detail).label + " · " + titleOf(detail)));
    const open = button("wf-btn ghost", pending.length ? "Open conversation to answer" : "Open full conversation");
    open.onclick = function() {
      openSession(state.childDetailId);
    };
    head.appendChild(open);
    host.appendChild(head);
    const job = workerJobNode(detail.job);
    if (job) host.appendChild(job);
    host.appendChild(node("p", "wf-card-note", childStatusText(detail, count) + (state.childPartial ? " · streaming" : "") + (pending.length ? " · waiting for your answer" : "")));
    if (state.childBusy) host.appendChild(node("p", "wf-card-note", "Refreshing that subagent chat…"));
    if (pending.length) host.appendChild(node(
      "p",
      "wf-card-note",
      "This subagent chat is waiting for your answer; open it to answer without importing the question here."
    ));
    const list = childMessages(detail, count);
    if (!list.length && !state.childPartial) {
      host.appendChild(node("p", "wf-empty", count ? "No message beyond the " + count + " imported context message" + (count === 1 ? "" : "s") + " has been recorded in this child chat yet." : "This child chat has no recorded messages yet."));
      return;
    }
    for (const message of list) host.appendChild(childMessageNode(message));
    if (state.childPartial) host.appendChild(streamingNode(state.childPartial));
  }

  // bridge-ui/src/thread/trajectory.js
  function trajectoryBody() {
    if (el.trajectoryBody && el.trajectoryPanel && el.trajectoryPanel.parentNode === el.context) return el.trajectoryBody;
    if (!el.context) return null;
    const panel = node("div", "wf-panel");
    const head = node("div", "wf-panel-head");
    const tab = button("wf-btn ghost", "Trajectory");
    tab.setAttribute("aria-pressed", "true");
    tab.onclick = function() {
      setTrajectoryFocus(null);
    };
    head.appendChild(tab);
    const close = button("wf-link", "Close");
    close.onclick = function() {
      setTrajectoryFocus(null);
    };
    head.appendChild(close);
    panel.appendChild(head);
    const body = node("div", "wf-steps");
    panel.appendChild(body);
    el.context.appendChild(panel);
    el.trajectoryPanel = panel;
    el.trajectoryBody = body;
    return body;
  }
  function dropTrajectoryPanel() {
    if (el.trajectoryPanel && el.trajectoryPanel.parentNode === el.context) el.context.removeChild(el.trajectoryPanel);
    el.trajectoryPanel = null;
    el.trajectoryBody = null;
    if (el.workerPanel && el.workerPanel.parentNode === el.context) el.context.insertBefore(el.workerPanel, el.context.firstChild);
  }
  function placeContextPanelFirst(panel) {
    if (panel && el.context && panel.parentNode === el.context && el.context.firstChild !== panel) {
      el.context.insertBefore(panel, el.context.firstChild);
    }
  }
  function focusIsLive(focus) {
    return !!(focus && focus.live && state.turn && "turn:" + text(state.turn.id || "") === focus.id);
  }
  function focusSteps(focus) {
    if (!focus) return [];
    if (focusIsLive(focus)) return Array.isArray(state.turn.trajectory) ? state.turn.trajectory.filter(isObject) : [];
    return Array.isArray(focus.steps) ? focus.steps : [];
  }
  function renderTrajectoryPanel(options) {
    const focus = state.trajectoryFocus;
    const body = el.trajectoryBody;
    if (!focus || !body) return;
    const live = focusIsLive(focus);
    const steps = focusSteps(focus);
    const keep = options && options.keepScroll && el.context ? el.context.scrollTop : 0;
    clear(body);
    body.appendChild(node(
      "p",
      "wf-card-note",
      "Recorded by the bridge for " + (focus.label ? focus.label + " · " : "") + steps.length + (steps.length === 1 ? " step" : " steps") + (live ? " · still running, refreshing with the conversation" : "") + ". A step is a tool or agent event from this conversation; a child chat is shown only where the record carries one, and nothing is reconstructed here."
    ));
    const job = focus.sessionId === state.activeId ? workerJobNode(state.session && state.session.job) : null;
    if (job) body.appendChild(job);
    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index];
      body.appendChild(stepNode(step, focus.id + "#" + text(step.id || index)));
      const child = stepChildChat(step);
      if (!child) {
        body.appendChild(node(
          "p",
          "wf-card-note",
          "Tool event details only — this step reports no child chat, so no child transcript is shown."
        ));
        continue;
      }
      body.appendChild(node(
        "p",
        "wf-card-note",
        "Child chat recorded on this step (" + child.field + "), shown exactly as reported."
      ));
      const list = node("div", "wf-steps");
      for (const entry of child.list) list.appendChild(childChatNode(entry));
      body.appendChild(list);
    }
    if (keep && el.context) el.context.scrollTop = keep;
  }
  function refreshLiveTrajectory() {
    const focus = state.trajectoryFocus;
    if (!focus || !focus.live && !isObject(state.session && state.session.job)) return;
    if (!el.trajectoryBody || !el.trajectoryPanel || el.trajectoryPanel.parentNode !== el.context) return;
    if (focusIsLive(focus)) focus.steps = focusSteps(focus);
    renderTrajectoryPanel({ keepScroll: true });
  }
  function setTrajectoryFocus(focus) {
    state.trajectoryFocus = focus || null;
    if (!state.trajectoryFocus) {
      dropTrajectoryPanel();
      renderThread();
      return;
    }
    if (trajectoryBody()) {
      setContext(true);
      renderTrajectoryPanel();
      placeContextPanelFirst(el.trajectoryPanel);
      if (el.context) el.context.scrollTop = 0;
    }
    renderThread();
  }
  function trajectoryPill(focusId, steps, label) {
    const active = !!(state.trajectoryFocus && state.trajectoryFocus.id === focusId);
    const pill = button("wf-btn ghost", label);
    pill.setAttribute("aria-pressed", active ? "true" : "false");
    pill.onclick = function() {
      const next = active ? null : {
        id: focusId,
        steps,
        label,
        sessionId: state.activeId
      };
      pill.setAttribute("aria-pressed", next ? "true" : "false");
      setTrajectoryFocus(next);
    };
    return pill;
  }

  // bridge-ui/src/thread/live-view.js
  function liveRoute(turn) {
    const requested = isObject(turn.requested) ? turn.requested : null;
    const requestedProvider = text(requested && requested.provider || turn.requestedProvider).trim();
    const requestedModel = text(requested && requested.model || turn.requestedModel).trim();
    const effectiveProvider = text(turn.provider).trim();
    const effectiveModel = text(turn.model).trim();
    const reason = text(turn.routing || turn.routingReason).trim();
    const evidence = [];
    if (requestedProvider || requestedModel) evidence.push("requested " + [requestedProvider, requestedModel].filter(Boolean).join(" "));
    if (effectiveProvider || effectiveModel) evidence.push("effective " + [effectiveProvider, effectiveModel].filter(Boolean).join(" "));
    if (reason) evidence.push("routing: " + reason.slice(0, 160));
    const requestedShort = /^auto$/i.test(requestedProvider) ? "Auto" : modelShortLabel(requestedProvider, requestedModel) || requestedProvider;
    const effectiveShort = modelShortLabel(effectiveProvider, effectiveModel) || effectiveProvider;
    let label = requestedShort;
    if (effectiveShort && (!label || effectiveShort.toLowerCase() !== label.toLowerCase())) {
      label = label ? label + " · " + effectiveShort : effectiveShort;
    }
    return { label, title: evidence.join(" · ") };
  }
  function liveTimeNode(at) {
    const span = node("span", "wf-live-time");
    span.setAttribute("data-wf-at", String(at));
    span.textContent = age(at) + " ago";
    return span;
  }
  function liveRowNode(event, tag, verbose) {
    const row = event.row;
    const item = node(tag || "li", "wf-live-row");
    item.setAttribute("data-state", liveStateOf(row));
    if (row.phase) item.setAttribute("data-phase", row.phase);
    item.appendChild(node("span", "wf-live-dot"));
    const label = node("span", "wf-live-tool", liveRowLabel(row));
    if (row.tool) label.setAttribute("title", "Reported tool: " + row.tool + (row.toolId ? " (" + row.toolId + ")" : ""));
    item.appendChild(label);
    if (verbose && row.toolId) item.appendChild(node("span", "wf-live-id", "id " + row.toolId));
    if (liveIsSubagent(row)) item.appendChild(node("span", "wf-live-chip", "subagent"));
    const stateWord = liveStatusWord(row);
    if (stateWord && stateWord.toLowerCase() !== liveRowLabel(row).toLowerCase()) {
      item.appendChild(node("span", "wf-live-state", stateWord));
    }
    const badge = usageBadge(row.providerUsage);
    if (badge) item.appendChild(badge);
    if (row.model) item.appendChild(node("span", "wf-live-model", modelShortLabel("", row.model)));
    const child = childSessionChip(row);
    if (child) item.appendChild(child);
    if (isNumber(row.at)) item.appendChild(liveTimeNode(row.at));
    return item;
  }
  function liveHistoryRow(event, turnKey) {
    const row = event.row;
    const item = node("div", "wf-live-event");
    item.setAttribute("data-state", liveStateOf(row));
    item.appendChild(liveRowNode(event, "div", true));
    const hasDetail = !!(row.summary || row.detail || row.parentId);
    if (!hasDetail) return item;
    const key = turnKey + "#" + liveEventKey(event);
    const details = node("details", "wf-live-detail");
    details.open = state.liveRowOpen[key] === true;
    details.addEventListener("toggle", function() {
      state.liveRowOpen[key] = details.open === true;
    });
    details.appendChild(node("summary", null, row.parentId ? "Subagent detail" : "Reported detail"));
    if (row.summary) details.appendChild(node("p", "wf-live-summary", row.summary));
    if (row.detail) {
      const body = node("div", "wf-live-detail-body");
      renderRich(body, row.detail);
      details.appendChild(body);
    }
    if (row.parentId) details.appendChild(node("p", "wf-live-parent", "Reported by " + row.parentId));
    item.appendChild(details);
    return item;
  }
  function liveEmptyNote(turn) {
    if (turnWaiting(turn)) return "Waiting for your answer.";
    const progress = liveLastProgress(turn);
    if (isNumber(progress)) return "Last progress " + age(progress) + " ago · no tool event reported yet.";
    return "No activity reported yet. Providers that stream no tool lifecycle show nothing further here.";
  }
  function liveActivityNode(turn) {
    const wrap = node("div", "wf-live");
    const turnKey = text(turn.id || "") || "turn";
    wrap.setAttribute("data-live-turn", turnKey);
    wrap.setAttribute("data-live-state", turnWaiting(turn) ? "waiting" : "running");
    const head = node("div", "wf-live-head");
    head.appendChild(node("span", "wf-live-title", "Turn · " + (turnWaiting(turn) ? "waiting for your answer" : text(turn.status || "running"))));
    const route = liveRoute(turn);
    if (route.label) {
      const routeNode = node("span", "wf-live-route", route.label);
      if (route.title) {
        routeNode.setAttribute("title", route.title);
        routeNode.setAttribute("aria-label", route.title);
      }
      head.appendChild(routeNode);
    }
    const turnUsage = lastProviderUsage(Array.isArray(turn.trajectory) ? turn.trajectory : []);
    const turnBadge = usageBadge(turnUsage);
    if (turnBadge) head.appendChild(turnBadge);
    const progress = liveLastProgress(turn);
    if (isNumber(progress)) {
      const stamp = liveTimeNode(progress);
      stamp.className = "wf-live-progress";
      head.appendChild(node("span", "wf-live-progress-label", "last progress "));
      head.appendChild(stamp);
    }
    const detailsLink = button("wf-link wf-live-open", "Details");
    detailsLink.setAttribute("aria-label", "Open the recorded trajectory for this turn in the Context panel");
    detailsLink.onclick = function() {
      setTrajectoryFocus({ id: "turn:" + turnKey, steps: [], label: "this turn", sessionId: state.activeId, live: true });
    };
    head.appendChild(detailsLink);
    wrap.appendChild(head);
    const events = liveEvents(turn);
    const visible = compactLive(events);
    if (!visible.length) {
      wrap.appendChild(node("p", "wf-live-empty", liveEmptyNote(turn)));
      return wrap;
    }
    const list = node("ol", "wf-live-rows");
    for (const event of visible.slice(-LIVE_ROW_LIMIT)) list.appendChild(liveRowNode(event));
    wrap.appendChild(list);
    const more = node("details", "wf-live-more");
    more.open = state.liveOpen[turnKey] === true;
    more.addEventListener("toggle", function() {
      state.liveOpen[turnKey] = more.open === true;
    });
    more.appendChild(node("summary", "wf-live-more-summary", "Activity history"));
    const log = node("div", "wf-live-log");
    log.setAttribute("data-live-log", turnKey);
    log.setAttribute("tabindex", "0");
    log.addEventListener("scroll", function() {
      state.liveScroll[turnKey] = log.scrollTop;
    });
    const bounded = events.length > LIVE_LOG_LIMIT ? events.slice(-LIVE_LOG_LIMIT) : events;
    if (bounded.length < events.length) {
      log.appendChild(node("p", "wf-live-note", events.length - bounded.length + " earlier events are outside the bounded window."));
    }
    for (const row of bounded) log.appendChild(liveHistoryRow(row, turnKey));
    more.appendChild(log);
    wrap.appendChild(more);
    wrap.liveLog = log;
    wrap.liveTurnKey = turnKey;
    return wrap;
  }
  function restoreLiveLog(host) {
    if (!host || !host.liveLog) return;
    const log = host.liveLog;
    const turnKey = host.liveTurnKey;
    const run = function() {
      log.scrollTop = state.liveScroll[turnKey] || 0;
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else run();
  }
  function refreshLiveTimes() {
    if (!document.querySelectorAll) return;
    const nodes = document.querySelectorAll("[data-wf-at]");
    for (const element of nodes) {
      if (!element || !element.closest || !element.closest(".wf-live")) continue;
      const at = Number(element.getAttribute && element.getAttribute("data-wf-at"));
      if (isNumber(at)) element.textContent = age(at) + " ago";
    }
  }

  // bridge-ui/src/native/handoff.js
  function nativePanelBody() {
    if (el.nativeBody && el.nativePanel && el.nativePanel.parentNode === el.context) return el.nativeBody;
    if (!el.context) return null;
    const panel = node("div", "wf-panel");
    const head = node("div", "wf-panel-head");
    head.appendChild(node("span", "wf-label", "Native local session"));
    panel.appendChild(head);
    const body = node("div");
    panel.appendChild(body);
    el.context.appendChild(panel);
    el.nativePanel = panel;
    el.nativeBody = body;
    return body;
  }
  function handoffKey(provider, id) {
    return provider + ":" + id;
  }
  function handoffErrorText(error) {
    if (error && (error.status === 404 || error.status === 405)) {
      return "This bridge build does not expose the handoff route yet, so nothing was recorded.";
    }
    if (error && error.status === 409) return "The bridge refused the handoff · " + errorText(error);
    return "Handoff failed · " + errorText(error);
  }
  function nativeActionBusy() {
    return !state.session || state.session.id !== state.activeId || !!state.turn || state.sending || state.handoffBusy || state.reclaimBusy;
  }
  async function requestHandoff(provider, id) {
    if (!state.activeId || nativeActionBusy() || !hasNativeHandle(provider, id)) return;
    const sessionId = state.activeId, seq = state.openSeq;
    const current = function() {
      return state.activeId === sessionId && state.openSeq === seq;
    };
    const key = handoffKey(provider, id);
    state.handoffBusy = true;
    state.handoffError[key] = "";
    render();
    try {
      const out = await api(
        "/sessions/" + encodeURIComponent(sessionId) + "/handoff",
        { method: "POST", body: { provider } }
      );
      if (!current()) return;
      const accepted = out && out.session;
      const matched = accepted && normaliseNativeSessions(accepted.nativeSessions).some(function(entry) {
        return nativeEntryProvider(entry) === provider && nativeEntryId(entry) === id;
      });
      if (!accepted || accepted.id !== sessionId || accepted.nativeControl !== "external" || accepted.activeTurn || accepted.turn || out.storeError || !matched) {
        throw new Error("The bridge did not confirm a saved handoff for this native session. Refresh before continuing.");
      }
      state.handoff[key] = true;
      applyPayload(out, { keepScroll: true });
    } catch (error) {
      if (!current()) return;
      if (isAuthError(error)) {
        markAuthStale();
        return;
      }
      state.handoffError[key] = handoffErrorText(error);
    } finally {
      state.handoffBusy = false;
      render();
    }
  }
  async function requestReclaim() {
    if (!state.activeId || nativeActionBusy()) return;
    const sessionId = state.activeId, seq = state.openSeq;
    const current = function() {
      return state.activeId === sessionId && state.openSeq === seq;
    };
    state.reclaimBusy = true;
    state.reclaimError = "";
    render();
    try {
      const out = await api("/sessions/" + encodeURIComponent(sessionId) + "/reclaim", { method: "POST" });
      if (!current()) return;
      if (!out || !out.session || out.session.id !== sessionId || out.session.nativeControl !== "dashboard" || out.storeError) {
        throw new Error("The bridge did not confirm a saved dashboard checkpoint. Refresh before continuing.");
      }
      state.handoff = {};
      applyPayload(out, { keepScroll: true });
    } catch (error) {
      if (!current()) return;
      if (isAuthError(error)) {
        markAuthStale();
        return;
      }
      state.reclaimError = error && (error.status === 404 || error.status === 405) ? "This bridge build does not expose the reclaim route yet, so the checkpoint was not started." : "Reclaim failed · " + errorText(error);
    } finally {
      state.reclaimBusy = false;
      render();
    }
  }
  function renderNativeContinuation() {
    if (!el.actionHost) return;
    let box = document.getElementById("wf-native-continuation");
    if (!box) {
      box = node("div");
      box.id = "wf-native-continuation";
      box.onclick = function(event) {
        event.stopPropagation();
      };
      el.actionHost.appendChild(box);
    }
    clear(box);
    box.hidden = !state.activeId;
    if (!state.activeId) return;
    box.appendChild(node("div", "wf-menu-head", "Continue in a native app"));
    box.appendChild(node("p", "wf-card-note", "Prior cockpit instructions remain. Native tools and permissions may differ; external messages are not synced back."));
    let offered = false;
    nativeSessions().forEach(function(entry) {
      const provider = nativeEntryProvider(entry), id = nativeEntryId(entry);
      if (!id || !resumeCommand(provider, id)) return;
      offered = true;
      box.appendChild(handoffRow(provider, id, true));
    });
    if (!offered) box.appendChild(node(
      "p",
      "wf-card-note",
      "Unavailable: no verified Codex or Claude session is linked to this conversation."
    ));
    if (nativeActionBusy()) box.appendChild(node("p", "wf-card-note", "Finish the active operation before continuing in a native app."));
    if (externalControl()) {
      const reclaim = button("wf-btn ghost wf-menu-item", "Start new dashboard checkpoint");
      reclaim.setAttribute("role", "menuitem");
      reclaim.disabled = nativeActionBusy();
      reclaim.onclick = requestReclaim;
      box.appendChild(reclaim);
      box.appendChild(node("p", "wf-card-note", "External messages are not synced here. A new checkpoint uses this dashboard history and clears its native links."));
      if (state.reclaimError) box.appendChild(node("p", "wf-card-error", state.reclaimError));
    }
  }
  function handoffRow(provider, id, compact) {
    const box = node("div", compact ? "" : "wf-step");
    const sessionId = state.activeId, seq = state.openSeq;
    const usable = function() {
      return state.activeId === sessionId && state.openSeq === seq && !nativeActionBusy() && hasNativeHandle(provider, id);
    };
    if (!compact) box.appendChild(node("div", "wf-msg-head", provider === "codex" ? "Codex" : "Claude"));
    const handle = nativeSessions().find(function(entry) {
      return nativeEntryProvider(entry) === provider && nativeEntryId(entry) === id;
    });
    const legacy = provider === "codex" && handle && /^native-v([1-6])(?:\.|$)/.exec(text(handle.policy));
    if (legacy) {
      const warning = node("p", "wf-card-note", "Legacy Codex task (v" + legacy[1] + "): its blanket developer restriction persists, and dashboard history was imported as one prompt. Opening Codex does not clear that restriction. Start a clean Codex task with a handoff summary.");
      warning.setAttribute("data-native-legacy-warning", "true");
      box.appendChild(warning);
    }
    const key = handoffKey(provider, id);
    const cls = compact ? "wf-btn ghost wf-menu-item" : "wf-btn ghost";
    if (!externalControl()) {
      const action = button(cls, provider === "codex" ? "Open in Codex…" : "Continue in Claude Code…");
      action.setAttribute("role", compact ? "menuitem" : "button");
      action.disabled = nativeActionBusy();
      action.onclick = function() {
        if (usable()) requestHandoff(provider, id);
      };
      box.appendChild(action);
      if (state.handoffError[key]) box.appendChild(node("p", "wf-card-error", state.handoffError[key]));
      box.appendChild(node("p", "wf-card-note", provider === "codex" ? "First save the handoff and pause Wayfarer sending; then open the verified thread link." : "Save the handoff, then copy a CLI resume command. Claude desktop continuation is not available."));
      return box;
    }
    const link = deepLink(provider, id);
    if (link) {
      const anchor = node("a", cls, "Open in Codex");
      anchor.setAttribute("role", compact ? "menuitem" : "link");
      anchor.setAttribute("aria-disabled", nativeActionBusy() ? "true" : "false");
      if (!nativeActionBusy()) anchor.setAttribute("href", link);
      anchor.onclick = function(event) {
        if (!usable() || !externalControl()) event.preventDefault();
      };
      box.appendChild(anchor);
      box.appendChild(node("p", "wf-card-note", "Handoff saved. Opens the linked Codex thread; desktop visibility is not verified here."));
    } else {
      const command = resumeCommand(provider, id);
      box.appendChild(node("code", null, command));
      const copy = button(cls, "Copy Claude Code resume command");
      copy.setAttribute("role", compact ? "menuitem" : "button");
      copy.disabled = nativeActionBusy();
      copy.onclick = async function() {
        if (!usable() || !externalControl()) return;
        try {
          await navigator.clipboard.writeText(command);
          copy.textContent = "Copied";
        } catch {
          copy.textContent = "Copy blocked — select the command above";
        }
      };
      box.appendChild(copy);
      box.appendChild(node("p", "wf-card-note", "Run this command in your terminal to continue in Claude Code. No desktop link or launcher is available."));
    }
    return box;
  }
  function handoffBlock(list) {
    const box = node("div");
    let offered = false;
    for (const entry of list) {
      const provider = nativeEntryProvider(entry);
      const id = nativeEntryId(entry);
      if (!id || !resumeCommand(provider, id)) continue;
      offered = true;
      box.appendChild(handoffRow(provider, id));
    }
    if (!offered) {
      box.appendChild(node(
        "p",
        "wf-empty",
        "No provider session with a known handoff has been reported for this conversation yet."
      ));
    }
    box.appendChild(node(
      "p",
      "wf-card-note",
      "A handoff hands this conversation to the provider's own session and stops the dashboard from sending turns until you reclaim it. Nothing is launched from this page."
    ));
    return box;
  }
  function reclaimBlock() {
    const box = node("div", "wf-step");
    box.appendChild(node("div", "wf-msg-head", "Controlled outside the dashboard · " + (nativeControl() || "external")));
    box.appendChild(node(
      "p",
      "wf-card-note",
      "The provider owns this conversation now, so the dashboard will not send turns. Messages written in the provider's own session are not imported into this history."
    ));
    const reclaim = button("wf-btn ghost", "Start new dashboard checkpoint");
    reclaim.disabled = nativeActionBusy();
    reclaim.onclick = function() {
      requestReclaim();
    };
    box.appendChild(reclaim);
    box.appendChild(node(
      "p",
      "wf-card-note",
      "Reclaiming clears the native handles and starts a fresh checkpoint from the dashboard history shown here. It stops nothing that is running elsewhere."
    ));
    if (text(state.reclaimError)) box.appendChild(node("p", "wf-card-error", text(state.reclaimError)));
    return box;
  }
  function renderNativeSessions2() {
    const body = nativePanelBody();
    if (!body) return;
    clear(body);
    const meta2 = nativeMeta();
    const list = nativeSessions();
    body.appendChild(node(
      "p",
      "wf-card-note",
      "The provider's own local session, exactly as the bridge reported it. Desktop visibility of that session is unverified from here, so this panel only shows, copies and hands off — it opens nothing by itself and invents no URL."
    ));
    const last = text(meta2.lastMessageId).trim();
    body.appendChild(node(
      "p",
      "wf-card-note",
      last ? "Last message id: " + last : "Last message id: not reported for this conversation."
    ));
    if (!list.length) {
      body.appendChild(node("p", "wf-empty", "No native session has been reported for this conversation yet."));
    }
    for (const entry of list) {
      const provider = nativeEntryProvider(entry);
      const reported = nativeEntryReported(entry);
      const id = nativeEntryId(entry);
      const card = node("div", "wf-step");
      const facts = node("dl");
      facts.appendChild(node("dt", null, "provider"));
      facts.appendChild(node("dd", null, provider || "reported"));
      facts.appendChild(node("dt", null, "native id"));
      facts.appendChild(node("dd", null, reported || "not reported"));
      if (text(entry.cwd)) {
        facts.appendChild(node("dt", null, "cwd"));
        facts.appendChild(node("dd", null, text(entry.cwd)));
      }
      if (isNumber(entry.updatedAt)) {
        facts.appendChild(node("dt", null, "updated"));
        facts.appendChild(node("dd", null, clock(entry.updatedAt)));
      }
      const command = resumeCommand(provider, id);
      facts.appendChild(node("dt", null, "resume"));
      if (command) {
        const cell = node("dd");
        cell.appendChild(node("code", null, command));
        cell.appendChild(textNode(" "));
        cell.appendChild(copyAction(button("wf-link", "Copy"), command, "Copy", "Copy blocked — select the command"));
        facts.appendChild(cell);
      } else {
        facts.appendChild(node("dd", null, id ? "no command: the id is not a UUID or an alphanumeric-dash id" : "no command: no native id reported"));
      }
      card.appendChild(facts);
      body.appendChild(card);
    }
    body.appendChild(handoffBlock(list));
    if (externalControl()) body.appendChild(reclaimBlock());
  }

  // bridge-ui/src/session/actions.js
  async function createSession(fields) {
    const body = {};
    if (fields && fields.title) body.title = fields.title;
    if (fields && fields.projectId) body.projectId = fields.projectId;
    const out = await api("/sessions", { method: "POST", body });
    return out.session || null;
  }
  async function updateSession(id, fields) {
    if (!id) return null;
    const body = {};
    for (const key of Object.keys(fields)) if (fields[key] !== void 0) body[key] = fields[key];
    try {
      const out = await api("/sessions/" + encodeURIComponent(id), { method: "PATCH", body });
      return out.session || null;
    } catch (error) {
      if (error.status === 404 || error.status === 405 || error.code === "method_not_allowed" || error.code === "chat_not_found") {
        const retry = await api("/sessions/" + encodeURIComponent(id), { method: "POST", body });
        return retry.session || null;
      }
      throw error;
    }
  }
  async function newChat() {
    if (state.creatingChat) return;
    state.creatingChat = true;
    el.newChat.disabled = true;
    const sourceSeq = state.openSeq;
    try {
      const session = await createSession({ title: "", projectId: state.activeProject || null });
      if (!session || !session.id) throw ApiError("The bridge created no session id.", 0, "create_failed");
      if (sourceSeq === state.openSeq) {
        persistDraftNow();
        await openSession(text(session.id));
        if (state.activeId === text(session.id)) focusComposerWhenReady();
      }
      loadSessions();
    } catch (error) {
      if (isAuthError(error)) {
        markAuthStale();
        return;
      }
      if (isUnavailable(error)) {
        markUnavailable("This bridge build does not expose the conversation API yet.");
        return;
      }
      noteError("Could not create a conversation · " + errorText(error));
    } finally {
      state.creatingChat = false;
      el.newChat.disabled = false;
    }
  }
  function focusComposerWhenReady() {
    clearTimeout(state.focusTimer);
    state.focusTimer = setTimeout(function() {
      state.focusTimer = null;
      if (state.view !== "wayfarer") return;
      if (!el.input || el.input.disabled || typeof el.input.focus !== "function") return;
      el.input.focus();
    }, 0);
  }
  async function renameActive() {
    const meta2 = activeMeta();
    if (!state.activeId || !meta2) return;
    let next = window.prompt("Rename this conversation", titleOf(meta2));
    if (next === null) return;
    next = next.trim();
    if (!next || next === titleOf(meta2)) return;
    await runSessionUpdate(state.activeId, { title: next });
  }
  async function renameSession(id) {
    const session = findSession(id);
    if (!session) return;
    let next = window.prompt("Rename this conversation", titleOf(session));
    if (next === null) return;
    next = next.trim();
    if (!next || next === titleOf(session)) return;
    await runSessionUpdate(id, { title: next }, "Renamed");
  }
  async function runSessionUpdate(id, fields, success) {
    try {
      const session = await updateSession(id, fields);
      if (id === state.activeId) applySession(session || state.session);
      else {
        const known = findSession(id);
        if (known) for (const key of Object.keys(fields)) known[key] = fields[key];
        render();
      }
      if (success) setStatus("", success);
      loadSessions();
    } catch (error) {
      if (isAuthError(error)) {
        markAuthStale();
        return;
      }
      if (isUnavailable(error)) {
        markUnavailable("This bridge build does not expose the conversation API yet.");
        return;
      }
      noteError("Update refused · " + errorText(error));
    }
  }
  async function clearActive() {
    const meta2 = activeMeta();
    if (!state.activeId) return;
    if (!window.confirm('Clear "' + titleOf(meta2) + '"? Every message in this conversation is deleted on the server; other conversations are untouched.')) return;
    try {
      const out = await api("/sessions/" + encodeURIComponent(state.activeId) + "/clear", { method: "POST", body: {} });
      state.turn = null;
      state.pending = [];
      state.partial = "";
      applySession(out.session || null);
      setStatus("", "Conversation cleared · only this conversation was reset");
      loadSessions();
    } catch (error) {
      if (isAuthError(error)) {
        markAuthStale();
        return;
      }
      noteError("Clear refused · " + errorText(error));
    }
  }
  async function cancelTurn() {
    if (!state.activeId || !state.turn) return;
    try {
      const out = await api("/sessions/" + encodeURIComponent(state.activeId) + "/cancel", { method: "POST", body: {} });
      applySession(out.session || null);
      setStatus("", "Cancellation requested · the server reports the final turn state");
      loadSessions();
    } catch (error) {
      if (isAuthError(error)) {
        markAuthStale();
        return;
      }
      noteError("Cancel refused · " + errorText(error));
    }
  }
  async function branchFrom(messageId) {
    if (!state.activeId) return;
    if (state.turn) {
      noteError("Stop the running turn before branching.");
      return;
    }
    const target = text(messageId).trim() || lastMessageId();
    if (!target) {
      noteError("Branching needs a message to branch from · this conversation has none yet.");
      return;
    }
    try {
      const out = await api("/sessions/" + encodeURIComponent(state.activeId) + "/branch", { method: "POST", body: { messageId: target } });
      const session = out.session || null;
      if (session && session.id) {
        state.session = session;
        state.activeId = text(session.id);
        state.viewGen += 1;
        state.turn = null;
        state.pending = [];
        state.partial = "";
        store(KEY_SESSION, state.activeId);
        el.input.value = getDraft(state.activeId);
        autosize();
        render();
      }
      setStatus("", "Branched · the source conversation keeps its full history");
      loadSessions();
    } catch (error) {
      if (isAuthError(error)) {
        markAuthStale();
        return;
      }
      noteError("Branch refused · " + errorText(error));
    }
  }
  function startNewChat() {
    persistDraftNow();
    if (state.view === "native") setView("wayfarer");
    newChat();
  }

  // bridge-ui/src/sidebar/move.js
  function sessionProjectId(id) {
    const known = findSession(id);
    if (known) return known.projectId ? text(known.projectId) : null;
    if (id && id === state.activeId && state.session) return state.session.projectId ? text(state.session.projectId) : null;
    return null;
  }
  function moveBlocked(id) {
    if (state.moveBusy) return true;
    const target = text(id) || state.activeId;
    if (!target) return true;
    if (target === state.activeId) {
      return !!state.turn || Array.isArray(state.pending) && state.pending.length > 0 || turnWaiting(state.turn) || !!steerPending();
    }
    const known = findSession(target);
    return !!(known && isNumber(known.pending) && known.pending > 0);
  }
  function moveBlockedNote() {
    return "Move is off while this conversation is running or waiting for an answer.";
  }
  function projectChooser(sessionId, close) {
    const current = sessionProjectId(sessionId);
    const box = node("div", "wf-project-picker");
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", "Move to project");
    const options = [];
    for (const project of state.projects) {
      if (!project || !project.id) continue;
      options.push({ id: text(project.id), name: text(project.name || project.title || project.id) });
      if (options.length >= PROJECT_MOVE_LIMIT) break;
    }
    for (const option of options) {
      const pick = button("wf-btn ghost wf-move-option", option.name);
      pick.setAttribute("data-wf-project", option.id);
      pick.setAttribute("aria-pressed", current === option.id ? "true" : "false");
      pick.onclick = /* @__PURE__ */ (function(id) {
        return function(event) {
          event.preventDefault();
          event.stopPropagation();
          close();
          moveSessionToProject(sessionId, id);
        };
      })(option.id);
      box.appendChild(pick);
    }
    const none = button("wf-btn ghost wf-move-option", "No project");
    none.setAttribute("data-wf-project", "");
    none.setAttribute("aria-pressed", current ? "false" : "true");
    none.onclick = function(event) {
      event.preventDefault();
      event.stopPropagation();
      close();
      moveSessionToProject(sessionId, null);
    };
    box.appendChild(none);
    if (!options.length) {
      box.appendChild(node("p", "wf-move-note", state.projectsSupported ? "No projects yet · the conversation can still be moved to no project." : "No project registry reported by this bridge yet."));
    }
    return box;
  }
  function moveItem(opened, id) {
    const item = button("wf-btn ghost wf-menu-item", "Move to project");
    item.setAttribute("role", "menuitem");
    item.setAttribute("aria-haspopup", "true");
    item.setAttribute("aria-expanded", opened ? "true" : "false");
    item.setAttribute("data-wf-action", "move");
    const blocked = moveBlocked(id);
    item.disabled = blocked;
    item.title = blocked ? moveBlockedNote() : "Move to another project";
    item.onclick = function(event) {
      event.preventDefault();
      event.stopPropagation();
      state.rowMoveOpen = opened ? null : text(id);
      renderSessions();
      if (!opened) {
        const chooser = document.querySelector(".wf-row-menu .wf-project-picker .wf-move-option");
        if (chooser && typeof chooser.focus === "function") chooser.focus();
      }
    };
    item.addEventListener("focus", function() {
      const menu = item.closest ? item.closest(".wf-row-menu") : null;
      if (menu) state.rowMenuFocus = Array.prototype.indexOf.call(menu.querySelectorAll(".wf-menu-item"), item);
    });
    return item;
  }
  async function moveSessionToProject(id, projectId) {
    const target = text(id);
    if (!target || state.moveBusy) return;
    const next = projectId ? text(projectId) : null;
    if (sessionProjectId(target) === next) return;
    state.moveBusy = true;
    try {
      const session = await updateSession(target, { projectId: next });
      const written = session && Object.prototype.hasOwnProperty.call(session, "projectId") ? session.projectId ? text(session.projectId) : null : next;
      const known = findSession(target);
      if (known) known.projectId = written;
      if (target === state.activeId && state.session) state.session.projectId = written;
      render();
      if (memoryPaneOpen()) renderMemoryForm();
      setStatus("", written ? "Moved to " + projectName(written) : "Moved out of its project");
      loadSessions();
    } catch (error) {
      if (isAuthError(error)) {
        markAuthStale();
        return;
      }
      if (isUnavailable(error)) {
        markUnavailable("This bridge build does not expose the conversation API yet.");
        return;
      }
      noteError("Move refused · " + errorText(error));
    } finally {
      state.moveBusy = false;
    }
  }

  // bridge-ui/src/layout/popup.js
  function popupKeydown(event, root, closePopup, closePicker) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const active = document.activeElement;
    if (!root || !active || typeof root.contains !== "function" || !root.contains(active)) return;
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    const jump = event.key === "Home" ? "first" : event.key === "End" ? "last" : "";
    const picker = active.closest ? active.closest(".wf-project-picker") : null;
    if (picker) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closePicker();
        return;
      }
      const options = Array.prototype.slice.call(picker.querySelectorAll(".wf-move-option"));
      if (!options.length) return;
      let at = options.indexOf(active);
      if (at < 0) at = step > 0 ? -1 : 0;
      let next = null;
      if (step) next = options[(at + step + options.length) % options.length];
      else if (jump) next = jump === "first" ? options[0] : options[options.length - 1];
      if (!next) return;
      event.preventDefault();
      event.stopPropagation();
      if (typeof next.focus === "function") next.focus();
      return;
    }
    if (!step && !jump) return;
    const items = Array.prototype.slice.call(root.querySelectorAll(".wf-menu-item"));
    if (!items.length) return;
    let index = items.indexOf(active);
    if (index < 0) index = step > 0 ? -1 : 0;
    let target = null;
    if (step) target = items[(index + step + items.length) % items.length];
    else target = jump === "first" ? items[0] : items[items.length - 1];
    if (!target || typeof target.focus !== "function") return;
    event.preventDefault();
    event.stopPropagation();
    target.focus();
  }

  // bridge-ui/src/header/relay.js
  function openRelayDialog() {
    const sourceId = state.activeId, source = activeMeta();
    if (!sourceId || !source || source.relation === "subagent") return;
    const dialog = node("dialog", "wf-shortcuts wf-relay-dialog");
    dialog.id = "wf-relay-dialog";
    dialog.setAttribute("aria-labelledby", "wf-relay-title");
    const heading = node("h2", "", "Messages between chats");
    heading.id = "wf-relay-title";
    const close = button("wf-btn ghost", "Close");
    close.onclick = function() {
      dialog.close();
    };
    const head = node("div", "wf-relay-head");
    head.append(heading, close);
    dialog.appendChild(head);
    dialog.appendChild(node("p", "wf-relay-note", "From " + titleOf(source) + ". Only your message is shared. Busy chats queue it; each chat keeps its own permissions."));
    const label = node("label", "", "To");
    label.setAttribute("for", "wf-relay-target");
    const target = node("select");
    target.id = "wf-relay-target";
    for (const session of state.sessions) {
      if (session.id === sourceId || session.archived || session.relation === "subagent") continue;
      const option = node("option", "", titleOf(session));
      option.value = session.id;
      target.appendChild(option);
    }
    const messageLabel = node("label", "", "Message");
    messageLabel.setAttribute("for", "wf-relay-text");
    const input = node("textarea");
    input.id = "wf-relay-text";
    input.maxLength = 4e3;
    input.rows = 4;
    const draftKey2 = "wayfarer.relay." + sourceId;
    let pending = null;
    try {
      pending = JSON.parse(recall(draftKey2) || "null");
    } catch (_) {
    }
    if (pending && typeof pending.text === "string") {
      input.value = pending.text;
      target.value = pending.sessionId || "";
    }
    const sendButton = button("wf-btn primary", "Send message");
    sendButton.id = "wf-relay-send";
    const status = node("p", "wf-relay-note");
    status.id = "wf-relay-status";
    status.setAttribute("role", "status");
    const rows = node("div", "wf-relay-inbox");
    rows.id = "wf-relay-inbox";
    const refresh = button("wf-btn ghost", "Refresh delivery status");
    refresh.onclick = refreshInbox;
    dialog.append(label, target, messageLabel, input, sendButton, status, refresh, rows);
    let busy = false, timer = null;
    function sync() {
      sendButton.disabled = busy || !target.value || !input.value.trim();
    }
    function saveDraft() {
      if (!pending || pending.sessionId !== target.value || pending.text !== input.value.trim()) {
        pending = { sessionId: target.value, text: input.value.trim(), requestId: stableUuid() };
      }
      store(draftKey2, JSON.stringify(pending));
      sync();
    }
    input.oninput = saveDraft;
    target.onchange = saveDraft;
    async function refreshInbox() {
      clearTimeout(timer);
      try {
        const out = await api("/sessions/" + encodeURIComponent(sourceId) + "/inbox");
        if (!dialog.open) return;
        clear(rows);
        const items = Array.isArray(out.messages) ? out.messages : [];
        if (!items.length) rows.appendChild(node("p", "wf-relay-note", "No messages between chats yet."));
        for (const item of items.slice(0, 30)) {
          const otherId = item.sourceSessionId === sourceId ? item.targetSessionId : item.sourceSessionId;
          const other = findSession(otherId);
          const row = node("div", "wf-relay-receipt");
          row.appendChild(node("strong", "", (item.sourceSessionId === sourceId ? "To " : "From ") + (other ? titleOf(other) : "Another chat")));
          row.appendChild(node("span", "wf-relay-note", text(item.status)));
          row.appendChild(node("p", "", text(item.text)));
          const open = button("wf-btn ghost", "Open chat");
          open.onclick = /* @__PURE__ */ (function(id) {
            return function() {
              dialog.close();
              openSession(id);
            };
          })(otherId);
          row.appendChild(open);
          rows.appendChild(row);
        }
      } catch (error) {
        if (dialog.open) rows.textContent = "Delivery status unavailable · " + errorText(error);
      } finally {
        if (dialog.open) timer = setTimeout(refreshInbox, 5e3);
      }
    }
    sendButton.onclick = async function() {
      if (busy || !input.value.trim() || !target.value) return;
      saveDraft();
      const body = Object.assign({}, pending);
      busy = true;
      sync();
      input.disabled = true;
      target.disabled = true;
      status.textContent = "Sending…";
      try {
        const out = await api("/sessions/" + encodeURIComponent(sourceId) + "/relay", { method: "POST", body });
        if (!out.receipt || !out.receipt.id) throw new Error("No delivery receipt returned");
        status.textContent = "Message " + text(out.receipt.status) + ". A delivery receipt is not a completed reply.";
        input.value = "";
        pending = null;
        try {
          if (JSON.parse(recall(draftKey2) || "null")?.requestId === body.requestId) store(draftKey2, null);
        } catch (_) {
        }
        refreshInbox();
      } catch (error) {
        status.textContent = "Delivery not confirmed · " + errorText(error) + ". Your draft is saved; retry uses the same request ID.";
      } finally {
        busy = false;
        input.disabled = false;
        target.disabled = false;
        sync();
      }
    };
    dialog.addEventListener("close", function() {
      clearTimeout(timer);
      dialog.remove();
    });
    document.body.appendChild(dialog);
    dialog.showModal();
    sync();
    refreshInbox();
  }

  // bridge-ui/src/header/menu.js
  function headerMenuOpen() {
    return !!(el.actionHost && el.actionHost.hidden === false);
  }
  function closeHeaderMenu(restoreFocus) {
    if (!el.actionHost) return;
    const wasOpen = el.actionHost.hidden === false;
    closeHeaderMovePicker();
    el.actionHost.hidden = true;
    if (el.menuButton) el.menuButton.setAttribute("aria-expanded", "false");
    if (wasOpen && restoreFocus && el.menuButton) el.menuButton.focus();
  }
  function openHeaderMenu() {
    if (!el.actionHost || !el.menuButton || el.menuButton.disabled) return;
    el.actionHost.hidden = false;
    el.menuButton.setAttribute("aria-expanded", "true");
    const items = el.actionHost.querySelectorAll(".wf-menu-item");
    for (const item of items) if (!item.disabled) {
      item.focus();
      return;
    }
  }
  function toggleHeaderMenu() {
    if (headerMenuOpen()) closeHeaderMenu(true);
    else openHeaderMenu();
  }
  var headerMoveItem = null;
  var headerMovePicker = null;
  function closeHeaderMovePicker() {
    if (headerMovePicker) headerMovePicker.hidden = true;
    if (headerMoveItem) headerMoveItem.setAttribute("aria-expanded", "false");
  }
  function openHeaderMovePicker() {
    if (!headerMoveItem || !headerMovePicker) return;
    clear(headerMovePicker);
    headerMovePicker.appendChild(projectChooser(state.activeId, closeHeaderMenu));
    headerMovePicker.hidden = false;
    headerMoveItem.setAttribute("aria-expanded", "true");
    const option = headerMovePicker.querySelector(".wf-move-option");
    if (option && typeof option.focus === "function") option.focus();
  }
  function buildHeaderMove() {
    if (!el.actionHost || headerMoveItem) return;
    headerMoveItem = button("wf-btn ghost wf-menu-item", "Move to project");
    headerMoveItem.id = "wf-move";
    headerMoveItem.setAttribute("role", "menuitem");
    headerMoveItem.setAttribute("aria-haspopup", "true");
    headerMoveItem.setAttribute("aria-expanded", "false");
    headerMoveItem.setAttribute("data-wf-action", "move");
    headerMoveItem.onclick = function(event) {
      event.preventDefault();
      event.stopPropagation();
      if (headerMovePicker && headerMovePicker.hidden === false) closeHeaderMovePicker();
      else openHeaderMovePicker();
    };
    el.actionHost.appendChild(headerMoveItem);
    headerMovePicker = node("div", "wf-header-move-picker");
    headerMovePicker.hidden = true;
    el.actionHost.appendChild(headerMovePicker);
    el.actionHost.addEventListener("keydown", function(event) {
      popupKeydown(event, el.actionHost, function() {
        closeHeaderMenu(true);
      }, function() {
        closeHeaderMovePicker();
        if (headerMoveItem) headerMoveItem.focus();
      });
    });
  }
  var headerRelayItem = null;
  function buildHeaderRelay() {
    if (!el.actionHost || headerRelayItem) return;
    headerRelayItem = button("wf-btn ghost wf-menu-item", "Messages between chats");
    headerRelayItem.id = "wf-relay";
    headerRelayItem.setAttribute("role", "menuitem");
    headerRelayItem.setAttribute("aria-haspopup", "dialog");
    headerRelayItem.onclick = function() {
      closeHeaderMenu();
      openRelayDialog();
    };
    el.actionHost.appendChild(headerRelayItem);
  }

  // bridge-ui/src/header/header.js
  function renderCrumb2() {
    const current = activeMeta();
    const parentId = subagentParentId(current);
    if (el.parentBack) {
      el.parentBack.hidden = !parentId;
      const parent = findSession(parentId);
      el.parentBack.textContent = subagentParentId(parent) ? "← Parent chat" : "← Main chat";
      el.parentBack.setAttribute("title", parent ? "Back to " + titleOf(parent) : "Back to parent conversation");
      el.parentBack.setAttribute("aria-label", parent ? "Back to " + titleOf(parent) : "Back to parent conversation");
      el.parentBack.onclick = parentId ? function() {
        openSession(parentId);
      } : null;
    }
    if (el.title) el.title.textContent = parentId ? "Subagent chat" : "Conversations";
    if (!state.activeId) {
      el.crumb.textContent = "No conversation selected · pick one from the list or start a new one";
      return;
    }
    const meta2 = activeMeta() || {};
    const project = projectName(meta2.projectId);
    clear(el.crumb);
    if (project) {
      el.crumb.appendChild(node("strong", null, project));
      el.crumb.appendChild(node("span", null, " · "));
    }
    el.crumb.appendChild(node("span", null, titleOf(meta2) || "Conversation"));
    if (meta2.archived) el.crumb.appendChild(node("span", null, " · archived"));
  }
  function renderActions2() {
    const meta2 = activeMeta();
    const has = !!state.activeId;
    const busy = !!state.turn;
    if (headerRelayItem) headerRelayItem.disabled = !has || meta2 && meta2.relation === "subagent";
    el.pin.disabled = !has || busy;
    el.rename.disabled = !has || busy;
    el.archive.disabled = !has || busy;
    if (el.branch) el.branch.disabled = !has || busy || !lastMessageId();
    el.clear.disabled = !has || busy;
    if (headerMoveItem) {
      const moveOff = !has || moveBlocked(state.activeId);
      headerMoveItem.disabled = moveOff;
      headerMoveItem.title = moveOff ? moveBlockedNote() : "Move to another project";
      if (moveOff) closeHeaderMovePicker();
    }
    if (el.menuButton) {
      el.menuButton.disabled = !has;
      if (!has) closeHeaderMenu();
    }
    el.pin.setAttribute("aria-pressed", meta2 && meta2.pinned ? "true" : "false");
    el.pin.lastChild.textContent = meta2 && meta2.pinned ? "Unpin" : "Pin";
    el.archive.lastChild.textContent = meta2 && meta2.archived ? "Restore" : "Archive";
    const archiveIcon = el.archive.querySelector("use");
    if (archiveIcon) archiveIcon.setAttribute("href", meta2 && meta2.archived ? "#wf-i-restore" : "#wf-i-archive");
    el.cancel.hidden = !busy;
    renderNativeContinuation();
  }

  // bridge-ui/src/projects/projects.js
  function renderProjects2() {
    clear(el.projects);
    if (el.newProject) el.newProject.disabled = state.authStale || state.unavailable || !config.token;
    const counts = {};
    for (const session of state.sessions) {
      if (!session || session.archived || session.relation === "subagent") continue;
      const key = text(session.projectId) || "";
      counts[key] = (counts[key] || 0) + 1;
    }
    const all = node("button", "wf-project");
    all.type = "button";
    all.setAttribute("aria-pressed", state.activeProject ? "false" : "true");
    all.appendChild(icon("compass"));
    all.appendChild(node("span", null, "All conversations"));
    all.appendChild(node("span", "wf-count", String(state.sessions.filter(function(s) {
      return s && !s.archived && s.relation !== "subagent";
    }).length)));
    all.onclick = function() {
      selectProject(null);
    };
    el.projects.appendChild(all);
    if (!state.projects.length) {
      el.projects.appendChild(node("p", "wf-empty", state.projectsSupported ? "No projects yet" : "No project registry reported by this bridge yet."));
      return;
    }
    for (const project of state.projects) {
      if (!project || !project.id) continue;
      const row = node("button", "wf-project");
      row.type = "button";
      row.setAttribute("aria-pressed", state.activeProject === project.id ? "true" : "false");
      row.appendChild(icon("folder"));
      row.appendChild(node("span", null, text(project.name || project.title || project.id)));
      row.appendChild(node("span", "wf-count", String(counts[project.id] || 0)));
      row.onclick = /* @__PURE__ */ (function(id) {
        return function() {
          selectProject(id);
        };
      })(project.id);
      const projectRow = node("div", "wf-project-access-row");
      projectRow.appendChild(row);
      const access = button("wf-icon-button", "⋯");
      access.setAttribute("aria-label", "Development access for " + project.name);
      access.title = "Development access";
      access.hidden = state.capabilities.projectExecution !== true;
      access.onclick = /* @__PURE__ */ (function(p) {
        return function() {
          showProjectAccess(p);
        };
      })(project);
      projectRow.appendChild(access);
      el.projects.appendChild(projectRow);
    }
  }

  // bridge-ui/src/sidebar/row-menu.js
  function rowNeedsAttention(session) {
    return !!session && (session.pending === true || isNumber(session.pending) && session.pending > 0);
  }
  function rowTooltip(session) {
    return [text(session.mode).trim(), isNumber(session.updatedAt) ? clock(session.updatedAt) : ""].filter(Boolean).join(" · ");
  }
  function rowMenuTrigger(session) {
    const more = button("wf-mini wf-row-more", "", "more");
    more.setAttribute("data-wf-session", text(session.id));
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", state.rowMenuId === session.id ? "true" : "false");
    more.setAttribute("aria-label", "Conversation actions");
    more.onclick = function(event) {
      event.preventDefault();
      event.stopPropagation();
      if (state.rowMenuId === session.id) closeRowMenus(true);
      else openRowMenu(session.id);
    };
    return more;
  }
  function rowMenuItem(menu, label, pressed, run) {
    const item = button("wf-btn ghost wf-menu-item", label);
    item.setAttribute("role", "menuitem");
    if (pressed !== null) item.setAttribute("aria-pressed", pressed ? "true" : "false");
    item.onclick = function() {
      closeRowMenus();
      run();
    };
    item.addEventListener("focus", function() {
      state.rowMenuFocus = Array.prototype.indexOf.call(menu.querySelectorAll(".wf-menu-item"), item);
    });
    menu.appendChild(item);
    return item;
  }
  function sessionMenu(session) {
    const menu = node("div", "wf-row-menu");
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", "Actions for " + titleOf(session));
    menu.addEventListener("keydown", function(event) {
      popupKeydown(event, menu, function() {
        closeRowMenus(true);
      }, function() {
        state.rowMoveOpen = null;
        renderSessions();
        const toggle = document.querySelector('.wf-row-menu [data-wf-action="move"]');
        if (toggle) toggle.focus();
      });
    });
    menu.appendChild(node("div", "wf-menu-head", titleOf(session)));
    rowMenuItem(menu, session.pinned ? "Unpin" : "Pin", session.pinned === true, function() {
      runSessionUpdate(session.id, { pinned: !session.pinned }, session.pinned ? "Unpinned" : "Pinned");
    });
    rowMenuItem(menu, "Rename", null, function() {
      renameSession(session.id);
    });
    rowMenuItem(menu, session.archived ? "Restore" : "Archive", null, function() {
      runSessionUpdate(session.id, { archived: !session.archived }, session.archived ? "Restored" : "Archived");
    });
    const moving = state.rowMoveOpen === session.id;
    menu.appendChild(moveItem(moving, session.id));
    if (moving) menu.appendChild(projectChooser(session.id, function() {
      state.rowMoveOpen = null;
      closeRowMenus();
    }));
    return menu;
  }
  function openRowMenu(id) {
    closeRowMenus();
    state.rowMenuId = id;
    state.rowMenuFocus = 0;
    renderSessions();
    focusRowMenuItem(0);
  }
  function closeRowMenus(restoreFocus) {
    const openId = state.rowMenuId;
    state.rowMenuId = null;
    state.rowMenuFocus = 0;
    state.rowMoveOpen = null;
    const menus = document.querySelectorAll(".wf-row-menu");
    for (const menu of menus) if (menu.parentNode) menu.parentNode.removeChild(menu);
    const triggers = document.querySelectorAll(".wf-row-more");
    for (const trigger of triggers) trigger.setAttribute("aria-expanded", "false");
    if (restoreFocus && openId) {
      for (const candidate of triggers) {
        if (candidate.getAttribute("data-wf-session") === openId) {
          candidate.focus();
          return;
        }
      }
    }
  }
  function focusRowMenuItem(index) {
    const menu = document.querySelector(".wf-row-menu");
    const items = menu ? menu.querySelectorAll(".wf-menu-item") : [];
    if (!items.length) return;
    const target = items[Math.min(Math.max(0, index || 0), items.length - 1)];
    if (target) target.focus();
  }

  // bridge-ui/src/sidebar/sessions.js
  function sessionRow(session) {
    const row = node("div", "wf-item-row" + (session.relation === "subagent" ? " wf-worker-row" : ""));
    row.setAttribute("data-session-row", session.id);
    if (session.archived) row.setAttribute("data-archived", "true");
    const item = node("button", "wf-item");
    item.type = "button";
    item.setAttribute("aria-current", session.id === state.activeId ? "true" : "false");
    item.setAttribute("aria-label", titleOf(session));
    const title = node("span", null, titleOf(session));
    const tooltip = rowTooltip(session);
    if (tooltip) title.setAttribute("title", tooltip);
    item.appendChild(title);
    if (rowNeedsAttention(session)) {
      const dot = node("span", "wf-dot wf-row-attention");
      dot.setAttribute("title", "Needs you");
      dot.setAttribute("aria-label", "Needs you");
      item.appendChild(dot);
    }
    item.onclick = function() {
      closeRowMenus();
      setSidebar(false);
      openSession(session.id);
    };
    row.appendChild(item);
    row.appendChild(rowMenuTrigger(session));
    if (state.rowMenuId === session.id) row.appendChild(sessionMenu(session));
    return row;
  }
  function sessionBranch(session, tree) {
    const group = node("div", "wf-session-branch");
    const row = sessionRow(session);
    group.appendChild(row);
    const children = tree.children.get(session.id) || [];
    if (!children.length) return group;
    const expansionKey = state.query.trim() ? "search:" + state.query.trim() + ":" + session.id : session.id;
    const open = Object.hasOwn(state.expandedSessions, expansionKey) ? state.expandedSessions[expansionKey] : !!state.query.trim();
    const toggle = button("wf-subagents-toggle", open ? "⌄" : "›");
    toggle.setAttribute("data-subagents-for", session.id);
    toggle.setAttribute("aria-expanded", open ? "true" : "false");
    toggle.setAttribute("aria-label", (open ? "Hide" : "Show") + " subagent chats for " + titleOf(session));
    toggle.setAttribute("title", children.length + " subagent chat" + (children.length === 1 ? "" : "s"));
    row.insertBefore(toggle, row.firstChild);
    toggle.onclick = function() {
      state.expandedSessions[expansionKey] = !open;
      renderSessions2();
    };
    if (open) {
      const list = node("div", "wf-subagent-list");
      list.setAttribute("role", "group");
      list.setAttribute("aria-label", "Subagent chats for " + titleOf(session));
      for (const child of children) if (!state.query.trim() || sessionMatches(session) || tree.matches(child)) {
        list.appendChild(sessionBranch(child, tree));
      }
      group.appendChild(list);
    }
    return group;
  }
  function renderSessions2() {
    const activeElement = document.activeElement;
    const menuHadFocus = !!(activeElement && activeElement.closest && activeElement.closest(".wf-row-menu"));
    const disclosureFocus = activeElement && activeElement.getAttribute && activeElement.getAttribute("data-subagents-for");
    const tree = sessionTree();
    const live = visibleSessions(tree, false);
    const pinned = live.filter(function(session) {
      return session.pinned;
    });
    const recent = live.filter(function(session) {
      return !session.pinned;
    });
    clear(el.pinned);
    clear(el.sessions);
    clear(el.archived);
    el.pinnedGroup.hidden = !pinned.length;
    for (const session of pinned) el.pinned.appendChild(sessionBranch(session, tree));
    if (!recent.length && !pinned.length) {
      el.sessions.appendChild(node("p", "wf-empty", state.query ? "No conversation matches this search." : "No conversations in this project yet."));
    } else {
      for (const item of recent) el.sessions.appendChild(sessionBranch(item, tree));
    }
    const archived = visibleSessions(tree, true);
    const detached = tree.detached.filter(function(session) {
      return (!state.activeProject || session.projectId === state.activeProject) && sessionMatches(session);
    });
    for (const archivedGroup of [false, true]) {
      const unlinked = detached.filter(function(session) {
        return !!session.archived === archivedGroup;
      });
      if (!unlinked.length) continue;
      const orphanKey = archivedGroup ? "orphan-archived" : "orphan-live";
      const disclosure = node("details", "wf-detached-subagents");
      disclosure.open = !!state.expandedSessions[orphanKey] || !!state.query.trim();
      disclosure.appendChild(node("summary", null, "Other subagent chats · " + unlinked.length));
      disclosure.addEventListener("toggle", /* @__PURE__ */ (function(key, element) {
        return function() {
          state.expandedSessions[key] = element.open;
        };
      })(orphanKey, disclosure));
      for (const child of unlinked) disclosure.appendChild(sessionRow(child));
      (archivedGroup ? el.archived : el.sessions).appendChild(disclosure);
    }
    el.archivedGroup.hidden = !archived.length && !el.archived.firstChild;
    if (el.archivedGroup.hidden && el.archivedGroup.open) el.archivedGroup.open = false;
    for (const old of archived) el.archived.appendChild(sessionBranch(old, tree));
    if (state.rowMenuId && !document.querySelector(".wf-row-menu")) state.rowMenuId = null;
    else if (state.rowMenuId && menuHadFocus) focusRowMenuItem(state.rowMenuFocus);
    if (disclosureFocus) {
      for (const trigger of document.querySelectorAll("[data-subagents-for]")) {
        if (trigger.getAttribute("data-subagents-for") === disclosureFocus) {
          trigger.focus();
          break;
        }
      }
    }
  }

  // bridge-ui/src/delivery/pending-view.js
  function discardPending(sessionId, kind) {
    if (kind === "steer") dropSteerRecord(sessionId);
    else dropSendRecord(sessionId, null);
    state.lastError = "";
    render();
  }
  function pendingLabel(kind, status) {
    if (status === "sending") return kind === "steer" ? "Sending steering · to the running provider" : "Sending";
    if (kind === "steer" && (status === "accepted" || status === "queued")) return "Accepted by provider";
    if (status === "queued") return "Queued";
    if (status === "accepted") return "Accepted by bridge";
    if (status === "failed") return "Not sent";
    return "Delivery unconfirmed";
  }
  function pendingNote(kind, record) {
    if (record.status === "sending") {
      return kind === "steer" ? "Sending to the running provider. Nothing new is started; this is acknowledgement pending." : "Sent to the bridge; the bridge has not acknowledged the write yet.";
    }
    if (kind === "steer" && record.status === "accepted") {
      return "The provider took this text into the running turn. That is not proof it finished acting on it.";
    }
    if (kind === "steer" && record.status === "queued") {
      return "The provider reported this steering submission as queued; the receipt proves queuing only.";
    }
    if (record.status === "accepted") return "The bridge accepted this message request; the server history has not carried it back yet.";
    if (record.status === "queued") return "The bridge reported this message request as queued; the receipt proves queuing only.";
    if (record.status === "failed") return record.error || "The bridge refused this request.";
    return "No definite outcome yet" + (record.error ? " · " + record.error : "") + ". It is not retried automatically; the same id is reused on a retry.";
  }
  function pendingDeliveryNode(record, kind, sessionId) {
    const wrapper = node("article", "wf-msg wf-msg-user");
    wrapper.setAttribute("data-pending-delivery", kind + ":" + record.status);
    const head = node("div", "wf-msg-head", "You");
    head.appendChild(textNode(" · "));
    const chip = node("span", "wf-msg-when", pendingLabel(kind, record.status));
    chip.setAttribute("title", pendingNote(kind, record));
    head.appendChild(chip);
    wrapper.appendChild(head);
    renderRich(wrapper, record.text);
    if (record.status === "waiting" || record.status === "unknown") {
      const tools = node("div", "wf-msg-tools");
      const discard = button("wf-link", kind === "steer" ? "Discard this unconfirmed steer" : "Discard this unconfirmed send");
      discard.setAttribute("title", "Forget the unconfirmed record in this browser. Your text stays in the box; nothing is sent.");
      discard.onclick = function() {
        discardPending(sessionId, kind);
      };
      tools.appendChild(discard);
      wrapper.appendChild(tools);
    }
    return wrapper;
  }
  function pendingDeliveryNodes() {
    const list = [];
    const sessionId = state.activeId || "new";
    const record = sendRecord(sessionId);
    if (pendingLive(record)) list.push(pendingDeliveryNode(record, "send", sessionId));
    const steer = state.activeId ? steeringRecord(sessionId) : null;
    if (steer && (steer.status === "sending" || steer.status === "waiting" || steer.status === "unknown")) {
      list.push(pendingDeliveryNode(steer, "steer", sessionId));
    }
    return list;
  }

  // bridge-ui/src/core/focus.js
  function elementFocusPath(root, active) {
    const path = [];
    let walk = active;
    while (walk && walk !== root) {
      const parent = walk.parentNode;
      if (!parent) return null;
      path.unshift(Array.prototype.indexOf.call(parent.childNodes, walk));
      walk = parent;
    }
    return walk === root ? path : null;
  }
  function elementFocusState(root, active) {
    const path = elementFocusPath(root, active);
    if (!path) return null;
    let selection = null;
    if (active && typeof active.selectionStart === "number") {
      selection = {
        start: active.selectionStart,
        end: isNumber(active.selectionEnd) ? active.selectionEnd : active.selectionStart,
        direction: typeof active.selectionDirection === "string" ? active.selectionDirection : "none"
      };
    }
    return { path, selection };
  }
  function focusByPath(root, focus) {
    const path = focus && Array.isArray(focus.path) ? focus.path : focus;
    const selection = focus && focus.selection ? focus.selection : null;
    let walk = root;
    for (let index = 0; Array.isArray(path) && index < path.length; index += 1) {
      walk = walk.childNodes[path[index]];
      if (!walk) return;
    }
    if (walk && typeof walk.focus === "function") {
      walk.focus();
      const length = walk.value === void 0 ? null : walk.value.length;
      if (length !== null && typeof walk.setSelectionRange === "function") {
        let start = selection ? selection.start : length;
        let end = selection ? selection.end : length;
        start = Math.max(0, Math.min(isNumber(start) ? start : length, length));
        end = Math.max(start, Math.min(isNumber(end) ? end : start, length));
        const direction = selection ? selection.direction : "";
        try {
          if (direction && direction !== "none") walk.setSelectionRange(start, end, direction);
          else walk.setSelectionRange(start, end);
        } catch (error) {
        }
      }
    }
  }

  // bridge-ui/src/interactions/model.js
  function interactionKind(card) {
    const raw = text(card.kind || card.type || card.category).toLowerCase();
    if (raw.indexOf("perm") >= 0 || raw.indexOf("approv") >= 0 || raw.indexOf("allow") >= 0) return "permission";
    return "question";
  }
  function questionOptions(raw) {
    if (!Array.isArray(raw)) return [];
    const options = [];
    for (const entry of raw) {
      if (options.length >= OPTION_LIMIT) break;
      const label = isObject(entry) ? text(entry.label || entry.value || entry.title || entry.text).trim() : text(entry).trim();
      if (!label) continue;
      if (options.some(function(known) {
        return known.label === label;
      })) continue;
      options.push({
        label: label.slice(0, ANSWER_TEXT_LIMIT),
        description: isObject(entry) ? text(entry.description || entry.detail || entry.help || entry.summary) : "",
        other: isObject(entry) && entry.isOther === true
      });
    }
    return options;
  }
  function interactionQuestions(card) {
    const raw = Array.isArray(card.questions) ? card.questions : [];
    const questions = [];
    for (const entry of raw) {
      if (questions.length >= QUESTION_LIMIT) break;
      if (!isObject(entry)) continue;
      const id = text(entry.id || entry.questionId || entry.key).trim().slice(0, 64);
      const question = text(entry.question || entry.text || entry.prompt || entry.title);
      const options = questionOptions(entry.options);
      const secret = entry.secret === true || entry.password === true || entry.sensitive === true;
      const other = entry.isOther === true || options.some(function(option) {
        return option.other === true;
      });
      questions.push({
        id,
        header: text(entry.header),
        question,
        options,
        multiSelect: entry.multiSelect === true,
        required: entry.required !== false,
        freeText: !secret && (entry.freeText === true || entry.allowFreeText === true || other),
        secret,
        supported: !!id && !!question && !secret
      });
    }
    return questions;
  }
  function questionDraft(interactionId, questionId) {
    const held = state.answerDrafts[interactionId];
    const entry = held ? held[questionId] : null;
    return {
      picked: isObject(entry) && Array.isArray(entry.picked) ? entry.picked.slice(0, OPTION_LIMIT) : [],
      text: isObject(entry) && typeof entry.text === "string" ? entry.text.slice(0, ANSWER_TEXT_LIMIT) : ""
    };
  }
  function holdQuestionDraft(interactionId, questionId, picked, typed) {
    let held = state.answerDrafts[interactionId];
    if (!isObject(held)) {
      held = {};
      state.answerDrafts[interactionId] = held;
    }
    held[questionId] = { picked: picked.slice(0, OPTION_LIMIT), text: String(typed || "").slice(0, ANSWER_TEXT_LIMIT) };
  }
  function dropAnswerDraft(interactionId) {
    delete state.answerDrafts[interactionId];
  }
  function answerValue(question, entry) {
    const picked = Array.isArray(entry.picked) ? entry.picked : [];
    const typed = String(entry.text || "").trim().slice(0, ANSWER_TEXT_LIMIT);
    function isOther(label) {
      for (const option of question.options) if (option.label === label) return option.other === true;
      return false;
    }
    if (question.multiSelect) {
      const values = [];
      for (const label of picked) {
        if (typed && isOther(label)) {
          if (values.indexOf(typed) < 0) values.push(typed);
        } else if (values.indexOf(label) < 0) {
          values.push(label);
        }
      }
      if (typed && !picked.length && question.freeText && values.indexOf(typed) < 0) values.push(typed);
      return values.length ? values : null;
    }
    if (question.freeText && typed && (!picked.length || isOther(picked[0]))) return typed;
    return picked.length ? picked[0] : null;
  }
  function interactionFacts(card) {
    const source = isObject(card.details) ? card.details : isObject(card.operation) ? card.operation : isObject(card.metadata) ? card.metadata : null;
    const facts = [];
    if (source) {
      for (const key of Object.keys(source).slice(0, INTERACTION_FACT_LIMIT)) {
        const value = source[key];
        if (value === void 0 || value === null || value === "") continue;
        facts.push({ label: key, value: text(value) });
      }
    }
    if (isObject(card.details) && Array.isArray(card.details.files)) {
      facts.push({ label: "files", value: card.details.files.slice(0, 20).map(text).join(", ") });
    }
    return facts;
  }
  function interactionTitle(card) {
    return text(card.title || card.question || card.prompt || card.text || card.action || "The backend is waiting for your decision");
  }

  // bridge-ui/src/interactions/question-block.js
  function questionBlock(interactionId, question, busy, notify) {
    const block = node("div", "wf-question");
    const head = node("div", "wf-question-head");
    if (question.header) head.appendChild(node("span", "wf-header", question.header));
    head.appendChild(node("span", null, question.question));
    if (!question.required) head.appendChild(node("span", "wf-req", " · optional"));
    block.appendChild(head);
    const held = questionDraft(interactionId, question.id);
    let box = null;
    if (question.options.length) {
      box = node("div", "wf-options");
      const group = "wf-opt-" + interactionId + "-" + question.id;
      for (const option of question.options) {
        const line = node("label", "wf-option");
        const input = document.createElement("input");
        input.type = question.multiSelect ? "checkbox" : "radio";
        input.name = group;
        input.value = option.label;
        input.checked = held.picked.indexOf(option.label) >= 0;
        input.disabled = busy;
        input.addEventListener("change", notify);
        const body = node("span", "wf-option-body");
        body.appendChild(node("span", "wf-option-title", option.label));
        if (option.description) body.appendChild(node("span", "wf-option-desc", option.description));
        line.appendChild(input);
        line.appendChild(body);
        box.appendChild(line);
      }
      block.appendChild(box);
    }
    let free = null;
    if (question.freeText) {
      free = document.createElement("textarea");
      free.className = "wf-input";
      free.rows = 2;
      free.placeholder = question.options.length ? "Or answer in your own words" : "Type your answer";
      free.maxLength = ANSWER_TEXT_LIMIT;
      free.value = held.text;
      free.disabled = busy;
      free.addEventListener("input", notify);
      block.appendChild(free);
      block.appendChild(node(
        "p",
        "wf-question-note",
        "A typed answer is sent as written; the bridge accepts the choices it declared and refuses anything else."
      ));
    }
    function read() {
      const picked = [];
      if (box) {
        for (const input of box.querySelectorAll("input")) if (input.checked) picked.push(input.value);
      }
      const typed = free ? free.value.trim() : "";
      holdQuestionDraft(interactionId, question.id, picked, typed);
      return { id: question.id, value: answerValue(question, { picked, text: typed }) };
    }
    return { element: block, read };
  }
  function unsupportedQuestion(question) {
    const block = node("div", "wf-question");
    const head = node("div", "wf-question-head");
    if (question.header) head.appendChild(node("span", "wf-header", question.header));
    head.appendChild(node("span", null, question.question || "Unnamed question"));
    block.appendChild(head);
    block.appendChild(node("div", "wf-card-unsupported", question.secret ? "This question is marked secret, and this surface does not support secret answers. Nothing was sent." : "This question arrived without the id and text an answer has to name, so it cannot be answered from here. Nothing was sent."));
    return block;
  }

  // bridge-ui/src/interactions/submit.js
  async function submitInteraction(id, body) {
    if (!id || !state.session) return;
    state.submitting[id] = "submitting";
    delete state.interactionErrors[id];
    renderThread();
    try {
      const out = await api("/sessions/" + encodeURIComponent(state.session.id) + "/interactions/" + encodeURIComponent(id), { method: "POST", body });
      delete state.submitting[id];
      dropAnswerDraft(id);
      if (out.session) applyPayload(out, { keepScroll: true });
      await refreshSession();
    } catch (error) {
      delete state.submitting[id];
      if (isAuthError(error)) {
        markAuthStale();
        return;
      }
      state.interactionErrors[id] = "Not submitted: " + errorText(error) + " Nothing was answered.";
      renderThread();
      noteError("Answer not submitted");
    }
  }

  // bridge-ui/src/interactions/card.js
  function appendFacts(wrapper, card, kind) {
    const facts = interactionFacts(card);
    if (!facts.length) return;
    const dl = node("dl", "wf-facts");
    for (const fact of facts) {
      dl.appendChild(node("dt", null, fact.label));
      dl.appendChild(node("dd", null, fact.value));
    }
    if (kind !== "permission") {
      wrapper.appendChild(dl);
      return;
    }
    const disclosure = node("details", "wf-permission-details");
    disclosure.appendChild(node("summary", null, "Technical details"));
    disclosure.appendChild(dl);
    wrapper.appendChild(disclosure);
  }
  function appendUnaddressable(wrapper, actions) {
    wrapper.setAttribute("data-state", "failed");
    wrapper.appendChild(node(
      "div",
      "wf-card-error",
      "This request has no interaction id in the session payload, so it cannot be answered from here. Nothing was sent."
    ));
    const reload = button("wf-btn", "Reload to refresh");
    reload.onclick = function() {
      window.location.reload();
    };
    actions.appendChild(reload);
  }
  function decisionButton(className, label, id, decision, busy) {
    const control = button(className, label);
    control.disabled = busy;
    control.onclick = function() {
      submitInteraction(id, { decision });
    };
    return control;
  }
  function appendPermission(wrapper, actions, card, id, busy) {
    const details = isObject(card.details) ? card.details : {};
    if (details.reason && details.reason !== interactionDetail(card))
      wrapper.appendChild(node("p", null, details.reason));
    if (details.requestedAccess)
      wrapper.appendChild(node("pre", "wf-permission-scope", details.requestedAccess));
    else if (details.command)
      wrapper.appendChild(node("pre", "wf-permission-scope", details.command));
    if (details.grantRoot)
      wrapper.appendChild(node("p", null, "Folder: " + details.grantRoot));
    actions.appendChild(decisionButton("wf-btn primary", "Allow once", id, "allow", busy));
    if (details.canAllowSession === true && (card.provider === "codex" || card.provider === "claude")) {
      actions.appendChild(decisionButton("wf-btn", "Allow for session", id, "allow_session", busy));
      wrapper.appendChild(node("p", "wf-card-note", details.sessionRule ? "Allow for session covers: " + details.sessionRule + ". It lasts for this chat’s native session only and is never written to settings." : "Session approval applies to this requested access in the current native session. A new session or runtime restart may require approval again."));
    }
    actions.appendChild(decisionButton("wf-btn danger", "Deny", id, "deny", busy));
    wrapper.appendChild(node("p", "wf-card-note", "Choose an approval to continue. Deny refuses this request."));
  }
  function collectAnswers(readers) {
    const answers = {};
    for (const read of readers) {
      const entry = read();
      if (!isObject(entry) || entry.value === null || entry.value === void 0) continue;
      if (Array.isArray(entry.value) && !entry.value.length) continue;
      answers[entry.id] = entry.value;
    }
    return answers;
  }
  function appendQuestions(wrapper, actions, card, id, busy) {
    const questions = interactionQuestions(card);
    const readers = [];
    const required = [];
    const submit = button("wf-btn primary", "Send answer");
    function sync() {
      const answers = collectAnswers(readers);
      const missing = required.some(function(wanted) {
        return !Object.prototype.hasOwnProperty.call(answers, wanted);
      });
      submit.disabled = busy || missing || !Object.keys(answers).length;
    }
    for (const question of questions) {
      if (!question.supported) {
        wrapper.appendChild(unsupportedQuestion(question));
        continue;
      }
      const rendered = questionBlock(id, question, busy, sync);
      readers.push(rendered.read);
      if (question.required) required.push(question.id);
      wrapper.appendChild(rendered.element);
    }
    if (!readers.length) {
      wrapper.appendChild(node("div", "wf-card-unsupported", questions.length ? "No question in this request can be answered from this surface, so nothing was sent." : "This request published no questions, so no answer can be named for it. Nothing was sent."));
      return;
    }
    submit.onclick = function() {
      const answers = collectAnswers(readers);
      if (Object.keys(answers).length) submitInteraction(id, { answers });
    };
    actions.appendChild(submit);
    wrapper.appendChild(node("p", "wf-card-note", "Your answer is only sent when you press the button."));
    sync();
  }
  function interactionDetail(card) {
    return text(card.body || card.description || card.detail || card.message);
  }
  function interactionCard(card) {
    const kind = interactionKind(card);
    const id = text(card.id || card.interactionId);
    const wrapper = node("div", "wf-card");
    wrapper.setAttribute("data-kind", kind);
    const current = state.submitting[id];
    if (current) wrapper.setAttribute("data-state", current);
    wrapper.appendChild(node("div", "wf-card-kind", kind === "permission" ? "Permission requested" : "Question from the backend"));
    wrapper.appendChild(node("h2", null, interactionTitle(card)));
    const detail = interactionDetail(card);
    if (detail && detail !== interactionTitle(card)) wrapper.appendChild(node("p", null, detail));
    appendFacts(wrapper, card, kind);
    const actions = node("div", "wf-card-actions");
    if (!id) appendUnaddressable(wrapper, actions);
    else if (kind === "permission") appendPermission(wrapper, actions, card, id, !!current);
    else appendQuestions(wrapper, actions, card, id, !!current);
    wrapper.appendChild(actions);
    const failure = state.interactionErrors[id];
    if (failure) wrapper.appendChild(node("div", "wf-card-error", failure));
    return wrapper;
  }

  // bridge-ui/src/interactions/dock.js
  function mountQuestionDock() {
    el.questionDock = node("div", "wf-question-dock");
    el.questionDock.hidden = true;
    el.questionDockHead = node("div", "wf-question-dock-head");
    el.questionDockScroll = node("div", "wf-question-dock-scroll");
    el.questionDock.appendChild(el.questionDockHead);
    el.questionDock.appendChild(el.questionDockScroll);
    if (el.composer && el.composer.parentNode) el.composer.parentNode.insertBefore(el.questionDock, el.composer);
  }
  function renderQuestionDock() {
    if (!el.questionDock) return;
    const pending = Array.isArray(state.pending) ? state.pending : [];
    const hint = state.pendingHint && !pending.length && !state.turn;
    const active = document.activeElement;
    const focusState = active && typeof active.nodeType === "number" && typeof el.questionDock.contains === "function" && el.questionDock.contains(active) ? elementFocusState(el.questionDock, active) : null;
    if (!pending.length && !hint) {
      el.questionDock.hidden = true;
      clear(el.questionDockScroll);
      state.pendingSeen = {};
      return;
    }
    el.questionDock.hidden = false;
    const seen = state.pendingSeen || (state.pendingSeen = {});
    const fresh = pending.filter(function(entry) {
      return entry && entry.id && !seen[String(entry.id)];
    }).length;
    for (const key of Object.keys(seen)) {
      const stillPending = pending.some(function(entry) {
        return entry && String(entry.id) === key;
      });
      if (!stillPending) delete seen[key];
    }
    let heading = pending.length === 1 ? "Waiting for your answer" : "Waiting for your answers";
    if (pending.length > 1) heading += " · " + pending.length;
    clear(el.questionDockHead);
    el.questionDockHead.appendChild(node(
      "span",
      null,
      (fresh ? "New question · " : "") + heading + " · answer above this composer"
    ));
    for (const entry of pending) if (entry && entry.id) seen[String(entry.id)] = true;
    clear(el.questionDockScroll);
    if (pending.length) {
      const cards = node("div", "wf-cards");
      for (const interaction of pending) cards.appendChild(interactionCard(interaction));
      el.questionDockScroll.appendChild(cards);
    } else {
      el.questionDockScroll.appendChild(node(
        "p",
        "wf-question-dock-empty",
        "The bridge reports this conversation is waiting for an answer; the question itself arrives with the next session payload."
      ));
    }
    if (focusState) focusByPath(el.questionDock, focusState);
  }

  // bridge-ui/src/thread/message.js
  function messageHead(roleLabel, message) {
    const full = [
      roleLabel,
      text(message.provider).trim(),
      text(message.model).trim(),
      isNumber(message.createdAt) ? clock(message.createdAt) : ""
    ].filter(Boolean).join(" · ");
    const head = node("div", "wf-msg-head", roleLabel);
    head.setAttribute("title", full);
    head.setAttribute("aria-label", full);
    const short = modelShortLabel(message.provider, message.model);
    if (short) {
      head.appendChild(textNode(" · "));
      const model = node("span", "wf-msg-model", short);
      model.setAttribute("title", full);
      model.setAttribute("aria-label", full);
      head.appendChild(model);
    }
    if (isNumber(message.createdAt)) {
      head.appendChild(textNode(" · "));
      head.appendChild(node("span", "wf-msg-when", clock(message.createdAt)));
    }
    const delivery = steeringDeliveryNode(message);
    if (delivery) {
      head.appendChild(textNode(" · "));
      head.appendChild(delivery);
    }
    return head;
  }
  function activityState(steps) {
    let duration = 0;
    let seen = false;
    for (const step of steps) {
      if (isNumber(step.durationMs) && step.durationMs >= 0) {
        duration += step.durationMs;
        seen = true;
      }
    }
    const last = steps.length ? steps[steps.length - 1] : null;
    const status = text(last && last.status).toLowerCase().trim();
    let terminal = "";
    if (/error|fail/.test(status)) terminal = "failed";
    else if (/timeout|timed_out|timed out/.test(status)) terminal = "timed out";
    else if (/cancel/.test(status)) terminal = "cancelled";
    else if (status === "interrupted") terminal = "interrupted";
    const parts = [];
    if (terminal) parts.push(terminal);
    if (seen) parts.push((duration / 1e3).toFixed(1) + "s");
    return { terminal, note: parts.join(" · ") };
  }
  function messageFailure(steps, hasText) {
    if (!steps.length) return "";
    const status = text(steps[steps.length - 1].status).toLowerCase().trim();
    if (status === "error" || status === "failed") {
      return hasText ? "This reply stopped before completion. Saved text is below; inspect the trajectory before continuing." : "This turn failed without a recorded reply. Your messages are saved; try sending again.";
    }
    if (status === "timeout" || status === "timed_out" || status === "timed out") {
      return hasText ? "This reply timed out before completion. Saved text is below; inspect the trajectory before continuing." : "This turn timed out without a recorded reply. Your messages are saved; try sending again.";
    }
    if (status === "interrupted") {
      return "The bridge restarted before this reply finished. Any saved progress is kept below. Send a follow-up to continue; work is not replayed automatically.";
    }
    if (status === "cancelled" || status === "canceled") return "This turn was stopped. Your messages are saved.";
    return "";
  }
  function messageNode(message) {
    const role = text(message.role || "assistant");
    const kind = role === "user" ? "user" : /error|notice/.test(role) ? role : "";
    const wrapper = node("article", "wf-msg" + (kind ? " wf-msg-" + kind : ""));
    const delivery = steeringDeliveryInfo(message);
    if (delivery) wrapper.setAttribute("data-steering-status", delivery.status);
    wrapper.appendChild(messageHead(role === "user" ? "You" : role === "assistant" ? "Assistant" : role, message));
    const steps = Array.isArray(message.trajectory) ? message.trajectory.filter(isObject) : [];
    const hasText = !!String(message.content == null ? "" : message.content).trim();
    const failure = role === "assistant" ? messageFailure(steps, hasText) : "";
    if (failure) wrapper.appendChild(node("p", "wf-msg-fail", failure));
    if (hasText) renderRich(wrapper, message.content);
    if (role === "assistant" && (message.id || steps.length)) {
      const tools = node("div", "wf-msg-tools");
      if (steps.length) {
        const activity = activityState(steps);
        const pill = trajectoryPill(
          "message:" + text(message.id || steps[0] && steps[0].id || ""),
          steps,
          "Trajectory · " + steps.length
        );
        const summary = "Trajectory · " + steps.length + (steps.length === 1 ? " step" : " steps") + (activity.note ? " · " + activity.note : "");
        pill.setAttribute("title", summary);
        pill.setAttribute("aria-label", summary);
        tools.appendChild(pill);
        if (activity.note) tools.appendChild(node("span", "wf-activity-note", activity.note));
        const usage = usageBadge(lastProviderUsage(steps));
        if (usage) tools.appendChild(usage);
      }
      if (message.id) {
        const branch = button("wf-link", "Branch from here", "branch");
        branch.setAttribute("title", "Branch from here");
        branch.setAttribute("aria-label", "Branch from here");
        branch.onclick = function() {
          branchFrom(message.id);
        };
        tools.appendChild(branch);
      }
      if (tools.firstChild) wrapper.appendChild(tools);
    }
    return wrapper;
  }

  // bridge-ui/src/thread/render.js
  function threadEmpty() {
    const message = node("p", "wf-thread-empty");
    if (!state.session) {
      message.textContent = state.activeId ? "Opening this conversation…" : "Start a conversation, or open one from the list. Nothing is written to the workspace in Plan mode.";
    } else if (!messages().length) {
      message.textContent = "No messages yet. The first turn defines the conversation.";
    }
    return message;
  }
  var threadSessionKey = "";
  function renderThread2() {
    const pinnedToBottom = nearBottom(el.thread);
    const sessionKey = state.activeId || "new";
    const sameSession = sessionKey === threadSessionKey;
    threadSessionKey = sessionKey;
    const keepTop = el.thread.scrollTop;
    if (typeof el.thread.querySelector === "function") {
      const previousLog = el.thread.querySelector(".wf-live-log");
      if (previousLog && previousLog.getAttribute) {
        const previousKey = previousLog.getAttribute("data-live-log");
        if (previousKey) state.liveScroll[previousKey] = previousLog.scrollTop;
      }
    }
    clear(el.thread);
    renderQuestionDock();
    const job = workerJobNode(state.session && state.session.job);
    if (job) el.thread.appendChild(job);
    const list = messages();
    for (const row of threadTimeline(list, state.turn, state.partial)) {
      el.thread.appendChild(row.message ? messageNode(row.message) : streamingNode(row.segment, row.live));
    }
    const deliveryRows = pendingDeliveryNodes();
    for (const pendingNode of deliveryRows) el.thread.appendChild(pendingNode);
    if (state.turn) {
      const liveBox = node("div", "wf-msg wf-msg-assistant");
      liveBox.appendChild(liveActivityNode(state.turn));
      el.thread.appendChild(liveBox);
      restoreLiveLog(liveBox.firstChild);
    }
    if (!list.length && !deliveryRows.length && !state.partial && !state.turn && !state.pending.length && !state.pendingHint) el.thread.appendChild(threadEmpty());
    if (state.session && state.restorePosition && state.restorePosition.id === state.activeId) {
      placeScrollTop(el.thread, state.restorePosition.top);
      state.restorePosition = null;
    } else if (pinnedToBottom) el.thread.scrollTop = el.thread.scrollHeight;
    else if (sameSession) placeScrollTop(el.thread, keepTop);
    if (state.view !== "native") updateJumpButton(el.thread);
  }

  // bridge-ui/src/workers/panel.js
  function workerPanelBody() {
    if (el.workerBody && el.workerPanel && el.workerPanel.parentNode === el.context) return el.workerBody;
    if (!el.context) return null;
    const panel = node("div", "wf-panel");
    const head = node("div", "wf-panel-head");
    head.appendChild(node("span", "wf-label", "Subagent chats"));
    panel.appendChild(head);
    const body = node("div");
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
    const form = node("div");
    const row = node("div", "wf-field");
    row.appendChild(node("span", "wf-field-label", "Delegate"));
    const input = document.createElement("input");
    input.className = "wf-input";
    input.setAttribute("type", "text");
    input.setAttribute("maxlength", "8000");
    input.setAttribute("autocomplete", "off");
    input.setAttribute("spellcheck", "true");
    input.setAttribute("placeholder", "Task for a bounded subagent chat");
    input.setAttribute("aria-label", "Task for the subagent chat");
    input.value = state.delegateText;
    input.oninput = function() {
      state.delegateText = input.value;
      renderDelegateControls2();
    };
    const select = document.createElement("select");
    select.className = "wf-select";
    select.setAttribute("aria-label", "Subagent provider");
    for (const id of WORKER_PROVIDERS) {
      const option = document.createElement("option");
      option.value = id;
      option.textContent = providerLabel(id);
      select.appendChild(option);
    }
    select.value = state.delegateProvider;
    select.onchange = function() {
      state.delegateProvider = select.value;
      renderDelegateControls2();
    };
    const action = button("wf-btn primary", "Delegate");
    action.onclick = function() {
      delegateTurn();
    };
    row.appendChild(input);
    row.appendChild(select);
    row.appendChild(action);
    const note = node("p", "wf-card-note", "");
    const failure = node("p", "wf-card-error", "");
    const notice = node("p", "wf-card-note", "");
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
  function renderDelegateControls2() {
    if (!el.delegateInput) return;
    if (el.delegateInput.value !== state.delegateText) el.delegateInput.value = state.delegateText;
    if (el.delegateProvider && el.delegateProvider.value !== state.delegateProvider) el.delegateProvider.value = state.delegateProvider;
    const idle = idleParent();
    const ready = idle && !!text(state.delegateText).trim() && !state.delegating;
    el.delegateInput.disabled = !idle || state.delegating;
    el.delegateProvider.disabled = !idle || state.delegating;
    el.delegateButton.disabled = !ready;
    el.delegateNote.textContent = state.delegating ? "Asking the bridge for a new subagent chat…" : idle ? "The task opens a new child chat with the provider and its own history; it is not this transcript. Nothing runs from this page." : idleReason();
    el.delegateError.textContent = state.delegateError || "";
    el.delegateError.hidden = !state.delegateError;
    el.delegateNotice.textContent = state.delegateNotice || "";
    el.delegateNotice.hidden = !state.delegateNotice;
  }
  function renderWorkers2() {
    const body = workerPanelBody();
    if (!body) return;
    const focused = !!el.delegateInput && document.activeElement === el.delegateInput;
    const selectionStart = focused && isNumber(el.delegateInput.selectionStart) ? el.delegateInput.selectionStart : null;
    const selectionEnd = focused && isNumber(el.delegateInput.selectionEnd) ? el.delegateInput.selectionEnd : null;
    clear(body);
    const nested = isSubagentSession();
    body.appendChild(node(
      "p",
      "wf-card-note",
      "A subagent chat is a real conversation of its own, recorded as a child of this one. This panel delegates a task, lists the children the bridge reports, and shows one child transcript here without importing it into this conversation."
    ));
    if (nested) {
      body.appendChild(node(
        "p",
        "wf-empty",
        "This conversation is itself a subagent chat, so it cannot start another one: a delegate tree stays one level deep. Open the parent conversation to delegate again."
      ));
      return;
    }
    body.appendChild(workerComposer());
    const host = node("div");
    el.childrenHost = host;
    body.appendChild(host);
    const detailHost = node("div");
    el.childHost = detailHost;
    body.appendChild(detailHost);
    renderChildren(host);
    renderChildDetail(detailHost);
    renderDelegateControls2();
    if (focused && el.delegateInput) {
      el.delegateInput.value = state.delegateText;
      el.delegateInput.focus();
      if (selectionStart !== null && typeof el.delegateInput.setSelectionRange === "function") {
        el.delegateInput.setSelectionRange(selectionStart, selectionEnd === null ? selectionStart : selectionEnd);
      }
    }
    if (state.children === null && !state.childrenBusy && !workerUnsupported()) loadChildren(true);
  }

  // bridge-ui/src/app/render.js
  function syncTrajectory() {
    const focus = state.trajectoryFocus;
    if (!focus) return;
    if (focus.sessionId && state.activeId && focus.sessionId !== state.activeId) {
      state.trajectoryFocus = null;
      dropTrajectoryPanel();
    }
  }
  var scopedSessionId = null;
  function syncSessionScoped() {
    if (scopedSessionId === state.activeId) return;
    scopedSessionId = state.activeId;
    state.handoff = {};
    state.handoffCopied = {};
    state.handoffError = {};
    state.reclaimError = "";
    state.children = null;
    state.childrenAt = 0;
    state.childrenError = "";
    state.childrenUnsupported = false;
    state.childDetailId = null;
    state.childDetail = null;
    state.childPartial = "";
    state.childPending = [];
    if (state.childAbort) state.childAbort.abort();
    state.childAbort = null;
    state.childBusy = false;
    state.childError = "";
    state.delegateError = "";
    state.delegateNotice = "";
  }
  function render2() {
    syncSessionScoped();
    syncTrajectory();
    renderCrumb2();
    renderThread2();
    renderStatus();
    renderComposer2();
    renderActions2();
    renderProjects2();
    renderSessions2();
    renderNativeLibrary2();
    renderContext();
    renderWorkers2();
    renderNativeReader();
    refreshLiveTrajectory();
  }

  // bridge-ui/src/app/boot.js
  function snapshotStale() {
    return api("/sessions").then(function(out) {
      renderWorkspace(out.workspace);
      state.capabilities = out.capabilities || state.capabilities;
      state.sessions = normaliseSessions(out);
      if (Array.isArray(out.projects)) {
        state.projects = normaliseProjects(out);
        state.projectsSupported = true;
      }
      buildProviderOptions();
      render2();
      if (state.activeId && !findSession(state.activeId)) {
        state.activeId = null;
        state.viewGen += 1;
        state.session = null;
        store(KEY_SESSION, null);
      }
      if (state.activeId) return openSession(state.activeId);
      const first = state.sessions.find(function(session) {
        return !session.archived && session.relation !== "subagent";
      });
      if (first) return openSession(first.id);
      setStatus("", "Ready · no conversation yet");
      return null;
    });
  }
  async function boot() {
    setMode("plan");
    el.input.value = getDraft(state.activeId);
    autosize();
    setContext(false);
    const storedSide = recall(KEY_SIDE_OPEN);
    setSidebar(storedSide === "1", storedSide !== null);
    applyStoredView();
    render2();
    if (!config.token) {
      banner(
        "This page was served without the per-process dashboard token, so no conversation can be read or written. Reload it from the bridge.",
        "Reload",
        function() {
          window.location.reload();
        },
        "Token missing."
      );
      setStatus("error", "Token missing");
      renderComposer2();
      return;
    }
    setStatus("busy", "Checking the bridge…");
    try {
      await snapshotStale();
      trackEffective();
      updateRouteLabel();
      if (state.view === "native") {
        loadNativeSessions({ reset: true });
        if (state.nativeDetailId) openNativeSession(state.nativeDetailProvider, state.nativeDetailId);
      }
      loadProjects();
      loadSessions();
      scheduleSessionPoll();
    } catch (error) {
      if (isAuthError(error)) {
        markAuthStale();
        return;
      }
      if (isUnavailable(error)) {
        markUnavailable("This bridge build does not expose the conversation API yet.");
        return;
      }
      noteError("Bridge unreachable · " + errorText(error));
      scheduleList();
    }
    state.tickTimer = setInterval(function() {
      if (state.turn || state.sending) renderStatus();
      if (state.turn) refreshLiveTimes();
    }, 1e3);
  }

  // bridge-ui/src/delivery/refusal.js
  function refuseSend(message) {
    noteError(message);
    renderComposer();
  }
  function refusedOutright(error) {
    return isNumber(error && error.status) && error.status >= 400 && error.status < 500;
  }

  // bridge-ui/src/delivery/deliver-turn.js
  function refuseUnjournaled(delivery) {
    const record = delivery.record;
    delete state.pendingSend[delivery.sessionId];
    state.pendingSend["new"] = record;
    record.status = "failed";
    record.error = "the created conversation could not be journaled";
    persistPending();
    state.sending = false;
    if (!viewStillMine(delivery.token)) return;
    renderThread();
    refuseSend("The conversation was created, but this browser could not save the pending record, so it was not sent. Your message is kept in the box.");
  }
  function showCreatedSession(delivery, created, ownedDraft) {
    const sessionId = delivery.sessionId;
    const carried = getDraft("new");
    if (carried && carried === ownedDraft && viewStillMine(delivery.token)) {
      setDraft(sessionId, carried);
      setDraft("new", "");
    }
    if (!viewStillMine(delivery.token) || state.activeId) return;
    state.session = created;
    state.activeId = sessionId;
    state.viewGen += 1;
    delivery.token = captureView();
    store(KEY_SESSION, sessionId);
    if (el.input.value === ownedDraft || el.input.value === "") {
      el.input.value = getDraft(sessionId);
      autosize();
    }
    render();
  }
  async function createConversation(delivery) {
    const record = delivery.record;
    const ownedDraft = getDraft("new");
    const created = await createSession({ title: firstLine(record.text), projectId: state.activeProject || null });
    if (!created || !created.id) throw ApiError("The bridge created no session id.", 0, "create_failed");
    delivery.sessionId = delivery.draftId = text(created.id);
    if (state.pendingSend["new"] === record) delete state.pendingSend["new"];
    state.pendingSend[delivery.sessionId] = record;
    if (!persistPending()) {
      refuseUnjournaled(delivery);
      return false;
    }
    showCreatedSession(delivery, created, ownedDraft);
    return true;
  }
  function turnBody(record) {
    const request = record.request;
    const body = { text: record.text, provider: request.provider, model: request.model, mode: request.mode };
    if (request.allowEdits) body.allowEdits = true;
    if (request.effort) body.effort = request.effort;
    if (request.worktree) body.worktree = request.worktree;
    body.clientRequestId = record.id;
    return body;
  }
  function settleAccepted(delivery, sent) {
    const record = delivery.record;
    state.sending = false;
    record.status = "accepted";
    record.error = "";
    persistPending();
    if (!viewOwned(delivery.token, delivery.sessionId)) return;
    if (sent && sent.sessionId && text(sent.sessionId) !== state.activeId) {
      state.activeId = text(sent.sessionId);
      state.viewGen += 1;
      delivery.token = captureView();
    }
    state.turn = { id: text(sent && sent.turnId), status: "accepted", trajectory: [], startedAt: Date.now() };
    state.partial = "";
    state.lastEffective = null;
    if (el.input.value.trim() === record.text) {
      el.input.value = "";
      setDraft(delivery.sessionId, "");
      autosize();
    } else {
      setDraft(delivery.sessionId, el.input.value);
    }
    render();
    setStatus("busy", "Turn accepted");
  }
  function settleFailed(delivery, error) {
    const record = delivery.record;
    state.sending = false;
    const definite = refusedOutright(error);
    if (definite) {
      dropSendRecord(delivery.draftId, record);
      dropSendRecord("new", record);
    } else {
      record.status = error.code === "timeout" ? "waiting" : "unknown";
      record.error = errorText(error);
      persistPending();
    }
    if (isAuthError(error)) {
      markAuthStale();
      return;
    }
    if (isUnavailable(error)) {
      markUnavailable("This bridge build does not expose the conversation API yet.");
      return;
    }
    if (viewStillMine(delivery.token)) {
      setDraft(delivery.draftId, el.input.value);
      renderThread();
      noteError(definite ? "Turn not sent · " + errorText(error) + " Your message is kept in the box and in this browser draft." : "Send delivery unconfirmed · " + errorText(error) + " Not retried automatically; press send to retry the same request.");
    }
    scheduleSessionPoll();
  }
  async function deliverTurn(record, targetId, token) {
    const delivery = { record, sessionId: targetId, draftId: targetId, token };
    state.sending = true;
    state.lastError = "";
    record.status = "sending";
    record.error = "";
    record.at = Date.now();
    setDraft(targetId, el.input.value);
    renderThread();
    renderComposer();
    renderStatus();
    try {
      if (targetId === "new" && !await createConversation(delivery)) return;
      const sent = await api("/sessions/" + encodeURIComponent(delivery.sessionId) + "/" + (record.route || config.messageRoute), {
        method: "POST",
        body: turnBody(record)
      });
      settleAccepted(delivery, sent);
      scheduleSessionPoll();
      scheduleList();
    } catch (error) {
      settleFailed(delivery, error);
    } finally {
      state.sending = false;
      renderComposer();
    }
  }

  // bridge-ui/src/delivery/steer-turn.js
  function claimSteerRecord(sessionId, value, retryRecord) {
    const retried = retryRecord && retryRecord.sessionId === sessionId ? retryRecord : null;
    if (!retried && !state.turn) return null;
    const expectedTurnId = retried ? text(retried.expectedTurnId) : text(state.turn && state.turn.id);
    const existing = retried || steeringRecord(sessionId);
    if (existing && existing.text === value && text(existing.expectedTurnId) === expectedTurnId) {
      existing.draftValue = el.input.value;
      existing.draftEdited = false;
      return existing;
    }
    if (!journalHasRoom()) {
      refuseSend(journalFullText());
      return null;
    }
    const record = {
      id: stableUuid(),
      text: value,
      expectedTurnId,
      sessionId,
      status: "sending",
      error: "",
      at: Date.now(),
      draftValue: el.input.value,
      draftEdited: false
    };
    state.steering[sessionId] = record;
    if (persistPending()) return record;
    delete state.steering[sessionId];
    refuseSend("This browser could not save the pending-steering record, so nothing was sent. Your message is kept in the box.");
    return null;
  }
  function settleSteer(record, sessionId, out) {
    const result = isObject(out) && isObject(out.steering) ? out.steering : {};
    const status = text(result.status).toLowerCase();
    record.id = text(result.id) || record.id;
    record.status = status === "accepted" || status === "queued" || status === "failed" || status === "unknown" ? status : "unknown";
    record.error = text(result.reason || result.message || result.error);
    persistPending();
    if (state.activeId !== sessionId) return;
    if (record.status === "accepted" || record.status === "queued") {
      if (el.input.value.trim() === record.text) {
        el.input.value = "";
        setDraft(sessionId, "");
        autosize();
      } else setDraft(sessionId, el.input.value);
      setStatus("busy", record.status === "queued" ? "Steering queued by the provider · the receipt proves queuing only" : "Steering accepted by the provider · the running turn takes it");
    } else if (record.status === "failed") {
      setDraft(sessionId, el.input.value);
      noteError("Steering failed · " + (record.error || "the bridge refused it") + " Your message is kept in the box.");
    } else {
      setDraft(sessionId, el.input.value);
      setStatus("waiting", "Steering status unknown · waiting for the bridge · not retried automatically");
    }
  }
  function failSteer(record, sessionId, error) {
    record.status = refusedOutright(error) ? "failed" : "waiting";
    record.error = errorText(error);
    persistPending();
    if (state.activeId === sessionId) {
      setDraft(sessionId, el.input.value);
      if (isAuthError(error)) {
        markAuthStale();
        return;
      }
      if (steerRouteMissing(error)) {
        noteError("Steering is not available on this bridge build · " + errorText(error) + " Your message is kept in the box.");
      } else if (isUnavailable(error)) {
        markUnavailable("This bridge build does not expose the conversation API yet.");
        return;
      } else {
        noteError("Steering not confirmed · " + errorText(error) + " Your message is kept; press send to retry the same request.");
      }
      renderStatus();
    }
    scheduleSessionPoll();
  }
  async function steerTurn(value, retryRecord) {
    const sessionId = state.activeId;
    if (!sessionId) return;
    const record = claimSteerRecord(sessionId, value, retryRecord);
    if (!record) return;
    record.status = "sending";
    record.error = "";
    record.at = Date.now();
    state.sending = true;
    state.lastError = "";
    persistPending();
    renderThread();
    renderComposer();
    renderStatus();
    setDraft(sessionId, el.input.value);
    try {
      const out = await api("/sessions/" + encodeURIComponent(sessionId) + "/steer", {
        method: "POST",
        body: { text: value, id: record.id, expectedTurnId: text(record.expectedTurnId) }
      });
      settleSteer(record, sessionId, out);
      scheduleSessionPoll();
      scheduleList();
    } catch (error) {
      failSteer(record, sessionId, error);
    } finally {
      state.sending = false;
      renderComposer();
    }
  }

  // bridge-ui/src/delivery/send.js
  function retryUncertainSend(record, value, targetId) {
    if (record.text !== value)
      return refuseSend("A previous send is still unconfirmed · it is never re-sent as a new message. Discard it, or press send with the same text.");
    if (!record.request)
      return refuseSend("This unconfirmed send has no recorded request, so it cannot be retried safely · discard it and send again.");
    return deliverTurn(record, targetId, captureView());
  }
  function sendDuringTurn(value) {
    if (steerable()) return steerTurn(value);
    if (state.pending.length) return refuseSend("This conversation is waiting for your answer · answer the question before steering.");
    if (turnWaiting(state.turn)) return refuseSend("This turn is waiting for you · answer before steering.");
    const info = steeringInfo();
    return refuseSend(info.reason ? "Steering unavailable for this running turn · " + info.reason : "A turn is already running in this conversation · stop it first.");
  }
  function sendNewMessage(value, targetId) {
    const route = currentRoute();
    const request = freezeRequest({
      provider: route.provider,
      model: route.model,
      mode: route.mode,
      effort: effortValue(),
      allowEdits: editsOptIn(),
      worktree: route.worktree
    });
    if (!request) return refuseSend("This composer route could not be recorded for a safe retry, so nothing was sent.");
    if (!journalHasRoom()) return refuseSend(journalFullText());
    const record = {
      id: stableUuid(),
      text: value,
      status: "sending",
      error: "",
      at: Date.now(),
      request,
      route: config.messageRoute
    };
    state.pendingSend[targetId] = record;
    if (!persistPending()) {
      delete state.pendingSend[targetId];
      return refuseSend("This browser could not save the pending-delivery record, so nothing was sent. Your message is kept in the box.");
    }
    return deliverTurn(record, targetId, captureView());
  }
  async function send() {
    if (state.handoffBusy || state.reclaimBusy) return;
    if (state.view === "native") return;
    const value = el.input.value.trim();
    if (!value || state.sending) return;
    if (state.unavailable || !config.token) {
      renderComposer();
      return;
    }
    const targetId = state.activeId || "new";
    const priorSend = sendRecord(targetId);
    if (sendUncertain(priorSend)) return retryUncertainSend(priorSend, value, targetId);
    const steerRecord = steerPending();
    if (steerRecord) {
      if (steerRecord.text === value) return steerTurn(value, steerRecord);
      return refuseSend("A steering submission is still unconfirmed · it is never re-sent as a new turn. Discard it, or press send with the same text.");
    }
    return state.turn ? sendDuringTurn(value) : sendNewMessage(value, targetId);
  }

  // bridge-ui/src/memory/view.js
  function memoryStatusText() {
    if (state.memoryUnavailable) {
      let first = "";
      for (const key of Object.keys(state.memoryGap)) {
        first = state.memoryGap[key];
        break;
      }
      return "Memory API unavailable in this bridge build · " + (first || memoryRouteTable()) + " · nothing was read and nothing can be written from this panel.";
    }
    const parts = [];
    if (state.memoryAt) parts.push("Read " + clock(state.memoryAt));
    else parts.push("Not read yet");
    const counts = [["remembered", state.memoryRecords], ["proposed", state.memoryProposals]];
    for (const entry of counts) if (Array.isArray(entry[1])) parts.push(entry[1].length + " " + entry[0]);
    if (isNumber(state.memoryForgottenTotal)) parts.push(state.memoryForgottenTotal + " forgotten");
    if (state.memoryBusy) parts.push(state.memoryAt ? "reading again…" : "reading…");
    if (state.memoryNotice) parts.push(state.memoryNotice);
    if (state.memoryError) parts.push(state.memoryError);
    if (!state.memoryAt && !state.memoryBusy) parts.push("press Refresh to read " + memoryRoot());
    parts.push("nothing is written unless you press a button here");
    return parts.join(" · ");
  }
  function memoryRowNode(row) {
    const box = node("div", "wf-memory-row");
    const facts = [];
    const id = memoryRowId(row);
    if (id) facts.push(id);
    const scope = memoryScopeOf(row);
    if (scope) facts.push(scope);
    const source = memorySourceOf(row);
    if (source) facts.push("source " + source);
    if (isNumber(row.confidence)) facts.push("confidence " + row.confidence);
    if (row.userConfirmed === true) facts.push("operator confirmed");
    if (row.status) facts.push(text(row.status));
    if (isNumber(row.createdAt)) facts.push("created " + clock(row.createdAt));
    if (isNumber(row.forgottenAt)) facts.push("forgotten " + clock(row.forgottenAt));
    const reason = text(row.forgottenReason || row.reason).trim();
    if (reason) facts.push("reason " + memoryPreview(reason));
    box.appendChild(node("p", "wf-memory-meta", facts.length ? facts.join(" · ") : "record with no reported fields"));
    const content = memoryText(row);
    if (content) box.appendChild(node("p", "wf-memory-text", content));
    const note = text(row.note).trim();
    if (note) box.appendChild(node("p", "wf-memory-meta", "review note " + memoryPreview(note)));
    if (isNumber(row.reviewedAt)) box.appendChild(node("p", "wf-memory-meta", "reviewed " + clock(row.reviewedAt) + (row.reviewer ? " by " + text(row.reviewer) : "")));
    return box;
  }
  function renderMemorySent() {
    const host = el.memorySent;
    if (!host) return;
    clear(host);
    const note = memorySectionNote("sent");
    if (note) {
      host.appendChild(note);
      return;
    }
    const held = state.memorySent;
    if (!held) {
      host.appendChild(node("p", "wf-memory-empty", "Not read yet."));
      return;
    }
    if (held.sessionId && state.activeId && held.sessionId !== state.activeId) {
      host.appendChild(node(
        "p",
        "wf-memory-empty",
        "This report was read for another conversation; press Refresh to read the selected one."
      ));
      return;
    }
    const report = held.report;
    if (!report) {
      host.appendChild(node("p", "wf-memory-empty", state.turn ? "The bridge published no compiled-memory metadata on this conversation's active turn, so there is nothing to show for it; memory may be unavailable in this build." : "No turn is active in this conversation. The bridge publishes what a turn was handed on the turn itself, so open this drawer while a turn runs, or press Refresh then."));
      return;
    }
    const omitted = memoryOmittedCount(report);
    const ids = memorySentIds(report);
    const facts = [];
    const turnId = text(report.turnId || report.id).trim();
    if (turnId) facts.push("turn " + turnId);
    facts.push(isNumber(report.estimatedTokens) ? "~" + report.estimatedTokens + " estimated tokens" + (isNumber(report.maxTokens) ? " of " + report.maxTokens : "") : "estimated tokens not reported");
    facts.push(plural(omitted, "memory omitted"));
    facts.push(plural(ids.length, "memory id"));
    host.appendChild(node("p", "wf-memory-meta", facts.join(" · ")));
    host.appendChild(node("p", "wf-memory-meta", ids.length ? ids.join(", ") : "no memory id is listed for this turn, so no stored record reached it"));
    const sections = memorySections(report);
    if (!sections.length) {
      host.appendChild(node("p", "wf-memory-empty", "The report carries no section breakdown."));
    } else {
      const list = node("div", "wf-memory-list");
      for (const section of sections) list.appendChild(memorySectionNode(section));
      host.appendChild(list);
    }
    const omissions = memoryOmissions(report);
    if (omissions.length) {
      const box = node("div", "wf-memory-list");
      for (const entry of omissions.slice(0, MEMORY_SECTION_LIMIT)) {
        const entryFacts = [];
        if (text(entry.memoryId).trim()) entryFacts.push(text(entry.memoryId).trim());
        if (text(entry.section).trim()) entryFacts.push(text(entry.section).trim());
        if (text(entry.scope).trim()) entryFacts.push(text(entry.scope).trim());
        if (text(entry.stage).trim()) entryFacts.push(text(entry.stage).trim());
        entryFacts.push("omitted: " + (text(entry.reason).trim() || "no reason reported"));
        box.appendChild(node("p", "wf-memory-meta", entryFacts.join(" · ")));
      }
      if (omissions.length > MEMORY_SECTION_LIMIT) {
        box.appendChild(node(
          "p",
          "wf-memory-meta",
          omissions.length - MEMORY_SECTION_LIMIT + " further omissions are not listed here"
        ));
      }
      host.appendChild(box);
    }
    if (isObject(report.truncation) && report.truncation.severe === true) {
      host.appendChild(node("p", "wf-memory-meta", "the report says the turn envelope itself was trimmed."));
    }
  }
  function memorySectionNode(section) {
    const box = node("div", "wf-memory-row");
    const id = text(section.id).trim();
    const title = text(section.title).trim() || id || "section";
    const facts = [];
    if (id && id !== title) facts.push(id);
    if (isNumber(section.priority)) facts.push("priority " + section.priority);
    if (isNumber(section.included)) facts.push(plural(section.included, "item"));
    if (isNumber(section.tokens)) facts.push(section.tokens + " tokens");
    if (isNumber(section.budget)) facts.push("budget " + section.budget);
    box.appendChild(node("p", "wf-memory-meta", title + (facts.length ? " · " + facts.join(" · ") : "")));
    const items = Array.isArray(section.items) ? section.items.filter(isObject) : [];
    for (const item of items.slice(0, MEMORY_SECTION_LIMIT)) {
      const itemFacts = [];
      if (text(item.memoryId).trim()) itemFacts.push(text(item.memoryId).trim());
      if (text(item.scope).trim()) itemFacts.push(text(item.scope).trim());
      if (text(item.kind).trim()) itemFacts.push(text(item.kind).trim());
      if (isNumber(item.tokens)) itemFacts.push(item.tokens + " tokens");
      if (isNumber(item.chars)) itemFacts.push(item.chars + " characters");
      box.appendChild(node("p", "wf-memory-meta", itemFacts.join(" · ") || "item"));
      const body = text(item.text).trim();
      if (body) box.appendChild(node("p", "wf-memory-text", memoryPreview(body)));
    }
    if (!items.length) {
      const ids = Array.isArray(section.memoryIds) ? section.memoryIds.map(text).filter(Boolean) : [];
      box.appendChild(node("p", "wf-memory-meta", ids.length ? ids.join(", ") : "no item is listed in this section"));
    } else if (items.length > MEMORY_SECTION_LIMIT) {
      box.appendChild(node(
        "p",
        "wf-memory-meta",
        items.length - MEMORY_SECTION_LIMIT + " further items are not listed here"
      ));
    }
    return box;
  }
  function renderMemoryRecords() {
    const host = el.memoryRecords;
    if (!host) return;
    clear(host);
    if (el.memoryRecordsCount) el.memoryRecordsCount.textContent = Array.isArray(state.memoryRecords) ? String(state.memoryRecords.length) : "";
    const note = memorySectionNote("records");
    if (note) {
      host.appendChild(note);
      return;
    }
    if (!Array.isArray(state.memoryRecords)) {
      host.appendChild(node("p", "wf-memory-empty", "Not read yet."));
      return;
    }
    if (!state.memoryRecords.length) {
      host.appendChild(node("p", "wf-memory-empty", "No remembered record is stored for this dashboard."));
      return;
    }
    let printed = 0;
    for (const scope of memoryGroups(state.memoryRecords, memoryScopeOf)) {
      host.appendChild(node("p", "wf-memory-scope", scope.key + " · " + plural(scope.rows.length, "record")));
      for (const source of memoryGroups(scope.rows, memorySourceOf)) {
        host.appendChild(node("p", "wf-memory-meta", "provenance " + source.key + " · " + plural(source.rows.length, "record")));
        for (const row of source.rows) {
          if (printed >= MEMORY_SECTION_LIMIT) break;
          printed += 1;
          const box = memoryRowNode(row);
          if (!state.memoryUnavailable) {
            const actions = node("div", "wf-memory-actions");
            const forget = button("wf-btn ghost", "Forget");
            forget.disabled = state.memoryBusy || !memoryRowId(row);
            forget.onclick = function() {
              forgetMemory(row);
            };
            actions.appendChild(forget);
            box.appendChild(actions);
          }
          host.appendChild(box);
        }
      }
    }
    if (printed < state.memoryRecords.length) {
      host.appendChild(node("p", "wf-memory-meta", state.memoryRecords.length - printed + " further records are not listed here"));
    }
  }
  function renderMemoryProposals() {
    const host = el.memoryProposals;
    if (!host) return;
    clear(host);
    if (el.memoryProposalsCount) el.memoryProposalsCount.textContent = Array.isArray(state.memoryProposals) ? String(state.memoryProposals.length) : "";
    const note = memorySectionNote("proposals");
    if (note) {
      host.appendChild(note);
      return;
    }
    if (!Array.isArray(state.memoryProposals)) {
      host.appendChild(node("p", "wf-memory-empty", "Not read yet."));
      return;
    }
    if (!state.memoryProposals.length) {
      host.appendChild(node("p", "wf-memory-empty", "No proposal is waiting for review."));
      return;
    }
    for (const row of state.memoryProposals.slice(0, MEMORY_SECTION_LIMIT)) {
      const box = memoryRowNode(row);
      if (!state.memoryUnavailable) {
        const actions = node("div", "wf-memory-actions");
        const accept = button("wf-btn", "Accept");
        accept.disabled = state.memoryBusy || !memoryRowId(row);
        accept.onclick = function() {
          reviewMemoryProposal(row, "accept");
        };
        const reject = button("wf-btn ghost", "Reject");
        reject.disabled = state.memoryBusy || !memoryRowId(row);
        reject.onclick = function() {
          reviewMemoryProposal(row, "reject");
        };
        actions.appendChild(accept);
        actions.appendChild(reject);
        box.appendChild(actions);
      }
      host.appendChild(box);
    }
    if (state.memoryProposals.length > MEMORY_SECTION_LIMIT) {
      host.appendChild(node(
        "p",
        "wf-memory-meta",
        state.memoryProposals.length - MEMORY_SECTION_LIMIT + " further proposals are not listed here"
      ));
    }
  }
  function renderMemoryForgotten() {
    const host = el.memoryForgotten;
    if (!host) return;
    clear(host);
    const total = isNumber(state.memoryForgottenTotal) ? state.memoryForgottenTotal : null;
    if (el.memoryForgottenCount) el.memoryForgottenCount.textContent = total === null ? "" : String(total);
    const note = memorySectionNote("forgotten");
    if (note) {
      host.appendChild(note);
      return;
    }
    if (total === null) {
      host.appendChild(node("p", "wf-memory-empty", "Not read yet."));
      return;
    }
    if (!total) {
      host.appendChild(node("p", "wf-memory-empty", "No record has been forgotten."));
      return;
    }
    host.appendChild(node("p", "wf-memory-meta", plural(total, "record is", "records are") + " forgotten."));
    host.appendChild(node(
      "p",
      "wf-memory-meta",
      "Forgetting keeps the record and its content in the ledger; it only removes the row from what a turn is offered."
    ));
    host.appendChild(node(
      "p",
      "wf-memory-empty",
      "The memory API publishes this count and no forgotten-row list, so no forgotten row is shown here."
    ));
  }
  function renderMemoryForm2() {
    if (!el.memoryForm) return;
    const blocked = state.memoryBusy || state.memoryUnavailable || state.authStale || !config.token;
    const drafted = !!(el.memoryContent && String(el.memoryContent.value || "").trim());
    if (el.memoryRemember) el.memoryRemember.disabled = blocked || !drafted;
    if (el.memoryPropose) el.memoryPropose.disabled = blocked || !drafted;
    if (el.memoryContent) el.memoryContent.disabled = blocked;
    if (el.memoryScope) el.memoryScope.disabled = blocked;
    if (el.memorySource) el.memorySource.disabled = blocked;
    if (el.memoryTarget) {
      const parts = [];
      const scope = el.memoryScope ? text(el.memoryScope.value).trim() : "";
      if (scope === "session_state") parts.push(state.activeId ? "writes to sessionId " + text(state.activeId) : "needs an open conversation");
      else if (scope === "project_fact") {
        const metaProject = activeMeta();
        const projectId = metaProject ? text(metaProject.projectId).trim() : "";
        parts.push(projectId ? "writes to projectId " + projectId + " (" + projectName(projectId) + ")" : "needs a conversation attached to a project");
      } else if (scope === "provider_resume") {
        const provider = memoryProvider();
        parts.push(provider ? "writes to provider " + provider : "needs a provider this conversation reported");
      } else parts.push("every project · no id is sent");
      parts.push("nothing is stored until you press Remember or Propose");
      el.memoryTarget.textContent = parts.join(" · ");
    }
    if (el.memoryFormNote) {
      const notes = [];
      if (state.memoryUnavailable) notes.push("Remember and Propose are disabled: this bridge build answers no memory route to write to.");
      if (state.memoryDraftError) notes.push(state.memoryDraftError);
      notes.push("provenance defaults to " + MEMORY_DEFAULT_SOURCE + " when the field is left empty.");
      notes.push("Remember stores the fact now; Propose only queues it for Accept or Reject.");
      el.memoryFormNote.textContent = notes.join(" ");
    }
  }
  function renderMemory2() {
    if (!memoryReady()) return;
    if (el.memoryRoutes) el.memoryRoutes.textContent = memoryRouteTable();
    if (el.memoryStatus) el.memoryStatus.textContent = memoryStatusText();
    if (el.memory) {
      el.memory.setAttribute(
        "data-wf-memory",
        state.memoryUnavailable ? "unavailable" : state.memoryBusy ? "busy" : state.memoryAt ? "ready" : "idle"
      );
    }
    renderMemorySent();
    renderMemoryRecords();
    renderMemoryProposals();
    renderMemoryForgotten();
    renderMemoryForm2();
  }

  // bridge-ui/src/app/shortcuts.js
  function closestIn(target, selector) {
    return !!(target && target.closest && target.closest(selector));
  }
  function dismissPopups(event) {
    const target = event.target;
    if (state.rowMenuId && !closestIn(target, ".wf-row-menu") && !closestIn(target, ".wf-row-more")) {
      closeRowMenus();
    }
    if (headerMenuOpen() && !closestIn(target, "#wf-action-host") && !closestIn(target, "#wf-menu-button")) {
      closeHeaderMenu();
    }
  }
  function closeInnermost() {
    if (state.rowMenuId) closeRowMenus(true);
    else if (headerMenuOpen()) closeHeaderMenu(true);
    else if (state.helpOpen) setHelp(false);
    else if (el.body.getAttribute("data-side") === "open") setSidebar(false);
    else if (el.body.getAttribute("data-context") === "open") setContext(false);
    else if (memoryPaneOpen()) setMemory(false);
    else if (state.view === "native" && state.nativeDetailId) setView("wayfarer");
  }
  function handleShortcut(event) {
    const modified = event.ctrlKey || event.metaKey;
    if (modified && !event.altKey && !event.shiftKey && (event.key === "k" || event.key === "K")) {
      event.preventDefault();
      el.query.focus();
      el.query.select();
      return;
    }
    if (modified && event.shiftKey && !event.altKey && (event.key === "o" || event.key === "O")) {
      event.preventDefault();
      setSidebar(false);
      startNewChat();
      return;
    }
    if (event.key === "Escape") {
      closeInnermost();
      return;
    }
    if (event.key === "?" && !modified && !event.altKey && !isEditableTarget(event.target)) {
      event.preventDefault();
      setHelp(true);
    }
  }
  function wireShortcuts() {
    document.addEventListener("mousedown", dismissPopups);
    document.addEventListener("keydown", handleShortcut);
  }

  // bridge-ui/src/app/wiring.js
  function bindJump(target, isActive) {
    if (!target) return;
    target.addEventListener("scroll", function() {
      if (isActive()) updateJumpButton(target);
    }, { passive: true });
  }
  function onClick(control, handler) {
    if (control) control.onclick = handler;
  }
  function wireHelp() {
    onClick(el.help, function() {
      setHelp(!state.helpOpen);
    });
    onClick(el.helpClose, function() {
      setHelp(false);
    });
    if (!el.helpDialog) return;
    el.helpDialog.addEventListener("close", function() {
      state.helpOpen = false;
      if (el.help) el.help.setAttribute("aria-expanded", "false");
    });
    el.helpDialog.addEventListener("click", function(event) {
      if (event.target === el.helpDialog) setHelp(false);
    });
  }
  function wireLayout() {
    bindJump(el.thread, function() {
      return state.view !== "native";
    });
    bindJump(el.nativeThread, function() {
      return state.view === "native";
    });
    onClick(el.jump, jumpToLatest);
    wireHelp();
    el.sideToggle.onclick = function() {
      const narrow = typeof window.matchMedia === "function" && window.matchMedia("(max-width:900px)").matches;
      const railOpen = narrow ? el.body.getAttribute("data-side") === "open" : document.documentElement.getAttribute("data-wf-rail") !== "collapsed";
      setSidebar(!railOpen, true);
    };
    el.scrim.onclick = function() {
      setSidebar(false);
    };
    el.contextToggle.onclick = function() {
      setContext(el.body.getAttribute("data-context") !== "open");
    };
    el.query.oninput = function() {
      state.query = el.query.value;
      renderSessions2();
    };
  }
  function wireNativeHistory() {
    if (el.nativeInternal) el.nativeInternal.onchange = function() {
      state.nativeIncludeInternal = el.nativeInternal.checked === true;
      state.nativeSessions = [];
      state.nativeNextCursor = null;
      state.nativeLoaded = false;
      state.nativeError = "";
      renderNativeLibrary2();
      loadNativeSessions({ reset: true });
    };
    onClick(el.viewWayfarer, function() {
      setView("wayfarer");
    });
    onClick(el.viewNative, function() {
      setView("native");
    });
    onClick(el.nativeBack, function() {
      setView("wayfarer");
    });
    onClick(el.nativeNewChatSidebar, startNewChat);
    onClick(el.nativeNewChatReader, startNewChat);
    onClick(el.nativeCodex, function() {
      setNativeProvider("codex");
    });
    onClick(el.nativeClaude, function() {
      setNativeProvider("claude");
    });
    onClick(el.nativeMore, function() {
      loadNativeSessions({});
    });
    onClick(el.nativeRefresh, function() {
      loadNativeSessions({ reset: true });
    });
  }
  function wireMemory() {
    function clearDraftError() {
      state.memoryDraftError = "";
      renderMemoryForm2();
    }
    onClick(el.memoryToggle, function() {
      setMemory(!memoryPaneOpen());
    });
    onClick(el.memoryClose, function() {
      setMemory(false);
    });
    onClick(el.memoryRefresh, function() {
      loadMemory({ clearNotice: true });
    });
    if (el.memoryForm) el.memoryForm.onsubmit = function(event) {
      event.preventDefault();
      submitMemory("remember");
    };
    onClick(el.memoryPropose, function() {
      submitMemory("propose");
    });
    if (el.memoryContent) el.memoryContent.addEventListener("input", clearDraftError);
    if (el.memoryScope) el.memoryScope.onchange = clearDraftError;
  }
  function wireSessionActions() {
    el.newChat.onclick = function() {
      setSidebar(false);
      startNewChat();
    };
    el.newProject.onclick = createProject;
    el.pin.onclick = function() {
      const meta2 = activeMeta();
      if (!meta2) return;
      runSessionUpdate(state.activeId, { pinned: !meta2.pinned }, meta2.pinned ? "Unpinned" : "Pinned");
    };
    el.rename.onclick = renameActive;
    el.archive.onclick = function() {
      const meta2 = activeMeta();
      if (!meta2) return;
      runSessionUpdate(state.activeId, { archived: !meta2.archived }, meta2.archived ? "Restored" : "Archived");
    };
    el.clear.onclick = clearActive;
    onClick(el.branch, function() {
      branchFrom("");
    });
    el.cancel.onclick = cancelTurn;
    onClick(el.menuButton, function(event) {
      event.stopPropagation();
      toggleHeaderMenu();
    });
    if (el.actionHost) el.actionHost.addEventListener("click", function() {
      closeHeaderMenu();
    });
    buildHeaderMove();
    buildHeaderRelay();
  }
  function wireRouteControls() {
    el.provider.onchange = function() {
      buildModelOptions();
      el.model.value = "";
      syncEdits();
      syncWorktree();
      syncEffort();
      updateRouteLabel();
    };
    el.model.oninput = updateRouteLabel;
    if (el.effort) el.effort.onchange = updateRouteLabel;
    el.modePlan.onclick = function() {
      setMode("plan");
    };
    el.modeBuild.onclick = function() {
      setMode("build");
    };
    if (el.allowEdits) el.allowEdits.onchange = function() {
      syncEdits();
      updateRouteLabel();
      renderComposer2();
    };
    if (!el.worktree) return;
    const recalledWorktree = recall(KEY_DSH_WORKTREE);
    if (recalledWorktree) el.worktree.value = recalledWorktree;
    el.worktree.addEventListener("input", function() {
      store(KEY_DSH_WORKTREE, el.worktree.value.trim() || null);
      updateRouteLabel();
    });
  }
  function wireMessageBox() {
    el.composer.onsubmit = function(event) {
      event.preventDefault();
      send();
    };
    el.input.addEventListener("input", function() {
      autosize();
      queueDraftSave();
      const steering = state.steering[state.activeId];
      if (steering && steering.draftValue !== el.input.value) steering.draftEdited = true;
      renderComposer2();
    });
    el.input.addEventListener("keydown", function(event) {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        send();
      }
    });
  }
  function wirePage() {
    document.addEventListener("visibilitychange", function() {
      if (!document.hidden) {
        pollNow();
        refreshSession({ keepScroll: true });
      } else scheduleSessionPoll();
    });
    window.addEventListener("pagehide", persistDraftNow);
    window.addEventListener("beforeunload", persistDraftNow);
  }
  function wireControls() {
    if (el.operations) el.operations.setAttribute("href", config.operations);
    wireLayout();
    wireNativeHistory();
    wireMemory();
    wireRouteControls();
    wireSessionActions();
    wireMessageBox();
    wireShortcuts();
    wirePage();
  }

  // bridge-ui/src/main.js
  registerViews({
    render: render2,
    renderThread: renderThread2,
    renderComposer: renderComposer2,
    renderActions: renderActions2,
    renderSessions: renderSessions2,
    renderNativeLibrary: renderNativeLibrary2,
    renderWorkers: renderWorkers2,
    renderDelegateControls: renderDelegateControls2,
    renderMemory: renderMemory2,
    renderMemoryForm: renderMemoryForm2,
    renderProjects: renderProjects2,
    renderCrumb: renderCrumb2,
    renderNativeSessions: renderNativeSessions2
  });
  if (el.thread && el.input) {
    mountQuestionDock();
    wireControls();
    boot();
  }
})();
