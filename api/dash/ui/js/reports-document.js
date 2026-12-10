/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: Reports: the report document, edited in place - its sections, queries, results, texts
 * and scenarios as blocks with their tools, in-place text editing, the inspector, Preview, image
 * export and the share link. Loaded before reports.js.
 */

// ---------------- The report document, edited in place ----------------
//
// The report is shown as the document it produces and edited right there: titles and texts in
// place (saved when the field loses focus; Enter ends a one-line field, Escape undoes), a block's
// tools on hover (move, size, load its query into the dashboard, edit, delete) and "+" points to
// add the dashboard's current view, a headline figure or a text callout. Selecting a block opens
// its full form in the inspector (#reportViewer); with nothing selected the inspector shows the
// report's outline (scenarios and citations are managed there).
// Presentation is part of the stored definition: report options.design {kicker, headline, theme},
// section layout {order, sizes, callouts}; a headline figure is a result of kind "figure".

const DESIGN_THEMES = [
  { value: "", label: "Dashboard accent" },
  { value: "#1565c0", label: "Ocean" },
  { value: "#00796b", label: "Teal" },
  { value: "#2e7d32", label: "Forest" },
  { value: "#c62828", label: "Crimson" },
  { value: "#e65100", label: "Amber" },
  { value: "#6a1b9a", label: "Violet" },
  { value: "#37474f", label: "Graphite" },
];
const BLOCK_SIZES = ["small", "wide", "full"];
const BLOCK_SIZE_OPTIONS = [
  { value: "", label: "Automatic" },
  { value: "small", label: "Small (a quarter)" },
  { value: "wide", label: "Wide (a half)" },
  { value: "full", label: "Full width" },
];
const BLOCK_SIZE_LABELS = { small: "S", wide: "W", full: "F" };
const CALLOUT_TONES = [
  { value: "note", label: "Note" },
  { value: "alert", label: "Alert" },
  { value: "quote", label: "Quote" },
];

let reportReading = false;          // Preview: the document without its editing tools
let reportLocked = false;           // a published report: only its header changes (back to Draft first)
let inspectorClosed = true;       // no form open: the inspector column is closed
let selectedBlockId = null;       // the block whose form the inspector shows

function reportIsPublished(r) {
  return !!r && String(r.status || "").toLowerCase() === "published";
}

// The publication date at the top of a published report: "Published 9 December 2026".
function publicationLine(r) {
  if (!reportIsPublished(r) || !r.published_at) return "";
  const d = new Date(r.published_at);
  const day = isNaN(d) ? String(r.published_at).slice(0, 10) : d.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
  return `<div class="rp-pubdate">Published ${esc(day)}</div>`;
}

function reportDesign() {
  return (currentReport && currentReport.options && currentReport.options.design) || {};
}

function sectionLayout(sct) {
  const l = sct.layout && typeof sct.layout === "object" ? sct.layout : {};
  return {
    order: Array.isArray(l.order) ? l.order.slice() : [],
    sizes: { ...(l.sizes || {}) },
    callouts: Array.isArray(l.callouts) ? l.callouts.map(c => ({ ...c })) : [],
  };
}

// A section's blocks in their shown order: its results (with their query), then its text
// callouts, reordered by layout.order (blocks it does not list keep their place at the end).
function sectionBlocks(sct) {
  const layout = sectionLayout(sct);
  const blocks = [];
  (sct.queries || []).forEach(qry => (qry.results || []).forEach(res => blocks.push({ id: res.res_id, type: "result", res, qry })));
  layout.callouts.forEach(c => blocks.push({ id: c.id, type: "callout", callout: c }));
  const rank = new Map(layout.order.map((id, i) => [id, i]));
  const at = (b, i) => (rank.has(b.id) ? rank.get(b.id) : 1e6 + i);
  return blocks.map((b, i) => [b, at(b, i)]).sort((x, y) => x[1] - y[1]).map(x => x[0]);
}

function blockSize(layout, block, infographic) {
  const s = layout.sizes[block.id];
  if (BLOCK_SIZES.includes(s)) return s;
  const kind = block.type === "result" ? ((block.res.style || {}).kind || "") : "callout";
  if (kind === "figure") return "small";
  if (kind === "table" || kind === "scenario_table") return "full";
  return infographic ? "wide" : "full";
}

function queryOfResult(resId) {
  for (const sct of currentReport.sections || []) {
    for (const qry of sct.queries || []) {
      if ((qry.results || []).some(r => r.res_id === resId)) return qry;
    }
  }
  return null;
}

// ---- saving (each PUT carries the whole row: the Reports API writes every field it is given)

async function saveReport(patch) {
  const r = currentReport;
  await Api.updateReport(r.rep_id, {
    title: r.title, author: r.author, summary: r.summary || undefined, status: r.status || undefined,
    report_type: r.report_type || "plain", options: r.options || undefined, ...patch,
  });
  Object.assign(r, patch);
  updateCurrentReportInfo();
}

function saveDesign(patch) {
  const design = { ...reportDesign(), ...patch };
  Object.keys(design).forEach(k => { if (!design[k]) delete design[k]; });
  const options = { ...(currentReport.options || {}) };
  if (Object.keys(design).length) options.design = design; else delete options.design;
  return saveReport({ options: Object.keys(options).length ? options : undefined });
}

async function saveSectionLayout(sct, layout) {
  await Api.updateSection(sct.sct_id, { subtitle: sct.subtitle ?? null, observation: sct.observation ?? null, layout });
  sct.layout = layout;
}

function showSaveStatus(text, isError) {
  const el = document.getElementById("reportSaveStatus");
  if (!el) return;
  clearTimeout(showSaveStatus.timer);
  el.textContent = text || "";
  el.classList.toggle("rp-save-error", !!isError);
  el.hidden = !text;
  if (text && !isError) showSaveStatus.timer = setTimeout(() => { el.hidden = true; }, 1800);
}

// ---- markup helpers

function editable(field, id, text, placeholder, { single = false, tag = "div", cls = "" } = {}) {
  const header = field.startsWith("report.") || field.startsWith("design.");
  const off = reportReading || (reportLocked && !header);
  return `<${tag} class="rp-editable ${cls}" contenteditable="${off ? "false" : "plaintext-only"}" spellcheck="true"`
    + ` data-edit="${field}" data-id="${esc(id || "")}" data-placeholder="${esc(placeholder)}"${single ? ' data-single="1"' : ""}>`
    + `${esc(text || "")}</${tag}>`;
}

