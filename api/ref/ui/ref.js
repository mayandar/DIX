// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Reference module (/ref/ui) - talks only to /ref/v1 on the
// same origin. Lists and edits references, imports a CSV in four steps
// (file, columns, places, confirm - DIX_4's wizard plus wide CSVs, parent
// columns and a dry run), and shows a reference as a thematic map by
// admin level and year, a top values table and the series of one place.

"use strict";

const API = new URL("../v1/", location.href).href;
const params = new URLSearchParams(location.search);
const EMBED = params.get("embed") === "1";
const TOKEN_KEY = "dix.token";
// Sequential blues (light to dark), 5 classes; DIX_4 used the same ramp.
const RAMP = ["#eff3ff", "#bdd7e7", "#6baed6", "#3182bd", "#08519c"];
const FUNCTION_LABELS = {
  none: "No operation", sum: "Sum", average: "Average", min: "Minimum", max: "Maximum",
  first: "First", last: "Last", equal: "Equal (copy to children)",
};
const SOURCE_LABELS = { direct: "own value", aggregated: "from children", from_parent: "from parent" };

const state = { meta: null, regId: null, refs: [], ref: null, level: null, year: null, map: null, chart: null };
let token = params.get("token") || store("get") || "";

// ------------------------------------------------------------------ utils

function store(op, value) {
  try {
    if (op === "get") return localStorage.getItem(TOKEN_KEY);
    if (op === "set") localStorage.setItem(TOKEN_KEY, value);
    if (op === "del") localStorage.removeItem(TOKEN_KEY);
  } catch (e) { /* storage blocked: token lives for this page only */ }
  return null;
}

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const nf = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

function fmt(value, metric) {
  if (value == null) return "-";
  const abs = Math.abs(value);
  const text = abs >= 1e9 ? nf.format(value / 1e9) + " B" : abs >= 1e6 ? nf.format(value / 1e6) + " M" : nf.format(value);
  return metric === "percentage" ? text + " %" : text;
}
const fmtFull = (value, metric) => value == null ? "-" : nf.format(value) + (metric === "percentage" ? " %" : "");
const yearsLabel = (r) => r.year_end != null && r.year_end !== r.year_ini ? `${r.year_ini}-${r.year_end}` : `${r.year_ini}`;

