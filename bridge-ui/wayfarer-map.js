'use strict';
/* Wayfarer · Maps — the spatial read of the local bridge.

   One engine, three modes over the snapshot GET /dashboard/api/snapshot:
     · Worktrees    topology.worktrees, drawn as ownership lanes of checkout
                    cards (the original Work map, behavior unchanged).
     · Dependencies topology.dependencies, when the bridge scan reports a graph.
     · Context      topology.contextGraph when reported; otherwise the console's
                    own Context panel (conversation id, title, counts and route
                    labels only — message text is never read).

   The shell document owns, and this file never re-implements: #wf-workmap
   (created hidden), .wf-app[data-screen], the document 'wayfarer:screen'
   {detail:{screen}} event and visibility. Here we only build the maps inside
   #wf-workmap, read the per-process token from <meta name="dashboard-token">,
   and poll the snapshot while a map is visible.

   Honesty: a worktree with no git block is 'unknown' and is never drawn as
   clean. Every line drawn is ownership/grouping, or an edge the snapshot
   actually reported; nothing is inferred from a branch name, a folder or a
   file name. A mode whose data is absent says so in plain words instead of
   drawing a guess. Snapshot values reach the DOM as text nodes and attributes,
   never innerHTML. No WebGL, no CDN, no dependency: DOM + one SVG.

   Reading scale: a fit never shrinks the canvas below MIN_K, where a card
   label stops being readable. A map too large for that scale is framed on the
   selection, or on its own opening, and says so in the canvas; the rest stays
   a pan or a zoom away, drawn exactly as the layout wrote it. Search, a
   bounded card budget and the Focus filter all trim cards, and every trim is
   named in the count line: none of them adds a node, a link or a state. An
   opening frame stops at a whole reading column, so it never cuts a reported
   node in half, and the links a scan reported are drawn quietly until a
   selection makes one of them the reader's own. */