function blockTools(buttons) {
  return `<div class="rp-tools">${buttons.map(([act, title, label, disabled]) =>
    `<button type="button" class="rp-tool" data-act="${act}" title="${esc(title)}"${disabled ? " disabled" : ""}>${label}</button>`).join("")}</div>`;
}

function blockEl(id) {
  return document.querySelector(`#reportPreviewBody [data-block][data-id="${CSS.escape(id)}"]`);
}

function flashBlock(id) {
  const el = blockEl(id);
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.classList.remove("rp-flash");
  void el.offsetWidth;
  el.classList.add("rp-flash");
}

function focusEditable(field, id) {
  const el = document.querySelector(`#reportPreviewBody [data-edit="${field}"][data-id="${CSS.escape(id || "")}"]`);
  if (!el || reportReading) return;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.focus();
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

// The theme colour and its tints, as rgba() (html2canvas cannot read CSS color-mix()); the
// default theme is the dashboard's accent.
function applyReportTheme(doc, theme) {
  const probe = document.createElement("span");
  probe.style.color = theme || "var(--accent)";
  document.body.appendChild(probe);
  const rgb = getComputedStyle(probe).color.match(/\d+(\.\d+)?/g).slice(0, 3).join(", ");
  probe.remove();
  doc.style.setProperty("--rp-theme", `rgb(${rgb})`);
  doc.style.setProperty("--rp-tint", `rgba(${rgb}, .08)`);
  doc.style.setProperty("--rp-ring", `rgba(${rgb}, .22)`);
  doc.style.setProperty("--rp-glow", `rgba(${rgb}, .55)`);
}

function formatFigure(v) {
  const n = Number(v);
  return n.toLocaleString(undefined, { maximumFractionDigits: Math.abs(n) >= 100 ? 0 : 2 });
}

// ---- the document

let previewRendering = false;
async function renderReportPreview() {
  previewRendering = true;
  try {
    await drawReportPreview();
  } finally {
    previewRendering = false;
  }
}

async function drawReportPreview() {
  const myToken = ++previewRenderToken;
  const body = document.getElementById("reportPreviewBody");
  const scroller = document.getElementById("reportPreview");
  const keepScroll = scroller.scrollTop;
  disposePreview();
  setReportPreviewTitleVisible(!!currentReport);

  if (!currentReport) {
    body.innerHTML = `<p class="hint">Create a report ("+ New Report") or open one to write it here.</p>`;
    return;
  }
  const r = currentReport;
  syncReportTypeSwitch();

  if (r.report_type === "json") {
    await renderJsonReportPreview(body, r, myToken);
    placeFormPanel();
    return;
  }

  const infographic = r.report_type === "infographic";
  const design = reportDesign();
  reportLocked = reportIsPublished(r);
  const doc = document.createElement("article");
  doc.className = `rp-doc ${infographic ? "rp-doc-infographic" : "rp-doc-plain"}${reportLocked ? " rp-locked" : ""}`;
  applyReportTheme(doc, design.theme);

  doc.innerHTML = `
    <header class="rp-doc-header rp-block" data-block="report" data-id="${esc(r.rep_id)}">
      ${blockTools([
        ...(r.options && r.options.operation_mode === "automatic" ? [["sync", "Sync the sections from the automatic spec", "&#8635;"]] : []),
        ["edit", "Options: status, presentation, theme, update mode", "&#9881;"],
      ])}
      ${publicationLine(r)}
      ${reportLocked ? `<p class="hint rp-locked-note rp-edit-only">Published: only this header can be changed. Set the status back to Draft (&#9881;) to change the rest.</p>` : ""}
      ${infographic ? editable("design.kicker", "", design.kicker, "Kicker - e.g. the place and the period", { single: true, cls: "rp-kicker" }) : ""}
      ${editable("report.title", "", r.title, "Report title", { single: true, tag: "h2", cls: "rp-title" })}
      ${infographic ? editable("design.headline", "", design.headline, "Headline - the one message to take away", { cls: "rp-headline" }) : ""}
      <div class="rp-byline">by ${editable("report.author", "", r.author, "Author", { single: true, tag: "span" })}${r.status ? ` · ${esc(r.status)}` : ""}</div>
      ${editable("report.summary", "", r.summary, "Add a summary…", { cls: "rp-summary" })}
    </header>`;

  const sections = r.sections || [];
  const tasks = [];
  sections.forEach((sct, i) => {
    const layout = sectionLayout(sct);
    const sec = document.createElement("section");
    sec.className = "rp-section rp-block";
    sec.dataset.block = "section";
    sec.dataset.id = sct.sct_id;
    sec.innerHTML = `
      ${blockTools([
        ["up", "Move the section up", "&#9650;", i === 0],
        ["down", "Move the section down", "&#9660;", i === sections.length - 1],
        ["delete", "Delete the section and everything in it", "&#128465;"],
      ])}
      ${editable("section.subtitle", sct.sct_id, sct.subtitle, "Section title", { single: true, tag: "h3", cls: "rp-section-title" })}
      ${editable("section.observation", sct.sct_id, sct.observation, "Add text…", { cls: "rp-observation" })}
      <div class="rp-blocks"></div>
      <div class="rp-insert">
        <button type="button" class="rp-insert-btn" data-insert="view" data-sct="${esc(sct.sct_id)}" title="Add what the analytics window shows to this section - the map, a graph, the table or the headline figure (its total): its filters as a query (or the query that has them), the view as its result">+ Current view</button>
        <button type="button" class="rp-insert-btn" data-insert="text" data-sct="${esc(sct.sct_id)}" title="Add a text callout">+ Text</button>
        <button type="button" class="rp-insert-btn" data-insert="scenario" data-sct="${esc(sct.sct_id)}" title="Apply a function and reference datasets to this section's queries">+ Scenario</button>
      </div>`;
    // the section's texts first, then each query with its results (views), then its scenarios
    const blocks = sectionBlocks(sct);
    const makeItem = (blk) => {
      const size = blockSize(layout, blk, infographic);
      const el = document.createElement("div");
      el.className = `rp-block rp-item rp-size-${size}`;
      el.dataset.block = blk.type;
      el.dataset.id = blk.id;
      el.dataset.sct = sct.sct_id;
      const common = [
        ["left", "Move earlier", "&#9664;"],
        ["right", "Move later", "&#9654;"],
        ["size", `Size: ${size} - click to change`, BLOCK_SIZE_LABELS[size]],
      ];
      if (blk.type === "result") {
        el.innerHTML = blockTools([...common, ["edit", "Options: result type, recapture its style", "&#9881;"], ["delete", "Delete this result", "&#128465;"]]);
        tasks.push(renderResultPreview(el, blk.res, blk.qry, myToken, null, { editable: true }));
      } else {
        const c = blk.callout;
        el.innerHTML = blockTools([...common, ["edit", "Options: style and size", "&#9881;"], ["delete", "Delete this text", "&#128465;"]])
          + `<div class="rp-callout rp-callout-${esc(c.tone || "note")}">${editable("callout.text", c.id, c.text, "Write a callout…", { cls: "rp-callout-text" })}</div>`;
      }
      return el;
    };
    const texts = sec.querySelector(".rp-blocks");
    texts.classList.add("rp-texts");
    blocks.filter(b => b.type === "callout").forEach(b => texts.appendChild(makeItem(b)));
    if (!texts.children.length) texts.remove();

    const queries = (sct.queries || []);
    queries.forEach(qry => {
      const qEl = document.createElement("div");
      qEl.className = "rp-block rp-query";
      qEl.dataset.block = "query";
      qEl.dataset.id = qry.qry_id;
      qEl.dataset.sct = sct.sct_id;
      qEl.innerHTML = `
        ${blockTools([
          ["add", "Add a result: a view of this query, in the style of the dashboard's current view", "+"],
          ["use", "Load this query into the dashboard", "&#8634;"],
          ["delete", "Delete this query and its results", "&#128465;"],
        ])}
        <div class="rp-query-head${infographic ? " rp-edit-only" : ""}">
          <span class="rp-chip-kind">Query</span>
          ${editable("query.name", qry.qry_id, qry.name, "Query name", { single: true, tag: "span", cls: "rp-chip-name" })}
          <span class="rq-def">${esc(describeQuery(qry.query))}</span>
          ${editable("query.description", qry.qry_id, isAutoBrief(qry.description) ? "" : qry.description, "Add a description…", { cls: "rp-query-desc" })}
        </div>
        <div class="rp-blocks"></div>`;
      const grid = qEl.querySelector(".rp-blocks");
      blocks.filter(b => b.type === "result" && b.qry === qry).forEach(b => grid.appendChild(makeItem(b)));
      if (!grid.children.length) {
        grid.innerHTML = `<p class="hint rp-empty">No result yet: + on this query adds the dashboard's current view as one.</p>`;
      }
      sec.insertBefore(qEl, sec.querySelector(".rp-insert"));
    });
    sec.querySelectorAll(".rp-blocks").forEach(refreshMoveButtons);
    if (!queries.length && !blocks.length) {
      sec.insertBefore(Object.assign(document.createElement("p"), {
        className: "hint rp-empty",
        textContent: "Add the dashboard's current view (a query and its result: the map, a graph, the table or the headline figure), a text or a scenario below.",
      }), sec.querySelector(".rp-insert"));
    }

    const extras = document.createElement("div");
    extras.className = "rp-extras";
    (sct.scenarios || []).forEach(sce => {
      const wired = sce.detail && sce.detail.links && sce.detail.links.result && sce.detail.links.result.kind;
      extras.insertAdjacentHTML("beforeend", `
        <div class="rp-block rp-chip${infographic ? " rp-edit-only" : ""}" data-block="scenario" data-id="${esc(sce.sce_id)}" data-sct="${esc(sct.sct_id)}">
          ${blockTools([
            ...(wired ? [["integrate", "Run it now and show its result", "&#9654;"]] : []),
            ["edit", "Edit", "&#9998;"],
            ["delete", "Delete this scenario", "&#128465;"],
          ])}
          <span class="rp-chip-kind">Scenario</span>
          <span class="rp-chip-name">${esc(sce.name)}</span>
          <span class="rq-def">${sce.description ? esc(sce.description) : ""}${scenarioLinkLabel(sce)}</span>
        </div>`);
    });
    if (extras.children.length) sec.insertBefore(extras, sec.querySelector(".rp-insert"));
    doc.appendChild(sec);
  });

  const addSec = document.createElement("div");
  addSec.className = "rp-insert rp-insert-section";
  addSec.innerHTML = `<button type="button" class="rp-insert-btn" data-insert="section">+ Section</button>`;
  doc.appendChild(addSec);

  // Citations last: the automatic ones (methodology, database, the queries' periods, the
  // scenarios' functions and references), then the author's (managed in the outline).
  const link = (cit) => citationLink(cit.url);
  // the author's: the URL is edited as text, shown as a link to readers
  const ownLink = (cit) => `<span class="rp-read-only">${link(cit)}</span><span class="rp-edit-only"> - ${editable("citation.url", cit.cit_id, cit.url, "Add a URL…", { single: true, tag: "span" })}</span>`;
  const citeEl = document.createElement("div");
  citeEl.className = "rp-citations";
  citeEl.innerHTML = `<h4>Sources</h4><ul class="rp-citation-list">`
    + (r.auto_citations || []).map(cit => `<li title="Added from the report's queries and scenarios">${esc(cit.citation)}${link(cit)} <span class="rp-auto-tag rp-edit-only">auto</span></li>`).join("")
    + (r.citations || []).map(cit => `<li class="rp-block" data-block="citation" data-id="${esc(cit.cit_id)}">
        ${blockTools([["delete", "Delete this citation", "&#128465;"]])}
        ${editable("citation.citation", cit.cit_id, cit.citation, "Citation", { single: true, tag: "span" })}${ownLink(cit)}</li>`).join("")
    + `</ul><div class="rp-insert"><button type="button" class="rp-insert-btn" data-insert="citation">+ Citation</button></div>`;
  if (!citeEl.querySelector("li")) citeEl.classList.add("rp-edit-only");
  doc.appendChild(citeEl);

  body.replaceChildren(doc);
  placeFormPanel();
  scroller.scrollTop = keepScroll;
  if (!inspectorClosed && selectedBlockId) {
    const sel = doc.querySelector(`[data-block][data-id="${CSS.escape(selectedBlockId)}"]`);
    if (sel) sel.classList.add("rp-selected");
  }
  wireReportDocument(doc);
  await Promise.all(tasks);
  // maps made while the layout was still settling take their block's final size
  if (myToken === previewRenderToken) refreshPreviewSizes();
}