async function api(path, { method = "GET", body, query } = {}) {
  const url = new URL(path, API);
  for (const [k, v] of Object.entries(query || {})) if (v != null && v !== "") url.searchParams.set(k, v);
  const headers = body ? { "Content-Type": "application/json" } : {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  if (res.status === 401 && !EMBED) openTokenDialog();
  const data = res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text();
  if (!res.ok) {
    const d = data?.detail ?? data;
    const msg = typeof d === "string" ? d : Array.isArray(d) ? d.map((e) => `${(e.loc || []).slice(1).join(".")}: ${e.msg}`).join("; ")
      : d?.error ? `${d.error}${d.geo_ids ? ": " + d.geo_ids.join(", ") : ""}` : JSON.stringify(d);
    throw new Error(`${res.status} ${msg}`);
  }
  return data;
}

function quantileBreaks(values, n = RAMP.length) {
  const v = values.filter((x) => x != null).sort((a, b) => a - b);
  if (!v.length) return [];
  const breaks = [];
  for (let i = 1; i < n; i++) breaks.push(v[Math.min(v.length - 1, Math.floor((i * v.length) / n))]);
  return [...new Set(breaks)];
}
const classOf = (value, breaks) => breaks.findIndex((b) => value < b) === -1 ? breaks.length : breaks.findIndex((b) => value < b);
const colorFor = (value, breaks) => value == null ? null : RAMP[Math.round((classOf(value, breaks) * (RAMP.length - 1)) / Math.max(1, breaks.length))];

function downloadCsv(name, header, rows) {
  const cell = (v) => /[",\n;]/.test(String(v ?? "")) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? "");
  const text = [header, ...rows].map((r) => r.map(cell).join(",")).join("\n");
  const a = Object.assign(document.createElement("a"), {
    href: URL.createObjectURL(new Blob([text], { type: "text/csv" })), download: name,
  });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ------------------------------------------------------------------ token

function openTokenDialog() {
  const dlg = $("#tokenDialog");
  if (dlg.open) return;
  $("#tokenInput").value = token;
  dlg.showModal();
}
$("#tokenDialog").addEventListener("close", () => {
  const rv = $("#tokenDialog").returnValue;
  if (rv === "save") { token = $("#tokenInput").value.trim(); store("set", token); }
  if (rv === "clear") { token = ""; store("del"); }
  if (rv) init();
});
$("#tokenBtn").addEventListener("click", openTokenDialog);
// The dashboard passes its token when it embeds this module.
window.addEventListener("message", (e) => {
  if (e.data && e.data.type === "dix-token" && typeof e.data.token === "string") {
    token = e.data.token;
    init();
  }
});

// ------------------------------------------------------------------- list

// Inside the dashboard (same origin) its /auth/me says whether the user may edit references
// (ref:write: administrators); without it the edit buttons stay hidden. Standalone they show, and
// the service refuses what the token may not do.
async function canEdit() {
  if (!EMBED) return true;
  try {
    const res = await fetch("/auth/me", { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    const scopes = (await res.json()).scopes || [];
    return ["*", "ref:write", "ref:*", "*:write"].some((s) => scopes.includes(s));
  } catch (e) {
    return false;
  }
}

async function init() {
  if (EMBED) document.body.classList.add("embed");
  canEdit().then((ok) => document.body.classList.toggle("readonly", !ok));
  try {
    state.meta = await api("meta");
  } catch (e) {
    $("#detail").innerHTML = `<p class="error">${esc(e.message)}</p>`;
    return;
  }
  const m = state.meta;
  state.regId = state.regId || params.get("reg_id") || m.default_reg_id;
  $("#regionSelect").innerHTML = m.regions
    .map((r) => `<option value="${esc(r.region_id)}" ${r.region_id === state.regId ? "selected" : ""}>${esc(r.name || r.region_id)} (${esc(r.region_id)})</option>`)
    .join("");
  $("#reftypeFilter").innerHTML = `<option value="">All types</option>` + m.reftypes.map((t) => `<option>${esc(t)}</option>`).join("");
  for (const sel of document.querySelectorAll("select[data-vocab]")) {
    const blank = sel.hasAttribute("data-required") ? "" : `<option value="">-</option>`;
    sel.innerHTML = blank + m[sel.dataset.vocab].map((v) => `<option value="${esc(v)}">${esc(FUNCTION_LABELS[v] || v)}</option>`).join("");
  }
  await loadList(params.get("ref_id") || state.ref?.ref_id);
}

async function loadList(selectId) {
  try {
    state.refs = await api("references", { query: { reg_id: state.regId } });
  } catch (e) {
    $("#refList").innerHTML = `<p class="error">${esc(e.message)}</p>`;
    return;
  }
  renderList();
  const pick = state.refs.find((r) => r.ref_id === selectId);
  if (pick) await showReference(pick.ref_id);
  else if (!state.refs.length) $("#detail").innerHTML = `<p class="hint">No references for this region yet. Create one with <b>New reference</b>.</p>`;
}

function renderList() {
  const text = $("#refSearch").value.trim().toLowerCase();
  const type = $("#reftypeFilter").value;
  const rows = state.refs.filter((r) => (!type || r.reftype === type)
    && (!text || `${r.name} ${r.ref_id} ${r.description || ""}`.toLowerCase().includes(text)));
  $("#refList").innerHTML = rows.length ? rows.map((r) => `
      <div class="ref-item ${state.ref?.ref_id === r.ref_id ? "active" : ""}" role="option" tabindex="0" data-id="${esc(r.ref_id)}">
        <div class="t">${esc(r.name)}</div>
        <div class="s">${esc([r.reftype, r.metric, r.ref_id].filter(Boolean).join(" · "))}</div>
      </div>`).join("")
    : `<p class="hint" style="padding:0 12px">No matching references.</p>`;
}

$("#refList").addEventListener("click", (e) => {
  const item = e.target.closest(".ref-item");
  if (item) showReference(item.dataset.id);
});
$("#refList").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.target.classList.contains("ref-item")) showReference(e.target.dataset.id);
});
$("#refSearch").addEventListener("input", renderList);
$("#reftypeFilter").addEventListener("change", renderList);
$("#regionSelect").addEventListener("change", (e) => {
  state.regId = e.target.value;
  state.level = null;
  loadList(state.ref?.ref_id);
});
$("#newRefBtn").addEventListener("click", () => openRefForm(null));

// ----------------------------------------------------------------- detail

function disposeViews() {
  if (state.map) { state.map.setTarget(null); state.map = null; }
  if (state.chart) { state.chart.destroy(); state.chart = null; }
  $("#tooltip").hidden = true;
}

async function showReference(refId) {
  disposeViews();
  const detail = $("#detail");
  detail.innerHTML = `<p class="hint">Loading...</p>`;
  let ref;
  try {
    ref = await api(`references/${encodeURIComponent(refId)}`, { query: { reg_id: state.regId } });
  } catch (e) {
    detail.innerHTML = `<p class="error">${esc(e.message)}</p>`;
    return;
  }
  if (state.ref?.ref_id !== ref.ref_id) { state.level = null; state.year = null; }
  state.ref = ref;
  renderList();
  const cov = ref.coverage || {};
  const levels = (state.meta.regions.find((r) => r.region_id === state.regId)?.levels) || [0];
  const dataLevels = (cov.levels || []).filter((l) => l != null);
  if (state.level == null || !levels.includes(state.level)) {
    state.level = dataLevels.length ? Math.max(...dataLevels.filter((l) => levels.includes(l)), levels[0]) : levels[0];
  }
  const facts = [
    ["Id", ref.ref_id], ["Type", ref.reftype], ["Metric", ref.metric], ["Status", ref.status],
    ["Aggregation", FUNCTION_LABELS[ref.aggre_function || "none"]], ["Disaggregation", FUNCTION_LABELS[ref.disagg_function || "none"]],
    ["Update frequency", ref.update_frequency], ["Parent", ref.parent_id],
    ["Regions", (ref.regions || []).join(", ") || "every region"],
    ["Values in " + state.regId, cov.items ? nf.format(cov.items) : "none"],
    ["Years", cov.min_year != null ? `${cov.min_year} - ${cov.max_year}` : null],
    ["Levels with data", dataLevels.join(", ")],
  ].filter(([, v]) => v != null && v !== "");

  detail.innerHTML = `
    <div class="head-row">
      <h1>${esc(ref.name)}</h1>
      <button type="button" class="primary" id="importBtn">Import CSV</button>
      <button type="button" id="editBtn">Edit</button>
      <button type="button" class="danger" id="deleteBtn">Delete</button>
    </div>
    ${ref.description ? `<p class="desc">${esc(ref.description)}</p>` : ""}
    ${ref.citation ? `<p class="hint">Source: ${esc(ref.citation)}</p>` : ""}
    <div class="facts">${facts.map(([k, v]) => `<div class="fact"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div></div>`).join("")}</div>
    ${ref.children?.length ? `<p class="hint">Child references: ${ref.children.map((c) => `<a href="#" data-child="${esc(c.ref_id)}">${esc(c.name)}</a>`).join(", ")}</p>` : ""}
    <div id="viz"></div>`;
  $("#importBtn").addEventListener("click", () => startImport(ref));
  $("#editBtn").addEventListener("click", () => openRefForm(ref));
  $("#deleteBtn").addEventListener("click", () => deleteReference(ref));
  detail.querySelectorAll("[data-child]").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); showReference(a.dataset.child); }));

  if (cov.min_year == null) {
    $("#viz").innerHTML = `<p class="hint">No values for ${esc(state.regId)} yet. Use <b>Import CSV</b> to load them.</p>`;
    return;
  }
  if (state.year == null || state.year < cov.min_year || state.year > cov.max_year) state.year = cov.max_year;
  renderViz(ref, levels);
}

