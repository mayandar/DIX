/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: Reports mode UI: report/section/query/scenario authoring,
 * previews and relocation of the live map and charts.
 */

// Reports mode: relocates the existing #mainPanel (map) and #chartsPanel
// (charts) DOM nodes into #reportsCenter instead of cloning them, so the
// live OpenLayers/Chart.js instances keep running unmodified. The left
// panel switches to a Reports menu and the right panel becomes a
// report tree viewer/editor (reports -> sections -> queries ->
// {results, scenarios}), backed by Api.*Report*/reference/function calls.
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
  { value: "plain", label: "Plain" },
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

  const isTrivial = opts.operation_mode === "manual" && !opts.periodicity && (!opts.sections || opts.sections.length === 0);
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

function enterReportsMode() {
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
  document.getElementById("reportShareBtn").disabled = !currentReport;
  document.getElementById("reportExportBtn").disabled = !currentReport;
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
  { id: "print", label: "Print / PDF (this preview)" },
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
    if (f.id === "print") { menu.remove(); window.print(); return; }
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
  viewerEl().appendChild(container);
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
  container.querySelector("#draftClose").addEventListener("click", () => container.remove());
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
function showInlineForm(title, fields, onSave) {
  const existing = viewerEl().querySelector(".rv-form");
  if (existing) existing.remove();

  const container = document.createElement("div");
  container.className = "rv-form";
  container.innerHTML = `<strong>${esc(title)}</strong>` + fields.map(f => `
    <label>${esc(f.label)}${f.required ? " *" : ""}</label>
    ${f.type === "textarea"
      ? `<textarea id="if_${f.key}" placeholder="${esc(f.placeholder || "")}">${esc(f.value || "")}</textarea>`
      : f.type === "select"
      ? `<select id="if_${f.key}">${(f.options || []).map(o => `<option value="${esc(o.value)}" ${o.value === f.value ? "selected" : ""}>${esc(o.label)}</option>`).join("")}</select>`
      : `<input type="text" id="if_${f.key}" value="${esc(f.value || "")}" placeholder="${esc(f.placeholder || "")}">`}
  `).join("") + `
    <div class="rv-error" id="ifError" hidden></div>
    <div class="rv-form-actions">
      <button type="button" class="rv-save" id="ifSave">Save</button>
      <button type="button" class="rv-cancel" id="ifCancel">Cancel</button>
    </div>
  `;
  viewerEl().appendChild(container);
  container.scrollIntoView({ behavior: "smooth", block: "nearest" });

  document.getElementById("ifCancel").addEventListener("click", () => container.remove());
  document.getElementById("ifSave").addEventListener("click", async () => {
    const values = {};
    fields.forEach(f => { values[f.key] = document.getElementById(`if_${f.key}`).value.trim(); });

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

function showNewReportForm() {
  setActiveMenuBtn("newReportBtn");
  viewerEl().innerHTML = `<h3>New Report</h3>`;
  showInlineForm("Report details", [
    { key: "title", label: "Title", required: true },
    { key: "author", label: "Author", required: true },
    { key: "summary", label: "Summary", type: "textarea" },
    { key: "report_type", label: "Presentation type", type: "select", value: "plain", options: REPORT_TYPE_OPTIONS },
    { key: "update_mode", label: "Update mode", type: "select", value: "manual", options: UPDATE_MODE_OPTIONS },
    { key: "periodicity", label: "Periodicity", type: "select", value: "", options: PERIODICITY_OPTIONS },
    {
      key: "options", label: "Automatic sync spec (JSON, optional - only used when Update mode is Automatic)", type: "textarea", json: true,
      placeholder: '{"sections":[{"key":"crops","subtitle":"Crops","queries":[{"key":"map","name":"Crops Map","query":{"target":"assets","sector_ids":["0101"],"metric":"total"}}]}]}',
    },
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
  });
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

function renderReportViewer() {
  setScenarioEditingMode(false);
  if (!currentReport) {
    viewerEl().innerHTML = `<p class="hint">No report open.</p>`;
    return;
  }
  const r = currentReport;
  const isAutomatic = r.options && r.options.operation_mode === "automatic";
  let html = `
    <div class="rv-item-row">
      <h3>${esc(r.title)}</h3>
      <span class="rv-item-actions">
        <button type="button" class="rv-icon-btn" data-action="edit-report" title="Edit">&#9998;</button>
      </span>
    </div>
    <div class="rv-meta">by ${esc(r.author)}${r.status ? " · " + esc(r.status) : ""}${r.report_type ? " · " + esc(r.report_type) : ""}</div>
    ${r.summary ? `<div class="rv-summary">${esc(r.summary)}</div>` : ""}
    ${isAutomatic ? `
      <button type="button" class="rv-add-btn" id="syncFromSpecBtn">Sync from spec</button>
      <div class="rv-error" id="syncError" hidden></div>
    ` : ""}
  `;

  // Scenarios are section-level (siblings of that section's queries,
  // not nested under one - rpscenarios.sct_id, not qry_id). Every item
  // in the tree carries its own edit/delete controls - there is no
  // separate "Scenarios" browsing view; scenarios are managed here,
  // in place, as part of their owning section.
  const itemActions = (kind, id) => `
    <span class="rv-item-actions">
      <button type="button" class="rv-icon-btn" data-action="edit-${kind}" data-id="${esc(id)}" title="Edit">&#9998;</button>
      <button type="button" class="rv-icon-btn" data-action="delete-${kind}" data-id="${esc(id)}" title="Delete">&#128465;</button>
    </span>`;

  // Queries get one extra action: re-apply the captured filter snapshot
  // to the live dashboard (the inverse of captureCurrentQuery() - see
  // applyQueryToDashboard()).
  const queryActions = (id) => `
    <span class="rv-item-actions">
      <button type="button" class="rv-icon-btn" data-action="use-query" data-id="${esc(id)}" title="Use this query - apply its filters to the dashboard">&#9654;</button>
      <button type="button" class="rv-icon-btn" data-action="edit-query" data-id="${esc(id)}" title="Edit">&#9998;</button>
      <button type="button" class="rv-icon-btn" data-action="delete-query" data-id="${esc(id)}" title="Delete">&#128465;</button>
    </span>`;

  // Scenarios get one extra action once fully wired (a result config -
  // see buildScenarioForm; input is implicit, every query already in
  // this section): integrate it, i.e. run it now and create/update the
  // rpresults row under this section's first query.
  const scenarioActions = (sce) => `
    <span class="rv-item-actions">
      ${sce.detail && sce.detail.links && sce.detail.links.result && sce.detail.links.result.kind
        ? `<button type="button" class="rv-icon-btn" data-action="integrate-scenario" data-id="${esc(sce.sce_id)}" title="Integrate as result - run now">&#9654;</button>`
        : ""}
      <button type="button" class="rv-icon-btn" data-action="edit-scenario" data-id="${esc(sce.sce_id)}" title="Edit">&#9998;</button>
      <button type="button" class="rv-icon-btn" data-action="delete-scenario" data-id="${esc(sce.sce_id)}" title="Delete">&#128465;</button>
    </span>`;

  // The "Draft with AI" button is hidden until an AI provider key is affordable:
  // remove its hidden attribute to bring it back.
  (r.sections || []).forEach(sct => {
    html += `<div class="report-section">
      <div class="rv-item-row">
        <h4>${esc(sct.subtitle || sct.sct_id)}</h4>
        <span class="rv-item-actions">
          <button type="button" class="rv-icon-btn" hidden data-action="draft-section" data-id="${esc(sct.sct_id)}" title="Draft the section text with AI">&#10024;</button>
        </span>
        ${itemActions("section", sct.sct_id)}
      </div>
      ${sct.observation ? `<div class="rv-obs">${esc(sct.observation)}</div>` : ""}`;

    (sct.queries || []).forEach(qry => {
      html += `<div class="report-query">
        <div class="rv-item-row">
          <div class="rq-name">${esc(qry.name)}</div>
          ${queryActions(qry.qry_id)}
        </div>
        <div class="rq-def">${esc(describeQuery(qry.query))}</div>
        ${qry.description && !isAutoBrief(qry.description) ? `<div class="rq-desc" title="${esc(qry.description)}">${esc(qry.description)}</div>` : ""}`;
      (qry.results || []).forEach(res => {
        html += `<div class="rv-item-row">
          <span class="rv-subitem">Result: ${esc(res.name)}</span>
          ${itemActions("result", res.res_id)}
        </div>`;
      });
      html += `<button type="button" class="rv-add-btn" data-action="add-result" data-qry-id="${esc(qry.qry_id)}">+ Result</button>`;
      html += `</div>`; // .report-query
    });
    html += `<button type="button" class="rv-add-btn" data-action="add-query" data-sct-id="${esc(sct.sct_id)}">+ Query</button>`;

    (sct.scenarios || []).forEach(sce => {
      html += `<div class="rv-item-row">
        <span class="rv-subitem">Scenario: ${esc(sce.name)}${sce.description ? " - " + esc(sce.description) : ""}${scenarioLinkLabel(sce)}</span>
        ${scenarioActions(sce)}
      </div>`;
    });
    html += `<button type="button" class="rv-add-btn" data-action="add-scenario" data-sct-id="${esc(sct.sct_id)}">+ Scenario</button>`;

    html += `</div>`; // .report-section
  });

  html += `<button type="button" class="rv-add-btn" id="addSectionBtn">+ Section</button>`;

  // Report-level, flat (not nested under a section) - one row per
  // rpcitations row, same edit/delete icon pattern as every other item
  // in this tree. Rendered LAST, after every section - a bibliography
  // belongs at the end of the report, not before its content (see
  // renderReportPreview()'s matching placement). GET /rpt/v1/reports/{id}
  // includes `citations` (see reports.py's get_report()); create is
  // POST .../citations (Api.createCitation), edit/delete are
  // PUT|DELETE .../citations/{id} (Api.updateCitation/deleteCitation).
  html += `<div class="report-citations">
    <div class="rv-item-row"><h4>Citations</h4></div>`;
  // automatic: derived from the queries (methodology, database, periods) and the scenarios
  // (functions, references) each time the report is read - not editable, they follow the content
  html += `<ul class="rv-citation-list">`;
  (r.auto_citations || []).forEach(cit => {
    html += `<li class="rv-item-row rv-auto-citation" title="Added automatically from the report's ${cit.kind === "function" || cit.kind === "reference" ? "scenarios" : "queries"}">
      <span class="rv-subitem">${esc(cit.citation)}${cit.url ? ` - <a href="${esc(cit.url)}" target="_blank" rel="noopener">${esc(cit.url)}</a>` : ""}</span>
      <span class="hint">auto</span>
    </li>`;
  });
  (r.citations || []).forEach(cit => {
    html += `<li class="rv-item-row">
      <span class="rv-subitem">${esc(cit.citation)}${cit.url ? ` - <a href="${esc(cit.url)}" target="_blank" rel="noopener">${esc(cit.url)}</a>` : ""}</span>
      ${itemActions("citation", cit.cit_id)}
    </li>`;
  });
  html += `</ul><button type="button" class="rv-add-btn" id="addCitationBtn">+ Citation</button></div>`;

  viewerEl().innerHTML = html;

  const addSectionBtn = document.getElementById("addSectionBtn");
  if (addSectionBtn) addSectionBtn.addEventListener("click", showAddSectionForm);

  const addCitationBtn = document.getElementById("addCitationBtn");
  if (addCitationBtn) addCitationBtn.addEventListener("click", showAddCitationForm);

  const syncBtn = document.getElementById("syncFromSpecBtn");
  if (syncBtn) syncBtn.addEventListener("click", async () => {
    const errEl = document.getElementById("syncError");
    errEl.hidden = true;
    syncBtn.disabled = true;
    const original = syncBtn.textContent;
    syncBtn.textContent = "Syncing…";
    try {
      // next_period_section: the section sync_report() just added for
      // the period after whatever's currently latest (see
      // reports.py's _ensure_next_period_section()) - only present
      // when options.periodicity is set; null if there was nothing to
      // extrapolate from yet, or that period's section already existed
      // (idempotent - re-syncing never duplicates it).
      const result = await Api.syncReport(currentReport.rep_id);
      await reloadCurrentReport();
      if (result.next_period_section) {
        errEl.className = "rv-success";
        errEl.textContent = `Added new section for the next period (${result.next_period_section}).`;
        errEl.hidden = false;
        setTimeout(() => { errEl.hidden = true; errEl.className = "rv-error"; }, 5000);
      }
    } catch (e) {
      errEl.className = "rv-error";
      errEl.textContent = e.message;
      errEl.hidden = false;
      syncBtn.disabled = false;
      syncBtn.textContent = original;
    }
  });

  viewerEl().querySelectorAll("[data-action]").forEach(btn => {
    btn.addEventListener("click", () => {
      const action = btn.dataset.action;
      const id = btn.dataset.id;
      if (action === "add-query") showAddQueryForm(btn.dataset.sctId);
      else if (action === "add-result") showAddResultForm(btn.dataset.qryId);
      else if (action === "add-scenario") showAddScenarioForm(btn.dataset.sctId);
      else if (action === "use-query") applyQueryToDashboard(id);
      else if (action === "edit-report") showEditReportForm();
      else if (action === "edit-section") showEditSectionForm(id);
      else if (action === "draft-section") showDraftSectionForm(id);
      else if (action === "delete-section") deleteItem(id, Api.deleteSection, "this section and everything in it");
      else if (action === "edit-query") showEditQueryForm(id);
      else if (action === "delete-query") deleteItem(id, Api.deleteQuery, "this query and its results");
      else if (action === "edit-result") showEditResultForm(id);
      else if (action === "delete-result") deleteItem(id, Api.deleteResult, "this result");
      else if (action === "edit-scenario") showEditScenarioForm(id);
      else if (action === "delete-scenario") deleteItem(id, Api.deleteScenario, "this scenario");
      else if (action === "integrate-scenario") integrateScenario(id, btn);
      else if (action === "edit-citation") showEditCitationForm(id);
      else if (action === "delete-citation") deleteItem(id, Api.deleteCitation, "this citation");
    });
  });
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

function showEditReportForm() {
  const r = currentReport;
  // The JSON textarea only shows/edits the "sections" automatic-sync
  // spec - operation_mode/periodicity are stripped out of what's
  // displayed here since the two dropdowns below are authoritative for
  // those (mergeReportOptions() overrides them from the dropdowns
  // regardless of what this textarea contains), so showing them in
  // both places would suggest editing the JSON copy actually does
  // something.
  const { operation_mode, periodicity, ...restOptions } = r.options || {};
  const hasRest = Object.keys(restOptions).length > 0;
  showInlineForm("Edit Report", [
    { key: "title", label: "Title", required: true, value: r.title },
    { key: "author", label: "Author", required: true, value: r.author },
    { key: "summary", label: "Summary", type: "textarea", value: r.summary },
    { key: "status", label: "Status", value: r.status },
    { key: "report_type", label: "Presentation type", type: "select", value: r.report_type || "plain", options: REPORT_TYPE_OPTIONS },
    { key: "update_mode", label: "Update mode", type: "select", value: operation_mode || "manual", options: UPDATE_MODE_OPTIONS },
    { key: "periodicity", label: "Periodicity", type: "select", value: periodicity || "", options: PERIODICITY_OPTIONS },
    {
      key: "options", label: "Automatic sync spec (JSON, optional - only used when Update mode is Automatic)", type: "textarea", json: true,
      value: hasRest ? JSON.stringify(restOptions, null, 2) : "",
    },
  ], async (v) => {
    await Api.updateReport(r.rep_id, {
      title: v.title,
      author: v.author,
      summary: v.summary || undefined,
      status: v.status || undefined,
      report_type: v.report_type || "plain",
      options: mergeReportOptions(v),
    });
    await reloadCurrentReport();
  });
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
  });
}

function showEditCitationForm(citId) {
  const cit = findCitation(citId);
  if (!cit) return;
  showInlineForm("Edit Citation", [
    { key: "citation", label: "Citation", required: true, value: cit.citation },
    { key: "url", label: "URL", value: cit.url },
  ], async (v) => {
    await Api.updateCitation(citId, {
      citation: v.citation,
      url: v.url || undefined,
    });
    await reloadCurrentReport();
  });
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
  exitReportsMode();
  await refreshDashboard();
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
  viewerEl().appendChild(container);
  container.scrollIntoView({ behavior: "smooth", block: "nearest" });

  document.getElementById("qfCancel").addEventListener("click", () => container.remove());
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
  viewerEl().appendChild(container);
  container.scrollIntoView({ behavior: "smooth", block: "nearest" });

  const kindSelect = document.getElementById("rfKind");
  const previewEl = document.getElementById("rfPreview");
  const refreshPreview = () => { previewEl.value = JSON.stringify(captureResultStyle(kindSelect.value), null, 2); };
  refreshPreview();
  kindSelect.addEventListener("change", refreshPreview);

  document.getElementById("rfCancel").addEventListener("click", () => container.remove());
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
  viewerEl().appendChild(container);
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

  el("scCancel").addEventListener("click", () => { container.remove(); setScenarioEditingMode(false); });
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
      subtitle: v.subtitle || undefined,
      observation: v.observation || undefined,
    });
    await reloadCurrentReport();
  });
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
    await reloadCurrentReport();
  });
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
    <strong>Edit Result</strong>
    <label>Name *</label>
    <input type="text" id="rfName" value="${esc(res.name)}">
    <label>Description</label>
    <textarea id="rfDescription">${esc(res.description || "")}</textarea>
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
      <button type="button" class="rv-save" id="rfSave">Save</button>
      <button type="button" class="rv-cancel" id="rfCancel">Cancel</button>
    </div>
  `;
  viewerEl().appendChild(container);
  container.scrollIntoView({ behavior: "smooth", block: "nearest" });

  const kindSelect = document.getElementById("rfKind");
  const previewEl = document.getElementById("rfPreview");
  const recapture = () => {
    capturedStyle = captureResultStyle(kindSelect.value);
    previewEl.value = JSON.stringify(capturedStyle, null, 2);
  };
  kindSelect.addEventListener("change", recapture);
  document.getElementById("rfRecapture").addEventListener("click", recapture);

  document.getElementById("rfCancel").addEventListener("click", () => container.remove());
  document.getElementById("rfSave").addEventListener("click", async () => {
    const errEl = document.getElementById("rfError");
    errEl.hidden = true;

    const name = document.getElementById("rfName").value.trim();
    if (!name) { errEl.textContent = "Name is required."; errEl.hidden = false; return; }

    try {
      await Api.updateResult(resId, {
        name,
        description: document.getElementById("rfDescription").value.trim() || undefined,
        style: capturedStyle,
      });
      await reloadCurrentReport();
    } catch (e) {
      errEl.textContent = e.message;
      errEl.hidden = false;
    }
  });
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

// ---------------- Preliminary report preview (rendered maps/charts) ----------------
//
// Renders the whole open report - every section's queries and their
// results - as actual visuals rather than the text-only tree in
// #reportViewer: each result's captured `style.kind` says which live
// view it was ("map"/"sector"/"hazard"/"timeseries"), so its owning
// query's captured filter snapshot is replayed against the same
// analysis endpoints the dashboard itself uses, then rendered with a
// fresh OpenLayers map or Chart.js chart using the captured colors/
// title/legend/chart type. Data is re-fetched every time (never stored
// on the result), so the preview always reflects current data even if
// it has changed since the result was captured.

let previewMapInstances = [];
let previewChartInstances = {};
let previewRenderToken = 0;

function disposePreview() {
  previewMapInstances.forEach(m => { try { m.setTarget(null); } catch (e) { /* already disposed */ } });
  previewMapInstances = [];
  Object.values(previewChartInstances).forEach(c => { try { c.destroy(); } catch (e) { /* already destroyed */ } });
  previewChartInstances = {};
}

// Per-target filter shape for a STORED query snapshot - mirrors app.js's
// currentFilters()/currentHumanFilters()/currentDurationFilters()/
// currentEconomicFilters()/currentRecordsFilters(), but reading from a
// query's persisted `q` fields instead of the live `state`.
function previewFiltersFor(query) {
  const q = query.query || {};
  const target = resolveQueryTarget(q);
  const hips_ids = (q.hips_ids || []).length ? q.hips_ids.join(",") : undefined;
  const geo_ids = (q.geo_ids || []).length ? q.geo_ids.join(",") : undefined;
  const date_from = q.date_from || undefined;
  const date_to = q.date_to || undefined;

  if (target === "human") {
    return {
      humaneff_ids: (q.human_effect_ids || []).length ? q.human_effect_ids.join(",") : undefined,
      hips_ids, geo_ids, date_from, date_to,
    };
  }
  if (target === "sectors") {
    return {
      sector_ids: (q.sector_ids || []).length ? q.sector_ids.join(",") : undefined,
      hips_ids, geo_ids, date_from, date_to,
    };
  }
  if (target === "economic") {
    return { hips_ids, geo_ids, date_from, date_to, currency: q.currency || "usd" };
  }
  if (target === "records" || target === "dsi") {
    return { hips_ids, geo_ids, date_from, date_to };
  }
  // "assets"
  return {
    sector_ids: (q.sector_ids || []).length ? q.sector_ids.join(",") : undefined,
    asset_ids: (q.asset_ids || []).length ? q.asset_ids.join(",") : undefined,
    hips_ids, geo_ids, date_from, date_to,
    metric: q.metric || "total",
  };
}

// Per-(target, result kind) data fetch. Each entry mirrors app.js's own
// *Fetch() dispatch (byGeographyFetch/byHipsFetch/timeseriesFetch/
// geographyDistributionFetch) but keyed off the QUERY's own captured
// hazard_level/geo_level/temporal_bucket (see captureCurrentQuery())
// rather than the live dashboard's `state.*` - a report result replays
// whichever totalization was active when its query was captured,
// regardless of whatever the live dashboard happens to have active now.
// "sector" kind (legacy, no longer offered by RESULT_KINDS - see there)
// has no totals/* equivalent and is kept plain, same as it always was.
const RESULT_DATA_FETCHERS = {
  sectors: {
    map: (f, q) => q.geo_level ? Api.totalsGeographyDuration({ ...f, geo_level: q.geo_level }) : Api.durationByGeography(f),
    hazard: (f, q) => q.hazard_level ? Api.totalsHazardsDuration({ ...f, hazard_level: q.hazard_level }) : Api.durationByHips(f),
    timeseries: (f, q) => q.temporal_bucket ? Api.totalsTemporalDuration({ ...f, temporal_bucket: q.temporal_bucket }) : Api.durationTimeseries(f),
    distribution: (f, q) => Api.geographyDistributionDuration(q.geo_level ? { ...f, geo_level: q.geo_level } : f),
    table: (f, q) => Api.totalsTableDuration(withTableTotalization(f, q)),
  },
  assets: {
    map: (f, q) => q.geo_level ? Api.totalsGeography({ ...f, geo_level: q.geo_level }) : Api.byGeography(f),
    sector: (f) => Api.bySector(f),
    hazard: (f, q) => q.hazard_level ? Api.totalsHazards({ ...f, hazard_level: q.hazard_level }) : Api.byHips(f),
    timeseries: (f, q) => q.temporal_bucket ? Api.totalsTemporal({ ...f, temporal_bucket: q.temporal_bucket }) : Api.timeseries(f),
    distribution: (f, q) => Api.geographyDistribution(q.geo_level ? { ...f, geo_level: q.geo_level } : f),
    table: (f, q) => Api.totalsTable(withTableTotalization(f, q)),
  },
  human: {
    map: (f, q) => q.geo_level ? Api.totalsGeographyHuman({ ...f, geo_level: q.geo_level }) : Api.humanByGeography(f),
    sector: (f) => Api.humanByHumanEffect(f),
    hazard: (f, q) => q.hazard_level ? Api.totalsHazardsHuman({ ...f, hazard_level: q.hazard_level }) : Api.humanByHips(f),
    timeseries: (f, q) => q.temporal_bucket ? Api.totalsTemporalHuman({ ...f, temporal_bucket: q.temporal_bucket }) : Api.humanTimeseries(f),
    distribution: (f, q) => Api.geographyDistributionHuman(q.geo_level ? { ...f, geo_level: q.geo_level } : f),
    table: (f, q) => Api.totalsTableHuman(withTableTotalization(f, q)),
  },
  economic: {
    map: (f, q) => q.geo_level ? Api.totalsGeographyEconomic({ ...f, geo_level: q.geo_level }) : Api.economicByGeography(f),
    hazard: (f, q) => q.hazard_level ? Api.totalsHazardsEconomic({ ...f, hazard_level: q.hazard_level }) : Api.economicByHips(f),
    timeseries: (f, q) => q.temporal_bucket ? Api.totalsTemporalEconomic({ ...f, temporal_bucket: q.temporal_bucket }) : Api.economicTimeseries(f),
    distribution: (f, q) => Api.geographyDistributionEconomic(q.geo_level ? { ...f, geo_level: q.geo_level } : f),
    table: (f, q) => Api.totalsTableEconomic(withTableTotalization(f, q)),
  },
  records: {
    map: (f, q) => q.geo_level ? Api.totalsGeographyRecords({ ...f, geo_level: q.geo_level }) : Api.recordsByGeography(f),
    hazard: (f, q) => q.hazard_level ? Api.totalsHazardsRecords({ ...f, hazard_level: q.hazard_level }) : Api.recordsByHips(f),
    timeseries: (f, q) => q.temporal_bucket ? Api.totalsTemporalRecords({ ...f, temporal_bucket: q.temporal_bucket }) : Api.recordsTimeseries(f),
    distribution: (f, q) => Api.geographyDistributionRecords(q.geo_level ? { ...f, geo_level: q.geo_level } : f),
    table: (f, q) => Api.totalsTableRecords(withTableTotalization(f, q)),
  },
};

// Unlike map/hazard/timeseries (which switch to a wholly different
// totals/* endpoint per dimension), the table endpoint takes all three
// totalization params directly alongside the plain filters - see
// analysis.py's totals_table().
function withTableTotalization(filters, q) {
  return {
    ...filters,
    hazard_level: q.hazard_level || undefined,
    geo_level: q.geo_level || undefined,
    temporal_bucket: q.temporal_bucket || undefined,
  };
}

// "table" doesn't return a chart-shaped row array like every other kind -
// it's the backend's paginated {total_count, columns, rows} shape (same
// as the live dashboard's 4th results card, app.js's refreshResultsTable())
// - callers branch on kind (see renderResultPreview()) rather than on the
// resolved value's own shape.
function fetchResultData(query, kind) {
  const q = query.query || {};
  const target = resolveQueryTarget(q);
  const filters = previewFiltersFor(query);
  const fn = (RESULT_DATA_FETCHERS[target] || {})[kind];
  return fn ? fn(filters, q) : Promise.resolve(kind === "table" ? { total_count: 0, columns: [], rows: [] } : []);
}

// Target-aware value label - "AssetName - Metric" for a single-asset
// "assets" query (mirrors app.js's assetTargetLabel()), the specific
// human-effect indicator's name for a single-indicator "human" query
// (mirrors humanTargetLabel()), a fixed label for the 3 newer targets,
// falling back to the generic metric name otherwise.
function metricLabelFor(query) {
  const q = query.query || {};
  const target = resolveQueryTarget(q);
  if (target === "human") {
    if ((q.human_effect_ids || []).length === 1 && humanEffectTreeControl) {
      const label = findTreeNodeLabel(humanEffectTreeControl.nodes, q.human_effect_ids[0]);
      if (label) return label;
    }
    return HUMAN_METRIC_LABEL;
  }
  if (target === "sectors") {
    if ((q.sector_ids || []).length === 1 && sectorTreeControl) {
      const label = findTreeNodeLabel(sectorTreeControl.nodes, q.sector_ids[0]);
      if (label) return `${label} - Disruption (days)`;
    }
    return "Disruption (days)";
  }
  if (target === "economic") return `Total Economic Damage (${(q.currency || "usd").toUpperCase()})`;
  if (target === "dsi") return "Disaster Severity Index";
  if (target === "records") return "Number of Records"; // legacy
  // "assets"
  return metricLabels[q.metric] || q.metric || "Value";
}

// Standalone, non-interactive choropleth builder for the preview - not
// the shared ChoroplethMap class, since that one wires up a document
// -level tooltip per instance (fine for the single live dashboard map,
// wasteful/leaky for however many map results a report may contain).
function computeBreaksFor(values, n) {
  const clean = values.filter(v => v != null && !isNaN(v)).sort((a, b) => a - b);
  if (clean.length === 0) return new Array(n).fill(0);
  const breaks = [];
  for (let i = 1; i < n; i++) {
    const idx = Math.floor((i / n) * (clean.length - 1));
    breaks.push(clean[idx]);
  }
  breaks.push(clean[clean.length - 1]);
  return breaks;
}

function colorForBreak(value, breaks, colors) {
  if (value == null || isNaN(value)) return "#cccccc";
  for (let i = 0; i < breaks.length; i++) {
    if (value <= breaks[i]) return colors[i];
  }
  return colors[colors.length - 1];
}

function buildPreviewMap(targetEl, rows, geoJsonByGeoId, legendStyle, opts = {}) {
  const colors = (legendStyle && legendStyle.colors && legendStyle.colors.length)
    ? legendStyle.colors : ["#ffffcc", "#c2e699", "#78c679", "#31a354", "#006837"];
  const breaks = computeBreaksFor(rows.map(r => r.value), colors.length);
  const showValueLabels = !!opts.showValueLabels;

  const vectorSource = new ol.source.Vector();
  const format = new ol.format.GeoJSON();
  rows.forEach(row => {
    const geom = geoJsonByGeoId[row.geo_id];
    if (!geom) return;
    const feature = format.readFeature(
      { type: "Feature", geometry: geom, properties: {} },
      { featureProjection: "EPSG:3857", dataProjection: "EPSG:4326" }
    );
    feature.setProperties({ geo_name: row.geo_name, __value: row.value });
    vectorSource.addFeature(feature);
  });

  const vectorLayer = new ol.layer.Vector({
    source: vectorSource,
    style: (feature) => new ol.style.Style({
      fill: new ol.style.Fill({ color: colorForBreak(feature.get("__value"), breaks, colors) + "cc" }),
      stroke: new ol.style.Stroke({ color: "#555", width: 1 }),
      text: showValueLabels && feature.get("__value") != null
        ? new ol.style.Text({
            text: Number(feature.get("__value")).toLocaleString(undefined, { maximumFractionDigits: 2 }),
            font: "11px sans-serif",
            fill: new ol.style.Fill({ color: "#1b1b1b" }),
            stroke: new ol.style.Stroke({ color: "#fff", width: 3 }),
          })
        : undefined,
    }),
  });

  const olMap = new ol.Map({
    target: targetEl,
    layers: [new ol.layer.Tile({ source: new ol.source.OSM() }), vectorLayer],
    view: new ol.View({ center: ol.proj.fromLonLat([0, 0]), zoom: 2 }),
  });

  const extent = vectorSource.getExtent();
  if (vectorSource.getFeatures().length > 0 && extent.every(Number.isFinite)) {
    olMap.getView().fit(extent, { padding: [10, 10, 10, 10], maxZoom: 10 });
  }

  // Hover tooltip, same .ol-tooltip element/positioning the live
  // dashboard's ChoroplethMap uses (map.js's _setupTooltip()) - each
  // preview map gets its own tooltip div since these are short-lived,
  // per-result map instances (see the comment above this function).
  const tooltipEl = document.createElement("div");
  tooltipEl.className = "ol-tooltip";
  tooltipEl.style.display = "none";
  document.body.appendChild(tooltipEl);
  olMap.on("pointermove", (evt) => {
    if (evt.dragging) { tooltipEl.style.display = "none"; return; }
    const feature = olMap.forEachFeatureAtPixel(evt.pixel, f => f);
    if (feature) {
      const val = feature.get("__value");
      tooltipEl.innerHTML = `<strong>${feature.get("geo_name") || "Unknown"}</strong>${val != null ? `<br>${formatMetricValue(val)}` : ""}`;
      tooltipEl.style.display = "block";
      tooltipEl.style.left = (evt.originalEvent.pageX + 12) + "px";
      tooltipEl.style.top = (evt.originalEvent.pageY + 12) + "px";
    } else {
      tooltipEl.style.display = "none";
    }
  });
  olMap.getViewport().addEventListener("mouseout", () => { tooltipEl.style.display = "none"; });
  olMap.once("change:target", () => { if (!olMap.getTarget()) tooltipEl.remove(); });

  return olMap;
}

// Prefers a color captured on the result's style (matched by dataset
// label, falling back to position) and only falls back to the shared
// dashboard palette (via the global `charts` instance) when the result
// didn't capture one - e.g. an older result saved before colors existed.
function colorFromCaptured(capturedStyle, label, i, fallbackPalette) {
  const captured = capturedStyle && Array.isArray(capturedStyle.colors) ? capturedStyle.colors : null;
  if (captured) {
    const match = captured.find(c => c && c.label === label);
    if (match && match.color) return match.color;
    if (captured[i] && captured[i].color) return captured[i].color;
  }
  return fallbackPalette[i % fallbackPalette.length];
}

function buildPreviewChart(canvasEl, kind, rows, metricLabel, capturedStyle) {
  const chartType = (capturedStyle && capturedStyle.chart_type) || ((kind === "hazard" || kind === "scenario_hazard") ? "pie" : (kind === "timeseries" || kind === "scenario_timeseries") ? "line" : "bar");
  const title = (capturedStyle && capturedStyle.title) || null;
  const legendPosition = (capturedStyle && capturedStyle.legend_position) || "bottom";
  const legendDisplay = capturedStyle ? capturedStyle.legend_display !== false : true;

  let config;
  if (kind === "distribution" || kind === "scenario_distribution") {
    // rows: [{label, value}] - the target variable's top-10+Other
    // distribution by geography, same shape/rendering as the live
    // dashboard's 1st results card (charts.js's renderByGeography()) -
    // "scenario_distribution" is the same shape computed from a
    // reference/function instead (see reports.py's run_scenario()).
    const labels = rows.map(r => r.label);
    const palette = charts._palette(labels.length);
    const colors = labels.map((l, i) => l === "Other" ? "#999999" : l === "Not disaggregated" ? "#5c6670" : colorFromCaptured(capturedStyle, l, i, palette));
    config = {
      type: chartType,
      data: { labels, datasets: [{ label: metricLabel, data: rows.map(r => r.value), backgroundColor: colors }] },
      options: {
        responsive: true,
        plugins: { legend: { display: false }, title: { display: !!title, text: title || "" } },
        scales: { x: { ticks: { autoSkip: false, maxRotation: 60, minRotation: 0, font: { size: 9 } } }, y: { beginAtZero: true } },
      },
    };
  } else if (kind === "sector") {
    const sectors = [...new Set(rows.map(r => r.sector))];
    const assets = [...new Set(rows.map(r => r.asset))];
    const palette = charts._palette(assets.length);
    config = {
      type: chartType,
      data: {
        labels: sectors,
        datasets: assets.map((asset, i) => ({
          label: asset,
          data: sectors.map(sec => (rows.find(r => r.sector === sec && r.asset === asset) || {}).value || 0),
          backgroundColor: colorFromCaptured(capturedStyle, asset, i, palette),
        })),
      },
      options: {
        responsive: true,
        plugins: { legend: { display: legendDisplay && assets.length > 1, position: legendPosition }, title: { display: !!title, text: title || "" } },
        scales: { x: { stacked: !!(capturedStyle && capturedStyle.stacked) }, y: { stacked: !!(capturedStyle && capturedStyle.stacked), beginAtZero: true } },
      },
    };
  } else if (kind === "hazard" || kind === "scenario_hazard") {
    // "scenario_hazard": rows already come one-per-linked-query (see
    // run_scenario()), so this aggregation is a no-op there - reusing it
    // just avoids a third near-identical branch.
    const agg = {};
    rows.forEach(r => { agg[r.hips_name] = (agg[r.hips_name] || 0) + (r.value || 0); });
    const labels = Object.keys(agg);
    const palette = charts._palette(labels.length);
    config = {
      type: chartType,
      data: { labels, datasets: [{ data: Object.values(agg), backgroundColor: labels.map((l, i) => colorFromCaptured(capturedStyle, l, i, palette)) }] },
      options: {
        responsive: true,
        plugins: {
          legend: { display: legendDisplay, position: legendPosition, labels: { boxWidth: 10, font: { size: 10 } } },
          title: { display: !!title, text: title || "" },
        },
      },
    };
  } else if (kind === "scenario_chart") {
    // Same per-geography data shape as "scenario_map" (run_scenario()'s
    // "chart" result kind), rendered as a bar/pie comparison instead of
    // a choropleth.
    const labels = rows.map(r => r.geo_name);
    const palette = charts._palette(labels.length);
    config = {
      type: chartType,
      data: { labels, datasets: [{ data: rows.map(r => r.value), backgroundColor: labels.map((l, i) => colorFromCaptured(capturedStyle, l, i, palette)) }] },
      options: {
        responsive: true,
        plugins: {
          legend: { display: legendDisplay, position: legendPosition, labels: { boxWidth: 10, font: { size: 10 } } },
          title: { display: !!title, text: title || "" },
        },
      },
    };
  } else {
    const buckets = [...new Set(rows.map(r => r.bucket))].sort();
    const assets = [...new Set(rows.map(r => r.asset))];
    const palette = charts._palette(assets.length);
    config = {
      type: chartType,
      data: {
        labels: buckets,
        datasets: assets.map((asset, i) => {
          const color = colorFromCaptured(capturedStyle, asset, i, palette);
          return {
            label: asset,
            data: buckets.map(b => (rows.find(r => r.bucket === b && r.asset === asset) || {}).value || 0),
            borderColor: color, backgroundColor: color, tension: 0.25, fill: false,
          };
        }),
      },
      options: {
        responsive: true,
        plugins: { legend: { display: legendDisplay && assets.length > 1, position: legendPosition }, title: { display: !!title, text: title || "" } },
        scales: { y: { beginAtZero: true } },
      },
    };
  }
  return new Chart(canvasEl.getContext("2d"), config);
}

// `sectionLabel` is only passed in infographic mode - it renders as a
// small section-name chip on the card instead of the plain layout's
// section-block wrapper (see renderReportPreview()).
async function renderResultPreview(container, result, query, myToken, sectionLabel) {
  const style = result.style || {};
  const kind = style.kind;

  const box = document.createElement("div");
  box.className = sectionLabel ? "rp-infocard" : "rp-result";
  box.innerHTML = `
    ${sectionLabel ? `<div class="rp-infocard-section">${esc(sectionLabel)}</div>` : ""}
    <div class="rp-result-title">${esc(result.name)}</div>
    ${result.description ? `<div class="rp-result-desc">${esc(result.description)}</div>` : ""}
  `;
  container.appendChild(box);

  if (!kind) {
    box.innerHTML += `<p class="hint">No style captured for this result.</p>`;
    return;
  }

  // "scenario_*" results aren't captured from a live dashboard view -
  // they're produced by integrating a Scenario (see
  // backend/app/routers/reports.py's run_scenario()). Re-running that
  // scenario here (rather than storing its computed values) keeps the
  // same "never store frozen data" principle every other result already
  // follows.
  const isScenario = kind.startsWith("scenario_");

  let rows, scenarioRun = null;
  try {
    if (isScenario) {
      scenarioRun = await Api.runScenario(style.sce_id);
      rows = scenarioRun.rows;
    } else {
      rows = await fetchResultData(query, kind);
    }
  } catch (e) {
    box.innerHTML += `<p class="hint">Could not load data: ${esc(e.message)}</p>`;
    return;
  }
  if (myToken !== previewRenderToken) return;

  // Not a chart-row array like every other kind - the backend's
  // {total_count, columns, rows} table shape (see fetchResultData()) -
  // so it's handled before the generic array-emptiness check below and
  // rendered as a plain HTML table, reusing the live dashboard's own
  // .rt-table/.rt-table-wrap styling (app.js's refreshResultsTable()).
  // "scenario_table" is the same shape computed from a reference/
  // function instead, one row per (query, geography) pair - see
  // reports.py's run_scenario().
  if (kind === "table" || kind === "scenario_table") {
    const { columns = [], rows: tableRows = [] } = rows || {};
    if (!tableRows.length) {
      box.innerHTML += `<p class="hint">No data for the captured filters.</p>`;
      return;
    }
    // a scenario's table: Date, Place, Value, titled by its function and the references used
    const valueLabel = isScenario ? "Value" : metricLabelFor(query);
    const tableEl = document.createElement("div");
    tableEl.className = "rt-table-wrap";
    // the title (function · references) is the result's name unless the author named it
    const missing = scenarioRun && scenarioRun.errors
      ? `<span class="hint" title="${esc(scenarioRun.error || "")}">${scenarioRun.errors} row${scenarioRun.errors === 1 ? "" : "s"} without a value</span>` : "";
    const caption = scenarioRun && (scenarioRun.title !== result.name || missing)
      ? `<caption class="rp-scenario-caption">${scenarioRun.title !== result.name ? esc(scenarioRun.title) : ""} ${missing}</caption>`
      : "";
    tableEl.innerHTML = `
      <table class="rt-table">${caption}
        <thead><tr>${columns.map(c => `<th>${esc(c)}</th>`).join("")}<th>${esc(valueLabel)}</th></tr></thead>
        <tbody>${tableRows.map(r => `<tr>${r.parts.map(p => `<td>${esc(p)}</td>`).join("")}<td>${r.value != null ? Number(r.value).toLocaleString(undefined, { maximumFractionDigits: 2 }) : "—"}</td></tr>`).join("")}</tbody>
      </table>
    `;
    box.appendChild(tableEl);
    // a scenario's table ends with the function and the reference datasets used
    if (scenarioRun && scenarioRun.source) {
      const src = document.createElement("p");
      src.className = "rp-scenario-source";
      src.textContent = scenarioRun.source;
      box.appendChild(src);
    }
    return;
  }

  if (!rows || rows.length === 0) {
    box.innerHTML += `<p class="hint">No data for the captured filters.</p>`;
    return;
  }

  if (kind === "map" || kind === "scenario_map") {
    let filteredRows = rows;
    if (kind === "map") {
      // Never mix series on one choropleth - same rule the live dashboard
      // map follows (see refreshMap() in app.js). Not needed for a
      // scenario result - run_scenario() already returns exactly one
      // value per geography.
      const idField = resolveQueryTarget(query.query || {}) === "human" ? "humaneff_id" : "asset_id";
      const idsPresent = [...new Set(rows.map(r => r[idField]))];
      filteredRows = idsPresent.length ? rows.filter(r => r[idField] === idsPresent[0]) : rows;
    }

    const geoIds = [...new Set(filteredRows.map(r => r.geo_id))];
    const geoJsonByGeoId = geoIds.length ? await Api.geometries(geoIds) : {};
    if (myToken !== previewRenderToken) return;

    const mapEl = document.createElement("div");
    mapEl.className = "rp-preview-map";
    box.appendChild(mapEl);
    previewMapInstances.push(buildPreviewMap(mapEl, filteredRows, geoJsonByGeoId, style.legend));
  } else if (kind === "scenario_value") {
    // A single number for one geography/year - "<function or reference
    // name>: <value>", not a map or chart at all (run_scenario() already
    // returns exactly one row: {label, value}).
    const r = rows[0] || {};
    const valueEl = document.createElement("div");
    valueEl.className = "rp-value-card";
    valueEl.innerHTML = `
      <div class="rp-value-label">${esc(r.label || result.name)}</div>
      <div class="rp-value-number">${r.value != null ? Number(r.value).toLocaleString(undefined, { maximumFractionDigits: 2 }) : "—"}</div>
    `;
    box.appendChild(valueEl);
  } else {
    const canvas = document.createElement("canvas");
    box.appendChild(canvas);
    const metricLabel = isScenario ? (style.title || result.name) : metricLabelFor(query);
    previewChartInstances[result.res_id] = buildPreviewChart(canvas, kind, rows, metricLabel, style);
  }
}

// report_type picks how the whole report renders here - "json" skips
// the live data replay entirely (it's just the stored tree, formatted);
// "infographic" replays the same data as "plain" but into a compact grid
// of cards instead of a linear section-by-section flow.
// Fetches this result's actual data the same way the map/chart preview
// does (fetchResultData()/Api.runScenario() - see renderResultPreview()),
// returning it plain rather than rendering it - the JSON view shows
// real computed output, not just the stored query/style definitions.
// Never throws: a failed fetch shows up as an `error` string in the
// output instead of aborting the whole JSON render.
async function fetchJsonResultData(query, result) {
  const style = result.style || {};
  const kind = style.kind;
  if (!kind) return { error: "No style captured for this result." };
  try {
    return kind.startsWith("scenario_") ? (await Api.runScenario(style.sce_id)).rows : await fetchResultData(query, kind);
  } catch (e) {
    return { error: e.message };
  }
}

// report_type="json" strips every administrative/CRUD id (rep_id,
// sct_id, qry_id, res_id, cit_id, sce_id, scd_id) plus rpsections'
// layout/order columns - none of that is part of the report's actual
// CONTENT, just bookkeeping for editing it - and replaces each
// result's stored style/kind with the real fetched data (see
// fetchJsonResultData() above), so the output is "what this report
// says", not "how it's wired together internally".
async function buildJsonReportOutput(r, myToken) {
  const sections = [];
  for (const sct of r.sections || []) {
    const queries = [];
    for (const qry of sct.queries || []) {
      const results = [];
      for (const res of qry.results || []) {
        results.push({
          name: res.name,
          description: res.description || undefined,
          data: await fetchJsonResultData(qry, res),
        });
        if (myToken !== previewRenderToken) return null;
      }
      queries.push({
        name: qry.name,
        description: qry.description || undefined,
        query: qry.query,
        results,
      });
    }
    const scenarios = (sct.scenarios || []).map(sce => ({
      name: sce.name,
      description: sce.description || undefined,
      reference: sce.detail?.ref_name || undefined,
      function: sce.detail?.fnc_name || undefined,
    }));
    sections.push({
      subtitle: sct.subtitle,
      observation: sct.observation || undefined,
      queries,
      scenarios: scenarios.length ? scenarios : undefined,
    });
  }
  return {
    title: r.title,
    author: r.author,
    summary: r.summary || undefined,
    status: r.status || undefined,
    report_type: r.report_type,
    options: r.options || undefined,
    sections,
    citations: (r.citations || []).map(c => ({ citation: c.citation, url: c.url || undefined })),
  };
}

async function renderJsonReportPreview(body, r, myToken) {
  body.innerHTML = `
    <h3>${esc(r.title)}</h3>
    <div class="rv-meta">by ${esc(r.author)}${r.status ? " · " + esc(r.status) : ""} · JSON presentation</div>
    <p class="hint">Running queries…</p>
  `;
  const output = await buildJsonReportOutput(r, myToken);
  if (myToken !== previewRenderToken || output === null) return;

  body.innerHTML = `
    <h3>${esc(r.title)}</h3>
    <div class="rv-meta">by ${esc(r.author)}${r.status ? " · " + esc(r.status) : ""} · JSON presentation</div>
  `;
  const pre = document.createElement("pre");
  pre.className = "rp-json-block";
  pre.textContent = JSON.stringify(output, null, 2);
  body.appendChild(pre);
}

// "Preliminary Report" only labels an actual report preview - hidden
// for the reference/function detail views and the initial empty state,
// shown whenever a report is what #reportPreviewBody is displaying.
function setReportPreviewTitleVisible(visible) {
  document.getElementById("reportPreviewTitle").hidden = !visible;
}

async function renderReportPreview() {
  const myToken = ++previewRenderToken;
  const body = document.getElementById("reportPreviewBody");
  disposePreview();
  setReportPreviewTitleVisible(!!currentReport);

  if (!currentReport) {
    body.innerHTML = `<p class="hint">Open a report to see its preview here.</p>`;
    return;
  }

  const r = currentReport;

  if (r.report_type === "json") {
    await renderJsonReportPreview(body, r, myToken);
    return;
  }

  body.innerHTML = `
    <h3>${esc(r.title)}</h3>
    <div class="rv-meta">by ${esc(r.author)}${r.status ? " · " + esc(r.status) : ""}</div>
    ${r.summary ? `<div class="rv-summary">${esc(r.summary)}</div>` : ""}
  `;

  const sections = r.sections || [];
  if (!sections.length) {
    body.innerHTML += `<p class="hint">This report has no sections yet.</p>`;
    return;
  }

  const isInfographic = r.report_type === "infographic";
  let gridEl = null;
  if (isInfographic) {
    gridEl = document.createElement("div");
    gridEl.className = "rp-infographic-grid";
    body.appendChild(gridEl);
  }

  for (let i = 0; i < sections.length; i++) {
    if (myToken !== previewRenderToken) return;
    const sct = sections[i];

    let resultContainer;
    if (isInfographic) {
      resultContainer = gridEl;
    } else {
      const sectionEl = document.createElement("div");
      sectionEl.className = "rp-section";
      // Reorder controls live HERE, not in the Report Design tree
      // (renderReportViewer()) - the Preliminary Report is the actual
      // rendered document, so this is where seeing/changing section
      // order is meaningful. Swaps this section's `order` with its
      // neighbor (reports.py's move_section()) and reloads; disabled
      // (not hidden - so the row height/layout stays stable while
      // reordering) at whichever end is already first/last.
      const upBtn = `<button type="button" class="rv-icon-btn" data-action="move-section-up" data-id="${esc(sct.sct_id)}" title="Move up" ${i === 0 ? "disabled" : ""}>&#9650;</button>`;
      const downBtn = `<button type="button" class="rv-icon-btn" data-action="move-section-down" data-id="${esc(sct.sct_id)}" title="Move down" ${i === sections.length - 1 ? "disabled" : ""}>&#9660;</button>`;
      sectionEl.innerHTML = `
        <div class="rv-item-row">
          <h4>${esc(sct.subtitle || sct.sct_id)}</h4>
          <span class="rv-item-actions">${upBtn}${downBtn}</span>
        </div>
        ${sct.observation ? `<div class="rv-obs">${esc(sct.observation)}</div>` : ""}`;
      body.appendChild(sectionEl);
      resultContainer = sectionEl;

      // Direct listeners on these specific (freshly-created, this
      // render only) buttons, not a delegated one on #reportPreviewBody
      // itself - that element persists across renders (only its
      // innerHTML is replaced), so a delegated listener added here
      // would stack a duplicate on every reload.
      const upEl = sectionEl.querySelector('[data-action="move-section-up"]');
      const downEl = sectionEl.querySelector('[data-action="move-section-down"]');
      if (upEl && !upEl.disabled) upEl.addEventListener("click", () => moveSection(sct.sct_id, "up"));
      if (downEl && !downEl.disabled) downEl.addEventListener("click", () => moveSection(sct.sct_id, "down"));
    }

    const sectionLabel = isInfographic ? (sct.subtitle || sct.sct_id) : null;

    for (const qry of sct.queries || []) {
      for (const res of qry.results || []) {
        await renderResultPreview(resultContainer, res, qry, myToken, sectionLabel);
        if (myToken !== previewRenderToken) return;
      }
    }

    if (!isInfographic && (sct.scenarios || []).length) {
      const scWrap = document.createElement("div");
      scWrap.className = "rp-scenarios";
      scWrap.innerHTML = `<div class="rp-scenarios-title">Scenarios</div>` +
        sct.scenarios.map(sce => `<div class="rv-subitem">${esc(sce.name)}${sce.description ? " - " + esc(sce.description) : ""}${scenarioLinkLabel(sce)}</div>`).join("");
      resultContainer.appendChild(scWrap);
    }
  }

  if (myToken !== previewRenderToken) return;

  // Citations, if any, always LAST - a bibliography belongs at the end
  // of the report regardless of report_type (infographic's grid is for
  // visual result tiles; citations are plain text, so they render as
  // their own block after it rather than joining the grid). Read-only
  // here (no edit/delete) - Citations are managed from the Report
  // Design tree (renderReportViewer()); this is only a preview.
  // the automatic ones (methodology, database and the queries' periods, scenarios' functions and
  // references) first, then the author's
  const citations = [...(r.auto_citations || []), ...(r.citations || [])];
  if (citations.length) {
    const citeEl = document.createElement("div");
    citeEl.className = "rp-section rp-citations";
    citeEl.innerHTML = `<h4>Citations</h4><ul class="rp-citation-list">` +
      citations.map(cit => `<li>${esc(cit.citation)}${cit.url ? ` - <a href="${esc(cit.url)}" target="_blank" rel="noopener">${esc(cit.url)}</a>` : ""}</li>`).join("") + `</ul>`;
    body.appendChild(citeEl);
  }
}

// ---------------- Share ----------------
//
// A "share" link just points at this same dashboard with ?report=<id> -
// openLastUsedReport() checks that param (ahead of the remembered
// last-opened report) whenever Reports mode is entered, so opening the
// link drops the recipient straight into this report.
async function copyShareLink(repId) {
  const url = new URL(window.location.href);
  url.search = "";
  url.searchParams.set("report", repId);
  const text = url.toString();
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
  }
}

// ---------------- References ----------------
//
// Reference datasets (metadata, CSV import, thematic map, top values) are
// their own module, served by the Reference service at /ref/ui and embedded
// here (decision 6). Same origin through dix-dash, so it shares this page's
// token. It takes both report panels while shown (references-mode).

function showReferencesView() {
  setActiveMenuBtn("newReferenceBtn");
  document.getElementById("reportsLayout").classList.add("references-mode");
  setReportPreviewTitleVisible(false);
  disposePreview();
  const params = new URLSearchParams({ embed: "1" });
  if (state.reg_id) params.set("reg_id", firstRegion());
  // built as an element: in innerHTML, "&reg_id" would be read as the &reg; entity
  const frame = Object.assign(document.createElement("iframe"), {
    className: "ref-module-frame", title: "Reference datasets", src: `/ref/ui/?${params}`,
  });
  document.getElementById("reportPreviewBody").replaceChildren(frame);
}

function renderFunctionDetail(fn) {
  disposePreview();
  document.getElementById("reportPreviewBody").innerHTML = `
    <div class="rv-item-row">
      <h3>${esc(fn.name)}</h3>
      <span class="fn-ops">
        <button type="button" class="rv-add-btn" id="editFunctionBtn">Edit</button>
        <button type="button" class="rv-add-btn" id="copyFunctionBtn" title="A new function starting from this one's formula">Duplicate as new</button>
        <button type="button" class="rv-add-btn" id="deleteFunctionBtn">Delete</button>
      </span>
    </div>
    <div class="rv-meta">Function${fn.author ? " · " + esc(fn.author) : ""}${fn.citation ? " · " + esc(fn.citation) : ""}</div>
    ${fn.description ? `<div class="rv-summary">${esc(fn.description)}</div>` : ""}
    <div class="rv-error" id="fnOpError" hidden></div>
    <pre class="rp-json-block">${esc(JSON.stringify(fn, null, 2))}</pre>
  `;
  const formulaCopy = () => (fn.formula && Object.keys(fn.formula).length) ? JSON.parse(JSON.stringify(fn.formula)) : null;
  document.getElementById("editFunctionBtn").addEventListener("click", () => {
    pendingFunctionFormula = formulaCopy();
    showNewFunctionForm({
      name: fn.name, description: fn.description, citation: fn.citation, author: fn.author,
      editingFncId: fn.fnc_id,
    });
  });
  // a new function (new id) from this one: same formula, description and citation, to adapt
  document.getElementById("copyFunctionBtn").addEventListener("click", () => {
    pendingFunctionFormula = formulaCopy();
    showNewFunctionForm({ name: `${fn.name} (copy)`, description: fn.description, citation: fn.citation, author: fn.author });
  });
  document.getElementById("deleteFunctionBtn").addEventListener("click", async () => {
    if (!window.confirm(`Delete the function "${fn.name}"? This cannot be undone.`)) return;
    const errEl = document.getElementById("fnOpError");
    try {
      await Api.deleteFunction(fn.fnc_id);
      await showFunctionsView();
    } catch (e) {
      // 409: a scenario still uses it
      errEl.textContent = e.message;
      errEl.hidden = false;
    }
  });
}

function selectListItem(el) {
  viewerEl().querySelectorAll(".rv-list-item.active").forEach(e => e.classList.remove("active"));
  el.classList.add("active");
}

// ---------------- Functions ----------------

async function showFunctionsView() {
  setActiveMenuBtn("newFunctionBtn");
  const fns = await Api.listFunctions();
  let html = `<div class="rv-item-row"><h3>Functions</h3>
    <button type="button" class="rv-add-btn" id="fnNewBtn">+ New Function</button></div>`;
  html += fns.length
    ? fns.map(f => `<div class="rv-list-item" data-fnc-id="${esc(f.fnc_id)}"><div class="rv-list-title">${esc(f.name)}</div><div class="rv-list-sub">${esc(f.author || "")}</div></div>`).join("")
    : `<p class="hint">No functions yet.</p>`;
  viewerEl().innerHTML = html;

  setReportPreviewTitleVisible(false);
  disposePreview();
  document.getElementById("reportPreviewBody").innerHTML = fns.length
    ? `<p class="hint">Click a function on the left to see its details here.</p>`
    : `<p class="hint">No functions yet.</p>`;

  viewerEl().querySelectorAll(".rv-list-item[data-fnc-id]").forEach(el => {
    el.addEventListener("click", () => {
      selectListItem(el);
      const fn = fns.find(f => f.fnc_id === el.dataset.fncId);
      // the list has no formula: the detail (and Edit / Duplicate) need the function's own
      if (fn) Api.getFunction(fn.fnc_id).then(full => renderFunctionDetail({ ...fn, ...full }))
        .catch(() => renderFunctionDetail(fn));
    });
  });
  document.getElementById("fnNewBtn").addEventListener("click", () => {
    pendingFunctionFormula = null;
    showNewFunctionForm();
  });

  showNewFunctionForm();
}

// ---------------- New Function + formula builder wizard ----------------
//
// A function's `formula` isn't hand-typed as raw JSON - it's built
// step by step (inputs -> lookups -> intermediateMetrics ->
// finalCalculations, matching the real functions already in this
// database - see backend/app/formula_eval.py's module docstring for
// the confirmed shape) then tried against dummy data before saving,
// via backend/app/formula_eval.py's sandboxed evaluator (never eval()/
// exec() on the stored expression text).
//
// pendingFunctionFormula holds the in-progress formula while the
// wizard (rendered in #reportPreviewBody) runs; the New Function form
// itself (in #reportViewer) only shows a status line + "Build/Edit
// formula" button, and only actually POSTs once Save is clicked there.
let pendingFunctionFormula = null;

const FORMULA_STAGES = [
  { key: "inputs", label: "Inputs" },
  { key: "lookups", label: "Lookups" },
  { key: "intermediateMetrics", label: "Intermediate Metrics" },
  { key: "finalCalculations", label: "Final Calculations" },
];

// The system manages these, not the user - one click adds the right
// $ARG()/system.currentYear expression under a fixed key. Matched back
// against a stored value (not the local key name, since existing
// functions use different key names for the same standard argument -
// e.g. "Economic Damage" stores year under "temporalId") so edits of
// existing functions still recognize them.
const STANDARD_INPUTS = [
  { key: "year", label: "Year", expr: "@($ARG('year'))" },
  { key: "geoid", label: "Geography (geoid)", expr: "@($ARG('geoid'))" },
  { key: "currentYear", label: "Current year (system)", expr: "@(system.currentYear)" },
];

function isValidIdentifier(str) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(str);
}

// Every key in a formula is proposed by the system, never free-typed -
// derived from whatever name-like thing is on hand (an argument name,
// a reference's name) and de-duplicated against the stage's existing
// keys (foo, foo2, foo3, ...).
function camelCase(str) {
  const cleaned = String(str || "")
    .replace(/[^A-Za-z0-9]+(.)/g, (_, chr) => chr.toUpperCase())
    .replace(/[^A-Za-z0-9]/g, "");
  const trimmed = cleaned.replace(/^[^A-Za-z]+/, "");
  if (!trimmed) return "value";
  return trimmed[0].toLowerCase() + trimmed.slice(1);
}

function proposeKey(base, existingKeys) {
  const candidate = camelCase(base);
  if (!existingKeys.includes(candidate)) return candidate;
  let i = 2;
  while (existingKeys.includes(`${candidate}${i}`)) i++;
  return `${candidate}${i}`;
}

function showNewFunctionForm(draft) {
  const existing = viewerEl().querySelector(".rv-form");
  if (existing) existing.remove();

  const editingFncId = draft && draft.editingFncId;
  const stageCount = pendingFunctionFormula ? Object.keys(pendingFunctionFormula).length : 0;

  const container = document.createElement("div");
  container.className = "rv-form";
  container.innerHTML = `
    <strong>${editingFncId ? "Edit Function" : "New Function"}</strong>
    <label>Name *</label>
    <input type="text" id="fnName" value="${esc(draft && draft.name || "")}">
    <label>Description</label>
    <textarea id="fnDescription">${esc(draft && draft.description || "")}</textarea>
    <label>Citation *</label>
    <input type="text" id="fnCitation" value="${esc(draft && draft.citation || "")}">
    <label>Author</label>
    <input type="text" id="fnAuthor" value="${esc(draft && draft.author || "")}">

    <label>Formula</label>
    <p class="hint" id="fnFormulaStatus">${stageCount ? `Built - ${stageCount} stage(s) defined.` : "Not built yet - a function with no formula just stores name/citation (like a placeholder)."}</p>
    <button type="button" class="rv-add-btn" id="fnBuildFormulaBtn">${stageCount ? "Edit formula" : "Build formula (step by step)"}</button>
    ${stageCount ? `<pre class="rp-json-block fw-preview">${esc(JSON.stringify(pendingFunctionFormula, null, 2))}</pre>` : ""}

    <div class="rv-error" id="fnError" hidden></div>
    <div class="rv-form-actions">
      <button type="button" class="rv-save" id="fnSave">${editingFncId ? "Update" : "Save"}</button>
      <button type="button" class="rv-cancel" id="fnCancel">Cancel</button>
    </div>
  `;
  viewerEl().appendChild(container);
  container.scrollIntoView({ behavior: "smooth", block: "nearest" });

  document.getElementById("fnBuildFormulaBtn").addEventListener("click", () => {
    const fnDraft = {
      name: document.getElementById("fnName").value,
      description: document.getElementById("fnDescription").value,
      citation: document.getElementById("fnCitation").value,
      author: document.getElementById("fnAuthor").value,
      editingFncId,
    };
    // Deep-cloned, not the live object - so editing-then-cancelling
    // doesn't leak partial changes back into pendingFunctionFormula;
    // only reaching "Use this formula" commits the edit.
    const isNew = !pendingFunctionFormula;
    const formulaDraft = pendingFunctionFormula ? JSON.parse(JSON.stringify(pendingFunctionFormula)) : {};
    // Year/geography are set up automatically for a brand-new formula -
    // "we always manage year and geoid" - but never forced onto an
    // existing formula that deliberately omits them.
    if (isNew) {
      formulaDraft.inputs = { year: "@($ARG('year'))", geoid: "@($ARG('geoid'))" };
    }
    showFormulaStage(0, formulaDraft, fnDraft);
  });

  document.getElementById("fnCancel").addEventListener("click", () => {
    pendingFunctionFormula = null;
    container.remove();
  });
  document.getElementById("fnSave").addEventListener("click", async () => {
    const errEl = document.getElementById("fnError");
    errEl.hidden = true;
    const name = document.getElementById("fnName").value.trim();
    const citation = document.getElementById("fnCitation").value.trim();
    if (!name) { errEl.textContent = "Name is required."; errEl.hidden = false; return; }
    if (!citation) { errEl.textContent = "Citation is required."; errEl.hidden = false; return; }
    const payload = {
      name,
      description: document.getElementById("fnDescription").value.trim() || undefined,
      citation,
      author: document.getElementById("fnAuthor").value.trim() || undefined,
      formula: pendingFunctionFormula || {},
    };
    try {
      if (editingFncId) await Api.updateFunction(editingFncId, payload);
      else await Api.createFunction(payload);
      pendingFunctionFormula = null;
      await showFunctionsView();
    } catch (e) {
      errEl.textContent = e.message;
      errEl.hidden = false;
    }
  });
}

function formulaWizardBody() {
  disposePreview();
  setReportPreviewTitleVisible(false);
  return document.getElementById("reportPreviewBody");
}

// Shown at every wizard step, under the Back/Next row - the full
// formula built so far (all stages, not only the current one).
function formulaPreviewHtml(formulaDraft) {
  return `
    <p class="rp-detail-subheading">Preliminary formula (JSON)</p>
    <pre class="rp-json-block fw-preview" id="fwPreview">${esc(JSON.stringify(formulaDraft, null, 2))}</pre>
  `;
}

function refreshFormulaPreview(formulaDraft) {
  const el = document.getElementById("fwPreview");
  if (el) el.textContent = JSON.stringify(formulaDraft, null, 2);
}

function showFormulaStage(stageIdx, formulaDraft, fnDraft) {
  const stageKey = FORMULA_STAGES[stageIdx].key;
  if (stageKey === "inputs") showInputsStage(stageIdx, formulaDraft, fnDraft);
  else if (stageKey === "lookups") showLookupsStage(stageIdx, formulaDraft, fnDraft);
  else showCalcStage(stageIdx, formulaDraft, fnDraft);
}

// ---- Stage 1: Inputs - a pick-list, not typed $ARG() syntax ----

function showInputsStage(stageIdx, formulaDraft, fnDraft) {
  const entries = formulaDraft.inputs || (formulaDraft.inputs = {});

  const entryLabel = (key, expr) => {
    const std = STANDARD_INPUTS.find(s => s.expr === expr);
    if (std) return `${key === std.key ? "" : key + " - "}${std.label}`;
    const m = typeof expr === "string" && /\$ARG\('([^']+)'\)/.exec(expr);
    return m ? `${key} (from argument '${m[1]}')` : `${key} = ${esc(JSON.stringify(expr))}`;
  };

  const body = formulaWizardBody();
  const renderEntries = () => Object.entries(entries).map(([k, v]) => `
    <div class="fw-entry-row" data-key="${esc(k)}">
      <span class="fw-entry-value">${esc(entryLabel(k, v))}</span>
      <button type="button" class="rv-icon-btn fw-remove-entry" data-key="${esc(k)}" title="Remove">&#128465;</button>
    </div>
  `).join("") || `<p class="hint">No inputs yet.</p>`;

  body.innerHTML = `
    <h3>Build Formula - Step ${stageIdx + 1} of ${FORMULA_STAGES.length}: Inputs</h3>
    <p class="hint">What this function needs from the calling record. Year and geography are set up automatically for a new formula since almost every function needs them - add a custom input only if this function also needs a specific value (e.g. an economic loss amount).</p>
    <div id="fwEntries">${renderEntries()}</div>

    <div class="fw-quickadd-row">
      ${STANDARD_INPUTS.map(s => `<button type="button" class="rv-add-btn fw-quickadd" data-std-key="${esc(s.key)}">+ ${esc(s.label)}</button>`).join("")}
    </div>

    <div class="rv-form">
      <label>Custom input - argument to pull from the calling record</label>
      <input type="text" id="fwCustomArg" placeholder="e.g. economic">
      <p class="hint" id="fwCustomKeyPreview">&nbsp;</p>
      <div class="rv-error" id="fwEntryError" hidden></div>
      <button type="button" class="rv-add-btn" id="fwAddCustom">+ Add custom input</button>
    </div>

    <div class="rv-form-actions">
      <button type="button" class="rv-cancel" id="fwBack">Cancel</button>
      <button type="button" class="rv-save" id="fwNext">Next</button>
    </div>
    ${formulaPreviewHtml(formulaDraft)}
  `;

  const refresh = () => { document.getElementById("fwEntries").innerHTML = renderEntries(); wireRemove(); refreshFormulaPreview(formulaDraft); };
  const wireRemove = () => {
    body.querySelectorAll(".fw-remove-entry").forEach(btn => {
      btn.addEventListener("click", () => { delete entries[btn.dataset.key]; refresh(); });
    });
  };
  wireRemove();

  body.querySelectorAll(".fw-quickadd").forEach(btn => {
    btn.addEventListener("click", () => {
      const std = STANDARD_INPUTS.find(s => s.key === btn.dataset.stdKey);
      entries[std.key] = std.expr;
      refresh();
    });
  });

  const argInput = document.getElementById("fwCustomArg");
  const keyPreview = document.getElementById("fwCustomKeyPreview");
  argInput.addEventListener("input", () => {
    const argName = argInput.value.trim();
    keyPreview.textContent = argName && isValidIdentifier(argName)
      ? `Will be stored as: ${proposeKey(argName, Object.keys(entries))}`
      : " ";
  });

  document.getElementById("fwAddCustom").addEventListener("click", () => {
    const errEl = document.getElementById("fwEntryError");
    errEl.hidden = true;
    const argName = argInput.value.trim();
    if (!argName || !isValidIdentifier(argName)) { errEl.textContent = "Argument is required and must start with a letter (letters, numbers, underscore only)."; errEl.hidden = false; return; }
    const key = proposeKey(argName, Object.keys(entries));
    entries[key] = `@($ARG('${argName}'))`;
    argInput.value = "";
    keyPreview.textContent = " ";
    refresh();
  });

  document.getElementById("fwBack").addEventListener("click", () => showNewFunctionForm(fnDraft));
  document.getElementById("fwNext").addEventListener("click", () => showFormulaStage(stageIdx + 1, formulaDraft, fnDraft));
}

// ---- Stage 2: Lookups - connect to a Reference, year/geoid auto-wired ----

// The reference datasets classified by type (Exposure, Vulnerability, Economic, Geographic, then any
// other), one <optgroup> each, by name inside it.
const REFTYPE_ORDER = ["exposure", "vulnerability", "economic", "geographic"];
function refsByTypeOptions(refs) {
  const groups = new Map();
  refs.forEach(r => {
    const t = r.reftype || "other";
    if (!groups.has(t)) groups.set(t, []);
    groups.get(t).push(r);
  });
  const rank = t => (REFTYPE_ORDER.indexOf(t) + 1) || REFTYPE_ORDER.length + 1;
  return [...groups].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b)).map(([t, list]) => `
    <optgroup label="${esc(t.charAt(0).toUpperCase() + t.slice(1))} (${list.length})">${list
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))
      .map(r => `<option value="${esc(r.ref_id)}" data-name="${esc(r.name)}">${esc(r.name)}</option>`).join("")}
    </optgroup>`).join("");
}

