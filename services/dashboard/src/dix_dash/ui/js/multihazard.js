/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: Multi-hazard analysis of the query: the causal network between the
 * specific hazards of the HIPs catalogue recorded in the query's regions
 * (dmg.groups_edges: source causes target, Damages /hips/network) carrying the query's damages by hazard. A floating
 * window, opened from the icon next to the By Hazard chart title, in four steps
 * whose graph replaces the By Hazard chart while it is open:
 *   1. Network    - "the web": hazards on a circle by type and cluster, causal
 *                   links bundled through the hierarchy (Holten 2006); the
 *                   network's figures (degree, cross-type links, feedback loops)
 *   2. Centrality - rankings: degree, betweenness, PageRank, closeness, and with
 *                   the damages: own, downstream, upstream and driver score
 *   3. Cascade    - one hazard: what causes it (left) and what it causes (right),
 *                   step by step, with the damages along the way; shortest
 *                   causal path to another hazard
 *   4. Flows      - type-to-type matrix: causal links, or the damages they carry
 * The mechanism follows the HIPs multi-hazard viewer (K. Hawkins,
 * khawkins98.github.io/hips-multihazard); the damages layer is DIX's own.
 * Cascading damages are read from the catalogue's causal links, not from linked
 * records: a hazard's damages are "in a cascading context" when a hazard that
 * can cause it also has damages in the same query, and they are shared equally
 * among those possible causes (an allocation, not an attribution).
 */

const MH_DEFAULTS = {
  links: "all",          // all | active (between hazards with damages in the query)
  tension: 85,           // bundling of the web's links, 0..100
  metric: "degree",      // the Centrality step's ranking
  depth: 2,              // steps shown and summed in the Cascade step
  flow: "links",         // links | damage
};
const MH_METRICS = ["degree", "out", "in", "betweenness", "pagerank", "closeness", "damage", "downstream", "upstream", "driver"];
const MH_NEEDS_DAMAGE = new Set(["damage", "downstream", "upstream", "driver"]);
// one hue per hazard type (by the type's code)
const MH_TYPE_COLORS = { BI: "#2e9d57", CH: "#8e5bb5", EN: "#1f9e9e", ET: "#7a7f99", GH: "#9c6b3f", MH: "#2f7fc8", SO: "#d0558a", TL: "#e0862b" };
const MH_OUT = "#e8590c", MH_IN = "#1c7ed6", MH_MAX_LAYER = 10;

// ---------------- The network and its measures (no DOM) ----------------

const MhNet = {
  // nodes: [{id, code, name, type_id, type, cluster_id, cluster}], edges: [{source, target}]
  build(nodes, edges) {
    const list = [...nodes].sort((a, b) => (a.code || "").localeCompare(b.code || ""));
    const idx = new Map(list.map((n, i) => [n.id, i]));
    const n = list.length, out = Array.from({ length: n }, () => []), inn = Array.from({ length: n }, () => []);
    const has = new Set(), pairs = [];
    edges.forEach(e => {
      const s = idx.get(e.source), t = idx.get(e.target);
      if (s == null || t == null || s === t || has.has(s * n + t)) return;
      has.add(s * n + t); out[s].push(t); inn[t].push(s); pairs.push([s, t]);
    });
    const types = [], tIdx = new Map();
    list.forEach(nd => { if (!tIdx.has(nd.type_id)) { tIdx.set(nd.type_id, types.length); types.push({ id: nd.type_id, name: nd.type || "?", code: (nd.code || "").slice(0, 2), count: 0 }); } });
    const typeOf = list.map(nd => { const k = tIdx.get(nd.type_id); types[k].count++; return k; });
    return { n, nodes: list, idx, out, inn, has, pairs, types, typeOf };
  },

  // steps from one node along the links (dir "out": what it causes; "in": what causes it)
  bfs(g, from, dir = "out", max = Infinity) {
    const adj = dir === "out" ? g.out : g.inn, dist = new Int32Array(g.n).fill(-1), prev = new Int32Array(g.n).fill(-1), queue = [from];
    dist[from] = 0;
    for (let h = 0; h < queue.length; h++) {
      const i = queue[h];
      if (dist[i] >= max) continue;
      for (const j of adj[i]) if (dist[j] < 0) { dist[j] = dist[i] + 1; prev[j] = i; queue.push(j); }
    }
    return { dist, prev, order: queue };
  },

  // shortest causal path a -> b as node indices, or null
  path(g, a, b) {
    const r = MhNet.bfs(g, a, "out");
    if (r.dist[b] < 0) return null;
    const p = [];
    for (let i = b; i >= 0; i = r.prev[i]) p.unshift(i);
    return p;
  },

  // degree, betweenness (Brandes), PageRank (0.85) and closeness (Wasserman-Faust, along the links)
  centrality(g) {
    const n = g.n, outD = g.out.map(l => l.length), inD = g.inn.map(l => l.length);
    const btw = new Float64Array(n), close = new Float64Array(n), reach = new Int32Array(n);
    for (let s = 0; s < n; s++) {
      const stack = [], pred = Array.from({ length: n }, () => []), sigma = new Float64Array(n), dist = new Int32Array(n).fill(-1), queue = [s];
      sigma[s] = 1; dist[s] = 0;
      for (let h = 0; h < queue.length; h++) {
        const v = queue[h]; stack.push(v);
        for (const w of g.out[v]) {
          if (dist[w] < 0) { dist[w] = dist[v] + 1; queue.push(w); }
          if (dist[w] === dist[v] + 1) { sigma[w] += sigma[v]; pred[w].push(v); }
        }
      }
      let sum = 0;
      for (const v of queue) sum += dist[v];
      const r = queue.length - 1;
      reach[s] = r;
      close[s] = r > 0 && n > 1 ? (r / (n - 1)) * (r / sum) : 0;
      const delta = new Float64Array(n);
      while (stack.length) {
        const w = stack.pop();
        for (const v of pred[w]) delta[v] += (sigma[v] / sigma[w]) * (1 + delta[w]);
        if (w !== s) btw[w] += delta[w];
      }
    }
    const norm = n > 2 ? (n - 1) * (n - 2) : 1;
    for (let i = 0; i < n; i++) btw[i] /= norm;
    let pr = new Float64Array(n).fill(1 / n);
    for (let it = 0; it < 80; it++) {
      const next = new Float64Array(n);
      let dangling = 0;
      for (let i = 0; i < n; i++) { if (!outD[i]) dangling += pr[i]; else { const share = pr[i] / outD[i]; for (const j of g.out[i]) next[j] += share; } }
      for (let i = 0; i < n; i++) next[i] = 0.15 / n + 0.85 * (next[i] + dangling / n);
      pr = next;
    }
    return { out: outD, in: inD, degree: outD.map((d, i) => d + inD[i]), betweenness: Array.from(btw), pagerank: Array.from(pr), closeness: Array.from(close), reach: Array.from(reach) };
  },

  // What the network looks like as a whole.
  describe(g) {
    const n = g.n, links = g.pairs.length;
    let cross = 0, recip = 0;
    g.pairs.forEach(([s, t]) => { if (g.typeOf[s] !== g.typeOf[t]) cross++; if (s < t && g.has.has(t * n + s)) recip++; });
    // hazards in feedback loops: strongly connected components of more than one hazard
    const fwd = [], seen = new Uint8Array(n);
    for (let s = 0; s < n; s++) {
      if (seen[s]) continue;
      const stack = [[s, 0]]; seen[s] = 1;
      while (stack.length) {
        const top = stack[stack.length - 1], l = g.out[top[0]];
        if (top[1] < l.length) { const w = l[top[1]++]; if (!seen[w]) { seen[w] = 1; stack.push([w, 0]); } }
        else { fwd.push(top[0]); stack.pop(); }
      }
    }
    const comp = new Int32Array(n).fill(-1), sizes = [];
    for (let k = fwd.length - 1; k >= 0; k--) {
      const s = fwd[k];
      if (comp[s] >= 0) continue;
      const c = sizes.length, stack = [s]; let size = 0; comp[s] = c;
      while (stack.length) { const v = stack.pop(); size++; for (const w of g.inn[v]) if (comp[w] < 0) { comp[w] = c; stack.push(w); } }
      sizes.push(size);
    }
    const loops = sizes.filter(x => x > 1);
    const deg = g.out.map((l, i) => l.length + g.inn[i].length);
    return {
      n, links, cross, recip, comp, sizes,
      density: n > 1 ? links / (n * (n - 1)) : 0, meanDegree: n ? (2 * links) / n : 0,
      isolated: deg.filter(d => d === 0).length, top: deg.indexOf(Math.max(...deg)),
      sources: g.inn.filter((l, i) => !l.length && g.out[i].length).length, sinks: g.out.filter((l, i) => !l.length && g.inn[i].length).length,
      inLoops: loops.reduce((a, b) => a + b, 0), largestLoop: loops.length ? Math.max(...loops) : 0,
    };
  },

  /**
   * The query's damages on the network. d[i]: the damages recorded for hazard i (0 = none).
   * k: steps. -> {
   *   down[i]: damages of the hazards i can cause within k steps (its possible cascade),
   *   up[i]:   damages of the hazards that can cause i within k steps,
   *   driver[i]: the damages of i's direct effects that are allocated to i - each effect's
   *              damages shared equally among its direct causes that have damages too,
   *   flow: Map "s,t" -> allocated damages (links between two hazards with damages),
   *   total, observed (hazards with damages), cascading (damages of hazards with a possible
   *   cause that has damages too), activeLinks }
   */
  damages(g, d, k = 2) {
    const n = g.n, down = new Float64Array(n), up = new Float64Array(n), driver = new Float64Array(n), flow = new Map();
    let total = 0, observed = 0, cascading = 0;
    for (let i = 0; i < n; i++) {
      if (d[i] > 0) { total += d[i]; observed++; }
      for (const dir of ["out", "in"]) {
        const r = MhNet.bfs(g, i, dir, k);
        let s = 0;
        for (const j of r.order) if (j !== i) s += d[j] > 0 ? d[j] : 0;
        (dir === "out" ? down : up)[i] = s;
      }
    }
    for (let t = 0; t < n; t++) {
      if (!(d[t] > 0)) continue;
      const causes = g.inn[t].filter(s => d[s] > 0);
      if (!causes.length) continue;
      cascading += d[t];
      causes.forEach(s => { const share = d[t] / causes.length; driver[s] += share; flow.set(`${s},${t}`, share); });
    }
    return { down: Array.from(down), up: Array.from(up), driver: Array.from(driver), flow, total, observed, cascading, activeLinks: flow.size };
  },

  // type-to-type matrix [cause type][effect type] of link counts, or of allocated damages
  typeMatrix(g, flow = null) {
    const T = g.types.length, m = Array.from({ length: T }, () => new Array(T).fill(0));
    if (flow) flow.forEach((v, key) => { const [s, t] = key.split(",").map(Number); m[g.typeOf[s]][g.typeOf[t]] += v; });
    else g.pairs.forEach(([s, t]) => { m[g.typeOf[s]][g.typeOf[t]]++; });
    return m;
  },
};