function renderViz(ref, levels) {
  const cov = ref.coverage;
  const single = cov.min_year === cov.max_year;
  $("#viz").innerHTML = `
    <div class="card">
      <h2>Map by administrative unit</h2>
      <div class="controls">
        <label>Level <select id="levelSelect">${levels.map((l) => `<option value="${l}" ${l === state.level ? "selected" : ""}>${l === 0 ? "0 - country" : l}</option>`).join("")}</select></label>
        <label>Year <input type="range" id="yearSlider" min="${cov.min_year}" max="${cov.max_year}" step="1" value="${state.year}" ${single ? "disabled" : ""}>
          <span class="year-label" id="yearLabel">${state.year}</span></label>
        <label><input type="checkbox" id="labelsToggle"> Values on map</label>
        <button type="button" id="csvBtn">Download CSV</button>
      </div>
      <div class="map-wrap"><div class="map" id="map"></div><div class="legend" id="legend" hidden></div></div>
      <div class="map-note" id="mapNote"></div>
    </div>
    <div class="grid2">
      <div class="card">
        <h2 id="seriesTitle">Series</h2>
        <div class="chart-box"><canvas id="seriesChart"></canvas></div>
        <p class="hint" id="seriesHint">Click a unit on the map or in a table to see its values over the years.</p>
      </div>
      <div class="card">
        <h2>Top values <span class="hint">(all years and levels)</span></h2>
        <div class="controls"><label>Order <select id="topOrder"><option value="desc">Highest</option><option value="asc">Lowest</option></select></label></div>
        <div class="table-wrap" id="topTable"></div>
      </div>
    </div>
    <div class="card">
      <h2>Values for the map year and level</h2>
      <div class="table-wrap" id="unitTable"></div>
    </div>`;
  $("#levelSelect").addEventListener("change", (e) => { state.level = Number(e.target.value); loadMap(ref); });
  const slider = $("#yearSlider");
  slider.addEventListener("input", () => { $("#yearLabel").textContent = slider.value; });
  slider.addEventListener("change", () => { state.year = Number(slider.value); loadMap(ref); });
  $("#labelsToggle").addEventListener("change", () => state.map?.getLayers().item(1).changed());
  $("#topOrder").addEventListener("change", () => loadTop(ref));
  initMap();
  loadMap(ref);
  loadTop(ref);
}

function initMap() {
  const vector = new ol.layer.Vector({ source: new ol.source.Vector(), style: featureStyle });
  state.map = new ol.Map({
    target: "map",
    layers: [new ol.layer.Tile({ source: new ol.source.OSM(), opacity: 0.55 }), vector],
    view: new ol.View({ center: [0, 0], zoom: 2 }),
  });
  const tip = $("#tooltip");
  state.map.on("pointermove", (evt) => {
    const f = state.map.forEachFeatureAtPixel(evt.pixel, (x) => x);
    state.map.getTargetElement().style.cursor = f ? "pointer" : "";
    if (!f) { tip.hidden = true; return; }
    const p = f.getProperties();
    tip.innerHTML = `<b>${esc(p.geo_name)}</b><br>${esc(fmtFull(p.value, state.ref?.metric))}${p.source ? ` <span class="hint">(${esc(SOURCE_LABELS[p.source])})</span>` : ""}`;
    tip.style.left = `${evt.originalEvent.clientX + 12}px`;
    tip.style.top = `${evt.originalEvent.clientY + 12}px`;
    tip.hidden = false;
  });
  state.map.getViewport().addEventListener("mouseleave", () => { tip.hidden = true; });
  state.map.on("click", (evt) => {
    const f = state.map.forEachFeatureAtPixel(evt.pixel, (x) => x);
    if (f) showSeries(state.ref, f.getId(), f.get("geo_name"));
  });
}