(function () {
  var doc = document, SVGNS = 'http://www.w3.org/2000/svg', SNAPSHOT = '/dashboard/api/snapshot', POLL_MS = 30000;
  /* Geometry is sized so one card still reads at the fit floor: a fit never
     scales the canvas below MIN_K, and a map too large to read at that scale
     is framed on the selection or on its own opening instead of being shrunk
     into confetti. Nothing here is hidden to make a fit look complete. */
  var CARD_W = 292, CARD_H = 128, CARD_GAP = 24, ROW_GAP = 18, LABEL_H = 36, LANE_GAP = 48;
  var WIDE_PER_ROW = 3, COMPACT_PER_ROW = 2, COMPACT_UNDER = 1120;
  var PAD = 64, HUB_W = 248, HUB_H = 136, GAP_X = 92;
  var NODE_W = 268, NODE_H = 104, NODE_GAP_X = 104, NODE_GAP_Y = 24;
  var MIN_K = 0.78, MAX_FIT_K = 1.15, MAX_ZOOM_K = 2.4, MIN_ZOOM_K = 0.35, FIT_PAD = 44;
  var COL_MAX = 5, COL_GAP = 132, CLUSTER_MIN = 14, CLUSTER_PAD = 22, CLUSTER_GAP = 96, CLUSTER_HEAD = 30;
  var GRAPH_CAP = 48, NEIGHBOUR_CAP = 12, ANCHOR_H = 440, REGION_PAD = 22;
  var FILTERS = [['all', 'All'], ['changed', 'Changed'], ['conflicts', 'Conflicts']];
  var LANE_NAMES = { '.audit-worktrees': 'Audit worktrees', '.handoff-runtime': 'Handoff runtime', '.handoff': 'Handoff', '.claude': 'Claude sessions', '.codex': 'Codex sessions' };
  var DETACHED = /^(detached|detached head|\(detached\)|head|-|unknown)$/i, HASH = /^[0-9a-f]{7,40}$/i;
  var PREFIX = /^(refs\/heads\/|refs\/|feat\/|feature\/|fix\/|codex\/|claude\/|work\/|hotfix\/|chore\/)/;
  var PLACEHOLDER = /^[\u2014\u2013-]$/;
  var SCREEN = 'map', TAB_LABEL = 'Maps', LINK_CAP = 24;

  /* The three modes are data, not branches: a mode names the snapshot key it
     reads and the shape it draws. A future topology graph is one more entry in
     this table plus one normalizer, never a rewrite of the renderer. */
  var VIEWS = {
    worktrees: { label: 'Worktrees', kind: 'cards', source: 'topology.worktrees', search: 'Search branch or path',
      graph: function () { return null; } },
    dependencies: { label: 'Dependencies', kind: 'graph', source: 'topology.dependencies', search: 'Search a node or link',
      graph: function () { return store.graphs.dependencies; } },
    context: { label: 'Context', kind: 'graph', source: 'topology.contextGraph', search: 'Search a context node',
      graph: function () { return store.graphs.context || contextFromDom(); } }
  };

  var root = null, viewport = null, stage = null, linkLayer = null, lanesEl = null, stackEl = null, hubEl = null;
  var hubRootEl = null, hubNoteEl = null, detailEl = null, stateEl = null, warnEl = null, warnListEl = null;
  var zoomEl = null, fitNoteEl = null, countEl = null, filterEls = {}, modeEls = {}, filtersEl = null, focusBtn = null, searchLabelEl = null;
  var cards = [], cardIndex = {}, notice = null;
  var geo = { width: 0, height: 0, root: '', hub: null, lanes: [], cards: [], nodes: [], edges: [] };
  var ui = { query: '', filter: 'all', selected: null, mode: 'worktrees', focus: false }, view = { x: 0, y: 0, k: 1 };
  var store = { worktrees: [], errors: [], at: null, phase: 'idle', message: '',
    graphs: { dependencies: null, context: null }, maps: { dependencies: null, context: null },
    reported: { dependencies: false, context: false } };
  var timer = null, controller = null, active = false, screenSeen = null, built = false, drag = null, tokenValue = null;
  var fitPending = false, fitDone = false, viewNote = '';

  function el(tag, cls, text) { var n = doc.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  function mk(tag, cls, attrs, text) {
    var n = el(tag, cls, text);
    for (var k in attrs) { if (k === 'id' || k === 'type' || k === 'tabIndex') n[k] = attrs[k]; else n.setAttribute(k, attrs[k]); }
    return n;
  }
  function add(parent, list) { for (var i = 0; i < list.length; i++) parent.append(list[i]); return parent; }
  function svgEl(tag, cls) { var n = doc.createElementNS(SVGNS, tag); if (cls) n.setAttribute('class', cls); return n; }
  function meta(name) { try { var m = doc.querySelector('meta[name="' + name + '"]'); return m && m.content ? String(m.content).trim() : ''; } catch (e) { return ''; } }
  function token() { if (tokenValue === null) tokenValue = meta('dashboard-token'); return tokenValue; }
  function segs(v) { return String(v == null ? '' : v).replace(/\\/g, '/').split('/').filter(Boolean); }
  function leaf(v) { var s = segs(v); return s.length ? s[s.length - 1] : 'checkout'; }
  function parentOf(v) { var s = segs(v); s.pop(); return s.join('/'); }
  /* A count is unknown until the bridge reports a finite number: a missing
     count stays null, never a false zero, so "unknown" is never drawn as
     "none" and a comparison against null can never read as changed. */
  function tally(v) { return typeof v === 'number' && isFinite(v) && v >= 0 ? Math.floor(v) : null; }
  function count(n, label) { return typeof n === 'number' && n > 0 ? n + ' ' + label : null; }
  function arrow(n, mark) { return typeof n === 'number' && n > 0 ? mark + n : null; }
  function num(v) { return typeof v === 'number' ? v : '\u2014'; }
  function ago(ms) { var s = Math.max(0, Math.round((Date.now() - ms) / 1000)); return s < 60 ? s + 's ago' : s < 3600 ? Math.round(s / 60) + 'm ago' : Math.round(s / 3600) + 'h ago'; }
  function clock(ms) { try { return new Date(ms).toLocaleTimeString(); } catch (e) { return 'unknown'; } }
  function str(v) { return v == null ? '' : typeof v === 'string' ? v : typeof v === 'object' ? '' : String(v); }
  function own(obj, key) { return !!obj && Object.prototype.hasOwnProperty.call(obj, key); }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }
  function kindClass(kind) {
    var k = str(kind).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
    return k || 'node';
  }

  /* Snapshot shape. A missing git block stays unknown; unknown is never clean. */
  function gitOf(w) {
    var g = w && w.git;
    if (!g || typeof g !== 'object') return null;
    var state = String(g.state || '').toLowerCase();
    if (state !== 'clean' && state !== 'dirty') state = 'unknown';
    return { state: state, staged: tally(g.staged), unstaged: tally(g.unstaged), untracked: tally(g.untracked), conflicts: tally(g.conflicts),
      ahead: tally(g.ahead), behind: tally(g.behind), upstream: typeof g.upstream === 'string' && g.upstream ? g.upstream : null,
      error: typeof g.error === 'string' && g.error ? g.error : null, checkedAt: typeof g.checkedAt === 'number' && isFinite(g.checkedAt) ? g.checkedAt : null };
  }
  function isUnknown(g) { return !g || g.state === 'unknown'; }
  function isChanged(g) { return !!g && (g.state === 'dirty' || (g.conflicts || 0) + (g.staged || 0) + (g.unstaged || 0) + (g.untracked || 0) > 0); }
  function friendly(w) {
    var branch = String((w && w.branch) || '').trim(), name = branch;
    if (!branch || DETACHED.test(branch) || HASH.test(branch)) return leaf(w && w.path);
    while (PREFIX.test(name)) name = name.replace(PREFIX, '');
    return name || leaf(w && w.path);
  }
  function summary(g) {
    if (!g || g.state === 'unknown') return 'git unknown';
    if (g.state === 'clean') return 'clean tree';
    var p = [count(g.conflicts, 'conflicted'), count(g.staged, 'staged'), count(g.unstaged, 'modified'),
      count(g.untracked, 'untracked'), arrow(g.ahead, '\u2191'), arrow(g.behind, '\u2193')].filter(Boolean);
    return p.length ? p.join(' \u00b7 ') : 'dirty tree';
  }
  function byPath(path) { for (var i = 0; i < store.worktrees.length; i++) if (store.worktrees[i].path === path) return store.worktrees[i]; return null; }
  function matches(w) {
    var g = gitOf(w);
    if (ui.filter === 'changed' && !isChanged(g)) return false;
    if (ui.filter === 'conflicts' && !(g && g.conflicts > 0)) return false;
    if (!ui.query) return true;
    return (friendly(w) + ' ' + String(w.branch || '') + ' ' + String(w.path || '')).toLowerCase().indexOf(ui.query) >= 0;
  }
  function visible() { return store.worktrees.filter(matches); }
  function unknownCount() { var n = 0; for (var i = 0; i < store.worktrees.length; i++) if (isUnknown(gitOf(store.worktrees[i]))) n++; return n; }

  /* ---------------------------------------------------------------- graphs
     normalize value -> {nodes:[{id,label,kind,detail,meta,facts}], edges:[{from,to,label}], dropped}
     A graph is accepted from topology.dependencies / topology.contextGraph in
     the shapes a scan is likely to emit: nodes as an array or an id-keyed map,
     edges as {from,to} | {source,target}. Anything else is refused (null) so a
     mode can say so instead of drawing something that was never reported. */
  function listify(value) {
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object') {
      var keys = Object.keys(value), out = [];
      for (var i = 0; i < keys.length; i++) {
        var item = value[keys[i]], copy = { id: keys[i] };
        if (item && typeof item === 'object') for (var k in item) if (own(item, k) && copy[k] == null) copy[k] = item[k];
        out.push(copy);
      }
      return out;
    }
    return [];
  }
  function graphOf(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    var raw = listify(value.nodes || value.vertices || null), nodes = [], seen = {}, i;
    for (i = 0; i < raw.length; i++) {
      var item = raw[i];
      if (!item || typeof item !== 'object') continue;
      var id = str(item.id || item.path || item.name || item.label).trim();
      if (!id || seen[id]) continue;
      seen[id] = true;
      nodes.push({ id: id, label: str(item.label || item.name || item.id || item.path).trim() || id,
        kind: str(item.kind || item.type || item.group).trim().toLowerCase() || 'node',
        detail: str(item.detail || item.note || item.summary).trim(), meta: str(item.status).trim(), facts: [] });
    }
    var rawEdges = value.edges || value.links || value.dependencies, edges = [], dropped = 0;
    if (Array.isArray(rawEdges)) {
      for (i = 0; i < rawEdges.length; i++) {
        var edge = rawEdges[i];
        if (!edge || typeof edge !== 'object') continue;
        var from = str(edge.from || edge.source || edge.parent).trim(), to = str(edge.to || edge.target || edge.child).trim();
        if (!from || !to) continue;
        /* An edge whose endpoint the scan did not declare is counted, never
           silently drawn to a node that does not exist. */
        if (!seen[from] || !seen[to]) { dropped += 1; continue; }
        edges.push({ from: from, to: to, label: str(edge.label || edge.kind || edge.type).trim() || 'reported link' });
      }
    }
    if (!nodes.length && !edges.length && !dropped) return null;
    return { nodes: nodes, edges: edges, dropped: dropped };
  }
  /* What the bridge said about the map it published, kept so an empty canvas
     can repeat the scan's own verdict and reason instead of reading as "there
     is nothing here". This only ever words a state the snapshot stated; it
     never adds a node, a link or a count. */
  function mapEnvelope(value) {
    if (!value || typeof value !== 'object') return null;
    var reason = str(value.reason).trim(), raw = value.sources && typeof value.sources === 'object' ? value.sources : null, sources = [], key;
    if (raw) for (key in raw) if (own(raw, key) && raw[key] && typeof raw[key] === 'object' && raw[key].available === false)
      sources.push(str(raw[key].reason).trim() || key + ' is unavailable');
    return { available: typeof value.available === 'boolean' ? value.available : null,
      reason: reason, sources: sources.filter(function (text) { return text !== reason; }), truncated: value.truncated === true,
      errors: Array.isArray(value.errors) ? value.errors.length : 0 };
  }
  /* " is not available" plus whatever the scan said about why, in the words it
     used; a scan that gave no reason is reported as having given none. */
  function unavailableText(env) {
    return env.reason ? ': ' + env.reason : '. The snapshot gives no reason for it';
  }
  function graphSource(mode) { return VIEWS[mode] ? VIEWS[mode].graph() : null; }
  function nodeHay(node) { return (node.label + ' ' + node.id + ' ' + node.kind + ' ' + node.meta + ' ' + node.detail).toLowerCase(); }
  function nodeMatches(node) { return !ui.query || nodeHay(node).indexOf(ui.query) >= 0; }
  function nodeLabel(graph, id) { var list = graph ? graph.nodes : []; for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i].label; return id; }
  function nodeById(graph, id) { var list = graph ? graph.nodes : []; for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i]; return null; }

  /* The console's own Context panel is a definition list this page already
     filled from the chat API: ids, titles, counts and route labels, never
     message text. A placeholder dash means "not reported" and is dropped, so
     an unselected console yields no context graph at all. */
  function domFacts(id) {
    var dl = doc.getElementById(id), out = [];
    if (!dl || !dl.children) return out;
    for (var i = 0; i < dl.children.length; i++) {
      var term = dl.children[i];
      if (!term || String(term.tagName || '').toLowerCase() !== 'dt') continue;
      var value = term.nextElementSibling;
      while (value && String(value.tagName || '').toLowerCase() !== 'dd') value = value.nextElementSibling;
      var label = String(term.textContent || '').trim(), text = value ? String(value.textContent || '').trim() : '';
      if (!label || !text || PLACEHOLDER.test(text)) continue;
      out.push({ label: label, value: text });
    }
    return out;
  }
  function factValue(facts, label) { for (var i = 0; i < facts.length; i++) if (facts[i].label === label) return facts[i].value; return ''; }
  function contextFromDom() {
    var facts = domFacts('wf-session-facts'), route = domFacts('wf-route-facts');
    var conversation = factValue(facts, 'conversation'), title = factValue(facts, 'title');
    if (!conversation && !title) return null;
    var session = { id: 'session', label: title || conversation, kind: 'session', meta: 'reported', detail: '',
      facts: facts.filter(function (fact) { return fact.label !== 'title'; }) };
    var page = { id: 'page', label: 'This page', kind: 'page', meta: 'console', detail: 'The Wayfarer console holding this session; it reports the facts on the right and never their message text.', facts: [] };
    var routeNode = { id: 'route', label: 'Effective route', kind: 'route', meta: 'reported', detail: 'What this console reports about the route the next turn would take.', facts: route };
    var nodes = [page, session], edges = [{ from: 'page', to: 'session', label: 'reports the selected conversation' }];
    /* The route node is drawn only when the console actually reports route
       facts: an edge to a route nobody reported would be an invented link. */
    if (route.length) {
      nodes.push(routeNode);
      edges.push({ from: 'page', to: 'route', label: 'reports the console route' });
    }
    return { nodes: nodes, edges: edges, dropped: 0, fromDom: true };
  }

  /* Geometry: one repository hub, ownership lanes, cards laid out inside each lane. */
  function sharedParent(list) {
    if (!list.length) return '';
    var best = segs(parentOf(list[0].path));
    for (var i = 1; i < list.length; i++) {
      var other = segs(parentOf(list[i].path)), n = 0;
      while (n < best.length && n < other.length && best[n].toLowerCase() === other[n].toLowerCase()) n++;
      best = best.slice(0, n);
    }
    return best.join('/');
  }
  function laneLabel(head, rel) { return (head === 'checkouts' ? 'Working copies' : LANE_NAMES[head]) || (rel.length >= 3 ? head + ' \u00b7 ' + rel[1] : head); }
  /* One lane row costs two cards on a narrow screen and three when there is
     room: the same card at the same size, never a smaller one, so a laptop
     does not pay for a column it cannot read. */
  function perRow() { try { return (window.innerWidth || COMPACT_UNDER) < COMPACT_UNDER ? COMPACT_PER_ROW : WIDE_PER_ROW; } catch (e) { return WIDE_PER_ROW; } }
  function layout(list) {
    var hubSegs = segs(sharedParent(list)), order = [], index = {}, i, j, cols = perRow();
    for (i = 0; i < list.length; i++) {
      var rel = segs(list[i].path).slice(hubSegs.length), head = rel.length <= 1 ? 'checkouts' : rel[0], key = rel.length >= 3 ? head + '/' + rel[1] : head;
      (index[key] || (index[key] = { key: key, label: laneLabel(head, rel), items: [] })).items.push(list[i]);
    }
    for (var k in index) if (Object.prototype.hasOwnProperty.call(index, k)) order.push(index[k]);
    order.sort(function (a, b) { return b.items.length - a.items.length || (a.key < b.key ? -1 : 1); });
    var laneX = PAD + HUB_W + GAP_X, y = PAD, widest = 0, lanes = [], slots = [];
    for (i = 0; i < order.length; i++) {
      var width = Math.min(cols, order[i].items.length) * (CARD_W + CARD_GAP) - CARD_GAP;
      var height = Math.ceil(order[i].items.length / cols) * (CARD_H + ROW_GAP) - ROW_GAP;
      lanes.push({ key: order[i].key, label: order[i].label, count: order[i].items.length, x: laneX, y: y, w: width, h: height + LABEL_H, anchor: y + LABEL_H / 2 });
      for (j = 0; j < order[i].items.length; j++) slots.push({ path: order[i].items[j].path, w: CARD_W, h: CARD_H,
        x: laneX + (j % cols) * (CARD_W + CARD_GAP), y: y + LABEL_H + Math.floor(j / cols) * (CARD_H + ROW_GAP) });
      widest = Math.max(widest, width);
      y += height + LABEL_H + LANE_GAP;
    }
    var page = Math.max(y - LANE_GAP + PAD, 240);
    return { width: Math.max(PAD + HUB_W + GAP_X + widest + PAD, 760), height: page, root: hubSegs.join('/'), lanes: lanes, cards: slots, nodes: [], edges: [], clusters: [], columns: [],
      hub: { x: PAD, y: (page - HUB_H) / 2, w: HUB_W, h: HUB_H } };
  }
  /* Layers follow the reported edges (longest path, bounded so a reported
     cycle can never loop); within a layer nodes are ordered by label. A layer
     taller than COL_MAX wraps into side-by-side sub-columns, and a graph whose
     scan reported no link at all is grouped into one column per reported kind,
     so a long context list reads as labelled columns instead of one endless
     strip that only a fit-everything zoom could ever show. Grouping is the
     reported kind and the reported count; a vertex, link or state the scan did
     not state is still never drawn or inferred. */
  function layoutGraph(graph, list) {
    var ids = {}, layer = {}, boxed = {}, i, j, grouped, clusters = [], columns = [];
    for (i = 0; i < list.length; i++) { ids[list[i].id] = true; layer[list[i].id] = 0; }
    var edges = graph.edges.filter(function (edge) { return ids[edge.from] && ids[edge.to]; });
    if (!edges.length && list.length >= CLUSTER_MIN) {
      var index = {}, kindOrder = [];
      for (i = 0; i < list.length; i++) {
        var kind = list[i].kind || 'node';
        if (!index[kind]) { index[kind] = []; kindOrder.push(kind); }
        index[kind].push(list[i]);
      }
      kindOrder.sort(function (a, b) { return index[b].length - index[a].length || (a < b ? -1 : 1); });
      grouped = kindOrder.map(function (key) { return { label: key + ' \u00b7 ' + index[key].length + ' reported', items: index[key] }; });
    } else {
      for (var pass = 0; pass <= list.length; pass++) {
        var moved = false;
        for (i = 0; i < edges.length; i++) if (layer[edges[i].from] + 1 > layer[edges[i].to]) { layer[edges[i].to] = layer[edges[i].from] + 1; moved = true; }
        if (!moved) break;
      }
      var buckets = {};
      for (i = 0; i < list.length; i++) (buckets[layer[list[i].id]] || (buckets[layer[list[i].id]] = [])).push(list[i]);
      grouped = Object.keys(buckets).map(Number).sort(function (a, b) { return a - b; }).map(function (key) { return { label: '', items: buckets[key] }; });
    }
    var x = PAD, tallest = 0, trailing = 0;
    for (i = 0; i < grouped.length; i++) {
      var items = grouped[i].items;
      items.sort(function (a, b) { return a.label.toLowerCase() < b.label.toLowerCase() ? -1 : a.label.toLowerCase() > b.label.toLowerCase() ? 1 : (a.id < b.id ? -1 : 1); });
      var head = grouped[i].label ? CLUSTER_HEAD : 0;
      var subs = Math.max(1, Math.ceil(items.length / COL_MAX)), colW = subs * NODE_W + (subs - 1) * NODE_GAP_X;
      var colH = Math.min(items.length, COL_MAX) * (NODE_H + NODE_GAP_Y) - NODE_GAP_Y;
      for (j = 0; j < items.length; j++) {
        boxed[items[j].id] = { id: items[j].id, w: NODE_W, h: NODE_H,
          x: x + Math.floor(j / COL_MAX) * (NODE_W + NODE_GAP_X), y: PAD + (j % COL_MAX) * (NODE_H + NODE_GAP_Y) };
      }
      if (head) clusters.push({ key: 'kind', label: grouped[i].label, count: items.length,
        x: x - CLUSTER_PAD, y: Math.max(8, PAD - head - 6), w: colW + CLUSTER_PAD * 2, h: colH + head + CLUSTER_PAD + 6 });
      /* One reading stop per sub-column, not per layer: a layer that wrapped
         into side-by-side sub-columns is read column by column, so a frame can
         end on a column boundary instead of cutting the next card in half. A
         clustered group carries its label padding on its own outer edges. */
      for (j = 0; j < subs; j++) {
        var subX = x + j * (NODE_W + NODE_GAP_X), subW = NODE_W;
        if (head) {
          if (j === 0) { subX -= CLUSTER_PAD; subW += CLUSTER_PAD; }
          if (j === subs - 1) subW += CLUSTER_PAD;
        }
        columns.push({ x: subX, y: PAD, w: subW, h: colH + head });
      }
      tallest = Math.max(tallest, colH + head);
      trailing = head ? CLUSTER_GAP : COL_GAP;
      x += colW + trailing;
    }
    var width = Math.max(760, x - trailing + PAD);
    var height = Math.max(320, PAD * 2 + tallest);
    var placed = [];
    for (i = 0; i < edges.length; i++) {
      var a = boxed[edges[i].from], b = boxed[edges[i].to], forward = b.x >= a.x + a.w;
      placed.push({ from: edges[i].from, to: edges[i].to, label: edges[i].label, forward: forward,
        x1: forward ? a.x + a.w : a.x, y1: a.y + a.h / 2, x2: forward ? b.x : b.x + b.w, y2: b.y + b.h / 2 });
    }
    return { width: width, height: height, nodes: Object.keys(boxed).map(function (id) { return boxed[id]; }), edges: placed, boxed: boxed, clusters: clusters, columns: columns };
  }

  /* ------------------------------------------------------------- framing
     A frame is a rectangle over the geometry the layout just wrote. Framing a
     selection or the map's own opening changes only which part of that
     geometry the viewport shows; it never hides a card, resizes one, or adds a
     line the snapshot did not report. */
  function rect(x, y, w, h, scope) { return { x: x, y: y, w: w, h: h, scope: scope || 'opening' }; }
  function unionRect(a, b) {
    if (!a) return b;
    if (!b) return a;
    var x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
    return rect(x, y, Math.max(a.x + a.w, b.x + b.w) - x, Math.max(a.y + a.h, b.y + b.h) - y, a.scope);
  }
  function growRect(r, p) { return rect(r.x - p, r.y - p, r.w + 2 * p, r.h + 2 * p, r.scope); }
  function cardsMode() { return VIEWS[ui.mode].kind === 'cards'; }
  function slotOf(key) {
    var i;
    if (cardsMode()) { for (i = 0; i < geo.cards.length; i++) if (geo.cards[i].path === key) return geo.cards[i]; return null; }
    var slot = geo.boxed ? geo.boxed[key] : null;
    return slot ? { x: slot.x, y: slot.y, w: slot.w, h: slot.h } : null;
  }
  function laneStripOf(slot) {
    var i, best = null;
    for (i = 0; i < geo.lanes.length; i++) {
      var lane = geo.lanes[i], inside = slot.x >= lane.x - 1 && slot.y >= lane.y - 1 && slot.x + slot.w <= lane.x + lane.w + 1 && slot.y + slot.h <= lane.y + lane.h + 1;
      if (inside) best = best ? (lane.h < best.h ? lane : best) : lane;
    }
    if (!best) return null;
    return rect(best.x, best.y, best.w, Math.min(best.h, LABEL_H));
  }
  /* Reported neighbours only: the boxes come from edges the scan actually
     stated, and are bounded so one hub node cannot frame a whole canvas. */
  function neighbourBoxes(id) {
    var graph = graphSource(ui.mode), out = null, n = 0;
    if (!graph) return out;
    for (var i = 0; i < graph.edges.length && n < NEIGHBOUR_CAP; i++) {
      var edge = graph.edges[i], other = edge.from === id ? edge.to : (edge.to === id ? edge.from : null);
      if (!other) continue;
      var slot = slotOf(other);
      if (slot) { out = unionRect(out, rect(slot.x, slot.y, slot.w, slot.h, 'selection')); n += 1; }
    }
    return out;
  }
  /* The map's own opening. `budget` is the world-space box the finished frame
     may occupy at the fit floor: whole reading columns are taken while they
     fit inside it, so an opening frame lands on a column boundary and never
     slices a reported card. Without a budget the first two columns are used,
     which is the pre-budget reading of the same geometry. */
  function anchorRegion(budget) {
    var out = null, i;
    if (cardsMode()) {
      if (geo.hub) out = rect(geo.hub.x, geo.hub.y, geo.hub.w, geo.hub.h);
      if (geo.lanes.length) {
        var lane = geo.lanes[0];
        out = unionRect(out, rect(lane.x, lane.y, lane.w, Math.min(lane.h, ANCHOR_H)));
        return out;
      }
      var first = geo.cards.slice(0, perRow());
      for (i = 0; i < first.length; i++) out = unionRect(out, rect(first[i].x, first[i].y, first[i].w, first[i].h));
      return out;
    }
    var columns = geo.columns || [], cap = budget && budget.h > 0 ? Math.min(ANCHOR_H, budget.h) : ANCHOR_H;
    for (i = 0; i < columns.length; i++) {
      var next = unionRect(out, rect(columns[i].x, columns[i].y, columns[i].w, Math.min(columns[i].h, cap)));
      if (out) {
        if (budget && budget.w > 0 && next.w > budget.w) break;
        if (!budget && i >= 1) break;
      }
      out = next;
    }
    return out;
  }
  function focusRegion(budget) {
    if (ui.selected) {
      var slot = slotOf(ui.selected);
      if (slot) {
        var box = rect(slot.x, slot.y, slot.w, slot.h, 'selection');
        var near = cardsMode() ? laneStripOf(slot) : neighbourBoxes(ui.selected);
        return growRect(unionRect(box, near), 26);
      }
    }
    var anchor = anchorRegion(budget);
    return anchor ? growRect(anchor, REGION_PAD) : null;
  }
  /* The painted set: search, then an optional focus on the selected node's
     reported links, then a bounded card budget so a huge scan stays readable
     and light. Every step is a filter that is named in the count line; no step
     invents a node, and the selected node is always kept. */
  function graphVisible(graph) {
    var matched = graph ? graph.nodes.filter(nodeMatches) : [], list = matched.slice(), i;
    var focused = false, focusedFrom = matched.length;
    if (ui.focus && ui.selected && graph) {
      var keep = {}; keep[ui.selected] = true;
      for (i = 0; i < graph.edges.length; i++) {
        var edge = graph.edges[i];
        if (edge.from === ui.selected) keep[edge.to] = true;
        else if (edge.to === ui.selected) keep[edge.from] = true;
      }
      var focusedList = [];
      for (i = 0; i < list.length; i++) if (keep[list[i].id]) focusedList.push(list[i]);
      if (focusedList.length) { list = focusedList; focused = true; }
    }
    var capped = false;
    if (list.length > GRAPH_CAP) {
      var deg = {};
      for (i = 0; i < graph.edges.length; i++) { deg[graph.edges[i].from] = (deg[graph.edges[i].from] || 0) + 1; deg[graph.edges[i].to] = (deg[graph.edges[i].to] || 0) + 1; }
      list = list.slice().sort(function (a, b) {
        if (a.id === ui.selected) return -1;
        if (b.id === ui.selected) return 1;
        var da = deg[a.id] || 0, db = deg[b.id] || 0;
        if (da !== db) return db - da;
        return a.label.toLowerCase() < b.label.toLowerCase() ? -1 : a.label.toLowerCase() > b.label.toLowerCase() ? 1 : (a.id < b.id ? -1 : 1);
      }).slice(0, GRAPH_CAP);
      capped = true;
    }
    return { list: list, matched: matched.length, focused: focused, focusedFrom: focusedFrom, capped: capped };
  }
  function graphEmpty(visibleNodes, visibleEdges) {
    var mode = ui.mode, graph = graphSource(mode), total = graph ? graph.nodes.length : 0, source = VIEWS[mode].source;
    if (ui.focus && ui.selected && graph) {
      var touching = 0;
      for (var e = 0; e < graph.edges.length; e++) if (graph.edges[e].from === ui.selected || graph.edges[e].to === ui.selected) touching += 1;
      if (!touching) return { title: 'No link is reported for the selected node',
        note: 'Focus shows the selected node and the links ' + source + ' reported for it. This scan reports none, so no link is drawn here; clear Focus to read every reported node again.' };
    }
    if (total && !visibleNodes.length) return { title: 'No node matches this search',
      note: 'Clear the search box to read every node ' + source + ' reported. Nothing is inferred to fill the gap.' };
    if (mode === 'dependencies') {
      var dep = store.maps.dependencies;
      if (!dep) return { title: 'Dependency scan is not available yet',
        note: 'The bridge snapshot does not report topology.dependencies yet, so no dependency link is drawn. Dependencies are never inferred from branch names, folders or file names \u2014 when a scan lands, its nodes and links appear here.' };
      /* The scan's own verdict, in its own words: a configured-root refusal is
         not "nothing found yet" and is never dressed as one. */
      if (dep.available === false && !total) return { title: 'The bridge reports the dependency scan is not available',
        note: 'topology.dependencies' + unavailableText(dep) + '. No dependency link is drawn and none is inferred from branch names, folders or file names; a scan appears here when the bridge can read a configured ecosystem root.' };
      if (!graph || !total) return { title: 'The snapshot reports no dependency nodes',
        note: 'topology.dependencies is present but carries no nodes or links yet. The next scan may fill it in; nothing is guessed meanwhile.' };
      if (!visibleEdges.length) return { title: 'No dependency link is reported',
        note: plural(total, 'node is', 'nodes are') + ' reported for this scan with no link between them. An unreported link is never drawn as one.' };
      return null;
    }
    var ctx = store.maps.context;
    /* Without a scan and without a selected conversation there is genuinely
       nothing to map; when the scan refused, its reason is what the reader
       gets instead of an empty canvas pretending to be a census. */
    if (ctx && ctx.available === false && !total) return { title: 'The bridge reports the context scan is not available',
      note: 'topology.contextGraph' + unavailableText(ctx) + (ctx.sources.length ? ' (' + ctx.sources.join('; ') + ')' : '') +
        '. No conversation is selected on this console either, so there is no context to map. Select a conversation to read the context the console already reports; message text is never read.' };
    if (!graph) return { title: 'No context graph is available yet',
      note: 'The snapshot does not report topology.contextGraph, and no conversation is selected on this console, so there is no session context to map. Select a conversation to read its reported context, or wait for a context scan. Message text is never read.' };
    if (ctx && !total) return { title: 'The snapshot reports no context nodes',
      note: 'topology.contextGraph is present but carries no nodes or links yet. The next scan may fill it in; nothing is guessed meanwhile.' };
    if (!visibleEdges.length) return { title: 'No context link is reported',
      note: plural(visibleNodes.length, 'context node is', 'context nodes are') + ' on screen with no reported link between them' +
        (visibleNodes.length >= CLUSTER_MIN ? ', so they are grouped into columns named for the kind the scan gave each one' : '') +
        '. Nothing is connected that the bridge did not connect, and no line is drawn between the groups.' };
    return null;
  }

  /* Rendering. Every snapshot value lands as text, never as interpolated markup. */
  function keepFocusRef() {
    var focused = doc.activeElement;
    if (!focused || !focused.classList) return null;
    if (focused.classList.contains('wf-map-card')) return focused.getAttribute('data-path');
    if (focused.classList.contains('wf-map-node')) return focused.getAttribute('data-node');
    return null;
  }
  function nodeCard(node, extra) {
    var card = mk('button', 'wf-map-node is-' + kindClass(node.kind) + (extra || ''), { type: 'button', 'data-node': node.id, 'aria-pressed': 'false',
      'aria-label': node.label + ' \u00b7 ' + node.kind + ' node' + (node.meta ? ' \u00b7 ' + node.meta : '') });
    var body = [add(mk('span', 'wf-map-node-top', {}, null), [mk('span', 'wf-map-dot', {}, null), mk('span', 'wf-map-node-kind', {}, node.kind), mk('span', 'wf-map-node-state', {}, node.meta || 'reported')]),
      mk('span', 'wf-map-node-label', {}, node.label)];
    /* A node the scan named by its own id (a chat session carries no title in
       the published map) is not made to repeat that id underneath itself. */
    if (node.id !== node.label) body.push(mk('span', 'wf-map-node-id', {}, node.id));
    add(card, body);
    card.addEventListener('click', function () { select(node.id, false); });
    return card;
  }
  function emptyBlock(info, stacked) {
    var box = mk('div', stacked ? 'wf-map-empty is-stacked' : 'wf-map-empty', {}, null);
    if (!stacked) { box.style.left = PAD + 'px'; box.style.top = PAD + 'px'; }
    add(box, [mk('h3', 'wf-map-empty-title', {}, info.title), mk('p', 'wf-map-empty-note', {}, info.note)]);
    return box;
  }
  function orderCards(list) {
    var out = [];
    for (var i = 0; i < list.length; i++) out.push({ path: list[i].path, el: cardNode(list[i], ' wf-map-card-abs') });
    return out;
  }
  function rebuildCards() {
    var list = visible(), i;
    geo = layout(list);
    stage.style.width = geo.width + 'px';
    stage.style.height = geo.height + 'px';
    linkLayer.setAttribute('viewBox', '0 0 ' + geo.width + ' ' + geo.height);
    linkLayer.setAttribute('width', geo.width);
    linkLayer.setAttribute('height', geo.height);
    linkLayer.replaceChildren();
    cards = []; cardIndex = {}; notice = null;
    hubEl.hidden = false;
    hubEl.style.left = geo.hub.x + 'px'; hubEl.style.top = geo.hub.y + 'px';
    hubEl.style.width = geo.hub.w + 'px'; hubEl.style.height = geo.hub.h + 'px';
    hubRootEl.textContent = geo.root || 'this machine';
    hubNoteEl.textContent = list.length + (list.length === 1 ? ' checkout in ownership lanes' : ' checkouts in ownership lanes');
    var hubX = geo.hub.x + geo.hub.w, hubY = geo.hub.y + geo.hub.h / 2, painted = [];
    for (i = 0; i < geo.lanes.length; i++) {
      var lane = geo.lanes[i], link = svgEl('path', 'wf-map-link');
      link.setAttribute('d', 'M' + hubX + ',' + hubY + 'C' + (hubX + 48) + ',' + hubY + ' ' + (lane.x - 48) + ',' + lane.anchor + ' ' + lane.x + ',' + lane.anchor);
      linkLayer.append(link);
      var box = mk('div', 'wf-map-lane', {}, null);
      box.style.left = lane.x + 'px'; box.style.top = lane.y + 'px'; box.style.width = lane.w + 'px'; box.style.height = lane.h + 'px';
      add(box, [add(mk('div', 'wf-map-lane-head', {}, null), [mk('span', 'wf-map-lane-name', {}, lane.label),
        mk('span', 'wf-map-lane-count', {}, lane.count === 1 ? '1 checkout' : lane.count + ' checkouts')])]);
      painted.push(box);
    }
    var built_ = orderCards(list);
    /* geo.cards is grouped by ownership lane, the card list is scan order: a
       slot is matched by path so no checkout can be drawn under another lane. */
    var slotByPath = {};
    for (i = 0; i < geo.cards.length; i++) slotByPath[geo.cards[i].path] = geo.cards[i];
    for (i = 0; i < built_.length; i++) {
      var slot = slotByPath[built_[i].path];
      if (!slot) break;
      built_[i].el.style.left = slot.x + 'px'; built_[i].el.style.top = slot.y + 'px';
      built_[i].el.style.width = slot.w + 'px'; built_[i].el.style.height = slot.h + 'px';
      painted.push(built_[i].el);
      register(built_[i].el, built_[i].path, true);
    }
    var stacked = [];
    for (i = 0; i < list.length; i++) {
      var clone = cardNode(list[i], ' wf-map-card-stack');
      clone.tabIndex = 0;
      stacked.push(clone);
      register(clone, list[i].path, false);
    }
    stackEl.replaceChildren.apply(stackEl, stacked);
    if (!list.length) {
      var blank = mk('p', 'wf-map-blank', {}, blankText());
      blank.style.left = (PAD + HUB_W + GAP_X) + 'px'; blank.style.top = (PAD + 8) + 'px';
      painted.push(blank);
    }
    lanesEl.replaceChildren.apply(lanesEl, painted);
    if (ui.selected && !cardIndex[ui.selected]) ui.selected = null;
  }
  function rebuildGraph() {
    var graph = graphSource(ui.mode), picked = graphVisible(graph), list = picked.list;
    var source = graph || { nodes: [], edges: [], dropped: 0 };
    geo = layoutGraph(source, list);
    var ids = {};
    for (var i = 0; i < list.length; i++) ids[list[i].id] = true;
    var edges = source.edges.filter(function (edge) { return ids[edge.from] && ids[edge.to]; });
    notice = graphEmpty(list, edges);
    if (!notice && picked.capped) notice = { title: 'Showing ' + list.length + ' of ' + picked.matched + ' reported nodes',
      note: 'The map paints a bounded set of cards so each one stays readable. Search a node, or select one and turn Focus on, to bring its reported links back in. Every card here is a node ' + VIEWS[ui.mode].source + ' reported.' };
    stage.style.width = geo.width + 'px';
    stage.style.height = geo.height + 'px';
    linkLayer.setAttribute('viewBox', '0 0 ' + geo.width + ' ' + geo.height);
    linkLayer.setAttribute('width', geo.width);
    linkLayer.setAttribute('height', geo.height);
    linkLayer.replaceChildren();
    cards = []; cardIndex = {};
    hubEl.hidden = true;
    var painted = [], stacked = [];
    /* Clusters are the reported kind of a graph whose scan reported no link:
       a labelled group box, no line between groups, and no state on the box
       beyond the count the scan gave. */
    for (i = 0; i < (geo.clusters || []).length; i++) {
      var cluster = geo.clusters[i], clusterBox = mk('div', 'wf-map-lane wf-map-cluster', {}, null);
      clusterBox.style.left = cluster.x + 'px'; clusterBox.style.top = cluster.y + 'px';
      clusterBox.style.width = cluster.w + 'px'; clusterBox.style.height = cluster.h + 'px';
      add(clusterBox, [add(mk('div', 'wf-map-lane-head', {}, null), [mk('span', 'wf-map-lane-name', {}, cluster.label),
        mk('span', 'wf-map-lane-count', {}, cluster.count + ' reported')])]);
      painted.push(clusterBox);
    }
    for (i = 0; i < geo.edges.length; i++) {
      var edge = geo.edges[i], path = svgEl('path', 'wf-map-link wf-map-edge');
      var bend = Math.max(28, Math.abs(edge.x2 - edge.x1) / 3);
      path.setAttribute('d', 'M' + edge.x1 + ',' + edge.y1 + 'C' + (edge.x1 + (edge.forward ? bend : -bend)) + ',' + edge.y1 +
        ' ' + (edge.x2 + (edge.forward ? -bend : bend)) + ',' + edge.y2 + ' ' + edge.x2 + ',' + edge.y2);
      path.setAttribute('data-from', edge.from);
      path.setAttribute('data-to', edge.to);
      linkLayer.append(path);
    }
    for (i = 0; i < list.length; i++) {
      var slot = geo.boxed[list[i].id];
      var node = nodeCard(list[i], ' wf-map-node-abs');
      node.style.left = slot.x + 'px'; node.style.top = slot.y + 'px';
      node.style.width = slot.w + 'px'; node.style.height = slot.h + 'px';
      painted.push(node);
      register(node, list[i].id, true);
      var twins = nodeCard(list[i], ' wf-map-node-stack');
      twins.tabIndex = 0;
      stacked.push(twins);
      register(twins, list[i].id, false);
    }
    /* A notice that has cards beside it belongs in the rail and the count, not
       painted over the first column it would cover. */
    if (notice && !list.length) painted.push(emptyBlock(notice, false));
    if (notice) stacked.push(emptyBlock(notice, true));
    lanesEl.replaceChildren.apply(lanesEl, painted);
    stackEl.replaceChildren.apply(stackEl, stacked);
    if (ui.selected && !cardIndex[ui.selected]) ui.selected = null;
  }
  function render() {
    if (!built) return;
    var keep = keepFocusRef();
    if (VIEWS[ui.mode].kind === 'cards') rebuildCards(); else rebuildGraph();
    /* A selection the rebuild dropped (filter, search or a new snapshot) cannot
       keep a focus filter pointed at a node that is no longer on the canvas. */
    if (!ui.selected || cardsMode()) ui.focus = false;
    paintSelection();
    renderDetail();
    paintChrome();
    paintState();
    applyView();
    settleFit();
    if (keep && cardIndex[keep]) cardIndex[keep][0].focus();
  }
  function blankText() {
    if (store.phase === 'auth') return store.message;
    if (store.phase === 'error') return 'Bridge unreachable \u2014 ' + store.message;
    if (store.worktrees.length) return 'No worktree matches this search and filter. Unknown git state is never folded into another filter.';
    return store.phase === 'empty' ? 'No worktrees reported yet. Git worktrees appear here as soon as the bridge scan finds them.' : 'Reading the local bridge\u2026';
  }
  function cardNode(w, extra) {
    var g = gitOf(w), state = g ? g.state : 'unknown', head = String(w.head || '');
    var card = mk('button', 'wf-map-card is-' + state + (extra || ''), { type: 'button', 'data-path': w.path, 'aria-pressed': 'false',
      'aria-label': friendly(w) + ' \u00b7 ' + state + ' \u00b7 ' + w.path });
    add(card, [add(mk('span', 'wf-map-card-top', {}, null), [mk('span', 'wf-map-dot', {}, null), mk('span', 'wf-map-branch', {}, friendly(w)),
      mk('span', 'wf-map-state', {}, state)]), mk('span', 'wf-map-folder', {}, leaf(w.path)), mk('span', 'wf-map-meta', {}, summary(g)),
      mk('span', 'wf-map-head', {}, (head ? head.slice(0, 8) : 'no head') + ' \u00b7 ' + (parentOf(w.path) || 'local'))]);
    card.addEventListener('click', function () { select(w.path, false); });
    return card;
  }
  function register(element, key, roving) { (cardIndex[key] || (cardIndex[key] = [])).push(element); if (roving) cards.push({ path: key, el: element }); }
  function paintSelection() {
    Object.keys(cardIndex).forEach(function (key) {
      cardIndex[key].forEach(function (element) { element.classList.toggle('is-selected', key === ui.selected); element.setAttribute('aria-pressed', String(key === ui.selected)); });
    });
    for (var i = 0; i < cards.length; i++) cards[i].el.tabIndex = ui.selected ? (cards[i].path === ui.selected ? 0 : -1) : (i === 0 ? 0 : -1);
    /* The reported links that touch the selection are the ones the reader is
       reading, so they are the only ones drawn at full strength. Every other
       reported link stays on the canvas, quietly: none is added, hidden or
       re-routed to make the selection look better connected than it is. */
    var marks = linkLayer ? linkLayer.querySelectorAll('path[data-from]') : [];
    for (var j = 0; j < marks.length; j++) {
      var hot = !!ui.selected && (marks[j].getAttribute('data-from') === ui.selected || marks[j].getAttribute('data-to') === ui.selected);
      marks[j].classList.toggle('is-hot', hot);
    }
  }
  function select(key, focus) {
    ui.selected = key;
    paintSelection();
    renderDetail();
    paintChrome();
    if (focus && cardIndex[key] && cardIndex[key][0]) cardIndex[key][0].focus();
  }
  function field(label, value, mono) {
    return add(mk('div', 'wf-map-field', {}, null), [mk('span', 'wf-map-key', {}, label),
      mk('span', mono ? 'wf-map-val wf-map-mono' : 'wf-map-val', {}, value)]);
  }
  function copyRow(label, value) {
    var button = mk('button', 'wf-map-copy', { type: 'button', 'aria-label': 'Copy ' + label + ': ' + value });
    add(button, [mk('span', 'wf-map-val wf-map-mono', {}, value), mk('span', 'wf-map-flash', {}, '')]);
    button.addEventListener('click', function () { copy(button, value); });
    return add(mk('div', 'wf-map-field', {}, null), [mk('span', 'wf-map-key', {}, label), button]);
  }
  function copy(button, value) {
    var flash = button.querySelector('.wf-map-flash');
    var done = function (ok) {
      flash.textContent = ok ? 'copied' : 'copy blocked';
      button.classList.add('is-flash');
      clearTimeout(button.__flash);
      button.__flash = setTimeout(function () { button.classList.remove('is-flash'); flash.textContent = ''; }, 1600);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(value).then(function () { done(true); }, function () { done(false); });
    else done(false);
  }
  function laneLabelFor(path) { var rel = segs(path).slice(segs(geo.root).length); return rel[0] ? laneLabel(rel[0], rel) : ''; }
  function renderDetail() {
    if (VIEWS[ui.mode].kind === 'cards') renderCardDetail(); else renderNodeDetail();
  }
  function renderCardDetail() {
    var w = ui.selected ? byPath(ui.selected) : null, out = [];
    if (!w) out.push(mk('p', 'wf-map-detail-empty', {}, store.worktrees.length
      ? 'Select a worktree card to read its branch, path, head and git counts.' : 'No worktree is reported yet.'));
    else {
      var g = gitOf(w), state = g ? g.state : 'unknown';
      out.push(mk('h3', 'wf-map-detail-title', {}, friendly(w)));
      out.push(add(mk('div', 'wf-map-detail-badges', {}, null), [mk('span', 'wf-map-chip is-' + state, {}, state === 'unknown' ? 'git unknown' : state),
        mk('span', 'wf-map-chip', {}, leaf(w.path))]));
      out.push(copyRow('Branch', String(w.branch || 'detached')));
      out.push(copyRow('Path', String(w.path || '')));
      out.push(field('Head', String(w.head || 'not reported'), true));
      if (!g) out.push(mk('p', 'wf-map-detail-note', {}, 'Git detail is not reported for this worktree yet. Unknown is never shown as clean, and the next scan may fill it in.'));
      else {
        out.push(field('State', g.state, false));
        out.push(field('Staged / modified / untracked', num(g.staged) + ' / ' + num(g.unstaged) + ' / ' + num(g.untracked), true));
        out.push(field('Conflicts', String(num(g.conflicts)), true));
        out.push(field('Ahead / behind', g.upstream ? num(g.ahead) + ' / ' + num(g.behind) : 'Not tracked \u00b7 no upstream reported', true));
        out.push(field('Upstream', g.upstream || 'not reported', true));
        out.push(field('Last checked', g.checkedAt ? clock(g.checkedAt) + ' \u00b7 ' + ago(g.checkedAt) : 'not reported', false));
        if (g.error) out.push(mk('p', 'wf-map-detail-note is-error', {}, g.error));
        if (g.state === 'unknown') out.push(mk('p', 'wf-map-detail-note', {}, 'The bridge has not reported a clean or dirty verdict for this worktree.'));
      }
      out.push(mk('p', 'wf-map-detail-note', {}, 'Ownership lane: ' + (laneLabelFor(w.path) || 'checkouts') +
        '. Links here are directory ownership only \u2014 never ancestry, merge, PR or dependency data.'));
    }
    detailEl.replaceChildren.apply(detailEl, out);
  }
  /* The rail reads a node and the links the snapshot reported for it: incoming
     and outgoing edges only, bounded, and never a link the scan did not state. */
  function renderNodeDetail() {
    var graph = graphSource(ui.mode), node = ui.selected ? nodeById(graph, ui.selected) : null, out = [];
    if (!node) {
      out.push(mk('p', 'wf-map-detail-empty', {}, notice ? notice.note
        : 'Select a node to read the links ' + VIEWS[ui.mode].source + ' reported for it.'));
    } else {
      out.push(mk('h3', 'wf-map-detail-title', {}, node.label));
      out.push(add(mk('div', 'wf-map-detail-badges', {}, null), [mk('span', 'wf-map-chip', {}, node.kind + ' node'),
        mk('span', 'wf-map-chip', {}, node.meta || 'reported')]));
      out.push(copyRow('Id', node.id));
      if (node.detail) out.push(mk('p', 'wf-map-detail-note', {}, node.detail));
      for (var i = 0; i < node.facts.length; i++) out.push(field(node.facts[i].label, node.facts[i].value, false));
      if (graph) {
        var links = graph.edges.filter(function (edge) { return edge.from === node.id || edge.to === node.id; });
        var list = mk('ul', 'wf-map-reflist', {}, null);
        if (!links.length) list.append(el('li', null, 'No link is reported for this node.'));
        var shown = Math.min(links.length, LINK_CAP);
        for (i = 0; i < shown; i++) {
          var link = links[i], outgoing = link.from === node.id;
          list.append(el('li', null, (outgoing ? '\u2192 ' : '\u2190 ') + (outgoing ? nodeLabel(graph, link.to) : nodeLabel(graph, link.from)) + ' \u00b7 ' + link.label));
        }
        if (links.length > shown) list.append(el('li', null, '\u2026and ' + (links.length - shown) + ' more reported links.'));
        out.push(add(mk('div', 'wf-map-field', {}, null), [mk('span', 'wf-map-key', {}, 'Reported links'), list]));
      }
      out.push(mk('p', 'wf-map-detail-note', {}, 'Every edge on this canvas was reported by ' + VIEWS[ui.mode].source +
        '. Cards the scan reported without any link sit in columns named for their reported kind, and no line is drawn between them. ' +
        'A vertex or a link the scan did not state is never drawn or inferred here.'));
    }
    detailEl.replaceChildren.apply(detailEl, out);
  }
  function bridgeWarnings() {
    return store.errors.length ? [plural(store.errors.length, 'bridge warning', 'bridge warnings')] : [];
  }
  function cardCountText() {
    var shown = visible().length, total = store.worktrees.length, unknown = unknownCount(),
      parts = [shown + (shown === 1 ? ' worktree' : ' worktrees')];
    if (shown !== total) parts.push((total - shown) + ' filtered out');
    if (unknown) parts.push(unknown + ' git unknown');
    return parts.concat(bridgeWarnings()).join(' \u00b7 ');
  }
  function graphCountText() {
    var graph = graphSource(ui.mode), all = graph ? graph.nodes : [], picked = graphVisible(graph), shown = picked.list, ids = {}, edges = 0, i;
    for (i = 0; i < shown.length; i++) ids[shown[i].id] = true;
    if (graph) for (i = 0; i < graph.edges.length; i++) if (ids[graph.edges[i].from] && ids[graph.edges[i].to]) edges += 1;
    var parts = [plural(shown.length, 'node', 'nodes'), plural(edges, 'link', 'links')];
    if (picked.focused) parts.push('focused on the selection' + (picked.focusedFrom > shown.length ? ', ' + (picked.focusedFrom - shown.length) + ' hidden' : ''));
    if (picked.capped) parts.push('capped at ' + GRAPH_CAP + ' of ' + picked.matched + ' matches');
    if (picked.matched !== all.length) parts.push((all.length - picked.matched) + ' filtered out');
    if (graph && graph.dropped) parts.push(plural(graph.dropped, 'link referenced', 'links referenced') + ' an undeclared node');
    if (graph && graph.fromDom) parts.push('from this console\u2019s own context panel');
    var env = store.maps[ui.mode];
    if (env && env.available === false) parts.push('scan not available');
    return parts.concat(bridgeWarnings()).join(' \u00b7 ');
  }
  function paintChrome() {
    var panel = VIEWS[ui.mode];
    for (var name in modeEls) if (modeEls[name]) modeEls[name].setAttribute('aria-pressed', String(name === ui.mode));
    if (filtersEl) filtersEl.hidden = panel.kind !== 'cards';
    hubEl.hidden = panel.kind !== 'cards';
    if (focusBtn) {
      focusBtn.hidden = panel.kind !== 'graph';
      focusBtn.disabled = !ui.selected;
      focusBtn.setAttribute('aria-pressed', String(!!(ui.focus && ui.selected)));
      focusBtn.title = ui.selected ? 'Show only ' + ui.selected + ' and the links the scan reported for it' : 'Select a node first, then focus its reported links';
      focusBtn.setAttribute('aria-label', focusBtn.title);
    }
    var input = root.querySelector('#wf-map-q');
    if (input) { input.placeholder = panel.search; input.setAttribute('aria-label', panel.search); }
    if (searchLabelEl) searchLabelEl.textContent = panel.search;
    viewport.setAttribute('aria-label', panel.label + ' canvas. Scroll or drag to pan, Shift with the wheel pans sideways, Control or Command with the wheel zooms at the pointer. Arrow keys move between items, plus and minus zoom, F fits the selection, zero resets.');
    countEl.textContent = panel.kind === 'cards' ? cardCountText() : graphCountText();
  }
  function paintState() {
    var phase = store.phase, panel = VIEWS[ui.mode], text = 'Updated ' + clock(store.at) + ' \u00b7 refreshed every 30s while this view is on screen';
    if (phase === 'idle' || phase === 'loading') text = 'Reading the local bridge\u2026';
    else if (phase === 'auth') text = store.message;
    else if (phase === 'error') text = 'Bridge unreachable \u2014 ' + store.message + '. Retrying every 30 seconds while this view is visible.';
    else if (phase === 'empty' && panel.kind === 'cards') text = 'The bridge reports no worktrees yet \u2014 the map fills in when the next scan lands.';
    else if (phase === 'empty' && !store.reported[ui.mode]) text = 'Waiting for ' + panel.source + ' \u2014 ' + panel.label + ' fills in when the bridge reports a scan.';
    stateEl.textContent = text;
    stateEl.classList.toggle('is-error', phase === 'error' || phase === 'auth');
    warnEl.hidden = !store.errors.length;
    if (!store.errors.length) return;
    warnListEl.replaceChildren();
    for (var i = 0; i < store.errors.length; i++) warnListEl.append(el('li', null, store.errors[i]));
    warnEl.firstChild.textContent = 'Bridge scan warnings (' + store.errors.length + ')';
  }
  function applyView() {
    stage.style.transform = 'translate3d(' + view.x + 'px,' + view.y + 'px,0) scale(' + view.k + ')';
    var pct = Math.round(view.k * 100) + '%';
    zoomEl.textContent = pct;
    zoomEl.title = viewNote ? 'Zoom ' + pct + ' \u00b7 ' + viewNote : 'Zoom ' + pct;
    if (fitNoteEl) { fitNoteEl.hidden = !viewNote; fitNoteEl.textContent = viewNote; }
  }
  /* Fit never shrinks the canvas below MIN_K, where a card label stops being
     readable, and it never reports a whole map as framed when it is not. When
     the full extent cannot fit legibly the frame lands on the selection, or on
     the map's own opening (the hub and first lane, or the first columns), and
     the reader pans or zooms from there. */
  function fit() {
    var box = viewport.getBoundingClientRect();
    /* A hidden or not-yet-laid-out viewport measures zero: report that no fit
       happened, so the first real screen switch or resize can still do it. */
    if (!box.width || !box.height) return false;
    var availW = Math.max(180, box.width - FIT_PAD * 2), availH = Math.max(180, box.height - FIT_PAD * 2);
    var frame = rect(0, 0, Math.max(1, geo.width), Math.max(1, geo.height), 'all');
    var k = Math.min(MAX_FIT_K, availW / frame.w, availH / frame.h);
    if (k < MIN_K) {
      /* The budget is the world-space box a frame may occupy at the fit floor,
         outside the padding focusRegion() adds: the opening lands on whole
         reading columns and a whole number of rows, so the frame it reports
         is the frame the reader sees. */
      var budget = { w: Math.max(1, availW / MIN_K - REGION_PAD * 2), h: Math.max(1, availH / MIN_K - REGION_PAD * 2) };
      var region = focusRegion(budget);
      if (region && region.w > 0 && region.h > 0) {
        frame = region;
        k = Math.min(MAX_FIT_K, availW / region.w, availH / region.h);
      } else {
        frame.scope = 'opening';
      }
    }
    view.k = Math.max(MIN_K, Math.min(MAX_FIT_K, k));
    var drawW = frame.w * view.k, drawH = frame.h * view.k;
    view.x = drawW <= box.width - 6 ? (box.width - drawW) / 2 - frame.x * view.k : FIT_PAD - frame.x * view.k;
    view.y = drawH <= box.height - 6 ? (box.height - drawH) / 2 - frame.y * view.k : FIT_PAD - frame.y * view.k;
    viewNote = frame.scope === 'all' ? '' : (frame.scope === 'selection'
      ? 'framed to the selection \u2014 pan or zoom for the rest'
      : 'framed to the readable opening \u2014 pan, zoom or Fit a selection');
    applyView();
    return true;
  }
  function settleFit() {
    if (!fitPending || !fit()) return;
    fitPending = false; fitDone = true;
  }
  function zoomAt(factor, clientX, clientY) {
    var box = viewport.getBoundingClientRect(), k = Math.min(MAX_ZOOM_K, Math.max(MIN_ZOOM_K, view.k * factor));
    var px = clientX == null ? box.width / 2 : clientX - box.left, py = clientY == null ? box.height / 2 : clientY - box.top;
    view.x = px - (px - view.x) * (k / view.k);
    view.y = py - (py - view.y) * (k / view.k);
    view.k = k;
    viewNote = '';
    applyView();
  }
  function resetView() { ui.selected = null; ui.focus = false; viewNote = ''; render(); fit(); viewport.focus(); }

  /* Fetch lifecycle: one poll every 30s while visible, the oldest response aborted. */
  function isActive() {
    if (doc.hidden || !root || root.hidden) return false;
    if (screenSeen) return screenSeen === SCREEN;
    var app = doc.querySelector('.wf-app'), attr = app && app.getAttribute('data-screen');
    return attr ? attr === SCREEN : true;
  }
  function applySnapshot(snapshot) {
    var topo = snapshot && snapshot.topology, list = topo && Array.isArray(topo.worktrees) ? topo.worktrees : [];
    store.worktrees = list.filter(function (w) { return w && typeof w.path === 'string' && w.path; });
    store.errors = topo && Array.isArray(topo.errors) ? topo.errors.filter(function (e) { return typeof e === 'string' && e; }) : [];
    store.at = topo && typeof topo.at === 'number' && isFinite(topo.at) ? topo.at : (snapshot && typeof snapshot.at === 'number' ? snapshot.at : Date.now());
    store.reported.dependencies = !!topo && own(topo, 'dependencies') && topo.dependencies != null;
    store.reported.context = !!topo && own(topo, 'contextGraph') && topo.contextGraph != null;
    store.maps.dependencies = mapEnvelope(topo && topo.dependencies);
    store.maps.context = mapEnvelope(topo && topo.contextGraph);
    store.graphs.dependencies = graphOf(topo && topo.dependencies);
    store.graphs.context = graphOf(topo && topo.contextGraph);
    store.phase = store.worktrees.length ? 'ready' : 'empty';
    store.message = '';
    /* The first non-empty answer earns one fit. Later polls leave whatever
       pan and zoom the reader has already set exactly where it is. */
    if (!fitDone && store.worktrees.length) fitPending = true;
  }
  async function refresh() {
    if (!built || !isActive()) return;
    if (controller) controller.abort();
    var mine = new AbortController();
    controller = mine;
    if (!store.at) { store.phase = 'loading'; paintState(); }
    try {
      var response = await fetch(SNAPSHOT, { method: 'GET', cache: 'no-store', credentials: 'same-origin',
        headers: { 'x-dashboard-token': token(), accept: 'application/json' }, signal: mine.signal });
      if (mine !== controller) return;
      if (response.status === 401 || response.status === 403) {
        store.phase = 'auth';
        store.message = 'Dashboard token rejected (HTTP ' + response.status + '). Reload this page to pick up the current bridge token.';
      } else if (!response.ok) { store.phase = 'error'; store.message = 'HTTP ' + response.status; }
      else {
        /* Re-check ownership after the body read: a newer poll may have
           started while this one was parsing, and its answer is the fresh
           one. Applying here would paint a stale snapshot over it. */
        var payload = await response.json();
        if (mine !== controller) return;
        applySnapshot(payload);
      }
    } catch (error) {
      if (mine !== controller || (error && error.name === 'AbortError')) return;
      store.phase = 'error';
      store.message = (error && error.message) || 'network error';
    } finally { if (mine === controller) controller = null; }
    if (controller) return;
    render();
  }
  function schedule() { stop(); if (active && built) timer = setTimeout(tick, POLL_MS); }
  function tick() { timer = null; refresh().then(schedule, schedule); }
  function stop() { if (timer) clearTimeout(timer); timer = null; }
  function sync() {
    var on = isActive();
    if (on === active) return;
    active = on;
    if (active) { refresh(); schedule(); }
    else { stop(); if (controller) { controller.abort(); controller = null; } }
  }

  /* Wiring. The wheel over the canvas pans it without needing focus; Control
     or Command turns it into a pointer-anchored zoom, and Shift pans sideways. */
  function setFilter(key) {
    ui.filter = key;
    Object.keys(filterEls).forEach(function (name) { filterEls[name].setAttribute('aria-pressed', String(name === key)); });
    render();
    fit();
  }
  /* A mode change is a new composition: selection and search reset, and the new
     geometry is framed once. The reader's later pan and zoom are left alone. */
  function setMode(key) {
    if (!VIEWS[key] || key === ui.mode) return;
    ui.mode = key;
    ui.selected = null;
    ui.focus = false;
    ui.query = '';
    var input = root.querySelector('#wf-map-q');
    if (input) input.value = '';
    render();
    fitPending = true;
    settleFit();
  }
  /* Focus is a filter, not a drawing: it keeps the selected node and the links
     the snapshot reported for it, and drops the rest. The count line names it,
     and turning it off restores every reported node untouched. */
  function toggleFocus() {
    if (cardsMode()) return;
    ui.focus = ui.selected ? !ui.focus : false;
    render();
    fit();
  }
  function wire() {
    var input = root.querySelector('#wf-map-q');
    input.addEventListener('input', function () { ui.query = input.value.trim().toLowerCase(); render(); fit(); });
    viewport.addEventListener('pointerdown', function (event) {
      if (event.button !== 0 || (event.target.closest && event.target.closest('button'))) return;
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, vx: view.x, vy: view.y };
      if (viewport.setPointerCapture) viewport.setPointerCapture(event.pointerId);
      viewport.classList.add('is-panning');
    });
    var endDrag = function (event) { if (!drag || (event && event.pointerId !== drag.id)) return; drag = null; viewport.classList.remove('is-panning'); };
    viewport.addEventListener('pointermove', function (event) {
      if (!drag || event.pointerId !== drag.id) return;
      view.x = drag.vx + (event.clientX - drag.x);
      view.y = drag.vy + (event.clientY - drag.y);
      viewNote = '';
      applyView();
    });
    viewport.addEventListener('pointerup', endDrag);
    viewport.addEventListener('pointercancel', endDrag);
    /* The wheel over the canvas belongs to the map, never to the page: an
       ordinary wheel or two-finger scroll pans both axes, Shift sends the
       vertical wheel sideways, and Control/Command zooms about the pointer.
       Focus is not required — a pointer over the viewport is enough. deltaMode
       is normalised so a line- or page-mode wheel moves the same distance as a
       pixel one, and the event is always consumed: the page behind the canvas
       never scrolls and the browser never zooms. */
    viewport.addEventListener('wheel', function (event) {
      var line = 16, pageX = Math.max(1, viewport.clientWidth), pageY = Math.max(1, viewport.clientHeight);
      var unitX = event.deltaMode === 1 ? line : (event.deltaMode === 2 ? pageX : 1);
      var unitY = event.deltaMode === 1 ? line : (event.deltaMode === 2 ? pageY : 1);
      var dx = (event.deltaX || 0) * unitX, dy = (event.deltaY || 0) * unitY;
      if (!dx && !dy) return;
      event.preventDefault();
      if (event.ctrlKey || event.metaKey) {
        if (dy) zoomAt(Math.pow(1.0015, -dy), event.clientX, event.clientY);
        return;
      }
      /* A positive delta is the reader pushing the content away: the map
         moves up/left under the wheel, exactly as the page behind it would
         scroll. Shift folds the vertical wheel into that same sideways push. */
      view.x -= event.shiftKey ? dx + dy : dx;
      if (!event.shiftKey) view.y -= dy;
      viewNote = '';
      applyView();
    }, { passive: false });
    viewport.addEventListener('keydown', function (event) {
      if (event.key === '+' || event.key === '=') { zoomAt(1.15); event.preventDefault(); return; }
      if (event.key === '-') { zoomAt(1 / 1.15); event.preventDefault(); return; }
      if (event.key === 'f' || event.key === 'F') { fit(); event.preventDefault(); return; }
      if (event.key === '0') { resetView(); event.preventDefault(); return; }
      if (event.key === 'Escape' && ui.focus) { ui.focus = false; render(); fit(); event.preventDefault(); return; }
      if (event.key === 'Escape' && ui.selected) { ui.selected = null; paintSelection(); renderDetail(); paintChrome(); event.preventDefault(); return; }
      var current = -1, i;
      for (i = 0; i < cards.length; i++) if (cards[i].path === ui.selected) current = i;
      var next = event.key === 'Home' ? 0 : (event.key === 'End' ? cards.length - 1 : -1);
      if (next < 0 && (event.key === 'ArrowRight' || event.key === 'ArrowDown')) next = current < 0 ? 0 : Math.min(cards.length - 1, current + 1);
      if (next < 0 && (event.key === 'ArrowLeft' || event.key === 'ArrowUp')) next = current < 0 ? cards.length - 1 : Math.max(0, current - 1);
      if (next >= 0 && cards[next]) { event.preventDefault(); select(cards[next].path, true); }
    });
    doc.addEventListener('wayfarer:screen', function (event) {
      var detail = event && event.detail, name = typeof detail === 'string' ? detail : detail && detail.screen;
      if (typeof name === 'string' && name) screenSeen = name;
      labelTab();
      sync();
    });
    doc.addEventListener('visibilitychange', sync);
    /* A resize is only allowed to finish a fit that is still pending; an
       already-fitted view keeps the reader's own pan and zoom. */
    window.addEventListener('resize', settleFit);
    if (window.MutationObserver) new MutationObserver(function () { boot(); labelTab(); sync(); })
      .observe(doc.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'data-screen'] });
  }
  /* The visible tab label reads Maps; the document's own markup still says
     "Work map", so the label is adopted here through text, never by rewriting
     the document. The crumb is the shell's own text and is only matched, never
     fought for: it is relabelled the moment the shell paints it. */
  function labelTab() {
    try {
      var tab = doc.getElementById('wf-tab-map');
      if (tab && tab.textContent.trim() === 'Work map') tab.textContent = TAB_LABEL;
      var section = doc.getElementById('wf-workmap');
      if (section && section.getAttribute('aria-label') === 'Work map') section.setAttribute('aria-label', TAB_LABEL);
      var crumb = doc.getElementById('wf-crumb');
      if (crumb && crumb.textContent.trim() === 'Work map') crumb.textContent = TAB_LABEL;
    } catch (error) { /* an engine without the nodes: the tab keeps its own label */ }
  }
  function build() {
    if (built || !root) return;
    countEl = mk('span', 'wf-map-count', { role: 'status', 'aria-live': 'polite' });
    searchLabelEl = mk('label', 'wf-map-sr', { for: 'wf-map-q' }, VIEWS[ui.mode].search);
    focusBtn = mk('button', 'wf-map-btn wf-map-focus', { id: 'wf-map-focus', type: 'button', 'aria-pressed': 'false', disabled: true,
      title: 'Select a node first, then focus its reported links', 'aria-label': 'Select a node first, then focus its reported links' }, 'Focus');
    focusBtn.addEventListener('click', toggleFocus);
    var bar = add(mk('div', 'wf-map-toolbar', { role: 'toolbar', 'aria-label': 'Maps controls' }), [
      toolbarModes(),
      add(mk('div', 'wf-map-search', {}, null), [searchLabelEl,
        mk('input', 'wf-map-input', { id: 'wf-map-q', type: 'search', autocomplete: 'off', placeholder: VIEWS[ui.mode].search })]),
      toolbarFilters(), focusBtn, mk('span', 'wf-map-spacer', {}, null), countEl
    ]);
    [['wf-map-out', '\u2212', 'Zoom out', function () { zoomAt(1 / 1.15); }], ['wf-map-in', '+', 'Zoom in', function () { zoomAt(1.15); }],
      ['wf-map-fit', 'Fit', 'Fit the selection, or the readable opening of the map, in view', fit],
      ['wf-map-reset', 'Reset', 'Reset zoom, pan and selection', resetView]].forEach(function (spec) {
      var button = mk('button', 'wf-map-btn', { id: spec[0], type: 'button', 'aria-label': spec[2], title: spec[2] }, spec[1]);
      button.addEventListener('click', spec[3]);
      bar.append(button);
    });
    stateEl = mk('p', 'wf-map-state', { role: 'status', 'aria-live': 'polite' });
    viewport = mk('div', 'wf-map-view', { id: 'wf-map-view', tabIndex: 0, role: 'group',
      'aria-label': 'Maps canvas. Scroll or drag to pan, Shift with the wheel pans sideways, Control or Command with the wheel zooms at the pointer. Arrow keys move between items, plus and minus zoom, F fits, zero resets.' });
    linkLayer = svgEl('svg', 'wf-map-links');
    linkLayer.setAttribute('aria-hidden', 'true');
    linkLayer.setAttribute('focusable', 'false');
    hubRootEl = mk('span', 'wf-map-hub-root', {}, '');
    hubNoteEl = mk('span', 'wf-map-hub-note', {}, '');
    hubEl = add(mk('div', 'wf-map-hub', {}, null), [mk('span', 'wf-map-hub-kicker', {}, 'Repository hub'), hubRootEl, hubNoteEl,
      mk('span', 'wf-map-hub-legend', {}, 'Ownership lanes \u2192')]);
    lanesEl = mk('div', 'wf-map-lanes', {}, null);
    stage = add(mk('div', 'wf-map-stage', {}, null), [linkLayer, lanesEl, hubEl]);
    zoomEl = mk('span', 'wf-map-zoom', {}, '');
    fitNoteEl = mk('span', 'wf-map-fitnote', {}, '');
    fitNoteEl.hidden = true;
    add(viewport, [stage, zoomEl, fitNoteEl]);
    detailEl = mk('div', 'wf-map-detail', {}, null);
    var rail = add(mk('aside', 'wf-map-rail', { 'aria-label': 'Selected item' }), [detailEl]);
    var body = add(mk('div', 'wf-map-body', {}, null), [viewport, rail]);
    stackEl = mk('div', 'wf-map-stack', {}, null);
    warnListEl = mk('ul', 'wf-map-warnlist', {}, null);
    warnEl = add(mk('details', 'wf-map-warnings', {}, null), [mk('summary', null, {}, 'Bridge scan warnings'), warnListEl]);
    warnEl.hidden = true;
    /* One line here. The ownership, ancestry and unknown-state caveats live in
       the detail rail, next to the item they describe, and the sentence itself
       is a disclosure beside the zoom controls: it opens over the canvas
       instead of parking a legend row along the bottom edge of the screen. */
    var legend = add(mk('div', 'wf-map-legend', {}, null),
      [mk('p', null, {}, 'Each mode reads one key of the bridge snapshot: worktrees and Git status, reported dependencies, and the context this console already reports.')]);
    bar.append(add(mk('details', 'wf-map-info', {}, null),
      [mk('summary', 'wf-map-info-summary', { title: 'What each map mode reads' }, 'Map info'),
        add(mk('div', 'wf-map-info-body', {}, null), [legend])]));
    root.append(add(mk('div', 'wf-map', {}, null), [bar, stateEl, body, stackEl, warnEl]));
    built = true;
    labelTab();
    paintChrome();
    wire();
  }
  function toolbarModes() {
    var segment = mk('div', 'wf-map-modes', { role: 'group', 'aria-label': 'Map mode' });
    for (var i = 0; i < MODE_KEYS.length; i++) {
      var key = MODE_KEYS[i], button = mk('button', 'wf-map-mode', { type: 'button', 'aria-pressed': String(key === ui.mode) }, VIEWS[key].label);
      button.__mode = key;
      button.addEventListener('click', function () { setMode(this.__mode); });
      modeEls[key] = button;
      segment.append(button);
    }
    return segment;
  }
  function toolbarFilters() {
    filtersEl = mk('div', 'wf-map-seg', { role: 'group', 'aria-label': 'Filter worktrees' });
    FILTERS.forEach(function (pair) {
      var button = mk('button', 'wf-map-filter', { type: 'button', 'aria-pressed': String(pair[0] === ui.filter) }, pair[1]);
      button.addEventListener('click', function () { setFilter(pair[0]); });
      filterEls[pair[0]] = button;
      filtersEl.append(button);
    });
    return filtersEl;
  }
  /* The bridge serves /dashboard/assets/wayfarer-map.css beside this script.
     Link it here when the document has not already done so, copying the nonce
     the page already carries so its own style policy still allows it; a
     blocked or missing sheet leaves the map readable, only plainer. */
  function ensureStylesheet() {
    try {
      if (doc.querySelector('link[href*="wayfarer-map.css"]')) return;
      var source = doc.currentScript || doc.querySelector('script[nonce],link[nonce]');
      var link = doc.createElement('link');
      link.rel = 'stylesheet'; link.href = '/dashboard/assets/wayfarer-map.css';
      if (source && source.nonce) link.nonce = source.nonce;
      (doc.head || doc.documentElement).appendChild(link);
    } catch (error) { /* no stylesheet: the map still reads, unstyled */ }
  }
  function boot() {
    if (!root) root = doc.getElementById('wf-workmap');
    if (root && !built) { ensureStylesheet(); build(); }
  }
  var MODE_KEYS = ['worktrees', 'dependencies', 'context'];
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', boot);
  else boot();
  sync();
})();
