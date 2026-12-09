/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: Reports mode UI: the mode itself (relocation of the live map and charts), the menu,
 * report lists and the authoring forms. The rest is in reports-data.js (result data and previews),
 * reports-document.js (the report edited in place) and reports-functions.js (References, Functions,
 * formula builder), all loaded before this file, which starts the module.
 */

// Reports mode: relocates the existing #mainPanel (map) and #chartsPanel
// (charts) DOM nodes into #reportsCenter instead of cloning them, so the
// live OpenLayers/Chart.js instances keep running unmodified. Beside them,
// the report itself, edited in place (#reportPreview, renderReportPreview()),
// and the inspector (#reportViewer): the selected block's form, else the
// report's outline (reports -> sections -> queries -> {results, scenarios}),
// backed by Api.*Report*/reference/function calls.
//
// Scope: authoring/structure only - see backend/app/routers/reports.py
// for why query execution and formula evaluation are out of scope here.

let reportsModeActive = false;
let currentReport = null;
let allReportsCache = [];

// reports.report_type selects how the "Preliminary Report" preview panel
// renders the whole report (see renderReportPreview()) - "plain": the
// linear document view; "infographic": the same results in a compact
// visual grid; "json": the report tree itself, formatted, instead of any
// maps/charts.
const REPORT_TYPE_OPTIONS = [
  { value: "plain", label: "Document" },
  { value: "infographic", label: "Infographic" },
  { value: "json", label: "JSON" },
];

// reports.options.operation_mode/periodicity (backend/app/routers/
// reports.py's ReportOptions) - structured fields for the two options
// that always apply, layered on top of the free-form "Options (JSON)"
// textarea used for operation_mode="automatic"'s section/query spec
// (see mergeReportOptions()). Periodicity is metadata only - it
// doesn't schedule anything; POST /{rep_id}/sync is still user-
// triggered either way.
const UPDATE_MODE_OPTIONS = [
  { value: "manual", label: "Manual" },
  { value: "automatic", label: "Automatic" },
];
const PERIODICITY_OPTIONS = [
  { value: "", label: "(not set)" },
  { value: "yearly", label: "Yearly" },
  { value: "monthly", label: "Monthly" },
];

// Folds the Update mode/Periodicity dropdowns into whatever the
// "Options (JSON)" textarea parsed to (that textarea stays the only
// way to author operation_mode="automatic"'s `sections` spec - see
// SpecSection/SpecQuery in reports.py). The dropdowns always win for
// operation_mode/periodicity specifically, even if the raw JSON also
// set them, so there's one unambiguous source of truth per field
// rather than a silent "whichever was typed last" conflict. Returns
// undefined (not an empty object) when nothing beyond the defaults is
// set, so a report that never touches any of this keeps options=NULL
// exactly as before this feature existed.
function mergeReportOptions(v) {
  let opts = {};
  if (v.options) {
    try { opts = JSON.parse(v.options); } catch (e) { /* showInlineForm already rejected invalid JSON before this runs */ }
  }
  opts.operation_mode = v.update_mode || "manual";
  if (v.periodicity) opts.periodicity = v.periodicity;
  else delete opts.periodicity;
  // the infographic's design (kicker, headline, theme colour) - see renderReportPreview()
  const design = {};
  ["kicker", "headline", "theme"].forEach(k => { if (v[k]) design[k] = v[k]; });
  if (Object.keys(design).length) opts.design = design;
  else delete opts.design;

  const isTrivial = opts.operation_mode === "manual" && !opts.periodicity && !opts.design && (!opts.sections || opts.sections.length === 0);
  return isTrivial ? undefined : opts;
}

const LAST_REPORT_KEY = "dix_last_report_id";

function rememberLastReport(repId) {
  try { localStorage.setItem(LAST_REPORT_KEY, repId); } catch (e) { /* ignore (private browsing, etc.) */ }
}

function getLastReportId() {
  try { return localStorage.getItem(LAST_REPORT_KEY); } catch (e) { return null; }
}

function esc(s) {
  const div = document.createElement("div");
  div.textContent = s == null ? "" : String(s);
  return div.innerHTML;
}

function viewerEl() {
  return document.getElementById("reportViewer");
}

// Chart.js sizes each canvas's internal pixel buffer from its parent's
// layout box at render time - moving/resizing #chartsPanel while
// entering/exiting Reports mode changes that box without Chart.js
// necessarily seeing it (see charts.js's resizeAll() for the full
// rationale, including why a ResizeObserver doesn't work here: it
// doesn't fire reliably when the move happens while the container is
// still `hidden`). A double requestAnimationFrame waits for the
// browser to complete one real layout+paint pass with the container
// visible before resizing - usually enough, but the Reports layout has
// grown a genuinely heavier DOM (the top bar, the query brief text)
// since that number was last picked, so a short timeout fallback
// re-resizes shortly after too, in case that pass needs longer to
// settle than 2 frames on a slower machine/render.
function resizeChartsWhenSettled() {
  requestAnimationFrame(() => requestAnimationFrame(() => charts.resizeAll()));
  setTimeout(() => charts.resizeAll(), 200);
}

// ---------------- Mode toggle ----------------

async function enterReportsMode() {
  // Reports are behind the login (users.js): any valid token, a sign-in or a pasted one
  const me = await dixMeReady;
  if (!me || !me.signed_in) {
    Auth.ask(t("reports_login"));
    return;
  }
  reportsModeActive = true;

  const mainPanel = document.getElementById("mainPanel");
  const chartsPanel = document.getElementById("chartsPanel");
  const reportsCenter = document.getElementById("reportsCenter");
  const navHeader = document.getElementById("reportsNavHeader");
  const topBar = document.getElementById("reportsTopBar");
  const menuBar = document.getElementById("reportsMenuBar");

  mainPanel.classList.add("reports-mode");
  chartsPanel.classList.add("reports-mode");
  // Nav header (Back to Query) goes into the top bar, ahead of the
  // New/Open Report/References/Functions menu - insertBefore, not
  // appendChild, since #reportsMenuBar is a permanent fixture of this
  // layout (never moves) and must stay AFTER the relocated nav header.
  topBar.insertBefore(navHeader, menuBar);
  // #reportsQueryBrief is a permanent fixture of #reportsCenter (never
  // moves) - appendChild puts map/graphs after it, not before.
  reportsCenter.appendChild(mainPanel);
  reportsCenter.appendChild(chartsPanel);

  document.getElementById("backToDashboardBtn").hidden = false;
  // "Close Reports" dropped - Back to Query is the one way out of this
  // mode now, so the dashboard's own entry button has nothing to do
  // here and is simply hidden (not relabeled) until exitReportsMode().
  document.getElementById("reportsToggleBtn").hidden = true;

  document.getElementById("dashboardLayout").hidden = true;
  document.getElementById("reportsLayout").hidden = false;

  renderQueryBrief();

  resizeChartsWhenSettled();

  openLastUsedReport();
}

// A plain-language summary of the LIVE dashboard filter state (target,
// sector/asset/human-effect/hazard/geography selections, date range,
// metric/currency) shown above the map in Reports mode's left column -
// the "analysis brief". Computed once on entry, not kept live: the
// filters panel that could change any of this is part of
// #dashboardLayout, which is hidden for the whole time Reports mode is
// active, so nothing here can actually change until the user leaves
// (via Back to Query) anyway.
function buildQueryBriefText() {
  return describeQuery(captureCurrentQuery());
}

// A query's definition as one short paragraph, from the stored query (or the live filters):
// each tree's selection folded to its top-most chosen nodes (a department, not its 42
// municipalities; a hazard family, not its 20 types), the last part of a path label, three
// names at most ("+N more"). The full selection stays in the query itself.
const QUERY_TARGET_LABELS = {
  sectors: "Sectors (disruption)", assets: "Assets", human: "Human Effect",
  economic: "Total Economic Damage", dsi: "Disaster Severity Index",
  records: "Number of Records", // legacy - no longer captured
};

const _treeIndexes = new WeakMap();
function treeIndex(control) {
  const nodes = (control && control.nodes) || [];
  let idx = _treeIndexes.get(nodes);
  if (!idx) {
    idx = { label: new Map(), parent: new Map() };
    const walk = (list, parent) => list.forEach(n => {
      idx.label.set(n.id, n.label);
      if (parent) idx.parent.set(n.id, parent);
      if (n.children && n.children.length) walk(n.children, n.id);
    });
    walk(nodes, null);
    _treeIndexes.set(nodes, idx);
  }
  return idx;
}