function featureStyle(feature) {
  const css = getComputedStyle(document.documentElement);
  const value = feature.get("value");
  const fill = colorFor(value, state.breaks || []) || css.getPropertyValue("--nodata").trim();
  const selected = feature.getId() === state.selected;
  const style = new ol.style.Style({
    fill: new ol.style.Fill({ color: fill + (value == null ? "99" : "dd") }),
    stroke: new ol.style.Stroke({ color: selected ? "#d7301f" : "#4a5563", width: selected ? 2.5 : 0.6 }),
  });
  if ($("#labelsToggle")?.checked && value != null) {
    style.setText(new ol.style.Text({
      text: fmt(value, state.ref?.metric), font: "11px system-ui, sans-serif", overflow: false,
      fill: new ol.style.Fill({ color: "#1d2430" }), stroke: new ol.style.Stroke({ color: "#ffffff", width: 3 }),
    }));
  }
  return style;
}

async function loadMap(ref) {
  const note = $("#mapNote");
  note.textContent = "Loading...";
  let fc;
  try {
    fc = await api(`references/${encodeURIComponent(ref.ref_id)}/map`, { query: { year: state.year, level: state.level, reg_id: state.regId } });
  } catch (e) {
    note.innerHTML = `<span class="error">${esc(e.message)}</span>`;
    return;
  }
  if (state.ref !== ref || !state.map) return; // another reference was opened meanwhile
  const features = new ol.format.GeoJSON().readFeatures(fc, { featureProjection: "EPSG:3857" });
  const values = features.map((f) => f.get("value"));
  state.breaks = quantileBreaks(values);
  state.units = fc.features.map((f) => f.properties);
  const source = state.map.getLayers().item(1).getSource();
  source.clear();
  source.addFeatures(features);
  if (features.length) state.map.getView().fit(source.getExtent(), { padding: [20, 20, 20, 20], maxZoom: 11 });
  renderLegend(values, ref.metric);

  const counts = {};
  for (const u of state.units) if (u.source) counts[u.source] = (counts[u.source] || 0) + 1;
  const missing = state.units.filter((u) => u.value == null).length;
  note.textContent = features.length
    ? [`${state.units.length} units`, ...Object.entries(counts).map(([k, n]) => `${n} ${SOURCE_LABELS[k]}`), missing ? `${missing} without data` : null]
      .filter(Boolean).join(" · ")
    : `No admin units with geometry at level ${state.level}.`;
  renderUnitTable(ref);
  $("#csvBtn").onclick = () => downloadCsv(`${ref.ref_id}_${state.regId}_lev${state.level}_${state.year}.csv`,
    ["geo_id", "geo_name", "year", "value", "source"],
    state.units.map((u) => [u.geo_id, u.geo_name, state.year, u.value, u.source]));
}

function renderLegend(values, metric) {
  const legend = $("#legend");
  const v = values.filter((x) => x != null);
  if (!v.length) { legend.hidden = true; return; }
  const b = state.breaks;
  const lo = Math.min(...v);
  const hi = Math.max(...v);
  const edges = [lo, ...b, hi];
  const rows = [];
  for (let i = 0; i < edges.length - 1; i++) {
    rows.push(`<div class="row"><span class="sw" style="background:${colorFor(edges[i], b)}"></span>${esc(fmt(edges[i], metric))} - ${esc(fmt(edges[i + 1], metric))}</div>`);
  }
  if (values.length > v.length) rows.push(`<div class="row"><span class="sw" style="background:var(--nodata)"></span>no data</div>`);
  legend.innerHTML = rows.join("");
  legend.hidden = false;
}

function renderUnitTable(ref) {
  const rows = [...state.units].sort((a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity));
  $("#unitTable").innerHTML = `<table><thead><tr><th>Unit</th><th class="num">Value</th><th>Source</th></tr></thead><tbody>
    ${rows.map((u) => `<tr class="click" data-geo="${esc(u.geo_id)}" data-name="${esc(u.geo_name)}"><td>${esc(u.geo_name)}</td>
      <td class="num">${esc(fmtFull(u.value, ref.metric))}</td><td class="hint">${esc(SOURCE_LABELS[u.source] || "")}${u.n_items ? ` (${u.n_items})` : ""}</td></tr>`).join("")}
    </tbody></table>`;
  bindSeriesRows($("#unitTable"), ref);
}