// ---------------- Drawing helpers ----------------

const MhDraw = {
  esc: (x) => String(x == null ? "" : x).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])),
  cut: (s, n) => (String(s).length > n ? String(s).slice(0, n - 1) + "…" : String(s)),

  // a B-spline through control points pulled towards the straight line by (1 - beta): Holten's bundle
  bundle(pts, beta) {
    const n = pts.length - 1;
    if (n < 2) return `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}L${pts[n][0].toFixed(1)},${pts[n][1].toFixed(1)}`;
    const x0 = pts[0][0], y0 = pts[0][1], dx = pts[n][0] - x0, dy = pts[n][1] - y0;
    const p = pts.map(([x, y], i) => [beta * x + (1 - beta) * (x0 + (i / n) * dx), beta * y + (1 - beta) * (y0 + (i / n) * dy)]);
    const f = (v) => v.toFixed(1);
    let a = p[0], b = p[1], d = `M${f(a[0])},${f(a[1])}L${f((5 * a[0] + b[0]) / 6)},${f((5 * a[1] + b[1]) / 6)}`;
    const seg = (c) => { d += `C${f((2 * a[0] + b[0]) / 3)},${f((2 * a[1] + b[1]) / 3)} ${f((a[0] + 2 * b[0]) / 3)},${f((a[1] + 2 * b[1]) / 3)} ${f((a[0] + 4 * b[0] + c[0]) / 6)},${f((a[1] + 4 * b[1] + c[1]) / 6)}`; a = b; b = c; };
    for (let i = 2; i <= n; i++) seg(p[i]);
    seg(b);
    return d + `L${f(b[0])},${f(b[1])}`;
  },

  // hazards on a circle, grouped by type then cluster, with the hierarchy's inner points
  radial(g, R) {
    const order = g.nodes.map((nd, i) => i).sort((a, b) => g.typeOf[a] - g.typeOf[b] || String(g.nodes[a].cluster_id).localeCompare(String(g.nodes[b].cluster_id)) || (g.nodes[a].code || "").localeCompare(g.nodes[b].code || ""));
    const typeGap = 3.2, clusterGap = 0.8;
    let gaps = 0;
    order.forEach((i, k) => { const p = order[(k + order.length - 1) % order.length]; gaps += g.typeOf[i] !== g.typeOf[p] ? typeGap : g.nodes[i].cluster_id !== g.nodes[p].cluster_id ? clusterGap : 0; });
    const step = (360 - gaps) / order.length, ang = new Float64Array(g.n);
    let a = -90 + typeGap / 2;
    order.forEach((i, k) => {
      if (k) { const p = order[k - 1]; a += g.typeOf[i] !== g.typeOf[p] ? typeGap : g.nodes[i].cluster_id !== g.nodes[p].cluster_id ? clusterGap : 0; }
      ang[i] = a + step / 2; a += step;
    });
    const pt = (deg, r) => [r * Math.cos(deg * Math.PI / 180), r * Math.sin(deg * Math.PI / 180)];
    const mean = (ids) => { let x = 0, y = 0; ids.forEach(i => { x += Math.cos(ang[i] * Math.PI / 180); y += Math.sin(ang[i] * Math.PI / 180); }); return Math.atan2(y, x) * 180 / Math.PI; };
    const byCluster = new Map(), byType = new Map();
    order.forEach(i => { const c = g.nodes[i].cluster_id, ty = g.typeOf[i]; if (!byCluster.has(c)) byCluster.set(c, []); byCluster.get(c).push(i); if (!byType.has(ty)) byType.set(ty, []); byType.get(ty).push(i); });
    const cPt = new Map(), tPt = new Map(), tArc = new Map();
    byCluster.forEach((ids, c) => cPt.set(c, pt(mean(ids), 0.62 * R)));
    byType.forEach((ids, ty) => { tPt.set(ty, pt(mean(ids), 0.3 * R)); tArc.set(ty, [ang[ids[0]] - step / 2, ang[ids[ids.length - 1]] + step / 2]); });
    return { ang, pos: Array.from(ang, x => pt(x, R)), cPt, tPt, tArc, pt, step };
  },

  // control points of a link through the hierarchy: hazard, cluster, type, centre, type, cluster, hazard
  control(g, L, s, t) {
    const a = g.nodes[s], b = g.nodes[t];
    if (a.cluster_id === b.cluster_id) return [L.pos[s], L.cPt.get(a.cluster_id), L.pos[t]];
    if (g.typeOf[s] === g.typeOf[t]) return [L.pos[s], L.cPt.get(a.cluster_id), L.tPt.get(g.typeOf[s]), L.cPt.get(b.cluster_id), L.pos[t]];
    return [L.pos[s], L.cPt.get(a.cluster_id), L.tPt.get(g.typeOf[s]), [0, 0], L.tPt.get(g.typeOf[t]), L.cPt.get(b.cluster_id), L.pos[t]];
  },
};