// more than `max` left: "279 places in BOYACA, CUNDINAMARCA +2 more" (grouped by their parents)
function compactNames(ids, control, noun = "items", max = 3) {
  if (!ids || !ids.length) return "";
  const idx = treeIndex(control), chosen = new Set(ids);
  const covered = (id) => {
    for (let p = idx.parent.get(id); p; p = idx.parent.get(p)) if (chosen.has(p)) return true;
    // places not in the loaded tree: the guuid prefix is the hierarchy
    return !idx.parent.has(id) && ids.some(o => o !== id && o.length < id.length && id.startsWith(o));
  };
  const name = (id) => String(idx.label.get(id) || id).split("/").pop().trim();
  const list = (names) => (names.length > max ? `${names.slice(0, max).join(", ")} +${names.length - max} more` : names.join(", "));
  const top = ids.filter(id => !covered(id));
  if (top.length <= max) return top.map(name).join(", ");
  const parents = [...new Set(top.map(id => idx.parent.get(id)).filter(Boolean))];
  return parents.length && parents.length < top.length
    ? `${top.length} ${noun} in ${list(parents.map(name))}`
    : list(top.map(name));
}

function describeQuery(q) {
  q = q || {};
  const target = resolveQueryTarget(q);
  let what = QUERY_TARGET_LABELS[target] || target;
  const detail = [];
  if ((target === "sectors" || target === "assets") && (q.sector_ids || []).length) detail.push(compactNames(q.sector_ids, sectorTreeControl, "sectors"));
  if (target === "assets") {
    const assets = (q.asset_ids || []).map(id => assetsById[id] || id);
    if (assets.length) detail.push(assets.length > 3 ? `${assets.slice(0, 3).join(", ")} +${assets.length - 3} more` : assets.join(", "));
    detail.push(metricLabels[q.metric] || q.metric || "");
  }
  if (target === "human" && (q.human_effect_ids || []).length) detail.push(compactNames(q.human_effect_ids, humanEffectTreeControl, "effects"));
  if (target === "economic") detail.push(String(q.currency || "usd").toUpperCase());
  const d = detail.filter(Boolean);
  if (d.length) what += `: ${d.join(", ")}`;
  const day = (s) => (s ? String(s).slice(0, 10) : "…");
  return [
    what,
    `hazards: ${(q.hips_ids || []).length ? compactNames(q.hips_ids, hipsTreeControl, "types") : "all"}`,
    `places: ${(q.geo_ids || []).length ? compactNames(q.geo_ids, geoTreeControl, "units") : "all"}`,
    q.date_from || q.date_to ? `${day(q.date_from)} to ${day(q.date_to)}` : "all dates",
  ].join(" · ");
}

// a description saved before the compact definition existed repeated the filters in full
const isAutoBrief = (text) => /^Target: /.test(text || "");

function renderQueryBrief() {
  const el = document.getElementById("reportsQueryBrief");
  if (el) el.textContent = buildQueryBriefText();
}

// Clicking into Reports mode opens wherever you left off, rather than
// a blank state - falls through quietly if the remembered report no
// longer exists (e.g. deleted since). A `?report=<rep_id>` URL param
// (see copyShareLink()) takes priority over "last used", so opening a
// shared link always lands on the shared report even if this browser
// already had a different one open.
async function openLastUsedReport() {
  const sharedId = new URLSearchParams(window.location.search).get("report");
  if (sharedId) {
    try {
      await openReport(sharedId);
      setActiveMenuBtn("openReportBtn");
      return;
    } catch (e) { /* shared report id not found - fall through to last-used */ }
  }

  const lastId = getLastReportId();
  if (!lastId) return;
  try {
    await openReport(lastId);
    setActiveMenuBtn("openReportBtn");
  } catch (e) { /* remembered report is gone - leave the default hint showing */ }
}

function exitReportsMode() {
  reportsModeActive = false;

  const mainPanel = document.getElementById("mainPanel");
  const chartsPanel = document.getElementById("chartsPanel");
  const dashboardLayout = document.getElementById("dashboardLayout");
  const navHeader = document.getElementById("reportsNavHeader");

  mainPanel.classList.remove("reports-mode");
  chartsPanel.classList.remove("reports-mode");
  // Nav header goes back to its at-rest home, #resultsTopBar (part #2,
  // alongside the totalization controls) - not into chartsPanel, which
  // no longer hosts it in normal mode.
  document.getElementById("resultsTopBar").appendChild(navHeader);
  // Re-append in original order: filtersPanel (already there), mainPanel, chartsPanel.
  dashboardLayout.appendChild(mainPanel);
  dashboardLayout.appendChild(chartsPanel);

  document.getElementById("backToDashboardBtn").hidden = true;
  document.getElementById("reportsToggleBtn").hidden = false;

  dashboardLayout.hidden = false;
  document.getElementById("reportsLayout").hidden = true;

  resizeChartsWhenSettled();
}

// ---------------- Menu ----------------

// Active while composing a scenario (see buildScenarioForm): halves
// #reportPreview's (#4) width and hands that half to #reportViewer (#3),
// so there's room to operate the model builder. Pure CSS class toggle,
// no DOM moves - restored by every normal navigation entry point
// (setActiveMenuBtn covers the top menu buttons, renderReportViewer
// covers returning to the report tree after Save/reload) plus the
// scenario form's own Cancel button.
function setScenarioEditingMode(active) {
  document.getElementById("reportsLayout").classList.toggle("scenario-editing", active);
}

function setActiveMenuBtn(id) {
  setScenarioEditingMode(false);
  document.getElementById("reportsLayout").classList.remove("functions-mode");
  document.getElementById("reportsLayout").classList.remove("references-mode");
  document.querySelectorAll(".reports-menu-btn").forEach(b => b.classList.remove("active"));
  const btn = document.getElementById(id);
  if (btn) btn.classList.add("active");
  if (id !== "openReportBtn") document.getElementById("reportsListDropdown").hidden = true;
}

function updateCurrentReportInfo() {
  const info = document.getElementById("currentReportInfo");
  if (currentReport) {
    info.hidden = false;
    document.getElementById("currentReportTitle").textContent = currentReport.title;
  } else {
    info.hidden = true;
  }
  ["reportShareBtn", "reportExportBtn", "reportAddViewBtn", "reportReadBtn"].forEach(id => {
    document.getElementById(id).disabled = !currentReport;
  });
}

function initReportsMenu() {
  document.getElementById("reportsToggleBtn").addEventListener("click", () => {
    if (reportsModeActive) exitReportsMode(); else enterReportsMode();
  });
  document.getElementById("backToDashboardBtn").addEventListener("click", exitReportsMode);

  document.getElementById("newReportBtn").addEventListener("click", showNewReportForm);
  // "Open Report" deploys/collapses its dropdown on repeat clicks
  // (standard dropdown toggle) rather than always force-opening it.
  document.getElementById("openReportBtn").addEventListener("click", () => {
    const dropdown = document.getElementById("reportsListDropdown");
    if (!dropdown.hidden) { setActiveMenuBtn(null); return; }
    showReportsList();
  });
  document.getElementById("newReferenceBtn").addEventListener("click", showReferencesView);
  document.getElementById("newFunctionBtn").addEventListener("click", showFunctionsView);

  // Click outside the dropdown (its own button included) closes it -
  // standard dropdown behavior.
  document.addEventListener("click", (e) => {
    const dropdown = document.getElementById("reportsListDropdown");
    if (dropdown.hidden) return;
    if (e.target.closest(".reports-dropdown")) return;
    setActiveMenuBtn(null);
  });

  document.getElementById("reportExportBtn").addEventListener("click", (e) => toggleExportMenu(e.currentTarget));
  initReportDocumentControls();
  document.addEventListener("click", (e) => {
    const menu = document.getElementById("reportExportMenu");
    if (menu && !e.target.closest(".rp-header-actions")) menu.remove();
  });
  document.getElementById("reportShareBtn").addEventListener("click", async (e) => {
    if (!currentReport) return;
    await copyShareLink(currentReport.rep_id);
    const btn = e.currentTarget;
    const original = btn.textContent;
    btn.textContent = "Link copied!";
    setTimeout(() => { btn.textContent = original; }, 1500);
  });

  document.getElementById("reportsListSearch").addEventListener("input", () => {
    const q = document.getElementById("reportsListSearch").value.trim().toLowerCase();
    const filtered = !q ? allReportsCache : allReportsCache.filter(r =>
      (r.title || "").toLowerCase().includes(q) || (r.author || "").toLowerCase().includes(q));
    renderReportsListUI(filtered);
  });
}