function wireReportDocument(doc) {
  doc.addEventListener("focusin", (e) => {
    const t = e.target.closest("[data-edit]");
    if (t) { t.dataset.orig = t.textContent; t.dataset.start = t.textContent; }
  });
  doc.addEventListener("keydown", (e) => {
    const t = e.target.closest("[data-edit]");
    if (!t) return;
    if (e.key === "Escape") { t.textContent = t.dataset.start || ""; t.blur(); }
    else if (e.key === "Enter" && t.dataset.single) { e.preventDefault(); t.blur(); }
  });
  doc.addEventListener("input", (e) => {
    const t = e.target.closest("[data-edit]");
    if (!t) return;
    clearTimeout(t._autosave);
    t._autosave = setTimeout(() => commitInlineEdit(t, false), 900);
  });
  doc.addEventListener("focusout", (e) => {
    const t = e.target.closest("[data-edit]");
    if (!t) return;
    clearTimeout(t._autosave);
    commitInlineEdit(t, true);
  });
  doc.addEventListener("click", (e) => {
    if (e.target.closest(".rp-form-panel")) return;
    const tool = e.target.closest(".rp-tool");
    if (tool) { blockAction(tool.dataset.act, tool.closest("[data-block]"), tool); return; }
    const ins = e.target.closest("[data-insert]");
    if (ins) { insertAction(ins.dataset.insert, ins.dataset.sct); return; }
  });
}

