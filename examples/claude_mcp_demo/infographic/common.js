/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
   Description: Chart and map helpers shared by the infographic pages */
// Shared by the two Ethiopia pages: formatting, tooltip, SVG charts and the region map.
const NS = "http://www.w3.org/2000/svg";
const tip = document.getElementById("tip");
const nf = new Intl.NumberFormat("en-US");
function usd(m) { // millions of US$
  if (m >= 1000) return "US$" + (m / 1000).toFixed(1) + " bn";
  if (m >= 10) return "US$" + Math.round(m) + " M";
  if (m >= 1) return "US$" + m.toFixed(1) + " M";
  return "US$" + Math.round(m * 1000) + " k";
}
function people(n) {
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + " M";
  if (n >= 1e4) return Math.round(n / 1e3) + " k";
  return nf.format(Math.round(n));
}
function el(tag, attrs, parent) {
  const e = document.createElementNS(NS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(e);
  return e;
}
function showTip(html, ev) {
  tip.innerHTML = html; tip.style.opacity = 1;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  let x = ev.clientX + 14, y = ev.clientY - h - 10;
  if (x + w > innerWidth - 8) x = ev.clientX - w - 14;
  if (y < 8) y = ev.clientY + 16;
  tip.style.left = Math.max(8, x) + "px"; tip.style.top = y + "px";
}
function hideTip() { tip.style.opacity = 0; }
function niceMax(v, n) {
  const raw = v / n, p = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map(s => s * p).find(s => s >= raw);
  return { max: step * Math.ceil(v / step), step };
}
function topRounded(x, y, w, h, r) {
  r = Math.min(r, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

// Stacked bars by year. series: [{name, color, values[]}], bottom first; tipFn(i) -> html.
function stackedYears(hostId, years, series, opts) {
  const host = document.getElementById(hostId);
  host.innerHTML = "";
  const W = host.clientWidth, H = W < 500 ? 240 : (opts.h || 300), m = { l: 56, r: 8, t: 22, b: 26 };
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, height: H }, host);
  const tot = years.map((_, i) => series.reduce((a, s) => a + s.values[i], 0));
  const { max, step } = niceMax(Math.max(...tot), 5);
  const y = v => m.t + (H - m.t - m.b) * (1 - v / max);
  const g = el("g", { class: "grid" }, svg);
  for (let v = 0; v <= max + 1e-9; v += step) {
    el("line", { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v) }, g);
    el("text", { x: m.l - 6, y: y(v) + 4, "text-anchor": "end", class: "tick" }, svg).textContent = v === 0 ? "0" : opts.yfmt(v);
  }
  const band = (W - m.l - m.r) / years.length, bw = Math.max(3, band - 3);
  years.forEach((yr, i) => {
    const x = m.l + i * band + (band - bw) / 2;
    const segs = series.map(s => ({ c: s.color, h: y(0) - y(s.values[i]) })).filter(s => s.h > 0.6);
    let base = y(0);
    segs.forEach((s, k) => {
      const top = k === segs.length - 1;
      const yy = base - s.h;
      if (top) el("path", { d: topRounded(x, yy, bw, s.h, 3), fill: s.c }, svg);
      else el("rect", { x, y: yy, width: bw, height: s.h, fill: s.c }, svg);
      base = yy - 2; // 2px surface gap between stacked segments
    });
    if (i % (W < 500 ? 8 : 4) === 0 || i === years.length - 1)
      el("text", { x: x + bw / 2, y: H - 8, "text-anchor": "middle", class: "tick" }, svg).textContent = yr;
    const hit = el("rect", { x: m.l + i * band, y: m.t, width: band, height: H - m.t - m.b, fill: "transparent" }, svg);
    hit.addEventListener("mousemove", ev => showTip(opts.tip(i), ev));
    hit.addEventListener("mouseleave", hideTip);
  });
  const notes = W < 500 ? (opts.notesSmall || {}) : (opts.notes || {});
  for (const yr in notes) {
    const i = years.indexOf(+yr), x = m.l + i * band + band / 2;
    const anchor = i > years.length - 4 ? "end" : i < 3 ? "start" : "middle";
    el("text", { x: anchor === "end" ? x + band / 2 : anchor === "start" ? x - band / 2 : x, y: y(tot[i]) - 6, "text-anchor": anchor, class: "annot" }, svg).textContent = notes[yr];
  }
}