// ---------------- Export ----------------
//
// DIX_4 exported by printing the preview. dix also builds documents on the
// server (Reports /export), every result recomputed at export time: HTML
// (standalone, prints to PDF), Markdown, all result rows as CSV, and the
// report definition as JSON (importable as a copy).
const EXPORT_FORMATS = [
  { id: "print", label: "PDF / print (this view)" },
  { id: "png", label: "Image (PNG, this view)" },
  { id: "html", label: "HTML document", ext: "html" },
  { id: "markdown", label: "Markdown", ext: "md" },
  { id: "csv", label: "Result data (CSV)", ext: "csv" },
  { id: "json", label: "Report definition (JSON)", ext: "json" },
];

function toggleExportMenu(btn) {
  let menu = document.getElementById("reportExportMenu");
  if (menu) { menu.remove(); return; }
  if (!currentReport) return;
  menu = document.createElement("div");
  menu.id = "reportExportMenu";
  menu.className = "export-menu";
  menu.innerHTML = EXPORT_FORMATS.map(f => `<button type="button" class="export-option" data-format="${f.id}">${esc(f.label)}</button>`).join("")
    + `<div class="rv-error" id="exportError" hidden></div>`;
  btn.parentElement.appendChild(menu);
  menu.addEventListener("click", async (e) => {
    const opt = e.target.closest(".export-option");
    if (!opt) return;
    const f = EXPORT_FORMATS.find(x => x.id === opt.dataset.format);
    if (f.id === "print") { menu.remove(); clearBlockSelection(); window.print(); return; }
    if (f.id === "png") {
      opt.disabled = true;
      opt.textContent = "Drawing…";
      try { await exportReportImage(); menu.remove(); }
      catch (err) {
        const errEl = menu.querySelector("#exportError");
        errEl.textContent = err.message;
        errEl.hidden = false;
        opt.disabled = false;
        opt.textContent = f.label;
      }
      return;
    }
    opt.disabled = true;
    opt.textContent = "Preparing…";
    try {
      const blob = await Api.exportReport(currentReport.rep_id, f.id);
      const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `${currentReport.rep_id}.${f.ext}` });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      menu.remove();
    } catch (err) {
      const errEl = menu.querySelector("#exportError");
      errEl.textContent = err.message;
      errEl.hidden = false;
      opt.disabled = false;
      opt.textContent = f.label;
    }
  });
}

// ---------------- Draft a section with AI ----------------
//
// The Reports drafting agent gathers the section's facts (its queries'
// totals and results, scenarios, related reference text), asks the chosen
// model for the text and flags numbers the facts do not support. Nothing is
// written until the author accepts the (possibly edited) draft.

async function showDraftSectionForm(sctId) {
  const sct = findSection(sctId);
  const existing = viewerEl().querySelector(".rv-form");
  if (existing) existing.remove();
  const container = document.createElement("div");
  container.className = "rv-form";
  container.innerHTML = `<strong>Draft "${esc(sct.subtitle || sctId)}" with AI</strong><p class="hint">Loading providers…</p>`;
  showInInspector(container);
  container.scrollIntoView({ behavior: "smooth", block: "nearest" });

  let providers = [];
  try { providers = (await Api.aiProviders()).filter(p => p.enabled); } catch (e) { /* shown below */ }
  container.innerHTML = `
    <strong>Draft "${esc(sct.subtitle || sctId)}" with AI</strong>
    ${providers.length ? `
      <label>Model</label>
      <select id="draftProvider">${providers.map(p => `<option value="${esc(p.provider)}">${esc(p.provider)} · ${esc(p.model)}</option>`).join("")}</select>
      <label>Instructions (optional)</label>
      <textarea id="draftInstructions" placeholder="e.g. focus on floods; write in Spanish"></textarea>`
    : `<p class="hint">No AI provider is configured for the Reports service (ANTHROPIC_API_KEY, OPENAI_API_KEY or OLLAMA_URL). You can still see the facts a draft would use.</p>`}
    <div class="rv-error" id="draftError" hidden></div>
    <div id="draftResult"></div>
    <div class="rv-form-actions">
      ${providers.length ? `<button type="button" class="rv-save" id="draftRun">Draft</button>` : ""}
      <button type="button" class="rv-cancel" id="draftFacts">Show facts</button>
      <button type="button" class="rv-cancel" id="draftClose">Close</button>
    </div>`;
  const errEl = container.querySelector("#draftError");
  const resultEl = container.querySelector("#draftResult");
  const fail = (e) => { errEl.textContent = e.message; errEl.hidden = false; };
  container.querySelector("#draftClose").addEventListener("click", closeInspector);
  container.querySelector("#draftFacts").addEventListener("click", async () => {
    errEl.hidden = true;
    resultEl.innerHTML = `<p class="hint">Gathering facts…</p>`;
    try {
      const out = await Api.draftFacts(sctId);
      const failed = out.tools_called.filter(t => !t.ok);
      resultEl.innerHTML = (failed.length ? `<div class="rv-error">${failed.map(t => esc(`${t.tool}: ${t.error}`)).join("<br>")}</div>` : "")
        + `<pre class="rp-json-block">${esc(JSON.stringify(out.facts, null, 2))}</pre>`;
    } catch (e) { resultEl.innerHTML = ""; fail(e); }
  });
  const runBtn = container.querySelector("#draftRun");
  if (!runBtn) return;
  runBtn.addEventListener("click", async () => {
    errEl.hidden = true;
    runBtn.disabled = true;
    runBtn.textContent = "Drafting…";
    resultEl.innerHTML = "";
    let run;
    try {
      run = await Api.draftSection(sctId, {
        provider: container.querySelector("#draftProvider").value,
        instructions: container.querySelector("#draftInstructions").value.trim() || undefined,
      });
    } catch (e) {
      fail(e);
      runBtn.disabled = false;
      runBtn.textContent = "Draft";
      return;
    }
    runBtn.textContent = "Draft again";
    runBtn.disabled = false;
    const flagged = run.unverified_numbers || [];
    resultEl.innerHTML = `
      ${flagged.length ? `<div class="rv-error">Not found in the data - check before using: ${flagged.map(esc).join(", ")}</div>`
        : `<p class="hint">Every number in the draft matches the data.</p>`}
      <label>Draft (edit before accepting)</label>
      <textarea id="draftText" rows="10">${esc(run.output)}</textarea>
      <div class="rv-form-actions">
        <button type="button" class="rv-save" id="draftAccept">Accept as section text</button>
        <button type="button" class="rv-cancel" id="draftReject">Reject</button>
      </div>`;
    resultEl.querySelector("#draftAccept").addEventListener("click", async () => {
      try {
        await Api.reviewDraft(run.run_id, { status: "accepted", apply: true, text: resultEl.querySelector("#draftText").value });
        await reloadCurrentReport();
      } catch (e) { fail(e); }
    });
    resultEl.querySelector("#draftReject").addEventListener("click", async () => {
      try {
        await Api.reviewDraft(run.run_id, { status: "rejected" });
        container.remove();
      } catch (e) { fail(e); }
    });
  });
}

// ---------------- Generic inline add-form ----------------
//
// Appended after the current viewer content rather than positioned
// exactly next to the button that opened it - simplest robust approach
// given the tree is rebuilt wholesale (innerHTML) on every change.
let activeAutosave = null;  // the open form's autosave: what it has pending is saved when it goes

function flushActiveAutosave() {
  const a = activeAutosave;
  activeAutosave = null;
  if (a) a.flush();
}

// Saves a form's fields as they change: a text after a pause, a choice at once; Close saves what
// is pending first. read() gives the values, validate() an error or nothing, save() stores them.
function wireAutosave(container, { read, validate, save, fullKeys = [] }) {
  const status = container.querySelector(".rv-autosave");
  const errEl = container.querySelector(".rv-error");
  let timer = null;
  let pendingFull = false;
  let last = JSON.stringify(read());
  let chain = Promise.resolve();
  const run = () => {
    clearTimeout(timer);
    timer = null;
    const full = pendingFull;
    pendingFull = false;
    // read now: the form may be gone (closed) by the time an earlier save has finished
    const values = read();
    chain = chain.then(async () => {
      const key = JSON.stringify(values);
      if (key === last) return;
      const err = validate ? validate(values) : null;
      if (err) { errEl.textContent = err; errEl.hidden = false; return; }
      errEl.hidden = true;
      status.textContent = "Saving…";
      try {
        await save(values);
        last = key;
        status.textContent = "Saved";
        await refreshAfterAutosave(full);
      } catch (e) {
        errEl.textContent = e.message;
        errEl.hidden = false;
        status.textContent = "";
      }
    });
    return chain;
  };
  const schedule = (full, delay) => {
    pendingFull = pendingFull || full;
    clearTimeout(timer);
    timer = setTimeout(run, delay);
  };
  container.addEventListener("input", (e) => {
    if (e.target.matches('input[type="text"], textarea')) schedule(fullKeys.includes(e.target.dataset.key), 700);
  });
  container.addEventListener("change", (e) => {
    if (e.target.matches("select")) schedule(true, 0);
  });
  activeAutosave = { flush: run };
  return { flush: run, saveNow: (full) => { pendingFull = pendingFull || full; return run(); } };
}