// final: the field was left (an empty required text goes back); else a pause while typing
async function commitInlineEdit(t, final = true) {
  const text = t.textContent.trim();
  const orig = (t.dataset.orig || "").trim();
  if (text === orig) return;
  const field = t.dataset.edit;
  const id = t.dataset.id;
  if (!text && ["report.title", "report.author", "result.name", "query.name", "citation.citation"].includes(field)) {
    if (!final) return;
    t.textContent = t.dataset.orig;
    showSaveStatus("This one cannot be empty", true);
    return;
  }
  t.dataset.orig = text;
  showSaveStatus("Saving…");
  try {
    if (field === "report.title") await saveReport({ title: text });
    else if (field === "report.author") await saveReport({ author: text });
    else if (field === "report.summary") await saveReport({ summary: text || undefined });
    else if (field === "design.kicker") await saveDesign({ kicker: text });
    else if (field === "design.headline") await saveDesign({ headline: text });
    else if (field.startsWith("section.")) {
      const sct = findSection(id);
      const key = field.slice("section.".length);
      await Api.updateSection(id, { subtitle: sct.subtitle ?? null, observation: sct.observation ?? null, layout: sct.layout ?? null, [key]: text || null });
      sct[key] = text || null;
    } else if (field.startsWith("result.")) {
      const res = findResult(id);
      const key = field.slice("result.".length);
      await Api.updateResult(id, { name: res.name, description: res.description || undefined, style: res.style, [key]: text || undefined });
      res[key] = text || null;
    } else if (field === "query.name") {
      const qry = findQuery(id);
      await Api.updateQuery(id, { name: text, description: qry.description || undefined });
      qry.name = text;
    } else if (field === "query.description") {
      const qry = findQuery(id);
      await Api.updateQuery(id, { name: qry.name, description: text || undefined });
      qry.description = text || null;
    } else if (field === "citation.citation" || field === "citation.url") {
      const cit = findCitation(id);
      const key = field.slice("citation.".length);
      const next = { citation: cit.citation, url: cit.url || undefined, [key]: text || undefined };
      await Api.updateCitation(id, next);
      cit[key] = text || null;
      if (key === "url") t.closest("li").querySelector(".rp-read-only").innerHTML = citationLink(text);
    } else if (field === "callout.text") {
      const sct = findSection(t.closest("[data-sct]").dataset.sct);
      const layout = sectionLayout(sct);
      const c = layout.callouts.find(x => x.id === id);
      if (c) c.text = text;
      await saveSectionLayout(sct, layout);
    }
    showSaveStatus("Saved");
    // the selected block's form, open under it, shows the new text too
    const blk = t.closest("[data-block]");
    if (formPanel && blk && blk.dataset.id === selectedBlockId) {
      const input = formPanel.querySelector(`[data-key="${field.split(".")[1]}"]`);
      if (input && input !== document.activeElement) input.value = text;
    }
  } catch (err) {
    showSaveStatus(err.message, true);
  }
}

function fieldValue(field, id, el) {
  const r = currentReport;
  const sectionOf = () => findSection((el.closest("[data-sct]") || {}).dataset?.sct || id);
  switch (field) {
    case "report.title": return r.title;
    case "report.author": return r.author;
    case "report.summary": return r.summary;
    case "design.kicker": return reportDesign().kicker;
    case "design.headline": return reportDesign().headline;
    case "section.subtitle": return (findSection(id) || {}).subtitle;
    case "section.observation": return (findSection(id) || {}).observation;
    case "result.name": return (findResult(id) || {}).name;
    case "result.description": return (findResult(id) || {}).description;
    case "query.name": return (findQuery(id) || {}).name;
    case "query.description": { const d = (findQuery(id) || {}).description; return isAutoBrief(d) ? "" : d; }
    case "citation.citation": return (findCitation(id) || {}).citation;
    case "citation.url": return (findCitation(id) || {}).url;
    case "callout.text": {
      const sct = sectionOf();
      return sct ? ((sectionLayout(sct).callouts.find(c => c.id === id) || {}).text) : undefined;
    }
    default: return undefined;
  }
}

function refreshDocumentTexts() {
  document.querySelectorAll("#reportPreviewBody [data-edit]").forEach(el => {
    if (el === document.activeElement) return;
    const v = fieldValue(el.dataset.edit, el.dataset.id, el);
    if (v !== undefined && (v || "") !== el.textContent) el.textContent = v || "";
  });
}

function clearBlockSelection() {
  document.querySelectorAll("#reportPreviewBody .rp-selected").forEach(x => x.classList.remove("rp-selected"));
}