// ---------------- The window and the graph in the By Hazard card ----------------

const MhAnalysis = {
  opts: { ...MH_DEFAULTS },
  tab: "network",
  sel: null,          // id of the hazard picked
  pathTo: "",         // id of the hazard the Cascade step looks a path to
  cell: null,         // [cause type, effect type] picked in the Flows matrix
  net: null, gKey: null, filtered: false, // the catalogue's network (loaded once) and the query's hazard filter
  g: null, cen: null, desc: null,   // the network of the query's hazards and its measures
  d: null, dmg: null, unassigned: 0, metricLabel: "",
  token: 0,

  panel: () => document.getElementById("mhaPanel"),
  view: () => document.getElementById("mhaView"),
  isOpen() { const p = this.panel(); return !!p && !p.hidden; },
  _f: (x, d = 2) => (x == null || !Number.isFinite(x) ? "-" : Number(x).toLocaleString(undefined, { maximumFractionDigits: d })),
  _v: (x) => (x == null || !Number.isFinite(x) ? "-" : typeof formatMetricValue === "function" ? formatMetricValue(x) : String(x)),
  _pct: (a, b) => (b > 0 ? `${(100 * a / b).toLocaleString(undefined, { maximumFractionDigits: 1 })}%` : "-"),
  _color(g, i) { return MH_TYPE_COLORS[g.types[g.typeOf[i]].code] || "#888"; },
  _row(k, v, title = "") { return `<tr${title ? ` title="${MhDraw.esc(title)}"` : ""}><th>${MhDraw.esc(k)}</th><td>${v}</td></tr>`; },
  _verdict(kind, text) { return `<div class="tsa-verdict tsa-verdict--${kind}">${MhDraw.esc(text)}</div>`; },
  _selIdx() { return this.sel && this.g ? this.g.idx.get(this.sel) ?? null : null; },
  _hasDamage() { return !!(this.dmg && this.dmg.observed); },

  init() {
    const panel = this.panel();
    if (!panel) return;
    document.getElementById("mhaOpenBtn")?.addEventListener("click", () => (panel.hidden ? this.open() : this.close()));
    document.getElementById("mhaCloseBtn").addEventListener("click", () => this.close());
    document.getElementById("mhaResetBtn").addEventListener("click", () => { this.opts = { ...MH_DEFAULTS }; this.sel = null; this.pathTo = ""; this.cell = null; this._measure(); this.run(); });
    document.getElementById("mhaCsvBtn").addEventListener("click", () => this.exportCsv());
    panel.querySelectorAll("[data-tab]").forEach(b => b.addEventListener("click", () => this.showTab(b.dataset.tab)));
    panel.querySelectorAll("[data-opt]").forEach(el => el.addEventListener(el.type === "range" ? "input" : "change", () => {
      const key = el.dataset.opt;
      this.opts[key] = typeof MH_DEFAULTS[key] === "number" ? Number(el.value) || 0 : el.value;
      if (key === "depth") this._measure();
      this.run();
    }));
    document.getElementById("mhaHazard").addEventListener("change", (e) => { this.sel = e.target.value || null; this.run(); });
    document.getElementById("mhaPathTo").addEventListener("change", (e) => { this.pathTo = e.target.value; this.run(); });
    // hazards and matrix cells are picked in the graph itself, and in the window's lists
    const pick = (e) => {
      const el = e.target.closest && e.target.closest("[data-i], [data-cell]");
      if (!el || !this.g) return;
      if (el.dataset.cell) { const c = el.dataset.cell.split(",").map(Number); this.cell = this.cell && this.cell[0] === c[0] && this.cell[1] === c[1] ? null : c; }
      else { const id = this.g.nodes[Number(el.dataset.i)].id; this.sel = this.sel === id && this.tab !== "cascade" ? null : id; }
      this.run();
    };
    this.view()?.addEventListener("click", pick);
    panel.addEventListener("click", (e) => { if (e.target.closest && e.target.closest("[data-go]")) { this.showTab(e.target.closest("[data-go]").dataset.go); return; } if (!(e.target.closest && e.target.closest("select, input, button, [data-tab]"))) pick(e); });
    // hovering a hazard of the web lights its links: what it causes, what causes it
    this.view()?.addEventListener("mouseover", (e) => this._hover(e.target.closest && e.target.closest(".mha-web [data-i]")));
    this.view()?.addEventListener("mouseleave", () => this._hover(null));
    if (typeof TsAnalysis !== "undefined") TsAnalysis.dragging(panel, document.getElementById("mhaHead"));
    document.getElementById("languageSelect")?.addEventListener("change", () => setTimeout(() => { if (this.isOpen()) this.run(); }, 0));
    if (typeof ResizeObserver !== "undefined" && this.view()) new ResizeObserver(() => { if (this.isOpen()) this._draw(); }).observe(this.view());
  },

  open(tab) {
    const panel = this.panel();
    panel.hidden = false;
    if (!panel.style.left) {
      // left of the graphs, over the map: the By Hazard card, where the result is drawn, stays in sight
      const card = this.view().closest(".chart-card").getBoundingClientRect();
      panel.style.left = `${Math.max(8, card.left - panel.offsetWidth - 10 >= 8 ? card.left - panel.offsetWidth - 10 : 8)}px`;
      panel.style.top = `${Math.max(8, Math.min(card.top, window.innerHeight - 420))}px`;
    }
    this.tab = tab || this.tab;
    this._showTabs();
    this.view().hidden = false;
    this.view().closest(".chart-card").classList.add("mha-on");
    this.run();
    this.load();
  },

  close() {
    this.panel().hidden = true;
    this.view().hidden = true;
    this.view().closest(".chart-card").classList.remove("mha-on");
    document.getElementById("mhaOpenBtn")?.classList.remove("active");
    if (typeof charts !== "undefined" && charts.hazInput) charts.renderByHazard(...charts.hazInput);
  },

  _showTabs() {
    const panel = this.panel();
    panel.querySelectorAll("[data-tab]").forEach(b => { const on = b.dataset.tab === this.tab; b.classList.toggle("active", on); b.classList.toggle("used", on); b.setAttribute("aria-selected", on ? "true" : "false"); });
    panel.querySelectorAll("[data-tab-body]").forEach(s => { s.hidden = s.dataset.tabBody !== this.tab; });
  },
  showTab(tab) { this.tab = tab; this._showTabs(); this.run(); },

  // charts.js asks before drawing By Hazard: true = the analysis keeps the card
  onChart(metricLabel) {
    this.metricLabel = metricLabel || "";
    if (!this.isOpen()) return false;
    this.load();
    return true;
  },

  // The network (once) and the query's damages by specific hazard (every time the query changes).
  async load() {
    const my = ++this.token;
    try {
      if (!this.net) {
        const net = await apiGet("/dmg/v1/hips/network");
        this.net = this.net || { nodes: net.nodes || [], edges: net.edges || [] };
      }
      // Only the hazards recorded in the query's regions (the Hazards tree, Api.hipsTree:
      // the catalogue's topology alone made a hazard absent from the country, e.g. road
      // traffic accident, "the most connected"); then the query's hazard filter: only the
      // hazards picked (a type or cluster brings its specific hazards) and the links between them.
      const reg = typeof state !== "undefined" ? state.reg_id || "" : "";
      const recorded = new Set();
      if (reg) {
        const walk = (ns) => ns.forEach(nd => { recorded.add(nd.id); walk(nd.children || []); });
        walk(await Api.hipsTree(undefined, reg));
        if (my !== this.token) return;
      }
      const picked = typeof state !== "undefined" && Array.isArray(state.hipsIds) ? state.hipsIds : [];
      const key = reg + "|" + [...picked].sort().join(",");
      if (!this.g || this.gKey !== key) {
        const on = new Set(picked);
        const nodes = this.net.nodes.filter(nd => (!reg || recorded.has(nd.id))
          && (!on.size || on.has(nd.id) || on.has(nd.type_id) || on.has(nd.cluster_id)));
        this.g = MhNet.build(nodes, this.net.edges); this.cen = MhNet.centrality(this.g); this.desc = MhNet.describe(this.g);
        this.gKey = key; this.filtered = on.size > 0;
        if (this.sel && !this.g.idx.has(this.sel)) this.sel = null;
        if (this.pathTo && !this.g.idx.has(this.pathTo)) this.pathTo = "";
        this.cell = null;
      }
      let rows = [];
      const def = typeof TARGET_DEFS !== "undefined" && typeof state !== "undefined" ? TARGET_DEFS[state.target] : null;
      if (def && !(def.ready && !def.ready())) rows = await apiGet(`/dmg/v1/analysis/${state.target}/by-hips`, { ...def.filters(), hazard_level: 3 });
      if (my !== this.token) return;
      const d = new Array(this.g.n).fill(0);
      let unassigned = 0;
      (rows || []).forEach(r => { const v = Number(r.value); if (!Number.isFinite(v) || v <= 0) return; const i = r.hips_id ? this.g.idx.get(r.hips_id) : null; if (i == null) unassigned += v; else d[i] += v; });
      this.d = d; this.unassigned = unassigned;
      this.error = "";
    } catch (e) {
      if (my !== this.token) return;
      console.warn("multi-hazard analysis", e);
      this.error = String(e && e.message ? e.message : e);
    }
    this._measure();
    this.run();
  },

  _measure() {
    if (!this.g) return;
    const k = Math.max(1, Math.min(4, Math.round(this.opts.depth) || 2));
    this.dmg = MhNet.damages(this.g, this.d || new Array(this.g.n).fill(0), k);
  },

  // a hazard's value of a ranking metric
  _metric(key, i) {
    switch (key) {
      case "damage": return this.d ? this.d[i] : 0;
      case "downstream": return this.dmg ? this.dmg.down[i] : 0;
      case "upstream": return this.dmg ? this.dmg.up[i] : 0;
      case "driver": return this.dmg ? this.dmg.driver[i] : 0;
      default: return this.cen[key][i];
    }
  },
  _metricText(key, v) {
    if (MH_NEEDS_DAMAGE.has(key)) return this._v(v);
    return key === "betweenness" || key === "closeness" ? this._f(v, 4) : key === "pagerank" ? this._f(100 * v, 2) + "%" : this._f(v, 0);
  },
  // the links drawn and counted: all, or those between two hazards with damages
  _linkOn(s, t) { return this.opts.links !== "active" || !this._hasDamage() || (this.d[s] > 0 && this.d[t] > 0); },

  run() {
    if (!this.isOpen()) return;
    this._sync();
    this._draw();
    this._render();
  },

  _sync() {
    const panel = this.panel(), o = this.opts, g = this.g;
    panel.querySelectorAll("[data-opt]").forEach(el => { el.value = String(o[el.dataset.opt]); });
    document.getElementById("mhaOpenBtn")?.classList.add("active");
    const hasD = this._hasDamage();
    panel.querySelectorAll('[data-opt="metric"] option').forEach(op => { op.disabled = MH_NEEDS_DAMAGE.has(op.value) && !hasD; });
    panel.querySelectorAll('[data-opt="flow"] option[value="damage"], [data-opt="links"] option[value="active"]').forEach(op => { op.disabled = !hasD; });
    if (!g) return;
    const key = `${this.gKey}:${g.n}:${currentLang}`;
    ["mhaHazard", "mhaPathTo"].forEach(id => {
      const sel = document.getElementById(id);
      if (sel.dataset.key !== key) {
        sel.dataset.key = key;
        const first = `<option value="">${MhDraw.esc(t(id === "mhaHazard" ? "mha_pick_auto" : "mha_path_none"))}</option>`;
        sel.innerHTML = first + g.types.map((ty, k) => `<optgroup label="${MhDraw.esc(ty.name)}">` + g.nodes.map((nd, i) => (g.typeOf[i] === k ? `<option value="${MhDraw.esc(nd.id)}">${MhDraw.esc(nd.name)} (${MhDraw.esc(nd.code)})</option>` : "")).join("") + "</optgroup>").join("");
      }
      sel.value = id === "mhaHazard" ? this.sel || "" : this.pathTo || "";
    });
  },

  // the hazard the Cascade step shows: the one picked, else the largest driver, else the most connected
  _focus() {
    const i = this._selIdx();
    if (i != null) return i;
    const g = this.g;
    let best = 0;
    if (this._hasDamage()) { for (let k = 1; k < g.n; k++) if (this.dmg.driver[k] + this.d[k] > this.dmg.driver[best] + this.d[best]) best = k; return best; }
    return this.desc.top;
  },

  // ---------------- The graph ----------------

  _draw() {
    const view = this.view();
    if (!view || view.hidden) return;
    const titles = { network: "mha_ch_network", centrality: "mha_ch_centrality", cascade: "mha_ch_cascade", flows: "mha_ch_flows" };
    let body = "", sub = "";
    if (!this.g) body = `<div class="mha-msg">${MhDraw.esc(this.error || t("mha_loading"))}</div>`;
    else if (!this.g.n) body = `<div class="mha-msg">${MhDraw.esc(t(this.filtered ? "mha_no_filtered" : "mha_no_network"))}</div>`;
    else {
      const box = view.getBoundingClientRect(), W = Math.max(240, box.width), H = Math.max(150, box.height - 22);
      const r = this.tab === "network" ? this._web(W, H) : this.tab === "centrality" ? this._bars(W, H) : this.tab === "cascade" ? this._tree(W, H) : this._matrix(W, H);
      body = r.svg; sub = r.sub || "";
    }
    const title = `${t(titles[this.tab])}${this.metricLabel ? ` - ${this.metricLabel}` : ""}${sub ? ` · ${sub}` : ""}`;
    view.innerHTML = `<div class="mha-title"><span>${MhDraw.esc(title)}</span></div>${body}`;
    // the window's button stays right of the title, as on the chart
    const btn = document.getElementById("mhaOpenBtn"), span = view.querySelector(".mha-title span");
    if (btn && span) { const card = view.closest(".chart-card").getBoundingClientRect(), s = span.getBoundingClientRect(); btn.style.left = `${Math.round(Math.min(card.width - 52, s.right - card.left + 6))}px`; btn.style.top = `${Math.round(s.top - card.top + s.height / 2 - 11)}px`; btn.hidden = false; }
  },

  // 1. the web: radial edge bundling
  _web(W, H) {
    const g = this.g, R = Math.max(40, Math.min(W, H) / 2 - 16), L = MhDraw.radial(g, R), beta = Math.max(0, Math.min(1, this.opts.tension / 100));
    this._layout = L;
    const maxD = this._hasDamage() ? Math.max(...this.d) : 0, selI = this._selIdx(), big = R > 150;
    let links = "", shown = 0;
    g.pairs.forEach(([s, t0]) => {
      if (!this._linkOn(s, t0)) return;
      shown++;
      const cls = selI == null ? "" : s === selI ? " out" : t0 === selI ? " in" : "";
      links += `<path class="e${cls}" data-s="${s}" data-t="${t0}" d="${MhDraw.bundle(MhDraw.control(g, L, s, t0), beta)}" stroke="${this._color(g, s)}"/>`;
    });
    let arcs = "";
    g.types.forEach((ty, k) => {
      const [a0, a1] = L.tArc.get(k), p0 = L.pt(a0, R + 7), p1 = L.pt(a1, R + 7), col = MH_TYPE_COLORS[ty.code] || "#888";
      arcs += `<path d="M${p0[0].toFixed(1)},${p0[1].toFixed(1)}A${R + 7},${R + 7} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${p1[0].toFixed(1)},${p1[1].toFixed(1)}" stroke="${col}" class="mha-arc"><title>${MhDraw.esc(ty.name)} (${ty.count})</title></path>`;
      if (big && a1 - a0 > 9) {
        const mid = (a0 + a1) / 2, lp = L.pt(mid, R + 13), right = Math.cos(mid * Math.PI / 180) >= 0;
        arcs += `<text x="${lp[0].toFixed(1)}" y="${lp[1].toFixed(1)}" text-anchor="${Math.abs(Math.cos(mid * Math.PI / 180)) < 0.25 ? "middle" : right ? "start" : "end"}" dominant-baseline="${Math.sin(mid * Math.PI / 180) > 0.5 ? "hanging" : Math.sin(mid * Math.PI / 180) < -0.5 ? "auto" : "middle"}" fill="${col}" class="mha-lab">${MhDraw.esc(MhDraw.cut(ty.name, 34))}</text>`;
      }
    });
    let nodes = "";
    g.nodes.forEach((nd, i) => {
      const v = this.d ? this.d[i] : 0, r = v > 0 && maxD > 0 ? 2.2 + (big ? 8 : 5) * Math.sqrt(v / maxD) : 1.5, col = this._color(g, i);
      nodes += `<circle data-i="${i}" cx="${L.pos[i][0].toFixed(1)}" cy="${L.pos[i][1].toFixed(1)}" r="${r.toFixed(1)}" fill="${v > 0 || !maxD ? col : "var(--panel-bg)"}" stroke="${col}" class="n${i === selI ? " sel" : ""}"><title>${MhDraw.esc(this._tipText(i))}</title></circle>`;
    });
    if (selI != null && big) {
      const a = L.ang[selI], lp = L.pt(a, R - 12), right = Math.cos(a * Math.PI / 180) >= 0;
      nodes += `<text x="${lp[0].toFixed(1)}" y="${lp[1].toFixed(1)}" text-anchor="${right ? "end" : "start"}" dominant-baseline="middle" class="mha-lab mha-sel-lab">${MhDraw.esc(MhDraw.cut(g.nodes[selI].name, 34))}</text>`;
    }
    const pad = big ? 150 : 12;
    const svg = `<svg class="mha-web${selI != null ? " hl" : ""}" viewBox="${-(R + pad)} ${-(R + 12)} ${2 * (R + pad)} ${2 * (R + 12) + (big ? 12 : 0)}" preserveAspectRatio="xMidYMid meet"><g class="links">${links}</g>${arcs}<g>${nodes}</g></svg>`;
    return { svg, sub: `${shown} ${t("mha_links_word")}` };
  },

  _tipText(i) {
    const g = this.g, nd = g.nodes[i], v = this.d ? this.d[i] : 0;
    return `${nd.name} (${nd.code})\n${nd.type} / ${nd.cluster || "-"}\n${t("mha_causes")}: ${g.out[i].length} · ${t("mha_caused_by")}: ${g.inn[i].length}` + (this._hasDamage() ? `\n${this.metricLabel}: ${v > 0 ? this._v(v) : "-"}\n${t("mha_m_downstream")}: ${this._v(this.dmg.down[i])}` : "");
  },

  _hover(el) {
    const svg = this.view().querySelector(".mha-web");
    if (!svg) return;
    const sel = this._selIdx(), i = el ? Number(el.dataset.i) : sel;
    svg.classList.toggle("hl", i != null);
    svg.querySelectorAll("path.e.out, path.e.in").forEach(p => p.classList.remove("out", "in"));
    if (i == null) return;
    svg.querySelectorAll(`path.e[data-s="${i}"]`).forEach(p => p.classList.add("out"));
    svg.querySelectorAll(`path.e[data-t="${i}"]`).forEach(p => p.classList.add("in"));
  },

  // 2. the ranking of a metric: bars, the type's hue
  _ranking(key, top) {
    const g = this.g, idx = g.nodes.map((nd, i) => i).filter(i => this._metric(key, i) > 0).sort((a, b) => this._metric(key, b) - this._metric(key, a));
    return top ? idx.slice(0, top) : idx;
  },
  _bars(W, H) {
    const g = this.g, key = MH_NEEDS_DAMAGE.has(this.opts.metric) && !this._hasDamage() ? "degree" : this.opts.metric;
    const rows = Math.max(5, Math.min(20, Math.floor((H - 6) / 15))), top = this._ranking(key, rows), selI = this._selIdx();
    if (!top.length) return { svg: `<div class="mha-msg">${MhDraw.esc(t("mha_no_values"))}</div>` };
    const max = this._metric(key, top[0]), labW = Math.min(190, W * 0.42), barW = W - labW - 78, rh = Math.min(22, (H - 4) / top.length);
    let s = "";
    top.forEach((i, k) => {
      const v = this._metric(key, i), y = 2 + k * rh, w = Math.max(1, barW * v / max);
      s += `<g data-i="${i}" class="row${i === selI ? " sel" : ""}"><title>${MhDraw.esc(this._tipText(i))}</title><rect x="0" y="${y.toFixed(1)}" width="${W}" height="${rh.toFixed(1)}" class="hit"/>`
        + `<text x="${labW - 5}" y="${(y + rh / 2).toFixed(1)}" text-anchor="end" dominant-baseline="middle" class="mha-lab">${MhDraw.esc(MhDraw.cut(g.nodes[i].name, Math.floor(labW / 5.6)))}</text>`
        + `<rect x="${labW}" y="${(y + 2).toFixed(1)}" width="${w.toFixed(1)}" height="${Math.max(3, rh - 4).toFixed(1)}" fill="${this._color(g, i)}" rx="2"/>`
        + `<text x="${(labW + w + 4).toFixed(1)}" y="${(y + rh / 2).toFixed(1)}" dominant-baseline="middle" class="mha-lab mha-val">${MhDraw.esc(this._metricText(key, v))}</text></g>`;
    });
    return { svg: `<svg class="mha-bars" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMinYMin meet">${s}</svg>`, sub: t(`mha_m_${key}`) };
  },

  // 3. the cascade of one hazard: its causes to the left, its effects to the right, by steps
  _layers(f) {
    const g = this.g, k = Math.max(1, Math.min(4, Math.round(this.opts.depth) || 2)), out = { k, cols: new Map(), hidden: new Map() };
    const weight = (i) => (this._hasDamage() ? this.d[i] : 0) * 1e6 + this.cen.degree[i];
    for (const dir of ["in", "out"]) {
      const r = MhNet.bfs(g, f, dir, k);
      for (let step = 1; step <= k; step++) {
        let ids = r.order.filter(i => r.dist[i] === step);
        if (this.opts.links === "active" && this._hasDamage()) ids = ids.filter(i => this.d[i] > 0);
        ids.sort((a, b) => weight(b) - weight(a));
        const col = dir === "in" ? -step : step;
        out.hidden.set(col, Math.max(0, ids.length - MH_MAX_LAYER));
        out.cols.set(col, ids.slice(0, MH_MAX_LAYER));
      }
    }
    out.cols.set(0, [f]);
    return out;
  },
  _tree(W, H) {
    const g = this.g, f = this._focus(), Ly = this._layers(f), k = Ly.k, maxD = this._hasDamage() ? Math.max(...this.d) : 0;
    // room for the names: a margin outside the first and last columns, the rest shared
    const M = Math.min(120, W * 0.22), colW = (W - 2 * M) / (2 * k), x = (c) => M + (c + k) * colW, pos = new Map();
    const room = (c) => Math.max(5, Math.floor(((Math.abs(c) === k ? M : colW) - 16) / 5.2));
    Ly.cols.forEach((ids, c) => { const n = ids.length + (Ly.hidden.get(c) ? 1 : 0); ids.forEach((i, r) => pos.set(`${c}:${i}`, [x(c), 16 + (H - 26) * (r + 0.5) / Math.max(1, n)])); });
    let links = "", nodes = "";
    for (let c = -k; c < k; c++) {
      (Ly.cols.get(c) || []).forEach(a => (Ly.cols.get(c + 1) || []).forEach(b => {
        if (!g.has.has(a * g.n + b)) return;
        const p = pos.get(`${c}:${a}`), q = pos.get(`${c + 1}:${b}`), mx = (p[0] + q[0]) / 2;
        const w = this.dmg && this.dmg.flow.get(`${a},${b}`) && maxD ? 1 + 5 * Math.sqrt(this.dmg.flow.get(`${a},${b}`) / maxD) : 0.8;
        links += `<path d="M${p[0].toFixed(1)},${p[1].toFixed(1)}C${mx.toFixed(1)},${p[1].toFixed(1)} ${mx.toFixed(1)},${q[1].toFixed(1)} ${q[0].toFixed(1)},${q[1].toFixed(1)}" stroke="${c < 0 ? MH_IN : MH_OUT}" stroke-width="${w.toFixed(1)}" class="e${w > 0.8 ? " act" : ""}"/>`;
      }));
    }
    Ly.cols.forEach((ids, c) => {
      ids.forEach(i => {
        const p = pos.get(`${c}:${i}`), v = this.d ? this.d[i] : 0, r = v > 0 && maxD ? 3 + 7 * Math.sqrt(v / maxD) : 2.5, col = this._color(g, i);
        const lab = `<text x="${(p[0] + (c < 0 ? -1 : 1) * (r + 3) * (c === 0 ? 0 : 1)).toFixed(1)}" y="${(p[1] - (c === 0 ? r + 5 : 0)).toFixed(1)}" text-anchor="${c === 0 ? "middle" : c < 0 ? "end" : "start"}" dominant-baseline="${c === 0 ? "auto" : "middle"}" class="mha-lab${c === 0 ? " mha-sel-lab" : ""}">${MhDraw.esc(MhDraw.cut(g.nodes[i].name, c === 0 ? 30 : room(c)))}</text>`;
        nodes += `<g data-i="${i}" class="tn"><title>${MhDraw.esc(this._tipText(i))}</title><circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="${r.toFixed(1)}" fill="${v > 0 || !maxD ? col : "var(--panel-bg)"}" stroke="${col}" class="n${c === 0 ? " sel" : ""}"/>${lab}</g>`;
      });
      const more = Ly.hidden.get(c);
      if (more) nodes += `<text x="${x(c).toFixed(1)}" y="${(H - 6).toFixed(1)}" text-anchor="middle" class="mha-lab mha-more">+${more} ${MhDraw.esc(t("mha_more"))}</text>`;
    });
    const head = `<text x="${x(-k).toFixed(1)}" y="9" text-anchor="middle" class="mha-lab mha-head" fill="${MH_IN}">← ${MhDraw.esc(t("mha_caused_by"))}</text><text x="${x(k).toFixed(1)}" y="9" text-anchor="middle" class="mha-lab mha-head" fill="${MH_OUT}">${MhDraw.esc(t("mha_causes"))} →</text>`;
    return { svg: `<svg class="mha-tree" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${head}<g class="links">${links}</g>${nodes}</svg>`, sub: g.nodes[f].name };
  },

  // 4. type-to-type flows
  _flowMatrix() {
    const byDamage = this.opts.flow === "damage" && this._hasDamage();
    if (byDamage) return { m: MhNet.typeMatrix(this.g, this.dmg.flow), byDamage };
    if (this.opts.links === "active" && this._hasDamage()) {
      const m = MhNet.typeMatrix(this.g, new Map([...this.dmg.flow.keys()].map(key => [key, 1])));
      return { m, byDamage };
    }
    return { m: MhNet.typeMatrix(this.g), byDamage };
  },
  _matrix(W, H) {
    const g = this.g, T = g.types.length, { m, byDamage } = this._flowMatrix(), max = Math.max(...m.flat());
    const labW = Math.min(150, W * 0.3), top = 34, cw = (W - labW - 4) / T, ch = (H - top - 4) / T;
    let s = "";
    g.types.forEach((ty, k) => {
      const col = MH_TYPE_COLORS[ty.code] || "#888";
      s += `<text x="${labW - 5}" y="${(top + (k + 0.5) * ch).toFixed(1)}" text-anchor="end" dominant-baseline="middle" class="mha-lab" fill="${col}">${MhDraw.esc(MhDraw.cut(ty.name, Math.floor(labW / 5.6)))}</text>`
        + `<text x="${(labW + (k + 0.5) * cw).toFixed(1)}" y="${top - 5}" text-anchor="middle" class="mha-lab" fill="${col}"><title>${MhDraw.esc(ty.name)}</title>${MhDraw.esc(cw > 70 ? MhDraw.cut(ty.name, Math.floor(cw / 5.6)) : ty.code)}</text>`;
    });
    for (let a = 0; a < T; a++) for (let b = 0; b < T; b++) {
      const v = m[a][b], on = this.cell && this.cell[0] === a && this.cell[1] === b, alpha = max > 0 && v > 0 ? 0.12 + 0.88 * Math.sqrt(v / max) : 0;
      s += `<g data-cell="${a},${b}" class="cell${on ? " sel" : ""}"><title>${MhDraw.esc(g.types[a].name)} → ${MhDraw.esc(g.types[b].name)}: ${byDamage ? this._v(v) : v}</title>`
        + `<rect x="${(labW + b * cw).toFixed(1)}" y="${(top + a * ch).toFixed(1)}" width="${(cw - 1).toFixed(1)}" height="${(ch - 1).toFixed(1)}" fill="${v > 0 ? MH_OUT : "var(--subtle-bg)"}" fill-opacity="${v > 0 ? alpha.toFixed(2) : 1}"/>`
        + (v > 0 && cw > 26 && ch > 11 ? `<text x="${(labW + (b + 0.5) * cw).toFixed(1)}" y="${(top + (a + 0.5) * ch).toFixed(1)}" text-anchor="middle" dominant-baseline="middle" class="mha-lab mha-cellv">${MhDraw.esc(byDamage ? this._compact(v) : v)}</text>` : "") + `</g>`;
    }
    s += `<text x="2" y="10" class="mha-lab mha-head">${MhDraw.esc(t("mha_fl_axes"))}</text>`;
    return { svg: `<svg class="mha-matrix" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${s}</svg>`, sub: t(byDamage ? "mha_fl_damage" : "mha_fl_links") };
  },
  _compact: (v) => (v >= 1e9 ? (v / 1e9).toFixed(1) + "B" : v >= 1e6 ? (v / 1e6).toFixed(1) + "M" : v >= 1e4 ? (v / 1e3).toFixed(0) + "k" : v >= 100 ? v.toFixed(0) : Number(v.toPrecision(2)).toString()),

  // ---------------- The window's results ----------------

  _render() {
    const out = { network: "mhaNetOut", centrality: "mhaCenOut", cascade: "mhaCasOut", flows: "mhaFlowOut" };
    Object.values(out).forEach(id => { document.getElementById(id).innerHTML = ""; });
    const note = document.getElementById("mhaNote"), box = document.getElementById(out[this.tab]);
    if (!this.g) { note.textContent = this.error || t("mha_loading"); return; }
    const hasD = this._hasDamage();
    note.textContent = (this.filtered ? `${t("mha_filtered")} · ` : "") + `${this.g.n} ${t("mha_hazards_word")} · ${this.desc.links} ${t("mha_links_word")}`
      + (hasD ? ` · ${this.dmg.observed} ${t("mha_with_damage")}` : ` · ${t("mha_no_damage")}`)
      + (this.unassigned > 0 ? ` · ${t("mha_unassigned").replace("{v}", this._v(this.unassigned))}` : "");
    if (!this.g.n) return;
    box.innerHTML = this.tab === "network" ? this._netHtml() : this.tab === "centrality" ? this._cenHtml() : this.tab === "cascade" ? this._casHtml() : this._flowHtml();
    const p = this.panel().getBoundingClientRect();
    if (p.bottom > window.innerHeight - 8) this.panel().style.top = `${Math.max(8, window.innerHeight - 8 - p.height)}px`;
  },

  _name(i, max = 34) { const nd = this.g.nodes[i]; return `<span class="mha-dot" style="background:${this._color(this.g, i)}"></span><a data-i="${i}" title="${MhDraw.esc(nd.name + " (" + nd.code + ") · " + nd.type)}">${MhDraw.esc(MhDraw.cut(nd.name, max))}</a>`; },
  _list(title, ids, value, extraHead = "") {
    if (!ids.length) return "";
    return `<table class="tsa-table"><tr><th>${MhDraw.esc(title)}</th><td class="tsa-h">${MhDraw.esc(extraHead)}</td></tr>` + ids.map(i => `<tr><th>${this._name(i)}</th><td>${value(i)}</td></tr>`).join("") + `</table>`;
  },

  // the picked hazard: who it is, what it causes, what causes it
  _profile(i) {
    const g = this.g, nd = g.nodes[i], hasD = this._hasDamage(), byD = (a, b) => (hasD ? this.d[b] - this.d[a] : 0) || this.cen.degree[b] - this.cen.degree[a];
    const val = (j) => (hasD && this.d[j] > 0 ? this._v(this.d[j]) : `<span class="tsa-dim">-</span>`);
    let html = `<div class="tsa-sub">${this._name(i, 44)} <span class="tsa-dim">${MhDraw.esc(nd.code)} · ${MhDraw.esc(nd.cluster || "")}</span></div><table class="tsa-table">`
      + this._row(t("mha_causes"), `${g.out[i].length}`) + this._row(t("mha_caused_by"), `${g.inn[i].length}`)
      + this._row(t("mha_m_betweenness"), `${this._f(this.cen.betweenness[i], 4)} <span class="tsa-dim">#${this._rank("betweenness", i)}</span>`)
      + this._row(t("mha_m_pagerank"), `${this._f(100 * this.cen.pagerank[i], 2)}% <span class="tsa-dim">#${this._rank("pagerank", i)}</span>`);
    if (hasD) html += this._row(this.metricLabel || t("mha_m_damage"), this._v(this.d[i])) + this._row(t("mha_m_downstream"), this._v(this.dmg.down[i]), t("mha_m_downstream_t")) + this._row(t("mha_m_driver"), this._v(this.dmg.driver[i]), t("mha_m_driver_t"));
    html += `</table>`;
    html += this._list(`${t("mha_causes")} →`, [...g.out[i]].sort(byD).slice(0, 8), val) + this._list(`← ${t("mha_caused_by")}`, [...g.inn[i]].sort(byD).slice(0, 8), val);
    return html + `<div class="tsa-note"><a data-go="cascade">${MhDraw.esc(t("mha_go_cascade"))}</a></div>`;
  },
  _steps(n) { return `${n} ${MhDraw.esc(t(n === 1 ? "mha_step" : "mha_steps"))}`; },
  _rank(key, i) { return this._ranking(key).indexOf(i) + 1 || "-"; },

  _netHtml() {
    const g = this.g, d = this.desc, D = this.dmg, hasD = this._hasDamage();
    let html = "";
    if (hasD) {
      const share = D.total > 0 ? D.cascading / D.total : 0;
      html += this._verdict(share >= 0.5 ? "yes" : share > 0.1 ? "mid" : "no", t("mha_v_context").replace("{p}", this._pct(D.cascading, D.total)).replace("{n}", D.activeLinks));
    } else html += this._verdict("na", t("mha_v_no_damage"));
    html += `<table class="tsa-table">`
      + this._row(t("mha_i_hazards"), `${d.n} <span class="tsa-dim">${g.types.length} ${MhDraw.esc(t("mha_types_word"))}</span>`)
      + this._row(t("mha_i_links"), `${d.links} <span class="tsa-dim">${this._f(100 * d.density, 1)}%</span>`, t("mha_i_links_t"))
      + this._row(t("mha_i_degree"), this._f(d.meanDegree, 1))
      + this._row(t("mha_i_top"), this._name(d.top, 26) + ` <span class="tsa-dim">${this.cen.degree[d.top]}</span>`)
      + this._row(t("mha_i_cross"), this._pct(d.cross, d.links), t("mha_i_cross_t"))
      + this._row(t("mha_i_recip"), `${d.recip}`, t("mha_i_recip_t"))
      + this._row(t("mha_i_loops"), `${d.inLoops} <span class="tsa-dim">${MhDraw.esc(t("mha_i_largest"))} ${d.largestLoop}</span>`, t("mha_i_loops_t"))
      + this._row(t("mha_i_ends"), `${d.sources} / ${d.sinks} / ${d.isolated}`, t("mha_i_ends_t"))
      + `</table>`;
    if (hasD) {
      html += `<div class="tsa-sub">${MhDraw.esc(t("mha_d_title"))}</div><table class="tsa-table">`
        + this._row(t("mha_d_total"), this._v(D.total))
        + this._row(t("mha_d_observed"), `${D.observed} / ${d.n}`)
        + this._row(t("mha_d_active"), `${D.activeLinks} / ${d.links}`, t("mha_d_active_t"))
        + this._row(t("mha_d_cascading"), `${this._v(D.cascading)} <span class="tsa-dim">${this._pct(D.cascading, D.total)}</span>`, t("mha_d_cascading_t"))
        + `</table>`;
    }
    html += `<div class="mha-legend">` + g.types.map(ty => `<span><i style="background:${MH_TYPE_COLORS[ty.code] || "#888"}"></i>${MhDraw.esc(ty.name)} (${ty.count})</span>`).join("") + `</div>`;
    const selI = this._selIdx();
    return html + (selI != null ? this._profile(selI) : `<div class="tsa-note">${MhDraw.esc(t("mha_click_hazard"))}</div>`);
  },

  _cenHtml() {
    const key = MH_NEEDS_DAMAGE.has(this.opts.metric) && !this._hasDamage() ? "degree" : this.opts.metric, top = this._ranking(key, 20), selI = this._selIdx();
    let html = `<p class="tsa-note">${MhDraw.esc(t(`mha_m_${key}_t`))}</p>`;
    if (!top.length) return html + this._verdict("na", t("mha_no_values"));
    html += `<table class="tsa-table"><tr><th>#</th><td class="tsa-h">${MhDraw.esc(t(`mha_m_${key}`))}</td></tr>`
      + top.map((i, k) => `<tr${i === selI ? ' class="tsa-best"' : ""}><th>${k + 1}. ${this._name(i, 30)}</th><td>${MhDraw.esc(this._metricText(key, this._metric(key, i)))}</td></tr>`).join("") + `</table>`;
    return html + (selI != null ? this._profile(selI) : "");
  },

  _casHtml() {
    const g = this.g, f = this._focus(), k = Math.max(1, Math.min(4, Math.round(this.opts.depth) || 2)), hasD = this._hasDamage(), D = this.dmg;
    const down = MhNet.bfs(g, f, "out", k), up = MhNet.bfs(g, f, "in", k);
    const reach = (r) => r.order.filter(i => i !== f);
    let html = `<div class="tsa-sub">${this._name(f, 44)} <span class="tsa-dim">${MhDraw.esc(g.nodes[f].code)}</span></div>`;
    if (hasD) {
      const own = this.d[f];
      html += this._verdict(D.down[f] > 0 ? "yes" : "no", (D.down[f] > 0 ? t("mha_v_cascade") : t("mha_v_cascade_none")).replace("{k}", k).replace("{v}", this._v(D.down[f])).replace("{p}", this._pct(D.down[f], D.total)));
      html += `<table class="tsa-table">` + this._row(this.metricLabel || t("mha_m_damage"), `${own > 0 ? this._v(own) : "-"} <span class="tsa-dim">${this._pct(own, D.total)}</span>`)
        + this._row(t("mha_m_downstream"), `${this._v(D.down[f])} <span class="tsa-dim">${reach(down).filter(i => this.d[i] > 0).length} / ${reach(down).length} ${MhDraw.esc(t("mha_hazards_word"))}</span>`, t("mha_m_downstream_t"))
        + this._row(t("mha_m_upstream"), `${this._v(D.up[f])} <span class="tsa-dim">${reach(up).filter(i => this.d[i] > 0).length} / ${reach(up).length}</span>`, t("mha_m_upstream_t"))
        + this._row(t("mha_m_driver"), this._v(D.driver[f]), t("mha_m_driver_t")) + `</table>`;
    } else {
      html += `<table class="tsa-table">` + this._row(`${t("mha_causes")} (≤ ${k})`, reach(down).length) + this._row(`${t("mha_caused_by")} (≤ ${k})`, reach(up).length) + `</table>`;
    }
    const byD = (a, b) => (hasD ? this.d[b] - this.d[a] : 0) || this.cen.degree[b] - this.cen.degree[a];
    const cell = (r) => (i) => `${hasD && this.d[i] > 0 ? this._v(this.d[i]) : ""} <span class="tsa-dim">${this._steps(r.dist[i])}</span>`;
    const keep = (r) => { const ids = reach(r); return (hasD ? ids.filter(i => this.d[i] > 0) : ids).sort(byD).slice(0, 10); };
    html += this._list(`${t("mha_causes")} →`, keep(down), cell(down), hasD ? this.metricLabel : "") + this._list(`← ${t("mha_caused_by")}`, keep(up), cell(up), hasD ? this.metricLabel : "");
    // shortest causal path to another hazard, either way
    const to = this.pathTo ? g.idx.get(this.pathTo) : null;
    if (to != null && to !== f) {
      const p = MhNet.path(g, f, to), q = p ? null : MhNet.path(g, to, f), path = p || q;
      html += `<div class="tsa-sub">${MhDraw.esc(t("mha_path"))}</div>`;
      html += path ? `<div class="mha-path">${path.map(i => this._name(i, 26) + (hasD && this.d[i] > 0 ? ` <span class="tsa-dim">${this._v(this.d[i])}</span>` : "")).join(' <b>→</b> ')}</div><div class="tsa-note">${this._steps(path.length - 1)}${q ? ` · ${MhDraw.esc(t("mha_path_reverse"))}` : ""}</div>` : this._verdict("na", t("mha_path_no"));
    }
    return html;
  },

  _flowHtml() {
    const g = this.g, { m, byDamage } = this._flowMatrix(), T = g.types.length, fmt = (v) => (byDamage ? this._v(v) : this._f(v, 0));
    let total = 0, cross = 0;
    const rowS = new Array(T).fill(0), colS = new Array(T).fill(0);
    for (let a = 0; a < T; a++) for (let b = 0; b < T; b++) { total += m[a][b]; rowS[a] += m[a][b]; colS[b] += m[a][b]; if (a !== b) cross += m[a][b]; }
    if (!(total > 0)) return this._verdict("na", t("mha_no_values"));
    let html = this._verdict(cross / total >= 0.5 ? "yes" : "mid", t(byDamage ? "mha_v_flow_damage" : "mha_v_flow_links").replace("{p}", this._pct(cross, total)));
    html += `<table class="tsa-table"><tr><th>${MhDraw.esc(t("mha_fl_type"))}</th><td class="tsa-h">${MhDraw.esc(t("mha_fl_as_cause"))}</td><td class="tsa-h">${MhDraw.esc(t("mha_fl_as_effect"))}</td></tr>`
      + g.types.map((ty, k) => `<tr><th><span class="mha-dot" style="background:${MH_TYPE_COLORS[ty.code] || "#888"}"></span>${MhDraw.esc(MhDraw.cut(ty.name, 26))}</th><td>${fmt(rowS[k])}</td><td>${fmt(colS[k])}</td></tr>`).join("") + `</table>`;
    if (!this.cell) return html + `<div class="tsa-note">${MhDraw.esc(t("mha_click_cell"))}</div>`;
    const [a, b] = this.cell;
    let pairs = g.pairs.filter(([s, t0]) => g.typeOf[s] === a && g.typeOf[t0] === b);
    const w = (s, t0) => (this.dmg && this.dmg.flow.get(`${s},${t0}`)) || 0;
    if (byDamage || (this.opts.links === "active" && this._hasDamage())) pairs = pairs.filter(([s, t0]) => w(s, t0) > 0);
    pairs.sort((x, y) => w(y[0], y[1]) - w(x[0], x[1]));
    html += `<div class="tsa-sub">${MhDraw.esc(g.types[a].name)} → ${MhDraw.esc(g.types[b].name)} <span class="tsa-dim">${pairs.length} ${MhDraw.esc(t("mha_links_word"))}</span></div><table class="tsa-table">`
      + pairs.slice(0, 15).map(([s, t0]) => `<tr><th>${this._name(s, 20)} → ${this._name(t0, 20)}</th><td>${w(s, t0) > 0 ? this._v(w(s, t0)) : ""}</td></tr>`).join("") + `</table>`
      + (pairs.length > 15 ? `<div class="tsa-note">+${pairs.length - 15} ${MhDraw.esc(t("mha_more"))}</div>` : "");
    return html;
  },

  // Every hazard with its measures, and the links, as one CSV.
  exportCsv() {
    if (!this.g) return;
    const g = this.g, c = this.cen, q = (s) => `"${String(s == null ? "" : s).replace(/"/g, '""')}"`, D = this.dmg;
    const rows = [["section", "id", "code", "name", "type", "cluster", "causes", "caused_by", "betweenness", "pagerank", "closeness", "value", "downstream", "upstream", "driver"]];
    g.nodes.forEach((nd, i) => rows.push(["hazard", q(nd.id), q(nd.code), q(nd.name), q(nd.type), q(nd.cluster), c.out[i], c.in[i], c.betweenness[i], c.pagerank[i], c.closeness[i], this.d ? this.d[i] : "", D ? D.down[i] : "", D ? D.up[i] : "", D ? D.driver[i] : ""]));
    rows.push(["section", "source_code", "source", "target_code", "target", "allocated_value"]);
    g.pairs.forEach(([s, t0]) => rows.push(["link", q(g.nodes[s].code), q(g.nodes[s].name), q(g.nodes[t0].code), q(g.nodes[t0].name), (D && D.flow.get(`${s},${t0}`)) || ""]));
    const blob = new Blob(["﻿" + rows.map(r => r.join(",")).join("\r\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = "multi_hazard.csv";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  },
};

document.addEventListener("DOMContentLoaded", () => MhAnalysis.init());