// opts.autosave: the form saves itself (wireAutosave) and has Close instead of Save / Cancel;
// a field with full: true redraws the report when it changes (its text shows outside an editable);
// onSave only stores the values, the report is refreshed after it (refreshAfterAutosave).
function showInlineForm(title, fields, onSave, opts = {}) {
  const existing = viewerEl().querySelector(".rv-form");
  if (existing) existing.remove();

  const container = document.createElement("div");
  container.className = "rv-form";
  container.innerHTML = `<strong>${esc(title)}</strong>` + fields.map(f => `
    <label>${esc(f.label)}${f.required ? " *" : ""}</label>
    ${f.type === "textarea"
      ? `<textarea id="if_${f.key}" data-key="${f.key}" placeholder="${esc(f.placeholder || "")}">${esc(f.value || "")}</textarea>`
      : f.type === "select"
      ? `<select id="if_${f.key}" data-key="${f.key}">${(f.options || []).map(o => `<option value="${esc(o.value)}" ${o.value === f.value ? "selected" : ""}>${esc(o.label)}</option>`).join("")}</select>`
      : `<input type="text" id="if_${f.key}" data-key="${f.key}" value="${esc(f.value || "")}" placeholder="${esc(f.placeholder || "")}">`}
  `).join("") + `
    <div class="rv-error" id="ifError" hidden></div>
    <div class="rv-form-actions">
      ${opts.autosave
        ? `<span class="rv-autosave hint">Saved as you type</span><button type="button" class="rv-cancel" id="ifCancel">Close</button>`
        : `<button type="button" class="rv-save" id="ifSave">${esc(opts.saveLabel || "Save")}</button>
      <button type="button" class="rv-cancel" id="ifCancel">Cancel</button>`}
    </div>
  `;
  showInInspector(container);
  container.scrollIntoView({ behavior: "smooth", block: "nearest" });

  const read = () => {
    const values = {};
    fields.forEach(f => { values[f.key] = container.querySelector(`#if_${f.key}`).value.trim(); });
    return values;
  };
  const validate = (values) => {
    for (const f of fields) {
      if (f.required && !values[f.key]) return `${f.label} is required.`;
      if (f.json && values[f.key]) {
        try { JSON.parse(values[f.key]); } catch (e) { return `${f.label} must be valid JSON.`; }
      }
    }
    return null;
  };
  if (opts.autosave) {
    const auto = wireAutosave(container, { read, validate, save: onSave, fullKeys: fields.filter(f => f.full).map(f => f.key) });
    container.querySelector("#ifCancel").addEventListener("click", async () => { await auto.flush(); closeInspector(); });
    return;
  }
  document.getElementById("ifCancel").addEventListener("click", closeInspector);
  document.getElementById("ifSave").addEventListener("click", async () => {
    const values = read();

    const errEl = document.getElementById("ifError");
    for (const f of fields) {
      if (f.required && !values[f.key]) {
        errEl.textContent = `${f.label} is required.`;
        errEl.hidden = false;
        return;
      }
      if (f.json && values[f.key]) {
        try { JSON.parse(values[f.key]); }
        catch (e) { errEl.textContent = `${f.label} must be valid JSON.`; errEl.hidden = false; return; }
      }
    }
    try {
      await onSave(values);
    } catch (e) {
      errEl.textContent = e.message;
      errEl.hidden = false;
    }
  });
}

// ---------------- New Report ----------------

// The new report's form takes the report area (Cancel goes back to the open report); update mode,
// periodicity and the automatic spec are set afterwards in the report's own form.
function showNewReportForm() {
  setActiveMenuBtn("newReportBtn");
  flushActiveAutosave();
  disposePreview();
  setReportPreviewTitleVisible(false);
  formAnchor = { new: true };
  showInlineForm("New report", [
    { key: "title", label: "Title", required: true, placeholder: "e.g. Floods in the Andean departments, 2010-2025" },
    { key: "author", label: "Author", required: true },
    { key: "summary", label: "Summary", type: "textarea", placeholder: "Optional: what the report is about" },
    { key: "report_type", label: "Presentation", type: "select", value: "plain", options: REPORT_TYPE_OPTIONS },
  ], async (v) => {
    currentReport = await Api.createReport({
      title: v.title,
      author: v.author,
      summary: v.summary || undefined,
      report_type: v.report_type || undefined,
      options: mergeReportOptions(v),
    });
    currentReport.sections = [];
    rememberLastReport(currentReport.rep_id);
    updateCurrentReportInfo();
    renderReportViewer();
    renderReportPreview();
  }, { saveLabel: "Create report" });
}

// ---------------- Open Report ----------------

async function showReportsList() {
  setActiveMenuBtn("openReportBtn");
  document.getElementById("reportsListDropdown").hidden = false;
  document.getElementById("reportsList").innerHTML = `<p class="hint">Loading…</p>`;
  allReportsCache = await Api.listReports();
  renderReportsListUI(allReportsCache);
  if (!currentReport) {
    viewerEl().innerHTML = `<p class="hint">Select a report from the "Open Report" list above.</p>`;
  }
}

function renderReportsListUI(reports) {
  const listEl = document.getElementById("reportsList");
  if (reports.length === 0) {
    listEl.innerHTML = `<p class="hint">No reports yet.</p>`;
    return;
  }
  listEl.innerHTML = "";
  reports.forEach(r => {
    const div = document.createElement("div");
    div.className = "rv-list-item";
    div.innerHTML = `<div class="rv-list-title">${esc(r.title)}</div><div class="rv-list-sub">${esc(r.author)}${r.status ? " · " + esc(r.status) : ""}</div>`;
    div.addEventListener("click", () => {
      openReport(r.rep_id);
      setActiveMenuBtn(null);
    });
    listEl.appendChild(div);
  });
}

async function openReport(repId) {
  currentReport = await Api.getReport(repId);
  rememberLastReport(repId);
  updateCurrentReportInfo();
  renderReportViewer();
  renderReportPreview();
}

// ---------------- Report tree viewer ----------------

// The outline lives in the report itself (renderReportPreview: queries without a view, scenarios,
// citations, sync have their blocks and tools there), and so do the forms (showInInspector): this
// only closes the open form.
function renderReportViewer() {
  setScenarioEditingMode(false);
  inspectorClosed = true;
  selectedBlockId = null;
  formAnchor = null;
  if (formPanel) { formPanel.remove(); formPanel = null; }
  document.getElementById("reportsLayout").classList.remove("functions-mode");
  clearBlockSelection();
}

// An automatic report's sections rebuilt from its spec (and, with a periodicity, the next period's).
async function syncReportFromSpec() {
  showSaveStatus("Syncing…");
  try {
    const result = await Api.syncReport(currentReport.rep_id);
    await reloadCurrentReport();
    showSaveStatus(result.next_period_section ? `Added a section for the next period (${result.next_period_section})` : "Synced");
  } catch (e) {
    showSaveStatus(e.message, true);
  }
}

// ---------------- Lookups (find an item by id within currentReport) ----------------

function findSection(sctId) {
  return (currentReport.sections || []).find(s => s.sct_id === sctId);
}
function findCitation(citId) {
  return (currentReport.citations || []).find(c => c.cit_id === citId);
}
function findQuery(qryId) {
  for (const sct of currentReport.sections || []) {
    const q = (sct.queries || []).find(q => q.qry_id === qryId);
    if (q) return q;
  }
  return null;
}
function findResult(resId) {
  for (const sct of currentReport.sections || []) {
    for (const qry of sct.queries || []) {
      const r = (qry.results || []).find(r => r.res_id === resId);
      if (r) return r;
    }
  }
  return null;
}
function findScenario(sceId) {
  for (const sct of currentReport.sections || []) {
    const s = (sct.scenarios || []).find(s => s.sce_id === sceId);
    if (s) return s;
  }
  return null;
}
// A result previously produced by integrating this scenario (style.sce_id
// set by POST /scenarios/{id}/integrate) - used to update that same
// result in place on re-save instead of creating a duplicate each time.
function findResultForScenario(sceId) {
  for (const sct of currentReport.sections || []) {
    for (const qry of sct.queries || []) {
      const r = (qry.results || []).find(r => r.style && r.style.sce_id === sceId);
      if (r) return r;
    }
  }
  return null;
}