function selectBlock(el) {
  if (reportLocked && el.dataset.block !== "report") return;
  clearBlockSelection();
  el.classList.add("rp-selected");
  const kind = el.dataset.block;
  const id = el.dataset.id;
  selectedBlockId = id;
  formAnchor = { block: id };
  if (kind === "report") showEditReportForm();
  else if (kind === "section") showEditSectionForm(id);
  else if (kind === "result") showEditResultForm(id);
  else if (kind === "callout") showEditCalloutForm(el.dataset.sct, id);
  else if (kind === "query") showEditQueryForm(id);
  else if (kind === "scenario") showEditScenarioForm(id);
  else if (kind === "citation") showEditCitationForm(id);
}

async function blockAction(act, el, tool) {
  const kind = el.dataset.block;
  const id = el.dataset.id;
  if (reportLocked && kind !== "report") return;
  try {
    if (act === "edit") return selectBlock(el);
    if (kind === "report") return act === "sync" ? await syncReportFromSpec() : undefined;
    if (kind === "query") {
      if (act === "add") { formAnchor = { block: id }; return showAddResultForm(id); }
      if (act === "use") return await applyQueryToDashboard(id);
      if (act === "delete") return await deleteItem(id, Api.deleteQuery, "this query and its views");
      return;
    }
    if (kind === "scenario") {
      if (act === "integrate") return await integrateScenario(id, tool);
      if (act === "delete") return await deleteItem(id, Api.deleteScenario, "this scenario");
      return;
    }
    if (kind === "citation") {
      if (act === "delete") return await deleteItem(id, Api.deleteCitation, "this citation");
      return;
    }

    if (kind === "section") {
      if (act === "up" || act === "down") return await moveSection(id, act);
      if (act === "delete") return await deleteItem(id, Api.deleteSection, "this section and everything in it");
      return;
    }
    const sct = findSection(el.dataset.sct);
    if (act === "left" || act === "right") return await moveBlock(sct, id, act === "left" ? -1 : 1);
    if (act === "size") return await cycleBlockSize(sct, id, el);
    if (act === "delete") {
      if (kind === "result") return await deleteItem(id, Api.deleteResult, "this block");
      return await deleteCallout(sct, id);
    }
  } catch (err) {
    showSaveStatus(err.message, true);
  }
}

// Moves a block one place within its section: the DOM node moves (its map or chart keeps
// running, nothing is recomputed) and the section's layout.order is saved.
// Moves a block one place within its own grid (a query's results, or the section's texts): the DOM
// node moves (its map or chart keeps running) and the section's order (layout.order) is saved.
async function moveBlock(sct, id, delta) {
  const el = blockEl(id);
  if (!el) return;
  const sibling = delta < 0 ? el.previousElementSibling : el.nextElementSibling;
  if (!sibling || !sibling.classList.contains("rp-item")) return;
  if (delta < 0) sibling.before(el); else sibling.after(el);
  refreshMoveButtons(el.parentElement);
  refreshPreviewSizes();
  const sec = el.closest(".rp-section");
  const layout = sectionLayout(sct);
  layout.order = [...sec.querySelectorAll(".rp-item")].map(x => x.dataset.id);
  await saveSectionLayout(sct, layout);
}

function refreshMoveButtons(grid) {
  const items = [...grid.querySelectorAll(":scope > .rp-item")];
  items.forEach((x, k) => {
    x.querySelector(':scope > .rp-tools .rp-tool[data-act="left"]').disabled = k === 0;
    x.querySelector(':scope > .rp-tools .rp-tool[data-act="right"]').disabled = k === items.length - 1;
  });
}

async function cycleBlockSize(sct, id, el) {
  const now = BLOCK_SIZES.find(s => el.classList.contains(`rp-size-${s}`)) || "full";
  const next = BLOCK_SIZES[(BLOCK_SIZES.indexOf(now) + 1) % BLOCK_SIZES.length];
  const layout = sectionLayout(sct);
  layout.sizes[id] = next;
  await saveSectionLayout(sct, layout);
  setBlockSize(el, next);
}

function setBlockSize(el, size) {
  BLOCK_SIZES.forEach(s => el.classList.remove(`rp-size-${s}`));
  el.classList.add(`rp-size-${size}`);
  const btn = el.querySelector(':scope > .rp-tools .rp-tool[data-act="size"]');
  if (btn) { btn.innerHTML = BLOCK_SIZE_LABELS[size]; btn.title = `Size: ${size} - click to change`; }
  refreshPreviewSizes();
}

function refreshPreviewSizes() {
  setTimeout(() => {
    previewMapInstances.forEach(m => { try { m.updateSize(); } catch (e) { /* disposed */ } });
    Object.values(previewChartInstances).forEach(c => { try { c.resize(); } catch (e) { /* destroyed */ } });
  }, 60);
}

async function deleteCallout(sct, id) {
  const layout = sectionLayout(sct);
  const c = layout.callouts.find(x => x.id === id);
  if (c && c.text && !window.confirm("Delete this text?")) return;
  layout.callouts = layout.callouts.filter(x => x.id !== id);
  layout.order = layout.order.filter(x => x !== id);
  delete layout.sizes[id];
  await saveSectionLayout(sct, layout);
  closeInspector();
  renderReportPreview();
}

async function insertAction(what, sctId) {
  if (reportLocked) return;
  try {
    if (what === "section") {
      const sct = await Api.createSection(currentReport.rep_id, { subtitle: "New section" });
      await reloadCurrentReport();
      focusEditable("section.subtitle", sct.sct_id);
    } else if (what === "scenario") {
      formAnchor = { sct: sctId };
      await showAddScenarioForm(sctId);
    } else if (what === "citation") {
      const cit = await Api.createCitation(currentReport.rep_id, { citation: "New citation" });
      await reloadCurrentReport();
      focusEditable("citation.citation", cit.cit_id);
    } else if (what === "text") {
      const sct = findSection(sctId);
      const layout = sectionLayout(sct);
      const id = `cl_${Date.now().toString(36)}`;
      layout.callouts.push({ id, text: "", tone: "note" });
      await saveSectionLayout(sct, layout);
      renderReportPreview();
      focusEditable("callout.text", id);
    } else {
      formAnchor = { sct: sctId };
      showAddViewForm(sctId, what === "figure" ? "figure" : null);
    }
  } catch (err) {
    showSaveStatus(err.message, true);
  }
}