// Line chart, one y axis. series: [{name, color, pts: [[x, y]]}].
function lines(hostId, series, opts) {
  const host = document.getElementById(hostId);
  host.innerHTML = "";
  const W = host.clientWidth, H = opts.h || 220, m = opts.m || { l: 40, r: 10, t: 12, b: 24 };
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, height: H }, host);
  const xs = series[0].pts.map(p => p[0]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  const all = series.flatMap(s => s.pts.map(p => p[1]));
  const top = niceMax(Math.max(...all), opts.ticks || 4), ymax = top.max;
  const X = v => m.l + (W - m.l - m.r) * (v - x0) / (x1 - x0);
  const Y = v => m.t + (H - m.t - m.b) * (1 - v / ymax);
  const g = el("g", { class: "grid" }, svg);
  for (let v = 0; v <= ymax + 1e-9; v += top.step) {
    el("line", { x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v) }, g);
    el("text", { x: m.l - 6, y: Y(v) + 4, "text-anchor": "end", class: "tick" }, svg).textContent = opts.yfmt(v);
  }
  (opts.xticks || [x0, x1]).forEach(t => {
    el("text", { x: X(t), y: H - 6, "text-anchor": t === x0 ? "start" : t === x1 ? "end" : "middle", class: "tick" }, svg).textContent = t;
  });
  if (opts.split) {
    el("rect", { x: X(opts.split), y: m.t, width: W - m.r - X(opts.split), height: H - m.t - m.b, fill: "var(--track)", opacity: 0.6 }, svg);
    el("text", { x: W - m.r - 2, y: m.t + 10, "text-anchor": "end", class: "tick" }, svg).textContent = "projection";
  }
  series.forEach(s => {
    if (opts.area) {
      const a = `M${X(s.pts[0][0])},${Y(0)}` + s.pts.map(p => `L${X(p[0])},${Y(p[1])}`).join("") + `L${X(s.pts.at(-1)[0])},${Y(0)}Z`;
      el("path", { d: a, fill: s.color, opacity: 0.12 }, svg);
    }
    el("path", { d: s.pts.map((p, i) => (i ? "L" : "M") + X(p[0]) + "," + Y(p[1])).join(""), fill: "none", stroke: s.color, "stroke-width": 2, "stroke-linejoin": "round" }, svg);
    const last = s.pts.at(-1);
    el("circle", { cx: X(last[0]), cy: Y(last[1]), r: 4, fill: s.color, stroke: "var(--surface)", "stroke-width": 2 }, svg);
  });
  const cross = el("line", { y1: m.t, y2: H - m.b, stroke: "var(--muted)", "stroke-width": 1, opacity: 0 }, svg);
  const dots = series.map(s => el("circle", { r: 4, fill: s.color, stroke: "var(--surface)", "stroke-width": 2, opacity: 0 }, svg));
  const hit = el("rect", { x: m.l, y: 0, width: W - m.l - m.r, height: H, fill: "transparent" }, svg);
  hit.addEventListener("mousemove", ev => {
    const r = svg.getBoundingClientRect(), px = (ev.clientX - r.left) * W / r.width;
    const xv = x0 + (px - m.l) / (W - m.l - m.r) * (x1 - x0);
    const best = xs.reduce((a, b) => Math.abs(b - xv) < Math.abs(a - xv) ? b : a);
    cross.setAttribute("x1", X(best)); cross.setAttribute("x2", X(best)); cross.setAttribute("opacity", 0.6);
    const rows = series.map((s, k) => {
      const p = s.pts.find(q => q[0] === best);
      dots[k].setAttribute("opacity", p ? 1 : 0);
      if (!p) return "";
      dots[k].setAttribute("cx", X(p[0])); dots[k].setAttribute("cy", Y(p[1]));
      return `${s.name}: ${(opts.tfmt || opts.yfmt)(p[1])}`;
    }).filter(Boolean).join("<br>");
    showTip(`<b>${best}${opts.split && best > opts.split ? " (projection)" : ""}</b><br>${rows}`, ev);
  });
  hit.addEventListener("mouseleave", () => { hideTip(); cross.setAttribute("opacity", 0); dots.forEach(d => d.setAttribute("opacity", 0)); });
}