async function deleteItem(id, apiFn, confirmText) {
  if (!window.confirm(`Delete ${confirmText}? This cannot be undone.`)) return;
  await apiFn(id);
  await reloadCurrentReport();
}

// Runs a wired scenario now and creates/updates the rpresults row under
// its query (see backend/app/routers/reports.py's integrate_scenario())
// - the button itself carries a brief inline status since this can take
// a moment (it replays the query per geography/year) and can fail with
// a specific, useful reason (e.g. missing reference data for a geo/year).
// Reuses this scenario's existing result (findResultForScenario), if any,
// so repeat clicks update it in place instead of creating a duplicate.
async function integrateScenario(sceId, btn) {
  const original = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = "…";
  try {
    const existing = findResultForScenario(sceId);
    await Api.integrateScenario(sceId, existing ? { res_id: existing.res_id } : {});
    await reloadCurrentReport();
  } catch (e) {
    window.alert(`Could not integrate scenario: ${e.message}`);
    btn.disabled = false;
    btn.innerHTML = original;
  }
}

// Auto-integrates right after Save (buildScenarioForm's onSave), so the
// computed value shows up in the Preliminary Report immediately - no
// separate manual "Integrate" click needed. Same existing-result reuse
// as the manual button above. Never blocks or fails the save itself -
// the scenario and its links are already committed by the time this
// runs, so a formula/data error here (e.g. missing reference data for
// this geo/year) is surfaced as a soft alert, not a form error.
async function integrateScenarioAfterSave(sceId) {
  const existing = findResultForScenario(sceId);
  try {
    await Api.integrateScenario(sceId, existing ? { res_id: existing.res_id } : {});
  } catch (e) {
    window.alert(`Scenario saved, but its result could not be computed yet: ${e.message}`);
  }
}

async function reloadCurrentReport() {
  currentReport = await Api.getReport(currentReport.rep_id);
  updateCurrentReportInfo();
  renderReportViewer();
  renderReportPreview();
}

// After a form saved by itself (wireAutosave) the form stays open: texts are refreshed in place,
// or the report is drawn again for a choice that changes it (full).
async function refreshAfterAutosave(full) {
  currentReport = await Api.getReport(currentReport.rep_id);
  updateCurrentReportInfo();
  if (full) renderReportPreview(); else refreshDocumentTexts();
}

// Called by the Preliminary Report's per-section move-up/move-down
// buttons (renderReportPreview()) - reports.py's move_section() swaps
// `order` with the adjacent section server-side; reloading re-sorts
// both the Report Design tree and this preview by that same `order`
// (see get_report()'s ORDER BY).
async function moveSection(sctId, direction) {
  await Api.moveSection(sctId, direction);
  await reloadCurrentReport();
}

// ---------------- Edit Report ----------------

// The report's options. Its texts (title, author, summary, kicker, headline) are edited in the
// report itself; saving here sends them as they are now.
function showEditReportForm() {
  const r = currentReport;
  // The JSON textarea only shows/edits the "sections" automatic-sync spec - operation_mode,
  // periodicity and design have their own fields (mergeReportOptions() puts them back).
  const { operation_mode, periodicity, design = {}, ...restOptions } = r.options || {};
  const hasRest = Object.keys(restOptions).length > 0;
  showInlineForm("Report options", [
    { key: "status", label: "Status", value: r.status, full: true },
    { key: "report_type", label: "Presentation type", type: "select", value: r.report_type || "plain", options: REPORT_TYPE_OPTIONS },
    { key: "theme", label: "Theme colour", type: "select", value: design.theme || "", options: DESIGN_THEMES },
    { key: "update_mode", label: "Update mode", type: "select", value: operation_mode || "manual", options: UPDATE_MODE_OPTIONS },
    { key: "periodicity", label: "Periodicity", type: "select", value: periodicity || "", options: PERIODICITY_OPTIONS },
    {
      key: "options", label: "Automatic sync spec (JSON, optional - only used when Update mode is Automatic)", type: "textarea", json: true,
      value: hasRest ? JSON.stringify(restOptions, null, 2) : "", full: true,
    },
  ], async (v) => {
    const now = currentReport;
    const d = reportDesign();
    await Api.updateReport(now.rep_id, {
      title: now.title,
      author: now.author,
      summary: now.summary || undefined,
      status: v.status || undefined,
      report_type: v.report_type || "plain",
      options: mergeReportOptions({ ...v, kicker: d.kicker, headline: d.headline }),
    });
  }, { autosave: true });
}

function showAddSectionForm() {
  showInlineForm("New Section", [
    { key: "subtitle", label: "Subtitle" },
    { key: "observation", label: "Observation", type: "textarea" },
  ], async (v) => {
    await Api.createSection(currentReport.rep_id, {
      subtitle: v.subtitle || undefined,
      observation: v.observation || undefined,
    });
    await reloadCurrentReport();
  });
}

// ---------------- Citations ----------------

function showAddCitationForm() {
  showInlineForm("New Citation", [
    { key: "citation", label: "Citation", required: true },
    { key: "url", label: "URL" },
  ], async (v) => {
    await Api.createCitation(currentReport.rep_id, {
      citation: v.citation,
      url: v.url || undefined,
    });
    await reloadCurrentReport();
  }, { saveLabel: "Add" });
}

function showEditCitationForm(citId) {
  const cit = findCitation(citId);
  if (!cit) return;
  showInlineForm("Edit Citation", [
    { key: "citation", label: "Citation", required: true, value: cit.citation },
    { key: "url", label: "URL", value: cit.url, full: true },
  ], async (v) => {
    await Api.updateCitation(citId, {
      citation: v.citation,
      url: v.url || undefined,
    });
  }, { autosave: true });
}

// The Analysis screen's Targets refactor replaced the old 2-mode
// (sector/human) `filterMode` with 5 mutually-exclusive targets (see
// TARGET_DEFS in app.js). resolveQueryTarget() gives every consumer
// below ONE place to read a stored query's effective target, whether
// it's a new-shape query (has `target`) or an older one captured
// before this refactor (only has `mode` - "sector"/anything-but-
// "human" maps to "assets", the closest equivalent). Mirrors backend/
// app/routers/analysis.py's resolve_query_target() exactly.
function resolveQueryTarget(q) {
  if (q.target && TARGET_DEFS[q.target]) return q.target;
  return q.mode === "human" ? "human" : "assets";
}

// A query is NOT hand-built here - it's a snapshot of whatever the
// dashboard's filters currently are (the same `state` app.js filters
// the map/charts by), captured the moment "+ Query" is clicked. The
// user only names it; the system captures the active target, sector/
// asset/human-effect/hazard/geography selections, date range, metric
// and currency, and links the result to this section. See reports.py's
// QueryDefinition for the stored shape.
function captureCurrentQuery() {
  return {
    // the region(s) analysed: without it Damages answers for its default region
    reg_id: state.reg_id || undefined,
    target: state.target,
    sector_ids: state.sectorIds.slice(),
    asset_ids: state.assetIds.slice(),
    human_effect_ids: state.humanEffectIds.slice(),
    hips_ids: state.hipsIds.slice(),
    geo_ids: state.geoIds.slice(),
    date_from: state.dateFrom || null,
    date_to: state.dateTo || null,
    metric: state.metric,
    currency: state.currency,
    hazard_level: state.hazardLevel,
    geo_level: state.geoLevel,
    temporal_bucket: state.temporalBucket,
  };
}