function showEditCalloutForm(sctId, id) {
  const sct = findSection(sctId);
  const layout = sectionLayout(sct);
  const c = layout.callouts.find(x => x.id === id);
  if (!c) return;
  showInlineForm("Text options", [
    { key: "tone", label: "Style", type: "select", value: c.tone || "note", options: CALLOUT_TONES },
    { key: "size", label: "Size", type: "select", value: layout.sizes[id] || "", options: BLOCK_SIZE_OPTIONS },
  ], async (v) => {
    const now = findSection(sctId);
    const l = sectionLayout(now);
    const cc = l.callouts.find(x => x.id === id);
    if (!cc) return;
    cc.tone = v.tone || "note";
    if (v.size) l.sizes[id] = v.size; else delete l.sizes[id];
    await saveSectionLayout(now, l);
  }, { autosave: true });
}

// ---- add the dashboard's current view (its filters become the block's query, in one step)

// JSON with keys sorted and empty (null) keys left out: a stored query comes back with jsonb's
// key order and without its null fields.
function stableJson(v) {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).filter(k => v[k] !== undefined && v[k] !== null).sort().map(k => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}

function suggestBlockName(kind, snapshot) {
  const measure = metricLabelFor({ query: snapshot });
  if (kind === "figure") return measure;
  const k = RESULT_KINDS.find(x => x.value === kind);
  return `${measure} - ${k ? k.label.toLowerCase() : kind}`;
}

function showAddViewForm(sctId, kind) {
  if (!currentReport || reportIsPublished(currentReport)) return;
  const snapshot = captureCurrentQuery();
  const sections = currentReport.sections || [];
  const target = resolveQueryTarget(snapshot);
  const chosen = kind || "map";
  const container = document.createElement("div");
  container.className = "rv-form";
  container.innerHTML = `
    <strong>Add the current view</strong>
    <p class="hint">The dashboard's filters and totalizations become this block's query. The map (with its legend) and the graphs are stored as images of what the analytics window shows now; the table and the headline figure are computed from the query.</p>
    <p class="rq-def">${esc(describeQuery(snapshot))}</p>
    <label>Show it as</label>
    <div class="av-kinds">${RESULT_KINDS.map(k => {
      const off = k.value === "figure" && target === "dsi";
      return `<label class="av-kind${off ? " av-off" : ""}" title="${off ? "The DSI is relative: it has no total" : ""}"><input type="radio" name="avKind" value="${esc(k.value)}"${k.value === chosen ? " checked" : ""}${off ? " disabled" : ""}> ${esc(k.label)}</label>`;
    }).join("")}</div>
    <label>Section</label>
    <select id="avSection">
      ${sections.map(s => `<option value="${esc(s.sct_id)}"${s.sct_id === sctId ? " selected" : ""}>${esc(s.subtitle || s.sct_id)}</option>`).join("")}
      <option value="__new"${sections.length ? "" : " selected"}>New section</option>
    </select>
    <div class="rv-error" id="avError" hidden></div>
    <div class="rv-form-actions">
      <button type="button" class="rv-save" id="avSave">Add</button>
      <button type="button" class="rv-cancel" id="avCancel">Cancel</button>
    </div>`;
  showInInspector(container);
  if (!sctId && sections.length) container.querySelector("#avSection").value = sections[sections.length - 1].sct_id;

  // named after what it shows; the title is then edited in the report
  const kindNow = () => (container.querySelector('input[name="avKind"]:checked') || {}).value || "map";
  container.querySelector("#avCancel").addEventListener("click", closeInspector);
  const saveBtn = container.querySelector("#avSave");
  saveBtn.addEventListener("click", async () => {
    const errEl = container.querySelector("#avError");
    errEl.hidden = true;
    const name = suggestBlockName(kindNow(), snapshot);
    saveBtn.disabled = true;
    try {
      // the image first: a capture that fails leaves the report as it was
      const style = await captureResult(kindNow());
      const choice = container.querySelector("#avSection").value;
      const sct = choice === "__new"
        ? await Api.createSection(currentReport.rep_id, { subtitle: "New section" })
        : findSection(choice);
      // a view of the same filters joins the section's query that already has them
      const canon = stableJson(queryFilters(snapshot));
      let qry = (sct.queries || []).find(q => stableJson(queryFilters(q.query)) === canon);
      if (qry) await storeQueryView(qry, snapshot);
      if (!qry) qry = await Api.createQuery(sct.sct_id, { name, query: snapshot });
      const res = await Api.createResult(qry.qry_id, { name, style });
      await reloadCurrentReport();
      flashBlock(res.res_id);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
      saveBtn.disabled = false;
    }
  });
}

// ---- the inspector (#reportViewer): one form at a time, or the outline

// Forms open inside the report, in a panel under what they edit (formAnchor): the selected block,
// the "+" row that was used, the header - or, for a new report, as the report area itself. The
// panel is put back in its place each time the report is drawn again (placeFormPanel).
let formPanel = null;
let formAnchor = null;  // {block: id} | {sct: id} | {citations: true} | {top: true} | {new: true}

function placeFormPanel() {
  if (!formPanel) return;
  const body = document.getElementById("reportPreviewBody");
  const a = formAnchor || {};
  formPanel.classList.toggle("rp-form-new", !!a.new);
  if (a.new) { body.replaceChildren(formPanel); return; }
  const doc = body.querySelector(".rp-doc") || body;
  let ref = null;
  if (a.block) ref = doc.querySelector(`[data-block][data-id="${CSS.escape(a.block)}"]`);
  else if (a.sct) ref = doc.querySelector(`.rp-section[data-id="${CSS.escape(a.sct)}"] > .rp-insert`);
  else if (a.citations) ref = doc.querySelector(".rp-citations > .rp-insert");
  if (!ref) ref = doc.querySelector(".rp-doc-header");
  if (ref && ref.tagName === "LI") ref = ref.closest("ul");
  if (ref) ref.after(formPanel); else doc.prepend(formPanel);
}