async function loadTop(ref) {
  const box = $("#topTable");
  try {
    const rows = await api(`references/${encodeURIComponent(ref.ref_id)}/top`, { query: { reg_id: state.regId, limit: 20, order: $("#topOrder").value } });
    box.innerHTML = `<table><thead><tr><th>Unit</th><th>Level</th><th>Years</th><th class="num">Value</th></tr></thead><tbody>
      ${rows.map((r) => `<tr class="click" data-geo="${esc(r.geo_id)}" data-name="${esc(r.geo_name)}"><td>${esc(r.geo_name)}</td><td>${r.level}</td>
        <td>${esc(yearsLabel(r))}</td><td class="num">${esc(fmtFull(r.value, ref.metric))}</td></tr>`).join("")}</tbody></table>`;
    bindSeriesRows(box, ref);
  } catch (e) {
    box.innerHTML = `<p class="error">${esc(e.message)}</p>`;
  }
}

function bindSeriesRows(root, ref) {
  root.querySelectorAll("tr[data-geo]").forEach((tr) => tr.addEventListener("click", () => showSeries(ref, tr.dataset.geo, tr.dataset.name)));
}

async function showSeries(ref, geoId, name) {
  state.selected = geoId;
  state.map?.getLayers().item(1).changed();
  $("#seriesTitle").textContent = `Series - ${name || geoId}`;
  const hint = $("#seriesHint");
  let rows;
  try {
    rows = await api(`references/${encodeURIComponent(ref.ref_id)}/series`, { query: { geo_id: geoId } });
  } catch (e) {
    hint.innerHTML = `<span class="error">${esc(e.message)}</span>`;
    return;
  }
  if (state.chart) { state.chart.destroy(); state.chart = null; }
  if (!rows.length) { hint.textContent = "No values for this unit, its children or its parents."; return; }
  const sources = [...new Set(rows.map((r) => r.source))];
  hint.textContent = `${rows.length} values · ${sources.map((s) => SOURCE_LABELS[s]).join(", ")}`;
  const css = getComputedStyle(document.documentElement);
  const accent = css.getPropertyValue("--accent").trim();
  const muted = css.getPropertyValue("--muted").trim();
  const grid = css.getPropertyValue("--line").trim();
  state.chart = new Chart($("#seriesChart"), {
    type: rows.length > 1 ? "line" : "bar",
    data: {
      labels: rows.map(yearsLabel),
      datasets: [{
        label: ref.name, data: rows.map((r) => r.value), borderColor: accent, backgroundColor: accent,
        pointRadius: rows.length > 40 ? 0 : 3, tension: 0.15,
        segment: { borderDash: (c) => rows[c.p1DataIndex].source !== "direct" ? [4, 4] : undefined },
      }],
    },
    options: {
      maintainAspectRatio: false, animation: false,
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: (c) => `${fmtFull(c.parsed.y, ref.metric)} (${SOURCE_LABELS[rows[c.dataIndex].source]})` } },
      },
      scales: {
        x: { ticks: { color: muted, maxRotation: 0, autoSkip: true }, grid: { display: false } },
        y: { ticks: { color: muted, callback: (v) => fmt(v, ref.metric) }, grid: { color: grid } },
      },
    },
  });
}

// ------------------------------------------------------------ edit/delete

function openRefForm(ref) {
  const form = $("#refForm");
  form.reset();
  $("#refFormTitle").textContent = ref ? `Edit ${ref.name}` : "New reference";
  $("#refFormError").hidden = true;
  form.ref_id.disabled = !!ref;
  if (ref) {
    for (const el of form.elements) {
      if (!el.name) continue;
      const v = ref[el.name];
      el.value = el.name === "regions" ? (v || []).join(", ") : el.name.endsWith("_function") ? (v || "none") : (v ?? "");
    }
  }
  state.editing = ref;
  $("#refDialog").showModal();
}
$("#refFormCancel").addEventListener("click", () => $("#refDialog").close());
$("#refForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const body = {};
  for (const el of form.elements) {
    if (!el.name || el.disabled) continue;
    const v = el.value.trim();
    if (el.name === "regions") body.regions = v ? v.split(/[\s,;]+/).filter(Boolean).map((x) => x.toUpperCase()) : [];
    else if (v) body[el.name] = v;
    else if (el.name !== "ref_id") body[el.name] = null;
  }
  if (state.editing) body.parent_id = state.editing.parent_id;
  try {
    const saved = state.editing
      ? await api(`references/${encodeURIComponent(state.editing.ref_id)}`, { method: "PUT", body })
      : await api("references", { method: "POST", body });
    $("#refDialog").close();
    await loadList(saved.ref_id);
  } catch (err) {
    $("#refFormError").textContent = err.message;
    $("#refFormError").hidden = false;
  }
});

async function deleteReference(ref) {
  const n = ref.coverage?.items || 0;
  if (!confirm(`Delete "${ref.name}"${n ? ` and its values (${nf.format(n)} in ${state.regId}, plus any in other regions)` : ""}? This cannot be undone.`)) return;
  try {
    await api(`references/${encodeURIComponent(ref.ref_id)}`, { method: "DELETE" });
    state.ref = null;
    disposeViews();
    $("#detail").innerHTML = `<p class="hint">Deleted ${esc(ref.name)}.</p>`;
    await loadList();
  } catch (e) {
    alert(e.message);
  }
}