// The inverse of captureCurrentQuery() - "Use this query" re-applies a
// stored filter snapshot to the live dashboard (target, sector/asset/
// human-effect selection, hazards, geography, date range, metric,
// currency), then leaves Reports mode so the result is immediately
// visible on the map and charts. Trees are refetched fresh (not just
// re-checked) and search boxes cleared first, same as the Reset
// button, so the restored selection is always visible regardless of
// whatever search/filter state the tree panels happened to be in.
async function applyQueryToDashboard(qryId) {
  const qry = findQuery(qryId);
  if (!qry) return;
  const q = qry.query || {};

  // a saved query sets every filter (a missing one is cleared) - see applyAnalysisView() in app.js
  await applyAnalysisView({
    target: resolveQueryTarget(q),
    sector_ids: q.sector_ids || [], asset_ids: q.asset_ids || [], human_effect_ids: q.human_effect_ids || [],
    hips_ids: q.hips_ids || [], geo_ids: q.geo_ids || [], date_from: q.date_from || null, date_to: q.date_to || null,
    metric: q.metric, currency: q.currency,
    hazard_level: q.hazard_level != null ? q.hazard_level : null, geo_level: q.geo_level || null,
    temporal_bucket: q.temporal_bucket || null,
  }, { refresh: false });
  // the dashboard stays beside the report: its map and charts now show this query
  await refreshDashboard();
  renderQueryBrief();
  resizeChartsWhenSettled();
}

function showAddQueryForm(sctId) {
  const existing = viewerEl().querySelector(".rv-form");
  if (existing) existing.remove();

  const snapshot = captureCurrentQuery();
  // the definition is shown from the query itself (describeQuery); the description is the author's own note
  const definition = describeQuery(snapshot);

  const container = document.createElement("div");
  container.className = "rv-form";
  container.innerHTML = `
    <strong>New Query</strong>
    <p class="hint">Captures your current dashboard filters as a reusable, rebuildable snapshot.</p>
    <label>Name *</label>
    <input type="text" id="qfName">
    <p class="rq-def">${esc(definition)}</p>
    <label>Description</label>
    <textarea id="qfDescription" placeholder="Optional note"></textarea>

    <label>Captured filters (read-only)</label>
    <textarea id="qfPreview" class="qf-preview" readonly>${esc(JSON.stringify(snapshot, null, 2))}</textarea>

    <div class="rv-error" id="qfError" hidden></div>
    <div class="rv-form-actions">
      <button type="button" class="rv-save" id="qfSave">Save</button>
      <button type="button" class="rv-cancel" id="qfCancel">Cancel</button>
    </div>
  `;
  showInInspector(container);
  container.scrollIntoView({ behavior: "smooth", block: "nearest" });

  document.getElementById("qfCancel").addEventListener("click", closeInspector);
  document.getElementById("qfSave").addEventListener("click", async () => {
    const errEl = document.getElementById("qfError");
    errEl.hidden = true;

    const name = document.getElementById("qfName").value.trim();
    if (!name) { errEl.textContent = "Name is required."; errEl.hidden = false; return; }

    try {
      await Api.createQuery(sctId, {
        name,
        description: document.getElementById("qfDescription").value.trim() || undefined,
        query: snapshot,
      });
      await reloadCurrentReport();
    } catch (e) {
      errEl.textContent = e.message;
      errEl.hidden = false;
    }
  });
}

// A result's `style` is NOT hand-typed either - like a query snapshot,
// it's captured automatically from whichever live view (map or one of
// the three charts) the user picks, so it carries exactly enough to
// recreate that view later: for the map, the current center/zoom/extent
// plus its choropleth legend (colors + computed breaks); for a chart,
// its Chart.js type, title, per-dataset colors and axis/legend layout.
// Underlying data rows are deliberately NOT stored here - replaying a
// result means re-running its section's query and re-applying this
// style, not replaying frozen numbers.
// "distribution" replaced "sector" as the 1st result kind when the
// live dashboard's own 1st card changed from "By Sector" (grouped by
// sector+asset - one target-specific shape, only meaningful for the
// old 2-mode system) to "Geography Distribution" (top-10+Other by
// geography - the SAME shape every one of the 5 Targets provides via
// TARGET_DEFS[target].geographyDistribution). "sector" is intentionally
// NOT offered here anymore (see backend RESULT_KINDS' comment for why
// it's still accepted, not removed, on the validation side).
const RESULT_KINDS = [
  { value: "map", label: "Map" },
  { value: "distribution", label: "By Geography" },
  { value: "hazard", label: "By Hazard" },
  { value: "timeseries", label: "Time Series" },
  { value: "table", label: "Table" },
  { value: "figure", label: "Headline figure" },
];

// "sector" stays mapped (not deleted) so an already-stored legacy
// result of that kind still has a live canvas to snapshot/reference;
// "distribution" points at the same canvas since it's the same 1st
// results-card element, just showing different data now.
const RESULT_CHART_CANVAS = { sector: "chartBySector", distribution: "chartBySector", hazard: "chartByHazard", timeseries: "chartTimeseries" };

function captureMapStyle() {
  const view = map.map.getView();
  const center3857 = view.getCenter();
  const size = map.map.getSize();
  const extent3857 = size ? view.calculateExtent(size) : null;
  return {
    kind: "map",
    view: {
      center: center3857 ? ol.proj.toLonLat(center3857) : null,
      zoom: view.getZoom() ?? null,
      extent: extent3857 ? ol.proj.transformExtent(extent3857, "EPSG:3857", "EPSG:4326") : null,
    },
    legend: {
      metric_label: map.metricLabel,
      colors: map.colors.slice(),
      breaks: map.breaks.slice(),
    },
  };
}

function captureChartStyle(kind) {
  const chart = charts.charts[RESULT_CHART_CANVAS[kind]];
  if (!chart) {
    return { kind, chart_type: null, title: null, colors: [], legend_display: null, legend_position: null };
  }
  const legend = chart.options?.plugins?.legend || {};
  const scales = chart.options?.scales || {};
  return {
    kind,
    chart_type: chart.config.type,
    title: chart.options?.plugins?.title?.text || null,
    colors: (chart.data.datasets || []).map(d => ({ label: d.label || null, color: d.backgroundColor || d.borderColor || null })),
    legend_display: legend.display !== false,
    legend_position: legend.position || null,
    index_axis: chart.options?.indexAxis || "x",
    stacked: !!(scales.x?.stacked || scales.y?.stacked),
  };
}

function captureResultStyle(kind) {
  if (kind === "map") return captureMapStyle();
  // Not a Chart.js canvas, so there's no style to snapshot - it always
  // renders as a plain table (leaf-level geography, no totalization),
  // matching every other result kind's "never store frozen data" rule.
  if (kind === "table") return { kind: "table" };
  // a headline figure: the query's one total (Damages /total), nothing to capture
  if (kind === "figure") return { kind: "figure" };
  return captureChartStyle(kind);
}

function showAddResultForm(qryId) {
  const existing = viewerEl().querySelector(".rv-form");
  if (existing) existing.remove();

  const container = document.createElement("div");
  container.className = "rv-form";
  container.innerHTML = `
    <strong>New Result</strong>
    <p class="hint">Pick which view to store - its current style (map zoom/colors, or chart type/colors) is captured automatically.</p>
    <label>Name *</label>
    <input type="text" id="rfName">
    <label>Description</label>
    <textarea id="rfDescription"></textarea>
    <label>Result type *</label>
    <select id="rfKind">
      ${RESULT_KINDS.map(k => `<option value="${esc(k.value)}">${esc(k.label)}</option>`).join("")}
    </select>

    <label>Captured style (read-only)</label>
    <textarea id="rfPreview" class="qf-preview" readonly></textarea>

    <div class="rv-error" id="rfError" hidden></div>
    <div class="rv-form-actions">
      <button type="button" class="rv-save" id="rfSave">Save</button>
      <button type="button" class="rv-cancel" id="rfCancel">Cancel</button>
    </div>
  `;
  showInInspector(container);
  container.scrollIntoView({ behavior: "smooth", block: "nearest" });

  const kindSelect = document.getElementById("rfKind");
  const previewEl = document.getElementById("rfPreview");
  const refreshPreview = () => { previewEl.value = JSON.stringify(captureResultStyle(kindSelect.value), null, 2); };
  refreshPreview();
  kindSelect.addEventListener("change", refreshPreview);

  document.getElementById("rfCancel").addEventListener("click", closeInspector);
  document.getElementById("rfSave").addEventListener("click", async () => {
    const errEl = document.getElementById("rfError");
    errEl.hidden = true;

    const name = document.getElementById("rfName").value.trim();
    if (!name) { errEl.textContent = "Name is required."; errEl.hidden = false; return; }

    try {
      await Api.createResult(qryId, {
        name,
        description: document.getElementById("rfDescription").value.trim() || undefined,
        style: captureResultStyle(kindSelect.value),
      });
      await reloadCurrentReport();
    } catch (e) {
      errEl.textContent = e.message;
      errEl.hidden = false;
    }
  });
}