function showInInspector(container) {
  flushActiveAutosave();
  if (formPanel) formPanel.remove();
  const panel = document.createElement("div");
  panel.className = "rp-form-panel";
  const close = Object.assign(document.createElement("button"), { type: "button", className: "rp-form-close", title: "Close", textContent: "✕" });
  close.addEventListener("click", closeInspector);
  panel.append(close, container);
  formPanel = panel;
  inspectorClosed = false;
  placeFormPanel();
  requestAnimationFrame(() => panel.scrollIntoView({ behavior: "smooth", block: "nearest" }));
}

function closeInspector() {
  flushActiveAutosave();
  const wasNew = !!(formAnchor && formAnchor.new);
  selectedBlockId = null;
  formAnchor = null;
  setScenarioEditingMode(false);
  clearBlockSelection();
  if (formPanel) { formPanel.remove(); formPanel = null; }
  inspectorClosed = true;
  if (wasNew) renderReportPreview();
}

function gotoBlock(id) {
  flashBlock(id);
}

// ---- header: presentation switch, Preview, image export

function syncReportTypeSwitch() {
  const type = (currentReport && currentReport.report_type) || "plain";
  document.querySelectorAll("#reportTypeSwitch button").forEach(b => b.classList.toggle("active", b.dataset.type === type));
}

function setReportReading(on) {
  reportReading = on;
  document.getElementById("reportPreview").classList.toggle("rp-reading", on);
  const btn = document.getElementById("reportReadBtn");
  btn.textContent = on ? "Edit" : "Preview";
  btn.title = on ? "Back to editing the report" : "See the report as its readers will";
  document.querySelectorAll("#reportPreviewBody [data-edit]").forEach(el => {
    el.setAttribute("contenteditable", on ? "false" : "plaintext-only");
  });
  if (on) closeInspector();
}

function initReportDocumentControls() {
  document.querySelectorAll("#reportTypeSwitch button").forEach(b => b.addEventListener("click", async () => {
    if (!currentReport || currentReport.report_type === b.dataset.type || !canEditReport(currentReport)) return;
    try {
      await saveReport({ report_type: b.dataset.type });
      renderReportPreview();
    } catch (err) {
      showSaveStatus(err.message, true);
    }
  }));
  document.getElementById("reportReadBtn").addEventListener("click", () => setReportReading(!reportReading));
  document.getElementById("reportDeleteBtn").addEventListener("click", deleteCurrentReport);
  document.getElementById("reportAddViewBtn").addEventListener("click", () => {
    const sections = (currentReport && currentReport.sections) || [];
    formAnchor = sections.length ? { sct: sections[sections.length - 1].sct_id } : { top: true };
    showAddViewForm(null, null);
  });
}

function loadScriptOnce(src) {
  loadScriptOnce.cache = loadScriptOnce.cache || {};
  if (!loadScriptOnce.cache[src]) {
    loadScriptOnce.cache[src] = new Promise((resolve, reject) => {
      const s = Object.assign(document.createElement("script"), { src, onload: resolve, onerror: () => reject(new Error(`could not load ${src}`)) });
      document.head.appendChild(s);
    });
  }
  return loadScriptOnce.cache[src];
}