// ------------------------------------------------------------- CSV import

const STEPS = ["File", "Columns", "Places", "Confirm"];

function wizard(ref, step, inner) {
  disposeViews();
  $("#detail").innerHTML = `
    <div class="head-row"><h1>Import CSV - ${esc(ref.name)}</h1></div>
    <div class="steps">${STEPS.map((s, i) => `<span class="step ${i === step ? "on" : i < step ? "done" : ""}">${i + 1}. ${s}</span>`).join("")}</div>
    ${inner}`;
  const cancel = $("#wzCancel");
  if (cancel) cancel.addEventListener("click", () => showReference(ref.ref_id));
}

function startImport(ref, job = {}) {
  wizard(ref, 0, `
    <div class="card form">
      <div class="drop" id="drop">Drop a CSV file here, or <label style="display:inline;color:var(--accent);cursor:pointer">choose one
        <input type="file" id="fileInput" accept=".csv,.txt,text/csv" hidden></label></div>
      <label>Or paste CSV text <textarea id="csvText" rows="6" placeholder="code,year,value&#10;05001,2020,2533424">${esc(job.csvText || "")}</textarea></label>
      <p class="hint">The first row must name the columns. Comma, semicolon and tab delimiters are detected.
        Long CSVs have one value column; wide CSVs (World Bank style) have one column per year.</p>
      <p class="error" id="wzError" hidden></p>
      <div class="actions"><button type="button" class="primary" id="wzNext">Next: columns</button><button type="button" class="ghost" id="wzCancel">Cancel</button></div>
    </div>`);
  const text = $("#csvText");
  const readFile = async (file) => { if (file) { text.value = await file.text(); job.fileName = file.name; } };
  $("#fileInput").addEventListener("change", (e) => readFile(e.target.files[0]));
  const drop = $("#drop");
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); readFile(e.dataTransfer.files[0]); });
  $("#wzNext").addEventListener("click", async () => {
    const err = $("#wzError");
    err.hidden = true;
    if (!text.value.trim()) { err.textContent = "Choose a file or paste CSV text."; err.hidden = false; return; }
    try {
      job.csvText = text.value;
      job.preview = await api("import/preview", { method: "POST", body: { csv_text: job.csvText } });
      job.mapping = job.mapping || { ...job.preview.suggested };
      columnsStep(ref, job);
    } catch (e) {
      err.textContent = e.message;
      err.hidden = false;
    }
  });
}

function columnsStep(ref, job) {
  const p = job.preview;
  const m = job.mapping;
  const levels = (state.meta.regions.find((r) => r.region_id === state.regId)?.levels) || [];
  const opts = (sel, blank) => (blank ? `<option value="">${blank}</option>` : "")
    + p.columns.map((c) => `<option value="${esc(c)}" ${c === sel ? "selected" : ""}>${esc(c)}</option>`).join("");
  const levelOpts = (sel) => `<option value="">any</option>` + levels.map((l) => `<option value="${l}" ${l === sel ? "selected" : ""}>${l}</option>`).join("");
  wizard(ref, 1, `
    <p class="hint">${nf.format(p.row_count)} rows, ${p.columns.length} columns${job.fileName ? ` in ${esc(job.fileName)}` : ""}.</p>
    <div class="card"><div class="table-wrap" style="max-height:220px"><table>
      <thead><tr>${p.columns.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead>
      <tbody>${p.sample_rows.map((r) => `<tr>${p.columns.map((c) => `<td>${esc(r[c])}</td>`).join("")}</tr>`).join("")}</tbody>
    </table></div></div>
    <div class="card form">
      <div class="choice">
        <label><input type="radio" name="layout" value="long" ${m.layout !== "wide" ? "checked" : ""}> Long: a year column and a value column</label>
        <label><input type="radio" name="layout" value="wide" ${m.layout === "wide" ? "checked" : ""}> Wide: one column per year</label>
      </div>
      <div class="row3">
        <label>Place column * <select id="geoCol">${opts(m.geo_column)}</select></label>
        <label>Admin level of the places <select id="level">${levelOpts(m.level)}</select></label>
        <label>Parent column (helps with repeated names) <select id="parentCol">${opts(m.parent_column, "(none)")}</select></label>
      </div>
      <div class="row3" id="longCols">
        <label>Year column * <select id="yearCol">${opts(m.year_column)}</select></label>
        <label>Value column * <select id="valueCol">${opts(m.value_column)}</select></label>
        <label>Year end column <select id="yearEndCol">${opts(m.year_end_column, "(none)")}</select></label>
      </div>
      <div id="wideCols"><label>Year columns *</label>
        <div class="year-cols">${p.columns.map((c) => `<label><input type="checkbox" value="${esc(c)}" ${(m.year_columns || []).includes(c) ? "checked" : ""}>${esc(c)}</label>`).join("")}</div>
      </div>
      <div class="row3">
        <label>Decimal mark <select id="decimal">
          <option value="auto">Detect</option><option value="." ${m.decimal === "." ? "selected" : ""}>1,234.5</option><option value="," ${m.decimal === "," ? "selected" : ""}>1.234,5</option></select></label>
        <label>Months column <select id="monthsCol">${opts(m.months_column, "(none)")}</select></label>
      </div>
      <p class="hint">Places are matched in ${esc(state.regId)} by geo_id, admin code, ISO code or name (case and accents ignored).</p>
      <p class="error" id="wzError" hidden></p>
      <div class="actions"><button type="button" class="primary" id="wzNext">Next: match places</button>
        <button type="button" id="wzBack">Back</button><button type="button" class="ghost" id="wzCancel">Cancel</button></div>
    </div>`);
  const layout = () => document.querySelector("input[name=layout]:checked").value;
  const sync = () => { $("#longCols").hidden = layout() === "wide"; $("#wideCols").hidden = layout() !== "wide"; };
  document.querySelectorAll("input[name=layout]").forEach((r) => r.addEventListener("change", sync));
  sync();
  $("#wzBack").addEventListener("click", () => startImport(ref, job));
  $("#wzNext").addEventListener("click", async () => {
    const val = (id) => $(id).value || null;
    job.mapping = {
      layout: layout(), geo_column: val("#geoCol"), parent_column: val("#parentCol"),
      level: val("#level") == null ? null : Number(val("#level")), decimal: $("#decimal").value, months_column: val("#monthsCol"),
      ...(layout() === "wide"
        ? { year_columns: [...document.querySelectorAll("#wideCols input:checked")].map((c) => c.value) }
        : { year_column: val("#yearCol"), value_column: val("#valueCol"), year_end_column: val("#yearEndCol") }),
    };
    const err = $("#wzError");
    err.hidden = true;
    try {
      job.resolved = await api("import/resolve-geography", { method: "POST", body: requestBody(job) });
      job.geoMap = {};
      // clear matches, and single partial-name candidates (still flagged for review), start selected
      for (const r of job.resolved.resolved) {
        if (r.status === "matched" || r.matches.length === 1) job.geoMap[r.key] = r.matches[0].geo_id;
      }
      placesStep(ref, job);
    } catch (e) {
      err.textContent = e.message;
      err.hidden = false;
    }
  });
}