// Horizontal stacked bars in HTML. rows: [{label, parts: [values], tip}], colors: one per part.
function hbars(hostId, rows, colors, fmt) {
  const host = document.getElementById(hostId);
  host.innerHTML = "";
  const max = Math.max(...rows.map(r => r.parts.reduce((a, b) => a + b, 0)));
  rows.forEach(r => {
    const total = r.parts.reduce((a, b) => a + b, 0);
    const row = document.createElement("div"); row.className = "hrow";
    const segs = r.parts.map((v, i) => v > 0 ? `<div class="seg" style="background:${colors[i]};width:max(3px, ${(v / max) * 100}%);border-radius:0"></div>` : "").join("");
    row.innerHTML = `<div class="lab">${r.label}</div><div class="track">${segs}</div><div class="val">${fmt(total)}</div>`;
    const last = row.querySelectorAll(".seg"); if (last.length) last[last.length - 1].style.borderRadius = "0 4px 4px 0";
    if (r.tip) {
      row.addEventListener("mousemove", ev => showTip(r.tip, ev));
      row.addEventListener("mouseleave", hideTip);
    }
    host.appendChild(row);
  });
}

// Region map. GEO: boundaries; ENTITY(id) -> entity key (SNNPR's successors share SNNPR's outline).
// metrics: [{key, label, unit, get(entity), fmt(v)}]; ents: [{id, name}]; tipFn(entity) -> html.
function regionMap(cfg) {
  let key = cfg.metrics[0].key;
  try { const k = localStorage.getItem(cfg.store); if (cfg.metrics.some(m => m.key === k)) key = k; } catch (e) {}
  const btns = document.getElementById(cfg.ids.buttons);
  cfg.metrics.forEach(m => {
    const b = document.createElement("button"); b.type = "button"; b.id = cfg.ids.buttons + "-" + m.key; b.dataset.key = m.key; b.textContent = m.label;
    b.addEventListener("click", () => { key = m.key; try { localStorage.setItem(cfg.store, key); } catch (e) {} draw(); });
    btns.appendChild(b);
  });
  const feats = cfg.geo.features.filter(f => f.geometry);
  const pts = feats.flatMap(f => (f.geometry.type === "Polygon" ? [f.geometry.coordinates] : f.geometry.coordinates).flat(1).flat(1));
  const lon0 = Math.min(...pts.map(p => p[0])), lon1 = Math.max(...pts.map(p => p[0]));
  const lat0 = Math.min(...pts.map(p => p[1])), lat1 = Math.max(...pts.map(p => p[1]));
  const k = Math.cos(((lat0 + lat1) / 2) * Math.PI / 180), W = 560, sc = W / ((lon1 - lon0) * k), H = (lat1 - lat0) * sc;
  const P = p => [(p[0] - lon0) * k * sc, (lat1 - p[1]) * sc];
  function draw() {
    const m = cfg.metrics.find(x => x.key === key);
    const vals = {}; cfg.ents.forEach(e => (vals[e.id] = m.get(e)));
    const s = Object.values(vals).filter(v => v != null).sort((a, b) => a - b);
    const br = [0.2, 0.4, 0.6, 0.8].map(p => s[Math.min(s.length - 1, Math.floor(p * s.length))]);
    const klass = v => { if (v == null) return "var(--nodata)"; let i = 0; while (i < br.length && v >= br[i]) i++; return `var(--q${i + 1})`; };
    const host = document.getElementById(cfg.ids.map); host.innerHTML = "";
    const svg = el("svg", { viewBox: `-4 -4 ${W + 8} ${H + 8}` }, host);
    const paths = {};
    const hl = (id, on) => {
      Object.entries(paths).forEach(([fid, p]) => { if (cfg.entity(fid) === id) p.classList.toggle("hl", on); });
      document.querySelectorAll(`#${cfg.ids.rank} .hrow`).forEach(r => r.classList.toggle("hl", on && r.dataset.id === id));
    };
    feats.forEach(f => {
      const id = cfg.entity(f.id), e = cfg.ents.find(x => x.id === id);
      const polys = f.geometry.type === "Polygon" ? [f.geometry.coordinates] : f.geometry.coordinates;
      const d = polys.map(poly => poly.map(ring => "M" + ring.map(q => P(q).map(n => n.toFixed(1)).join(",")).join("L") + "Z").join("")).join("");
      const p = el("path", { d, class: "unit", fill: klass(vals[id]) }, svg);
      paths[f.id] = p;
      p.addEventListener("mousemove", ev => { showTip(cfg.tip(e), ev); hl(id, true); });
      p.addEventListener("mouseleave", () => { hideTip(); hl(id, false); });
    });
    feats.forEach(f => {
      const rings = (f.geometry.type === "Polygon" ? [f.geometry.coordinates] : f.geometry.coordinates).map(q => q[0]);
      const ring = rings.sort((a, b) => b.length - a.length)[0].map(P);
      const xs = ring.map(q => q[0]), ys = ring.map(q => q[1]);
      if (Math.max(...xs) - Math.min(...xs) < 45) return;
      el("text", { x: xs.reduce((a, b) => a + b) / xs.length, y: ys.reduce((a, b) => a + b) / ys.length, "text-anchor": "middle" }, svg).textContent = f.properties.name;
    });
    document.getElementById(cfg.ids.legend).innerHTML = [s[0]].concat(br).map((b, i) =>
      `<div><i style="background:var(--q${i + 1})"></i>${i === 0 ? "&lt; " + m.fmt(br[0]) : "≥ " + m.fmt(b)}</div>`).join("");
    document.getElementById(cfg.ids.note).textContent = `${m.label}: ${m.unit}. Five classes, each holding about a fifth of the regions.`;
    const rank = document.getElementById(cfg.ids.rank); rank.innerHTML = "";
    const sorted = cfg.ents.slice().sort((a, b) => vals[b.id] - vals[a.id]), max = vals[sorted[0].id] || 1;
    sorted.forEach(e => {
      const row = document.createElement("div"); row.className = "hrow"; row.dataset.id = e.id;
      row.innerHTML = `<div class="lab">${e.name}</div><div class="track"><div class="seg" style="background:${klass(vals[e.id])};width:max(3px, ${(vals[e.id] / max) * 100}%)"></div></div><div class="val">${m.fmt(vals[e.id])}</div>`;
      row.addEventListener("mouseenter", () => hl(e.id, true));
      row.addEventListener("mouseleave", () => hl(e.id, false));
      rank.appendChild(row);
    });
    btns.querySelectorAll("button").forEach(b => b.setAttribute("aria-pressed", b.dataset.key === key));
  }
  draw();
}

// Table whose numeric cells are shaded by value within each column (heat table).
function heatTable(hostId, head, rows, fmt) {
  const cols = head.length - 1, max = [];
  for (let c = 0; c < cols; c++) max[c] = Math.max(...rows.map(r => r[c + 1]));
  let h = `<table class="heat"><thead><tr>${head.map(x => `<th>${x}</th>`).join("")}</tr></thead><tbody>`;
  rows.forEach(r => {
    h += `<tr><td>${r[0]}</td>` + r.slice(1).map((v, c) => `<td class="h" style="background:rgba(var(--heat), ${(0.08 + 0.55 * (max[c] ? v / max[c] : 0)).toFixed(2)})">${fmt(v)}</td>`).join("") + "</tr>";
  });
  document.getElementById(hostId).innerHTML = h + "</tbody></table>";
}
const ALIAS = { "0011800016": "0011800010" }; // Harari is in the boundary layer twice
const SOUTH = ["0011800007", "0011800008", "0011800013", "0011800014", "0011800015"];
const entityOf = id => (SOUTH.includes(id) ? "south" : ALIAS[id] || id);
let resizeTimer;
function onResize(fn) { addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(fn, 120); }); }