// An OpenLayers map as one PNG data URL (its layer canvases composed, OpenLayers' export recipe).
function mapImageData(m) {
  const size = m.getSize();
  if (!size) return null;
  const out = Object.assign(document.createElement("canvas"), { width: size[0], height: size[1] });
  const ctx = out.getContext("2d");
  m.getViewport().querySelectorAll(".ol-layer canvas, canvas.ol-layer").forEach(c => {
    if (!c.width) return;
    const opacity = c.parentNode.style.opacity || c.style.opacity;
    ctx.globalAlpha = opacity === "" ? 1 : Number(opacity);
    const t = (c.style.transform || "").match(/^matrix\(([^(]*)\)$/);
    ctx.setTransform(...(t ? t[1].split(",").map(Number) : [1, 0, 0, 1, 0, 0]));
    ctx.drawImage(c, 0, 0);
  });
  return out.toDataURL("image/png");
}

function mapImageOverlay(m) {
  const src = mapImageData(m);
  if (!src) return null;
  const img = Object.assign(document.createElement("img"), { src });
  img.style.cssText = "position:absolute;inset:0;width:100%;height:100%;z-index:10";
  const target = m.getTargetElement();
  if (getComputedStyle(target).position === "static") target.style.position = "relative";
  target.appendChild(img);
  return img;
}

// The document as one PNG image (as shown, without the editing tools), drawn by html2canvas.
async function exportReportImage() {
  const doc = document.querySelector("#reportPreviewBody .rp-doc, #reportPreviewBody .rp-json-block");
  if (!doc) throw new Error("Nothing to export yet.");
  await loadScriptOnce("https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js");
  const preview = document.getElementById("reportPreview");
  preview.classList.add("rp-exporting");
  clearBlockSelection();
  // html2canvas draws ::before as a node of its own, so :empty cannot hide the placeholders
  const empty = [...doc.querySelectorAll(".rp-editable")].filter(el => !el.textContent.trim() && !el.hidden);
  empty.forEach(el => { el.hidden = true; });
  // html2canvas draws an OpenLayers map's high-DPI canvases at the wrong size: each map is laid
  // over, while drawing, with one image of it (OpenLayers' own export recipe)
  const overlays = previewMapInstances.filter(m => doc.contains(m.getTargetElement())).map(mapImageOverlay).filter(Boolean);
  try {
    await Promise.all(overlays.map(o => o.decode().catch(() => null)));
    const bg = getComputedStyle(preview).backgroundColor;
    const canvas = await window.html2canvas(doc, { backgroundColor: bg, scale: 2, useCORS: true, logging: false });
    const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
    const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `${currentReport.rep_id}.png` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  } finally {
    overlays.forEach(o => o.remove());
    empty.forEach(el => { el.hidden = false; });
    preview.classList.remove("rp-exporting");
  }
}

// ---------------- Publish as a web page ----------------
//
// Publishing stores the document as its readers see it (Reports PUT /reports/{id}/published): a
// standalone page, the dashboard's styles inlined, every graph and map as an image of how it looks
// now. Anyone opens it from the Reports button without signing in (Reports /public); it stays as it
// was published until published again.
// rerender: draw the report again first (when publishing on request); a refresh after an edit takes
// the document as it is on screen, so the editor's place and focus stay.
async function buildPublishedPage({ rerender = true } = {}) {
  // published now: the date at the top of the page
  currentReport.published_at = new Date().toISOString();
  if (rerender) {
    // drawn as readers will see it: the byline says Published
    const status = currentReport.status;
    currentReport.status = "Published";
    try {
      await renderReportPreview();
    } finally {
      currentReport.status = status;
    }
  }
  const doc = document.querySelector("#reportPreviewBody .rp-doc, #reportPreviewBody .rp-json-block");
  if (!doc) throw new Error("Nothing to publish yet.");
  // the page's date: today's (an update of the page drawn before keeps its place at the top)
  const header = doc.querySelector(".rp-doc-header");
  if (header) {
    const line = publicationLine({ status: "Published", published_at: currentReport.published_at });
    const old = header.querySelector(".rp-pubdate");
    if (old) old.outerHTML = line;
    else (header.querySelector(".rp-tools") || header.firstChild).insertAdjacentHTML(header.querySelector(".rp-tools") ? "afterend" : "beforebegin", line);
  }
  // every map fully drawn (its tiles and shapes) before it becomes an image; 10 s at most each
  await Promise.all(previewMapInstances.filter(m => doc.contains(m.getTargetElement())).map(m => new Promise(resolve => {
    const done = setTimeout(resolve, 10000);
    m.once("rendercomplete", () => { clearTimeout(done); resolve(); });
    m.render();
  })));
  // graphs drawn at once (no animation half way)
  Object.values(previewChartInstances).forEach(c => { try { c.options.animation = false; c.update("none"); } catch (e) { /* gone */ } });
  // each map and graph marked, to find its copy in the clone
  const images = new Map();
  let n = 0;
  previewMapInstances.filter(m => doc.contains(m.getTargetElement())).forEach(m => {
    const src = mapImageData(m);
    if (!src) return;
    const id = `snap${n++}`;
    m.getTargetElement().dataset.snap = id;
    images.set(id, { src, map: true });
  });
  doc.querySelectorAll("canvas").forEach(c => {
    if (c.closest("[data-snap]") || !c.width) return;
    const id = `snap${n++}`;
    c.dataset.snap = id;
    images.set(id, { src: c.toDataURL("image/png") });
  });
  const clone = doc.cloneNode(true);
  doc.querySelectorAll("[data-snap]").forEach(el => delete el.dataset.snap);
  clone.querySelectorAll("[data-snap]").forEach(el => {
    const { src, map } = images.get(el.dataset.snap);
    const img = Object.assign(document.createElement("img"), { src, alt: "" });
    img.className = map ? "rp-pub-map" : "rp-pub-chart";
    if (map) {
      // the map's own legend and labels (siblings of its viewport) stay
      const vp = el.querySelector(".ol-viewport");
      if (vp) vp.replaceWith(img); else el.replaceChildren(img);
    } else {
      el.replaceWith(img);
    }
    el.removeAttribute("data-snap");
  });
  // what readers do not see: editing tools, placeholders, controls
  clone.querySelectorAll(".rp-tools, .rp-insert, .rp-edit-only, .rp-empty, .rp-form-panel, .ol-control, .rp-auto-tag").forEach(el => el.remove());
  clone.querySelectorAll(".rp-editable").forEach(el => { if (!el.textContent.trim()) el.remove(); });
  clone.querySelectorAll("[contenteditable]").forEach(el => el.removeAttribute("contenteditable"));
  clone.querySelectorAll(".rp-selected").forEach(el => el.classList.remove("rp-selected"));
  clone.querySelectorAll("a[href]").forEach(a => { a.target = "_blank"; a.rel = "noopener"; });
  const css = await fetch("/css/style.css").then(r => (r.ok ? r.text() : ""));
  const title = esc(currentReport.title || "Report");
  return `<!DOCTYPE html>
<html lang="${esc(document.documentElement.lang || "en")}" data-theme="light">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${css.replace(/<\/style/gi, "<\\/style")}</style>
<style>
  html, body { height: auto; overflow: auto; }
  body { margin: 0; background: var(--bg, #f5f6f8); }
  .rp-pub { max-width: 1100px; margin: 0 auto; padding: 24px 16px 40px; }
  .rp-pub #reportPreview { display: block; overflow: visible; height: auto; border: 0; }
  .rp-pub-map, .rp-pub-chart { display: block; width: 100%; height: auto; }
  .rp-pub-map { position: relative; }
  .rp-pub-foot { margin-top: 24px; font-size: 12px; color: var(--text-muted, #666); }
</style></head>
<body><main class="rp-pub"><div id="reportPreview" class="rp-reading"><div id="reportPreviewBody">${clone.outerHTML}</div></div></main></body></html>`;
}

async function publishCurrentReport(opts) {
  const repId = currentReport.rep_id;
  const html = await buildPublishedPage(opts);
  if (!currentReport || currentReport.rep_id !== repId) return;
  await Api.publishReport(repId, html);
  currentReport.status = "Published";
  currentReport.has_page = true;
  updateCurrentReportInfo();
}

// A published report's page follows its edits: some seconds after the last change (and once no text
// is being typed and the report is drawn) the page is made again from the document on screen. If
// this never runs (the tab closed first), readers get the page built by the server meanwhile.
let republishTimer = null;
function scheduleRepublish() {
  clearTimeout(republishTimer);
  if (!currentReport || currentReport.status !== "Published") return;
  republishTimer = setTimeout(async () => {
    const typing = document.activeElement && document.activeElement.isContentEditable;
    if (typing || previewRendering) return scheduleRepublish();
    if (!currentReport || currentReport.status !== "Published") return;
    try {
      await publishCurrentReport({ rerender: false });
      showSaveStatus("Saved · web page updated");
    } catch (e) {
      console.warn("republish", e);
      showSaveStatus(`Web page not updated: ${e.message}`, true);
    }
  }, 4000);
}
window.addEventListener("dix-report-changed", scheduleRepublish);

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

// A citation's url as shown to readers: only web addresses become links (a javascript: url would run
// when clicked; the server refuses them, older rows may hold one); anything else shows as text.
function citationLink(url) {
  if (!url) return "";
  return /^\s*https?:\/\//i.test(url)
    ? ` - <a href="${esc(url)}" target="_blank" rel="noopener">${esc(url)}</a>`
    : ` - ${esc(url)}`;
}