// Scenarios attach to a section. A scenario starts from one of the section's queries, applies a
// function and, for each $REF lookup of the function, the reference dataset chosen to fulfil it:
// only datasets with values for the query's places are offered (Reports
// GET /functions/{id}/scenario-options). It shows only as a table - Date, Place, Value: one row
// per place and year of the query - titled by the function and the references used.

function scenarioLinkLabel(sce) {
  const d = sce.detail;
  if (!d || !d.fnc_id) return "";
  const query = d.links && d.links.qry_id ? findQuery(d.links.qry_id) : null;
  return ` [${query ? `${esc(query.name)} → ` : ""}${esc(d.fnc_name || d.fnc_id)}]`;
}

// Argument sources other than the row's place and year (geoid / year are always the row's)
const SCENARIO_ARG_SOURCES = [
  { value: "query_value", label: "the query's value" },
  { value: "metric:damaged", label: "query: damaged (assets)" },
  { value: "metric:destroyed", label: "query: destroyed (assets)" },
  { value: "metric:total", label: "query: total (assets)" },
  { value: "metric:economic", label: "query: economic value (assets)" },
  { value: "value", label: "a fixed value" },
];

function buildScenarioForm(title, initial, fns, sct, onSave) {
  const existing = viewerEl().querySelector(".rv-form");
  if (existing) existing.remove();
  setScenarioEditingMode(true);

  const queries = sct.queries || [];
  const links = initial.links || {};
  const container = document.createElement("div");
  container.className = "rv-form sc-builder";
  container.innerHTML = `
    <strong>${esc(title)}</strong>
    <label>Name *</label>
    <input type="text" id="scName" value="${esc(initial.name || "")}">
    <label>Description</label>
    <textarea id="scDescription">${esc(initial.description || "")}</textarea>

    <div class="sc-canvas">
      <div class="sc-node sc-node-input">
        <div class="sc-node-title">1 &middot; Query</div>
        ${queries.length
          ? `<select id="scQuery">${queries.map(x => `<option value="${esc(x.qry_id)}" ${x.qry_id === links.qry_id ? "selected" : ""}>${esc(x.name)}</option>`).join("")}</select>`
          : `<p class="hint">This section has no queries yet - add one first.</p>`}
        <p class="rq-def" id="scQueryDef"></p>
      </div>
      <div class="sc-wire" aria-hidden="true">&#8594;</div>
      <div class="sc-node sc-node-model">
        <div class="sc-node-title">2 &middot; Function</div>
        ${fns.length
          ? `<select id="scFunction"><option value="">(choose a function)</option>${fns.map(f => `<option value="${esc(f.fnc_id)}" ${f.fnc_id === initial.fncId ? "selected" : ""}>${esc(f.name)}</option>`).join("")}</select>`
          : `<p class="hint">No functions yet - create one first (Functions, top menu).</p>`}
        <div id="scFunctionInfo" class="hint"></div>
        <div id="scArgs"></div>
      </div>
      <div class="sc-wire" aria-hidden="true">&#8594;</div>
      <div class="sc-node sc-node-output">
        <div class="sc-node-title">3 &middot; References</div>
        <div id="scRefs"><p class="hint">Choose a query and a function.</p></div>
      </div>
    </div>

    <div class="sc-result">
      <div class="sc-node-title">Result &middot; table (Date, Place, Value)</div>
      <div class="sc-result-title" id="scTitle"></div>
      <label>Result name</label>
      <input type="text" id="scResultName" value="${esc((links.result || {}).name || "")}" placeholder="blank: the function and the references">
    </div>

    <div class="rv-error" id="scError" hidden></div>
    <div class="rv-form-actions">
      <button type="button" class="rv-save" id="scSave">Save</button>
      <button type="button" class="rv-cancel" id="scCancel">Cancel</button>
    </div>
  `;
  showInInspector(container);
  container.scrollIntoView({ behavior: "smooth", block: "nearest" });

  const el = (id) => document.getElementById(id);
  const qSel = el("scQuery"), fSel = el("scFunction");
  let options = null, token = 0;

  const showQuery = () => {
    const qry = qSel && findQuery(qSel.value);
    el("scQueryDef").textContent = qry ? describeQuery(qry.query) : "";
  };

  const titleText = () => {
    const fn = fns.find(f => f.fnc_id === (fSel && fSel.value));
    if (!fn) return "";
    const refs = [...container.querySelectorAll(".sc-ref-select")]
      .map(s => (s.value && s.selectedOptions[0] ? s.selectedOptions[0].dataset.name : null)).filter(Boolean);
    return fn.name + (refs.length ? ` · ${[...new Set(refs)].join(", ")}` : "");
  };
  const showTitle = () => { el("scTitle").textContent = titleText() || "—"; };

  const argRow = (a) => {
    const b = (links.arg_bindings || {})[a.arg] || {};
    const current = b.source === "query_metric" && b.metric ? `metric:${b.metric}` : (b.source || "query_value");
    // another metric of the query only exists for an Assets query
    const qry = qSel && findQuery(qSel.value);
    const assets = qry && resolveQueryTarget(qry.query || {}) === "assets";
    const sources = SCENARIO_ARG_SOURCES.filter(o => assets || !o.value.startsWith("metric:"));
    return `
      <div class="sc-wire-row" data-arg="${esc(a.arg)}">
        <code>${esc(a.arg)}</code> <span class="sc-wire-arrow">&larr;</span>
        <select class="sc-arg-source">${sources.map(o => `<option value="${o.value}" ${o.value === current ? "selected" : ""}>${esc(o.label)}</option>`).join("")}</select>
        <input type="text" class="sc-arg-value" value="${esc(b.value ?? "")}" placeholder="value" ${current === "value" ? "" : "hidden"}>
      </div>`;
  };

  const optionLabel = (o, total) => {
    const years = o.year_from != null ? `${o.year_from}–${o.year_to}` : "no years";
    const where = o.places_own ? `${o.places_own}/${total} places` : "a higher level's value (e.g. the country)";
    const higher = o.places_own && o.places > o.places_own ? `, ${o.places - o.places_own} from a higher level` : "";
    return `${o.name} — ${where}${higher}, ${years}${o.years_overlap ? "" : " (outside the query's dates: nearest year)"}`;
  };

  // the candidates grouped by reference type (exposure, economic, ...): the group of the best-ranked
  // candidate first, each group in the ranking's order; with nothing chosen yet the best one is selected
  const refOptionsByType = (candidates, chosen) => {
    const groups = new Map();
    candidates.forEach(o => {
      const t = o.reftype || "other";
      if (!groups.has(t)) groups.set(t, []);
      groups.get(t).push(o);
    });
    return [...groups].map(([t, list]) => `
      <optgroup label="${esc(t.charAt(0).toUpperCase() + t.slice(1))}">${list.map(o =>
        `<option value="${esc(o.ref_id)}" data-name="${esc(o.name)}" ${chosen === o.ref_id ? "selected" : ""}>${esc(optionLabel(o, options.places))}</option>`).join("")}
      </optgroup>`).join("");
  };

  // the query or the function changed: ask Reports which datasets can fulfil each $REF
  const refresh = async () => {
    const my = ++token;
    options = null;
    const fn = fns.find(f => f.fnc_id === (fSel && fSel.value));
    el("scFunctionInfo").textContent = fn ? [fn.description, fn.citation ? `Citation: ${fn.citation}` : ""].filter(Boolean).join(" · ") : "";
    el("scArgs").innerHTML = "";
    if (!fn || !qSel) { el("scRefs").innerHTML = `<p class="hint">Choose a query and a function.</p>`; showTitle(); return; }
    el("scRefs").innerHTML = `<p class="hint">Finding the reference datasets with data for this query…</p>`;
    let got;
    try {
      got = await Api.scenarioOptions(fn.fnc_id, qSel.value);
    } catch (e) {
      if (my === token) el("scRefs").innerHTML = `<p class="hint">${esc(e.message)}</p>`;
      return;
    }
    if (my !== token) return;
    options = got;
    const auto = options.args.filter(a => a.auto).map(a => a.arg);
    const free = options.args.filter(a => !a.auto);
    el("scArgs").innerHTML = (auto.length || free.length) ? `
      <div class="sc-subbox"><div class="sc-subbox-title">Arguments, per row</div><div class="sc-wires">
        ${auto.length ? `<div class="sc-wire-row">${auto.map(a => `<code>${esc(a)}</code>`).join(" / ")} <span class="sc-wire-arrow">&larr;</span> <span class="sc-wire-src">the row's ${auto.map(a => (a === "geoid" ? "place" : "year")).join(" and ")}</span></div>` : ""}
        ${free.map(argRow).join("")}
      </div></div>` : "";
    el("scArgs").querySelectorAll(".sc-arg-source").forEach(s => s.addEventListener("change", () => {
      s.parentElement.querySelector(".sc-arg-value").hidden = s.value !== "value";
    }));
    if (!options.slots.length) {
      el("scRefs").innerHTML = `<p class="hint">This function reads no reference dataset.</p>`;
    } else {
      el("scRefs").innerHTML = options.slots.map(s => `
        <label>For <code>$REF('${esc(s.ref)}')</code></label>
        ${s.candidates.length
          ? `<select class="sc-ref-select" data-ref="${esc(s.ref)}">${refOptionsByType(s.candidates, (links.refs || {})[s.ref])}</select>`
          : `<p class="hint">No reference dataset has values for this query's places.</p>`}
      `).join("") + `<p class="hint">Datasets with values for the query's ${options.places} place${options.places === 1 ? "" : "s"} (at the place, above or below it), most places first; query years ${options.years[0]}–${options.years[1]}.</p>`;
      el("scRefs").querySelectorAll(".sc-ref-select").forEach(s => s.addEventListener("change", showTitle));
    }
    showTitle();
  };

  if (qSel) qSel.addEventListener("change", () => { showQuery(); refresh(); });
  if (fSel) fSel.addEventListener("change", refresh);
  showQuery();
  refresh();

  el("scCancel").addEventListener("click", closeInspector);
  el("scSave").addEventListener("click", async () => {
    const errEl = el("scError");
    errEl.hidden = true;
    const fail = (msg) => { errEl.textContent = msg; errEl.hidden = false; };
    const name = el("scName").value.trim();
    if (!name) return fail("Name is required.");
    if (!qSel) return fail("This section has no queries yet - add a query before creating a scenario.");
    if (!fSel || !fSel.value) return fail("Choose a function.");
    if (!options) return fail("Wait for the reference datasets to load.");
    const refs = {};
    for (const s of options.slots) {
      const sel = container.querySelector(`.sc-ref-select[data-ref="${CSS.escape(s.ref)}"]`);
      if (!sel || !sel.value) return fail(`No reference dataset for $REF('${s.ref}'): this function cannot run on this query.`);
      refs[s.ref] = sel.value;
    }
    const argBindings = {};
    container.querySelectorAll("#scArgs [data-arg]").forEach(row => {
      const src = row.querySelector(".sc-arg-source").value;
      const raw = row.querySelector(".sc-arg-value").value.trim();
      if (src.startsWith("metric:")) argBindings[row.dataset.arg] = { source: "query_metric", metric: src.slice(7) };
      else if (src === "value") argBindings[row.dataset.arg] = { source: "value", value: raw !== "" && !isNaN(Number(raw)) ? Number(raw) : raw };
      else argBindings[row.dataset.arg] = { source: "query_value" };
    });
    const resultName = el("scResultName").value.trim();
    const scLinks = { qry_id: qSel.value, refs, arg_bindings: argBindings, result: { kind: "table", ...(resultName ? { name: resultName } : {}) } };
    try {
      await onSave({ name, description: el("scDescription").value.trim() || undefined }, fSel.value, scLinks);
    } catch (e) {
      fail(e.message);
    }
  });
}

