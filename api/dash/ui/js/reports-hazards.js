/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: Reports: the Hazardous events view, beside References and Functions. Lists the region's
 * events (Hazards service, /haz/v1/events) with filters, shows one with its footprint on a map, and lets
 * editors (haz:write) add, edit and delete them (the event dialog of hazevents.js) and import events
 * from external repositories (GDACS, USGS earthquakes, NASA EONET): a live search, then the records
 * chosen. Loaded after hazevents.js and before reports.js.
 */

const HazView = {
  offset: 0,
  page: 100,
  events: [],
  total: 0,
  selectedId: null,
  repos: null,
  found: [],
  picked: new Set(),
  searchArgs: null,

  body() { return document.getElementById("reportPreviewBody"); },
  $(id) { return document.getElementById(id); },

  // The list sits in the right column and the event / import in the middle, as Functions does.
  async show() {
    setActiveMenuBtn("hazEventsBtn");
    document.getElementById("reportsLayout").classList.add("functions-mode");
    setReportPreviewTitleVisible(false);
    disposePreview();
    const editor = canWriteHaz();
    const sev = ["yellow", "orange", "red"].map(s => `<option value="${s}">${esc(t("haz_sev_" + s))}</option>`).join("");
    viewerEl().innerHTML = `
      <div class="rv-item-row"><h3>${esc(t("hzv_title"))}</h3></div>
      <div class="hzv-actions" ${editor ? "" : "hidden"}>
        <button type="button" class="rv-add-btn" id="hzvNewBtn">${esc(t("haz_new"))}</button>
        <button type="button" class="rv-add-btn" id="hzvImportBtn">${esc(t("hzv_import"))}</button>
      </div>
      <input type="search" id="hzvSearch" class="search-input" placeholder="${esc(t("hzv_search"))}">
      <div class="hzv-filters">
        <select id="hzvSeverity" title="${esc(t("haz_severity"))}"><option value="">${esc(t("hzv_any_severity"))}</option>${sev}</select>
        <select id="hzvSource" title="${esc(t("haz_source"))}"><option value="">${esc(t("hzv_any_source"))}</option></select>
        <input type="number" id="hzvFrom" min="1" max="9999" placeholder="${esc(t("hzv_from_year"))}">
        <input type="number" id="hzvTo" min="1" max="9999" placeholder="${esc(t("hzv_to_year"))}">
      </div>
      <div class="hint" id="hzvCount"></div>
      <div id="hzvList"></div>
      <button type="button" class="rv-add-btn" id="hzvMore" hidden>${esc(t("hzv_more"))}</button>`;
    if (editor) {
      this.$("hzvNewBtn").addEventListener("click", () => HazEditor.open(null));
      this.$("hzvImportBtn").addEventListener("click", () => this.showImport());
    }
    let timer = null;
    const reload = () => { clearTimeout(timer); timer = setTimeout(() => this.load(false), 300); };
    ["hzvSearch", "hzvFrom", "hzvTo"].forEach(id => this.$(id).addEventListener("input", reload));
    ["hzvSeverity", "hzvSource"].forEach(id => this.$(id).addEventListener("change", () => this.load(false)));
    this.$("hzvMore").addEventListener("click", () => this.load(true));
    this.loadSources();
    this.selectedId = null;
    this.body().innerHTML = `<p class="hint">${esc(t(editor ? "hzv_intro_editor" : "hzv_intro"))}</p>`;
    await this.load(false);
  },

  // the sources in use (an import may add one), keeping the one chosen
  loadSources() {
    Api.hazSources().then(rows => {
      const sel = this.$("hzvSource");
      if (!sel) return;
      const keep = sel.value;
      sel.innerHTML = `<option value="">${esc(t("hzv_any_source"))}</option>` + rows.map(r => `<option value="${esc(r.source)}">${esc(r.source)} (${r.events})</option>`).join("");
      sel.value = rows.some(r => r.source === keep) ? keep : "";
    }).catch(() => {});
  },

  params() {
    const y = (id, end) => {
      const v = parseInt(this.$(id).value, 10);
      return v > 0 ? `${String(v).padStart(4, "0")}-${end}` : undefined;
    };
    return {
      reg_id: regionList().join(",") || undefined,
      q: this.$("hzvSearch").value.trim() || undefined,
      severity: this.$("hzvSeverity").value || undefined,
      source: this.$("hzvSource").value || undefined,
      date_from: y("hzvFrom", "01-01"),
      date_to: y("hzvTo", "12-31"),
      lang: uiLang(),
    };
  },

  async load(more) {
    if (!this.$("hzvList")) return;
    this.offset = more ? this.offset + this.page : 0;
    this.$("hzvCount").textContent = t("hzv_loading");
    try {
      const out = await Api.hazEventList({ ...this.params(), limit: this.page, offset: this.offset });
      this.events = more ? this.events.concat(out.events) : out.events;
      this.total = out.total;
    } catch (e) {
      this.$("hzvCount").textContent = String(e.message || e);
      return;
    }
    this.$("hzvCount").textContent = `${this.total.toLocaleString()} ${t("hzv_events")}`;
    this.$("hzvMore").hidden = this.events.length >= this.total;
    this.$("hzvList").innerHTML = this.events.map(ev => `
      <div class="rv-list-item hzv-item${ev.event_id === this.selectedId ? " active" : ""}" data-id="${esc(ev.event_id)}">
        <div class="rv-list-title"><span class="haz-sev haz-sev-${esc(ev.severity || "none")}"></span>${esc(hazEventLabel(ev))}${ev.has_footprint ? ' <span class="hzv-fp" title="' + esc(t("haz_footprint")) + '">◈</span>' : ""}</div>
        <div class="rv-list-sub">${esc(hazEventPeriod(ev))} · ${esc(ev.source || "")}</div>
      </div>`).join("") || `<p class="hint">${esc(t("hzv_none"))}</p>`;
    this.$("hzvList").querySelectorAll(".hzv-item").forEach(el => el.addEventListener("click", () => {
      selectListItem(el);
      this.detail(el.dataset.id);
    }));
  },

  // ---------------- one event ----------------

  async detail(id) {
    this.selectedId = id;
    disposePreview();
    this.body().innerHTML = `<p class="hint">${esc(t("hzv_loading"))}</p>`;
    let ev;
    try {
      ev = await Api.hazEvent(id);
    } catch (e) {
      this.body().innerHTML = `<p class="rv-error">${esc(e.message || e)}</p>`;
      return;
    }
    if (this.selectedId !== id) return;
    const editor = canWriteHaz();
    // without a footprint, the centre the source gives (an epicentre) still places it
    const shape = ev.footprint || (ev.lon != null && ev.lat != null ? { type: "Point", coordinates: [ev.lon, ev.lat] } : null);
    const hip = [ev.hip_type, ev.hip_cluster, ev.hip_hazard].filter(Boolean).join(" › ");
    const text = ev.description ? new DOMParser().parseFromString(ev.description, "text/html").body.textContent.trim() : "";
    const by = [ev.created_by ? `${t("haz_entered_by")} ${ev.created_by}` : t("haz_imported"), ev.updated_by ? `${t("haz_edited_by")} ${ev.updated_by}` : ""].filter(Boolean).join(" · ");
    const row = (k, v) => v ? `<tr><th>${esc(t(k))}</th><td>${v}</td></tr>` : "";
    const fp = ev.footprint_type
      ? `${esc(ev.footprint_type)}${ev.footprint_km2 ? `, ${Number(ev.footprint_km2).toLocaleString(undefined, { maximumFractionDigits: 1 })} km²` : ""}${ev.footprint_source ? ` (${esc(ev.footprint_source)})` : ""}`
      : esc(t("haz_fp_none"));
    this.body().innerHTML = `
      <div class="rv-item-row">
        <h3><span class="haz-sev haz-sev-${esc(ev.severity || "none")}"></span>${esc(hazEventLabel(ev))}</h3>
        <span class="fn-ops">
          <button type="button" class="rv-add-btn" id="hzvEditBtn">${esc(t(editor ? "hzv_edit" : "hzv_view"))}</button>
          ${editor ? `<button type="button" class="rv-add-btn" id="hzvDeleteBtn">${esc(t("haz_delete"))}</button>` : ""}
        </span>
      </div>
      <div class="rv-error" id="hzvError" hidden></div>
      <div class="hzv-map" id="hzvMap">${shape ? "" : `<p class="hint">${esc(t("haz_fp_none"))}</p>`}</div>
      ${!ev.footprint && shape ? `<p class="hint">${esc(t("hzv_centre_only"))}</p>` : ""}
      <table class="hzv-table">
        ${row("hzv_hip", esc(hip))}
        ${row("hzv_period", esc(hazEventPeriod(ev)))}
        ${row("haz_severity", ev.severity ? esc(t("haz_sev_" + ev.severity)) : "")}
        ${row("hzv_countries", esc((ev.countries || []).join(", ")))}
        ${row("hzv_source", esc(ev.source))}
        ${row("hzv_intensity", esc(ev.intensity_text || (ev.intensity != null ? `${ev.intensity} ${ev.intensity_unit || ""}` : "")))}
        ${row("haz_footprint", fp)}
        ${row("hzv_link", ev.url ? `<a href="${esc(ev.url)}" target="_blank" rel="noopener">${esc(ev.url)}</a>` : "")}
        ${row("hzv_id", esc(`${ev.event_id}${by ? " · " + by : ""}`))}
      </table>
      ${text ? `<div class="rv-summary hzv-desc">${esc(text)}</div>` : ""}`;
    if (shape) this.drawMap(this.$("hzvMap"), [{ type: "Feature", geometry: shape, properties: { severity: ev.severity } }]);
    this.$("hzvEditBtn").addEventListener("click", () => HazEditor.open(id));
    if (editor) {
      const del = this.$("hzvDeleteBtn");
      del.addEventListener("click", async () => {
        if (!del.dataset.armed) { del.dataset.armed = "1"; del.textContent = t("haz_delete_confirm"); return; }
        try {
          await Api.deleteHazEvent(id);
          HazEvents.selected.delete(id);
          map.setHazEventVisible(id, false);
          window.dispatchEvent(new CustomEvent("dix-haz-changed", { detail: { deleted: id } }));
        } catch (e) {
          this.$("hzvError").textContent = String(e.message || e);
          this.$("hzvError").hidden = false;
        }
      });
    }
  },

  // A small map of footprints (GeoJSON features), coloured by severity, fitted to them.
  drawMap(el, features, onClick) {
    if (!el || !features.length) return null;
    el.innerHTML = "";
    const colour = { yellow: "#f2c200", orange: "#f28a00", red: "#d62828" };
    const source = new ol.source.Vector({
      features: new ol.format.GeoJSON().readFeatures({ type: "FeatureCollection", features }, { featureProjection: "EPSG:3857" }),
    });
    const style = f => {
      const c = colour[f.get("severity")] || "#4a6fa5";
      const picked = f.get("picked");
      return new ol.style.Style({
        fill: new ol.style.Fill({ color: c + "40" }),
        stroke: new ol.style.Stroke({ color: c, width: picked ? 3 : 2 }),
        image: new ol.style.Circle({ radius: picked ? 7 : 5, fill: new ol.style.Fill({ color: c }), stroke: new ol.style.Stroke({ color: "#fff", width: 1.5 }) }),
      });
    };
    const m = new ol.Map({
      target: el,
      layers: [new ol.layer.Tile({ source: new ol.source.OSM() }), new ol.layer.Vector({ source, style })],
      view: new ol.View({ center: ol.proj.fromLonLat([0, 0]), zoom: 2 }),
    });
    const extent = source.getExtent();
    if (extent.every(Number.isFinite)) m.getView().fit(extent, { padding: [20, 20, 20, 20], maxZoom: 8 });
    if (onClick) m.on("singleclick", e => m.forEachFeatureAtPixel(e.pixel, f => { onClick(f.get("event_id")); return true; }));
    previewMapInstances.push(m);
    return m;
  },

  // ---------------- import from repositories ----------------

  async showImport() {
    viewerEl().querySelectorAll(".rv-list-item.active").forEach(e => e.classList.remove("active"));
    this.selectedId = null;
    disposePreview();
    try {
      this.repos = this.repos || await Api.hazRepositories();
    } catch (e) {
      this.body().innerHTML = `<p class="rv-error">${esc(e.message || e)}</p>`;
      return;
    }
    const today = new Date().toISOString().slice(0, 10);
    const yearAgo = new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 10);
    const regions = regionList();
    this.body().innerHTML = `
      <div class="rv-item-row"><h3>${esc(t("hzv_import_title"))}</h3></div>
      <p class="hint">${esc(t("hzv_import_hint"))}</p>
      <div class="hzv-form">
        <label>${esc(t("hzv_repository"))}
          <select id="hzrRepo">${this.repos.map(r => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join("")}</select></label>
        <label>${esc(t("hzv_where"))}
          <select id="hzrRegion">${regions.map(r => `<option value="${esc(r)}">${esc(r)}</option>`).join("")}<option value="">${esc(t("hzv_worldwide"))}</option></select></label>
        <label>${esc(t("hzv_from"))} <input type="date" id="hzrFrom" value="${yearAgo}"></label>
        <label>${esc(t("hzv_to"))} <input type="date" id="hzrTo" value="${today}"></label>
        <label id="hzrMagBox">${esc(t("hzv_min_mag"))} <input type="number" id="hzrMag" value="5" min="0" max="10" step="0.1"></label>
        <label>${esc(t("hzv_max"))} <input type="number" id="hzrLimit" value="200" min="1" max="500"></label>
      </div>
      <div class="hzv-repo-info" id="hzrInfo"></div>
      <div class="hzv-checks" id="hzrTypes"></div>
      <div class="hzv-checks" id="hzrSev"></div>
      <div class="hzv-row"><button type="button" class="rv-add-btn rp-primary" id="hzrSearchBtn">${esc(t("hzv_search_repo"))}</button>
        <span class="hint" id="hzrMsg"></span></div>
      <div id="hzrResults"></div>`;
    const repoChanged = () => {
      const r = this.repos.find(x => x.id === this.$("hzrRepo").value);
      this.$("hzrInfo").innerHTML = `${esc(r.description)} <a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.url)}</a>`;
      this.$("hzrTypes").innerHTML = r.types.map(x => `<label><input type="checkbox" value="${esc(x.code)}" checked> ${esc(x.label)}</label>`).join("");
      this.$("hzrSev").hidden = r.id === "eonet";
      this.$("hzrSev").innerHTML = `${esc(t("haz_severity"))}: ` + ["yellow", "orange", "red"].map(s => `<label><input type="checkbox" value="${s}" checked> ${esc(t("haz_sev_" + s))}</label>`).join("");
      this.$("hzrMagBox").hidden = r.id !== "usgs";
    };
    this.$("hzrRepo").addEventListener("change", repoChanged);
    repoChanged();
    this.$("hzrSearchBtn").addEventListener("click", () => this.search());
  },

  checked(id) { return [...this.$(id).querySelectorAll("input:checked")].map(i => i.value); },

  async search() {
    const repo = this.$("hzrRepo").value;
    const r = this.repos.find(x => x.id === repo);
    const types = this.checked("hzrTypes");
    if (!types.length) { this.$("hzrMsg").textContent = t("hzv_need_type"); return; }
    const sev = repo === "eonet" ? [] : this.checked("hzrSev");
    if (repo !== "eonet" && !sev.length) { this.$("hzrMsg").textContent = t("hzv_need_severity"); return; }
    this.searchArgs = {
      repo,
      params: {
        reg_id: this.$("hzrRegion").value || undefined,
        date_from: this.$("hzrFrom").value || undefined,
        date_to: this.$("hzrTo").value || undefined,
        types: types.length === r.types.length ? undefined : types.join(","),
        severity: sev.length === 3 || !sev.length ? undefined : sev.join(","),
        min_magnitude: repo === "usgs" ? this.$("hzrMag").value : undefined,
        limit: this.$("hzrLimit").value || 200,
      },
    };
    await this.runSearch();
  },

  async runSearch() {
    const btn = this.$("hzrSearchBtn");
    btn.disabled = true;
    this.$("hzrMsg").textContent = t("hzv_searching");
    try {
      const out = await Api.searchHazRepository(this.searchArgs.repo, this.searchArgs.params);
      this.found = out.events;
      this.picked = new Set(this.found.filter(e => e.stored === "new").map(e => e.event_id));
      const n = this.found.filter(e => e.stored === "new").length;
      this.$("hzrMsg").textContent = `${out.total} ${t("hzv_records")} · ${n} ${t("hzv_new")} (${out.date_from} – ${out.date_to})`;
      this.renderFound();
    } catch (e) {
      this.$("hzrMsg").textContent = String(e.message || e).replace(/^API error \d+: /, "");
    } finally {
      btn.disabled = false;
    }
  },

  renderFound() {
    disposePreview();
    const el = this.$("hzrResults");
    if (!this.found.length) { el.innerHTML = `<p class="hint">${esc(t("hzv_nothing_found"))}</p>`; return; }
    const state = s => `<span class="hzv-state st-${esc(s)}" title="${esc(t("hzv_state_" + s + "_hint"))}">${esc(t("hzv_state_" + s))}</span>`;
    el.innerHTML = `
      <div class="hzv-map hzv-map-results" id="hzrMap"></div>
      <div class="hzv-row">
        <button type="button" class="rv-add-btn" id="hzrPickNew">${esc(t("hzv_pick_new"))}</button>
        <button type="button" class="rv-add-btn" id="hzrPickAll">${esc(t("hzv_pick_all"))}</button>
        <button type="button" class="rv-add-btn" id="hzrPickNone">${esc(t("hzv_pick_none"))}</button>
        <button type="button" class="rv-add-btn rp-primary" id="hzrImportBtn"></button>
        <span class="hint" id="hzrImportMsg"></span>
      </div>
      <table class="hzv-table hzv-found">
        <thead><tr><th></th><th>${esc(t("hzv_date"))}</th><th>${esc(t("hzv_name"))}</th><th>${esc(t("haz_severity"))}</th>
          <th>${esc(t("hzv_countries"))}</th><th>${esc(t("hzv_intensity"))}</th><th>${esc(t("hzv_in_dix"))}</th></tr></thead>
        <tbody>${this.found.map(e => `
          <tr data-id="${esc(e.event_id)}">
            <td><input type="checkbox" class="hzr-pick" value="${esc(e.event_id)}" ${this.picked.has(e.event_id) ? "checked" : ""} ${e.stored === "edited" ? "disabled" : ""}></td>
            <td>${esc(e.date_from)}${e.date_to !== e.date_from ? " – " + esc(e.date_to) : ""}</td>
            <td>${e.url ? `<a href="${esc(e.url)}" target="_blank" rel="noopener">${esc(e.name || e.event_id)}</a>` : esc(e.name || e.event_id)}</td>
            <td>${e.severity ? `<span class="haz-sev haz-sev-${esc(e.severity)}"></span>${esc(t("haz_sev_" + e.severity))}` : ""}</td>
            <td>${esc((e.countries || []).join(", "))}</td>
            <td>${esc(e.intensity_text || "")}</td>
            <td>${state(e.stored)}</td>
          </tr>`).join("")}</tbody>
      </table>`;
    const features = this.found.filter(e => e.footprint).map(e => ({ type: "Feature", geometry: e.footprint, properties: { event_id: e.event_id, severity: e.severity, picked: this.picked.has(e.event_id) } }));
    this.resultsMap = this.drawMap(this.$("hzrMap"), features, id => {
      const tr = el.querySelector(`tr[data-id="${CSS.escape(id)}"]`);
      if (tr) { tr.scrollIntoView({ block: "center" }); tr.classList.add("hzv-flash"); setTimeout(() => tr.classList.remove("hzv-flash"), 1200); }
    });
    const sync = () => {
      this.$("hzrImportBtn").textContent = `${t("hzv_import_selected")} (${this.picked.size})`;
      this.$("hzrImportBtn").disabled = !this.picked.size;
      el.querySelectorAll(".hzr-pick").forEach(c => { c.checked = this.picked.has(c.value); });
      if (this.resultsMap) this.resultsMap.getLayers().item(1).getSource().getFeatures().forEach(f => f.set("picked", this.picked.has(f.get("event_id"))));
    };
    const pick = (pred) => { this.picked = new Set(this.found.filter(e => e.stored !== "edited" && pred(e)).map(e => e.event_id)); sync(); };
    this.$("hzrPickNew").addEventListener("click", () => pick(e => e.stored === "new"));
    this.$("hzrPickAll").addEventListener("click", () => pick(() => true));
    this.$("hzrPickNone").addEventListener("click", () => pick(() => false));
    el.querySelectorAll(".hzr-pick").forEach(c => c.addEventListener("change", () => {
      if (c.checked) this.picked.add(c.value); else this.picked.delete(c.value);
      sync();
    }));
    this.$("hzrImportBtn").addEventListener("click", () => this.importPicked());
    sync();
  },

  // In batches of 100 (the service's limit); each record is read again with its footprint.
  async importPicked() {
    const ids = [...this.picked];
    const btn = this.$("hzrImportBtn");
    const msg = this.$("hzrImportMsg");
    btn.disabled = true;
    const sum = { imported: 0, updated: 0, kept: 0, not_found: 0, errors: 0 };
    try {
      for (let i = 0; i < ids.length; i += 100) {
        msg.textContent = `${t("hzv_importing")} ${Math.min(i + 100, ids.length)} / ${ids.length}…`;
        const out = await Api.importHazRepository(this.searchArgs.repo, ids.slice(i, i + 100));
        Object.keys(sum).forEach(k => { sum[k] += out[k] || 0; });
      }
    } catch (e) {
      msg.textContent = String(e.message || e).replace(/^API error \d+: /, "");
      btn.disabled = false;
      return;
    }
    const done = Object.entries(sum).filter(([, n]) => n).map(([k, n]) => `${n} ${t("hzv_res_" + k)}`).join(", ");
    window.dispatchEvent(new CustomEvent("dix-haz-changed", { detail: { imported: true } }));
    await this.runSearch();
    this.$("hzrImportMsg").textContent = done;
  },
};

// After an edit, a delete or an import: the list (and the shown event) again, and the dashboard's own panel.
window.addEventListener("dix-haz-changed", async (e) => {
  if (typeof HazEvents !== "undefined" && e.detail && !e.detail.fromPanel) HazEvents.reload().catch(() => {});
  if (!document.getElementById("hzvList")) return;
  HazView.loadSources();
  await HazView.load(false);
  const id = e.detail && (e.detail.saved || null);
  if (e.detail && e.detail.deleted === HazView.selectedId) {
    HazView.selectedId = null;
    disposePreview();
    HazView.body().innerHTML = `<p class="hint">${esc(t("hzv_deleted"))}</p>`;
  } else if (id && (!HazView.$("hzrResults"))) {
    HazView.detail(id);
  }
});