function requestBody(job, extra = {}) {
  const { layout, ...m } = job.mapping;
  if (layout === "wide") { delete m.year_column; delete m.value_column; delete m.year_end_column; } else delete m.year_columns;
  return { csv_text: job.csvText, reg_id: state.regId, ...m, ...extra };
}

function candidateOptions(matches, chosen) {
  const label = (m) => `${m.geo_name}${m.fullname && m.fullname !== m.geo_name ? " - " + m.fullname : ""} · level ${m.level ?? "?"}${m.code ? " · " + m.code : ""}`;
  return `<option value="">(skip)</option>` + matches.map((m) => `<option value="${esc(m.geo_id)}" ${m.geo_id === chosen ? "selected" : ""}>${esc(label(m))}</option>`).join("");
}

function placesStep(ref, job) {
  const res = job.resolved;
  const c = res.counts;
  wizard(ref, 2, `
    <div class="summary">
      <div class="fact"><div class="k">Matched</div><div class="v" style="color:var(--ok)">${c.matched}</div></div>
      <div class="fact"><div class="k">To review</div><div class="v" style="color:var(--warn)">${c.ambiguous}</div></div>
      <div class="fact"><div class="k">Not found</div><div class="v" style="color:var(--bad)">${c.unmatched}</div></div>
    </div>
    <div class="card">
      <div class="controls"><label>Show <select id="statusFilter">
        <option value="review">To review and not found</option><option value="all">All places</option><option value="matched">Matched</option></select></label></div>
      <div class="table-wrap" style="max-height:440px" id="placeTable"></div>
    </div>
    <p class="error" id="wzError" hidden></p>
    <div class="actions" style="margin-top:12px"><button type="button" class="primary" id="wzNext">Next: check import</button>
      <button type="button" id="wzBack">Back</button><button type="button" class="ghost" id="wzCancel">Cancel</button></div>`);
  const filter = $("#statusFilter");
  if (!c.ambiguous && !c.unmatched) filter.value = "all";
  const render = () => {
    const f = filter.value;
    const rows = res.resolved.filter((r) => f === "all" || (f === "matched" ? r.status === "matched" : r.status !== "matched"));
    $("#placeTable").innerHTML = rows.length ? `<table><thead><tr><th>CSV value</th>${job.mapping.parent_column ? "<th>Parent</th>" : ""}<th>Status</th><th style="width:50%">Admin unit</th><th></th></tr></thead><tbody>
      ${rows.map((r) => `<tr data-key="${esc(r.key)}"><td>${esc(r.value)}</td>${job.mapping.parent_column ? `<td>${esc(r.parent)}</td>` : ""}
        <td><span class="badge ${job.manual?.[r.key] ? "manual" : r.status}">${job.manual?.[r.key] ? "chosen" : r.status}</span></td>
        <td><select class="geo-select">${candidateOptions(r.matches, job.geoMap[r.key])}</select></td>
        <td><button type="button" class="ghost search-btn" title="Search another unit">Search</button></td></tr>`).join("")}
      </tbody></table>` : `<p class="hint">Nothing to show with this filter.</p>`;
  };
  render();
  filter.addEventListener("change", render);
  const byKey = (key) => res.resolved.find((r) => r.key === key);
  $("#placeTable").addEventListener("change", (e) => {
    if (!e.target.classList.contains("geo-select")) return;
    const key = e.target.closest("tr").dataset.key;
    if (e.target.value) job.geoMap[key] = e.target.value; else delete job.geoMap[key];
    job.manual = { ...job.manual, [key]: true };
    e.target.closest("tr").querySelector(".badge").outerHTML = `<span class="badge manual">chosen</span>`;
  });
  $("#placeTable").addEventListener("click", async (e) => {
    if (!e.target.classList.contains("search-btn")) return;
    const tr = e.target.closest("tr");
    const r = byKey(tr.dataset.key);
    const text = prompt(`Search an admin unit of ${state.regId} for "${r.value}":`, r.value);
    if (!text) return;
    try {
      const found = await api("import/geography-search", { query: { q: text, reg_id: state.regId, level: job.mapping.level } });
      r.matches = found;
      tr.querySelector(".geo-select").innerHTML = candidateOptions(found, job.geoMap[r.key]);
      if (!found.length) alert("No admin unit found.");
    } catch (err) {
      alert(err.message);
    }
  });
  $("#wzBack").addEventListener("click", () => columnsStep(ref, job));
  $("#wzNext").addEventListener("click", () => confirmStep(ref, job));
}