async function showAddScenarioForm(sctId) {
  const sct = findSection(sctId);
  const fns = await Api.listFunctions();
  buildScenarioForm("New Scenario", {}, fns, sct, async (v, fncId, links) => {
    const sce = await Api.createScenario(sctId, v);
    await Api.setScenarioDetail(sce.sce_id, { fnc_id: fncId, links });
    await integrateScenarioAfterSave(sce.sce_id);
    await reloadCurrentReport();
  });
}

// ---------------- Edit forms (in-place, section/query/result/scenario) ----------------

function showEditSectionForm(sctId) {
  const sct = findSection(sctId);
  showInlineForm("Edit Section", [
    { key: "subtitle", label: "Subtitle", value: sct.subtitle },
    { key: "observation", label: "Observation", type: "textarea", value: sct.observation },
  ], async (v) => {
    await Api.updateSection(sctId, {
      subtitle: v.subtitle || null,
      observation: v.observation || null,
    });
  }, { autosave: true });
}

// Name/description only - the captured filter snapshot itself stays
// read-only here too, consistent with New Query (see captureCurrentQuery).
function showEditQueryForm(qryId) {
  const qry = findQuery(qryId);
  showInlineForm("Edit Query", [
    { key: "name", label: "Name", required: true, value: qry.name },
    { key: "description", label: "Description", type: "textarea", value: qry.description },
  ], async (v) => {
    await Api.updateQuery(qryId, {
      name: v.name,
      description: v.description || undefined,
    });
  }, { autosave: true });
}

// Keeps the stored style as-is unless the user changes the result type
// or explicitly clicks Recapture - the style stays read-only either way,
// just like New Result never lets it be hand-typed.
function showEditResultForm(resId) {
  const res = findResult(resId);
  const existing = viewerEl().querySelector(".rv-form");
  if (existing) existing.remove();

  const currentKind = (res.style && res.style.kind) || "map";
  let capturedStyle = res.style;

  const container = document.createElement("div");
  container.className = "rv-form";
  container.innerHTML = `
    <strong>Result options</strong>
    <p class="hint">Its title and note are edited in the report.</p>
    <label>Result type *</label>
    <select id="rfKind">
      ${RESULT_KINDS.map(k => `<option value="${esc(k.value)}" ${k.value === currentKind ? "selected" : ""}>${esc(k.label)}</option>`).join("")}
      ${RESULT_KINDS.some(k => k.value === currentKind) ? "" : `<option value="${esc(currentKind)}" selected>${esc(currentKind)} (legacy)</option>`}
    </select>

    <label>Captured style (read-only)</label>
    <textarea id="rfPreview" class="qf-preview" readonly>${esc(JSON.stringify(res.style, null, 2))}</textarea>
    <button type="button" class="rv-add-btn" id="rfRecapture">Recapture from current view</button>

    <div class="rv-error" id="rfError" hidden></div>
    <div class="rv-form-actions">
      <span class="rv-autosave hint">Saved as you type</span>
      <button type="button" class="rv-cancel" id="rfClose">Close</button>
    </div>
  `;
  showInInspector(container);

  const kindSelect = document.getElementById("rfKind");
  const previewEl = document.getElementById("rfPreview");
  const recapture = () => {
    capturedStyle = captureResultStyle(kindSelect.value);
    previewEl.value = JSON.stringify(capturedStyle, null, 2);
  };
  // the style is part of what is saved: a new type or a recapture redraws the report
  const auto = wireAutosave(container, {
    read: () => ({ style: capturedStyle }),
    save: async (v) => {
      const now = findResult(resId);
      await Api.updateResult(resId, { name: now.name, description: now.description || undefined, style: v.style });
    },
  });
  kindSelect.addEventListener("change", recapture);
  document.getElementById("rfRecapture").addEventListener("click", () => { recapture(); auto.saveNow(true); });
  document.getElementById("rfClose").addEventListener("click", async () => { await auto.flush(); closeInspector(); });
}

function findSectionByScenario(sceId) {
  return (currentReport.sections || []).find(sct => (sct.scenarios || []).some(s => s.sce_id === sceId));
}

async function showEditScenarioForm(sceId) {
  const sce = findScenario(sceId);
  const sct = findSectionByScenario(sceId);
  const fns = await Api.listFunctions();
  const detail = sce.detail || null;
  const initial = { name: sce.name, description: sce.description, fncId: detail && detail.fnc_id, links: detail ? detail.links : null };
  buildScenarioForm("Edit Scenario", initial, fns, sct, async (v, fncId, links) => {
    await Api.updateScenario(sceId, v);
    await Api.setScenarioDetail(sceId, { fnc_id: fncId, links });
    await integrateScenarioAfterSave(sceId);
    await reloadCurrentReport();
  });
}

// ---------------- Init ----------------

initReportsMenu();

// A shared link (?report=<id>, see copyShareLink()) should drop the
// recipient straight into that report rather than requiring them to
// click "Reports" first - openLastUsedReport() (called by
// enterReportsMode()) is what actually looks up the param.
if (new URLSearchParams(window.location.search).get("report")) {
  enterReportsMode();
}
