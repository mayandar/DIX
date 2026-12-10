/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: Reports: the References and Functions views and the formula builder wizard (inputs,
 * lookups, metrics, calculations, test). Loaded before reports.js.
 */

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
      <span class="fn-ops"${isRptAdmin() ? "" : " hidden"}>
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
  // administrators create, edit and delete functions; analysts read them
  const admin = isRptAdmin();
  let html = `<div class="rv-item-row"><h3>Functions</h3>
    <button type="button" class="rv-add-btn" id="fnNewBtn"${admin ? "" : " hidden"}>+ New Function</button></div>`;
  html += fns.length
    ? fns.map(f => `<div class="rv-list-item" data-fnc-id="${esc(f.fnc_id)}"><div class="rv-list-title">${esc(f.name)}</div><div class="rv-list-sub">${esc(f.author || "")}</div></div>`).join("")
    : `<p class="hint">No functions yet.</p>`;
  viewerEl().innerHTML = html;
  document.getElementById("reportsLayout").classList.add("functions-mode");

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

  if (admin) showNewFunctionForm();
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