async function confirmStep(ref, job) {
  wizard(ref, 3, `<p class="hint">Checking the import...</p>`);
  const run = (mode, dryRun) => api(`references/${encodeURIComponent(ref.ref_id)}/import`, {
    method: "POST", body: requestBody(job, { geo_map: job.geoMap, mode, dry_run: dryRun }),
  });
  let check;
  try {
    check = await run("merge", true);
  } catch (e) {
    wizard(ref, 3, `<p class="error">${esc(e.message)}</p><div class="actions"><button type="button" id="wzBack">Back</button><button type="button" class="ghost" id="wzCancel">Cancel</button></div>`);
    $("#wzBack").addEventListener("click", () => placesStep(ref, job));
    return;
  }
  const issues = (check.issues || []).map((i) => `<tr><td>${i.row}</td><td>${esc(i.column || "")}</td><td>${esc(i.reason)}</td></tr>`).join("");
  wizard(ref, 3, `
    <div class="summary">
      <div class="fact"><div class="k">Values to write</div><div class="v">${nf.format(check.imported)}</div></div>
      <div class="fact"><div class="k">Places</div><div class="v">${nf.format(check.places)}</div></div>
      <div class="fact"><div class="k">Years</div><div class="v">${check.years ? `${check.years[0]}-${check.years[1]}` : "-"}</div></div>
      <div class="fact"><div class="k">Existing values replaced</div><div class="v">${nf.format(check.replaced)}</div></div>
      <div class="fact"><div class="k">Skipped</div><div class="v" style="color:${check.skipped ? "var(--warn)" : "inherit"}">${nf.format(check.skipped)}</div></div>
    </div>
    ${check.skipped ? `<div class="card"><h2>Skipped${check.skipped > check.issues.length ? ` (first ${check.issues.length})` : ""}</h2>
      <div class="table-wrap" style="max-height:240px"><table><thead><tr><th>Row</th><th>Column</th><th>Reason</th></tr></thead><tbody>${issues}</tbody></table></div></div>` : ""}
    <div class="card form">
      <div class="choice">
        <label><input type="radio" name="mode" value="merge" checked> Merge: replace only values with the same place and years</label>
        <label><input type="radio" name="mode" value="replace_all"> Replace all: delete every value of this reference first (all regions)</label>
      </div>
      <p class="error" id="wzError" hidden></p>
      <div class="actions"><button type="button" class="primary" id="wzImport" ${check.imported ? "" : "disabled"}>Import ${nf.format(check.imported)} values</button>
        <button type="button" id="wzBack">Back</button><button type="button" class="ghost" id="wzCancel">Cancel</button></div>
    </div>`);
  $("#wzBack").addEventListener("click", () => placesStep(ref, job));
  $("#wzImport").addEventListener("click", async (e) => {
    const mode = document.querySelector("input[name=mode]:checked").value;
    if (mode === "replace_all" && !confirm(`Delete every existing value of "${ref.name}" before importing?`)) return;
    e.target.disabled = true;
    try {
      const done = await run(mode, false);
      state.level = null; // pick again from the levels that now have data
      state.year = null;
      await loadList(ref.ref_id);
      const note = document.createElement("p");
      note.className = "hint";
      note.textContent = `Imported ${nf.format(done.imported)} values (${nf.format(done.replaced)} replaced, ${nf.format(done.skipped)} rows skipped).`;
      $("#detail").prepend(note);
    } catch (err) {
      $("#wzError").textContent = err.message;
      $("#wzError").hidden = false;
      e.target.disabled = false;
    }
  });
}

init();