async function showLookupsStage(stageIdx, formulaDraft, fnDraft) {
  const entries = formulaDraft.lookups || (formulaDraft.lookups = {});
  const inputKeys = Object.keys(formulaDraft.inputs || {});

  const body = formulaWizardBody();
  body.innerHTML = `<p class="hint">Loading references…</p>`;
  let refs = [];
  try { refs = await Api.listReferences(); } catch (e) { /* proceed with an empty list */ }

  const renderEntries = () => Object.entries(entries).map(([k, v]) => `
    <div class="fw-entry-row" data-key="${esc(k)}">
      <code>${esc(k)}</code>
      <span class="fw-entry-value">${esc(typeof v === "string" ? v : JSON.stringify(v))}</span>
      <button type="button" class="rv-icon-btn fw-remove-entry" data-key="${esc(k)}" title="Remove">&#128465;</button>
    </div>
  `).join("") || `<p class="hint">No lookups yet.</p>`;

  const keyOptions = (preferKey) => inputKeys.map(k => `<option value="${esc(k)}" ${k === preferKey ? "selected" : ""}>${esc(k)}</option>`).join("");

  body.innerHTML = `
    <h3>Build Formula - Step ${stageIdx + 1} of ${FORMULA_STAGES.length}: Lookups</h3>
    <p class="hint">Pull a value from one of your References, automatically connected to this function's year/geography inputs.</p>
    <div id="fwEntries">${renderEntries()}</div>

    <div class="rv-form">
      <div class="mode-toggle">
        <button type="button" id="fwModeRef" class="mode-toggle-btn active">From a Reference</button>
        <button type="button" id="fwModeStatic" class="mode-toggle-btn">Static value (JSON)</button>
      </div>

      <div id="fwRefFields">
        ${!inputKeys.length ? `<p class="hint">No inputs defined yet - go back and add Year/Geography first.</p>` : ""}
        ${!refs.length ? `<p class="hint">No references yet - create one from the References menu first.</p>` : `
          <label>Reference</label>
          <select id="fwLookupRef">${refsByTypeOptions(refs)}</select>
          <label>Geography input</label>
          <select id="fwLookupGeoKey">${keyOptions("geoid")}</select>
          <label>Year input</label>
          <select id="fwLookupYearKey">${keyOptions("year")}</select>
          <label><input type="checkbox" id="fwLookupRange"> Use a year range (time series, e.g. inflation history)</label>
          <div id="fwLookupRangeFields" hidden>
            <label>To year input</label>
            <select id="fwLookupYearEndKey">${keyOptions("currentYear")}</select>
          </div>
        `}
      </div>
      <div id="fwStaticFields" hidden>
        <label>Value (JSON)</label>
        <textarea id="fwLookupStatic" placeholder='e.g. {"sq_m": {"toM2": 1}}'></textarea>
      </div>
      <p class="hint" id="fwLookupKeyPreview">&nbsp;</p>

      <div class="rv-error" id="fwEntryError" hidden></div>
      <button type="button" class="rv-add-btn" id="fwAddEntry">+ Add lookup</button>
    </div>

    <div class="rv-form-actions">
      <button type="button" class="rv-cancel" id="fwBack">Back</button>
      <button type="button" class="rv-save" id="fwNext">Next</button>
    </div>
    ${formulaPreviewHtml(formulaDraft)}
  `;

  const refresh = () => { document.getElementById("fwEntries").innerHTML = renderEntries(); wireRemove(); refreshFormulaPreview(formulaDraft); };
  const wireRemove = () => {
    body.querySelectorAll(".fw-remove-entry").forEach(btn => {
      btn.addEventListener("click", () => { delete entries[btn.dataset.key]; refresh(); });
    });
  };
  wireRemove();

  const keyPreview = document.getElementById("fwLookupKeyPreview");
  const refSelectEl = document.getElementById("fwLookupRef");
  const updateKeyPreview = () => {
    const isStatic = !document.getElementById("fwStaticFields").hidden;
    if (isStatic) {
      keyPreview.textContent = `Will be stored as: ${proposeKey("table", Object.keys(entries))}`;
    } else if (refSelectEl) {
      const opt = refSelectEl.selectedOptions[0];
      keyPreview.textContent = opt ? `Will be stored as: ${proposeKey(opt.dataset.name, Object.keys(entries))}` : " ";
    } else {
      keyPreview.textContent = " ";
    }
  };
  updateKeyPreview();
  if (refSelectEl) refSelectEl.addEventListener("change", updateKeyPreview);

  document.getElementById("fwModeRef").addEventListener("click", () => {
    document.getElementById("fwModeRef").classList.add("active");
    document.getElementById("fwModeStatic").classList.remove("active");
    document.getElementById("fwRefFields").hidden = false;
    document.getElementById("fwStaticFields").hidden = true;
    updateKeyPreview();
  });
  document.getElementById("fwModeStatic").addEventListener("click", () => {
    document.getElementById("fwModeStatic").classList.add("active");
    document.getElementById("fwModeRef").classList.remove("active");
    document.getElementById("fwStaticFields").hidden = false;
    document.getElementById("fwRefFields").hidden = true;
    updateKeyPreview();
  });

  const rangeCheckbox = document.getElementById("fwLookupRange");
  if (rangeCheckbox) {
    rangeCheckbox.addEventListener("change", () => {
      document.getElementById("fwLookupRangeFields").hidden = !rangeCheckbox.checked;
    });
  }

  document.getElementById("fwAddEntry").addEventListener("click", () => {
    const errEl = document.getElementById("fwEntryError");
    errEl.hidden = true;

    const isStatic = !document.getElementById("fwStaticFields").hidden;
    if (isStatic) {
      const raw = document.getElementById("fwLookupStatic").value.trim();
      if (!raw) { errEl.textContent = "Value is required."; errEl.hidden = false; return; }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (e) {
        errEl.textContent = "Value must be valid JSON.";
        errEl.hidden = false;
        return;
      }
      entries[proposeKey("table", Object.keys(entries))] = parsed;
      document.getElementById("fwLookupStatic").value = "";
    } else {
      const refSelect = document.getElementById("fwLookupRef");
      if (!refSelect) { errEl.textContent = "Create a Reference first."; errEl.hidden = false; return; }
      const refId = refSelect.value.replace(/'/g, "");
      const key = proposeKey(refSelect.selectedOptions[0].dataset.name, Object.keys(entries));
      const geoKey = document.getElementById("fwLookupGeoKey").value;
      const yearKey = document.getElementById("fwLookupYearKey").value;
      if (document.getElementById("fwLookupRange").checked) {
        const yearEndKey = document.getElementById("fwLookupYearEndKey").value;
        entries[key] = `@($REF('${refId}', inputs.${geoKey}, [inputs.${yearKey}..inputs.${yearEndKey}]))`;
      } else {
        entries[key] = `@($REF('${refId}', inputs.${geoKey}, inputs.${yearKey}))`;
      }
    }

    refresh();
    updateKeyPreview();
  });

  document.getElementById("fwBack").addEventListener("click", () => showFormulaStage(stageIdx - 1, formulaDraft, fnDraft));
  document.getElementById("fwNext").addEventListener("click", () => showFormulaStage(stageIdx + 1, formulaDraft, fnDraft));
}

// ---- Stages 3-4: Intermediate Metrics / Final Calculations - a math/
// logic "keyboard" plus clickable variable chips, not typed dotted
// paths or operator syntax. ----

const FW_MATH_OPS = [
  { label: "+", insert: " + " }, { label: "−", insert: " - " },
  { label: "×", insert: " * " }, { label: "÷", insert: " / " },
  { label: "^", insert: " ** " }, { label: "(", insert: "(" }, { label: ")", insert: ")" },
];
const FW_LOGIC_OPS = [
  { label: "=", insert: " == " }, { label: "≠", insert: " != " },
  { label: "<", insert: " < " }, { label: ">", insert: " > " },
  { label: "≤", insert: " <= " }, { label: "≥", insert: " >= " },
  { label: "AND", insert: " and " }, { label: "OR", insert: " or " },
];
const FW_FUNC_OPS = [
  { label: "avg( )", insert: "avg()" }, { label: "sum( )", insert: "sum()" },
  { label: "min( )", insert: "min()" }, { label: "max( )", insert: "max()" },
  { label: "abs( )", insert: "abs()" }, { label: "round( )", insert: "round()" },
];

function collectAvailableVars(formulaDraft, uptoStageIdx) {
  const vars = [];
  for (let i = 0; i < uptoStageIdx; i++) {
    const stageKey = FORMULA_STAGES[i].key;
    Object.keys(formulaDraft[stageKey] || {}).forEach(k => vars.push(`${stageKey}.${k}`));
  }
  return vars;
}

function insertAtCursor(textarea, text) {
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? textarea.value.length;
  textarea.value = textarea.value.slice(0, start) + text + textarea.value.slice(end);
  const newPos = start + text.length;
  textarea.focus();
  textarea.setSelectionRange(newPos, newPos);
}

// Auto-numbered base name proposed for a new calculation entry - there's
// no source name to derive from (unlike inputs/lookups), so it's just
// "metric"/"result" + the next free number.
const CALC_KEY_BASE = { intermediateMetrics: "metric", finalCalculations: "result" };

function showCalcStage(stageIdx, formulaDraft, fnDraft) {
  const stageKey = FORMULA_STAGES[stageIdx].key;
  const stage = FORMULA_STAGES[stageIdx];
  const entries = formulaDraft[stageKey] || (formulaDraft[stageKey] = {});
  const availableVars = collectAvailableVars(formulaDraft, stageIdx);

  const body = formulaWizardBody();
  const renderEntries = () => Object.entries(entries).map(([k, v]) => `
    <div class="fw-entry-row" data-key="${esc(k)}">
      <code>${esc(k)}</code>
      <span class="fw-entry-value">${esc(typeof v === "string" ? v.replace(/^@\(|\)$/g, "") : JSON.stringify(v))}</span>
      <button type="button" class="rv-icon-btn fw-remove-entry" data-key="${esc(k)}" title="Remove">&#128465;</button>
    </div>
  `).join("") || `<p class="hint">No entries yet.</p>`;

  body.innerHTML = `
    <h3>Build Formula - Step ${stageIdx + 1} of ${FORMULA_STAGES.length}: ${esc(stage.label)}</h3>
    <p class="hint">Build an expression by clicking variables and operators below - numbers can be typed directly.</p>
    <div id="fwEntries">${renderEntries()}</div>

    <div class="rv-form">
      <p class="hint" id="fwCalcKeyPreview">Will be stored as: ${esc(proposeKey(CALC_KEY_BASE[stageKey], Object.keys(entries)))}</p>

      <label>Available variables</label>
      <div class="fw-chip-row">
        ${availableVars.length ? availableVars.map(v => `<button type="button" class="fw-chip" data-insert="${esc(v)}">${esc(v)}</button>`).join("") : `<span class="hint">None yet - go back and add inputs/lookups first.</span>`}
      </div>

      <label>Operators</label>
      <div class="fw-op-keyboard">${FW_MATH_OPS.map(o => `<button type="button" class="fw-op-btn" data-insert="${esc(o.insert)}">${esc(o.label)}</button>`).join("")}</div>
      <div class="fw-op-keyboard">${FW_LOGIC_OPS.map(o => `<button type="button" class="fw-op-btn" data-insert="${esc(o.insert)}">${esc(o.label)}</button>`).join("")}</div>
      <div class="fw-op-keyboard">${FW_FUNC_OPS.map(o => `<button type="button" class="fw-op-btn" data-insert="${esc(o.insert)}">${esc(o.label)}</button>`).join("")}</div>

      <label>Expression</label>
      <textarea id="fwCalcExpr" rows="2" placeholder="Click variables/operators above, or type a number"></textarea>

      <div class="rv-error" id="fwEntryError" hidden></div>
      <button type="button" class="rv-add-btn" id="fwAddEntry">+ Add</button>
    </div>

    <div class="rv-form-actions">
      <button type="button" class="rv-cancel" id="fwBack">Back</button>
      <button type="button" class="rv-save" id="fwNext">${stageIdx < FORMULA_STAGES.length - 1 ? "Next" : "Next: test formula"}</button>
    </div>
    ${formulaPreviewHtml(formulaDraft)}
  `;

  const refresh = () => { document.getElementById("fwEntries").innerHTML = renderEntries(); wireRemove(); refreshFormulaPreview(formulaDraft); };
  const wireRemove = () => {
    body.querySelectorAll(".fw-remove-entry").forEach(btn => {
      btn.addEventListener("click", () => { delete entries[btn.dataset.key]; refresh(); });
    });
  };
  wireRemove();

  const exprBox = document.getElementById("fwCalcExpr");
  body.querySelectorAll(".fw-chip, .fw-op-btn").forEach(btn => {
    btn.addEventListener("click", () => insertAtCursor(exprBox, btn.dataset.insert));
  });

  document.getElementById("fwAddEntry").addEventListener("click", () => {
    const errEl = document.getElementById("fwEntryError");
    errEl.hidden = true;
    const expr = exprBox.value.trim();
    if (!expr) { errEl.textContent = "Expression is required."; errEl.hidden = false; return; }
    const key = proposeKey(CALC_KEY_BASE[stageKey], Object.keys(entries));
    entries[key] = `@(${expr})`;
    exprBox.value = "";
    refresh();
    document.getElementById("fwCalcKeyPreview").textContent = `Will be stored as: ${proposeKey(CALC_KEY_BASE[stageKey], Object.keys(entries))}`;
  });

  document.getElementById("fwBack").addEventListener("click", () => showFormulaStage(stageIdx - 1, formulaDraft, fnDraft));
  document.getElementById("fwNext").addEventListener("click", () => {
    if (stageIdx < FORMULA_STAGES.length - 1) showFormulaStage(stageIdx + 1, formulaDraft, fnDraft);
    else showFormulaWizardTest(formulaDraft, fnDraft);
  });
}

function parseDummyValue(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch (e) { return trimmed; }
}

// Auto-detects which $ARG()/$REF() identifiers the built formula
// actually uses (scanning every expression string across all stages),
// so the test stage only asks for dummy values the formula needs.
function scanFormulaIdentifiers(formulaDraft) {
  const argKeys = new Set();
  const refIds = new Set();
  Object.values(formulaDraft).forEach(stage => {
    if (!stage || typeof stage !== "object") return;
    Object.values(stage).forEach(v => {
      if (typeof v !== "string") return;
      [...v.matchAll(/\$ARG\('([^']+)'\)/g)].forEach(m => argKeys.add(m[1]));
      [...v.matchAll(/\$REF\('([^']+)'/g)].forEach(m => refIds.add(m[1]));
    });
  });
  return { argKeys: [...argKeys], refIds: [...refIds] };
}

function showFormulaWizardTest(formulaDraft, fnDraft) {
  const { argKeys, refIds } = scanFormulaIdentifiers(formulaDraft);

  const body = formulaWizardBody();
  body.innerHTML = `
    <h3>Test Formula (dummy data)</h3>
    <p class="hint">Try the formula against made-up values before saving. $REF() values are stubbed by reference id alone - one dummy value stands in for every call to that reference, regardless of the geo/year arguments used.</p>
    <div class="rv-form">
      ${argKeys.length ? `<label>Arguments ($ARG)</label>` + argKeys.map(k => `
        <div class="fw-dummy-row"><code>${esc(k)}</code><input type="text" class="fw-dummy-arg" data-key="${esc(k)}" placeholder="dummy value"></div>
      `).join("") : `<p class="hint">No $ARG() values used.</p>`}
      ${refIds.length ? `<label>References ($REF)</label>` + refIds.map(k => `
        <div class="fw-dummy-row"><code>${esc(k)}</code><input type="text" class="fw-dummy-ref" data-key="${esc(k)}" placeholder="dummy value, or [1,2,3] for a series"></div>
      `).join("") : `<p class="hint">No $REF() values used.</p>`}
      <label>Current year (optional)</label>
      <input type="text" id="fwCurrentYear" placeholder="defaults to today's year">
      <div class="rv-error" id="fwTestError" hidden></div>
      <button type="button" class="rv-add-btn" id="fwRunTest">Run test</button>
      <div id="fwTestResult"></div>
    </div>
    <div class="rv-form-actions">
      <button type="button" class="rv-cancel" id="fwTestBack">Back</button>
      <button type="button" class="rv-save" id="fwUseFormula">Use this formula</button>
    </div>
    ${formulaPreviewHtml(formulaDraft)}
  `;

  document.getElementById("fwTestBack").addEventListener("click", () => showFormulaStage(FORMULA_STAGES.length - 1, formulaDraft, fnDraft));

  document.getElementById("fwRunTest").addEventListener("click", async () => {
    const errEl = document.getElementById("fwTestError");
    errEl.hidden = true;
    const resultEl = document.getElementById("fwTestResult");
    resultEl.innerHTML = "";

    const dummyArgs = {};
    body.querySelectorAll(".fw-dummy-arg").forEach(inp => { dummyArgs[inp.dataset.key] = parseDummyValue(inp.value); });
    const dummyRefs = {};
    body.querySelectorAll(".fw-dummy-ref").forEach(inp => { dummyRefs[inp.dataset.key] = parseDummyValue(inp.value); });
    const currentYearRaw = document.getElementById("fwCurrentYear").value.trim();

    try {
      const result = await Api.testFormula(formulaDraft, dummyArgs, dummyRefs, currentYearRaw ? Number(currentYearRaw) : undefined);
      resultEl.innerHTML = `<pre class="rp-json-block">${esc(JSON.stringify(result.stages, null, 2))}</pre>`;
    } catch (e) {
      errEl.textContent = e.message;
      errEl.hidden = false;
    }
  });

  document.getElementById("fwUseFormula").addEventListener("click", () => {
    pendingFunctionFormula = formulaDraft;
    showNewFunctionForm(fnDraft);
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
