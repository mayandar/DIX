/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: Hazardous events (the top bar's icon left of the Reference one), from the Hazards
 * service: the region's events that have a footprint (GDACS earthquake, cyclone, flood... polygons)
 * or were entered by hand are listed with checkboxes; several can be selected. Each can be viewed
 * (its HIP, period, source, severity, countries, description); signed-in editors (haz:write) create,
 * edit and delete events, with a footprint drawn on the map or loaded from a GeoJSON file
 * (HazEditor below). By
 * default the selected events are only drawn on the map, over the user's own query. With "Use in
 * the query" checked they also set the query: its places are the units their footprints touch, at
 * the totalization's Geographic level (matched again when it changes) (POST
 * /geo/v1/geography/intersecting, checked in the Geography tree), and its period runs from the first
 * event's start to the last one's end plus the months chosen in the panel (3 by default: damages are
 * often recorded after the event). Unchecking it, or unselecting every event, gives back the whole
 * period and no place filter (only when the events had set them: a map-only selection never touches
 * the query).
 */

// A footprint with at least one coordinate (a GeometryCollection: in any of its parts).
function hasFootprint(g) {
  if (!g) return false;
  if (g.type === "GeometryCollection") return (g.geometries || []).some(hasFootprint);
  const flat = (c) => Array.isArray(c) && (typeof c[0] === "number" || c.some(flat));
  return flat(g.coordinates);
}

// An ISO date plus some months (the day kept, or the month's last day: 2023-11-30 + 3 = 2024-02-29).
function addMonths(iso, n) {
  if (!n) return iso;
  const [y, m, d] = iso.split("-").map(Number);
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10);
}

// An event's name, else its most specific hazard and start year.
function hazEventLabel(ev) {
  return ev.name || [ev.hip_hazard || ev.hip_cluster || ev.hip_type, ev.start_year].filter(Boolean).join(" ");
}

// "2023-05-07", "2023-05", "2023" for the given parts; with an end, "start – end" (or "start – …").
function hazPart(y, m, d) {
  if (!y) return "";
  return [String(y).padStart(4, "0"), m && String(m).padStart(2, "0"), m && d && String(d).padStart(2, "0")].filter(Boolean).join("-");
}
function hazEventPeriod(ev) {
  const a = hazPart(ev.start_year, ev.start_month, ev.start_day), b = hazPart(ev.end_year, ev.end_month, ev.end_day);
  return !b ? `${a} – …` : (a === b ? a : `${a} – ${b}`);
}

// The signed-in user may create, edit and delete events.
function canWriteHaz() {
  const scopes = (typeof dixMe !== "undefined" && dixMe && dixMe.scopes) || [];
  return ["*", "haz:write", "haz:*", "*:write"].some(s => scopes.includes(s));
}

const HazEvents = {
  events: [],              // the Hazards service's properties + {guuid, reg, color, geometry, footprint}
  selected: new Set(),
  applied: false,          // the events set the query's places and period (to undo on leaving)
  token: 0,               // the latest apply() (a newer one wins)
  loadToken: 0,           // the latest load() (a region change while one runs)

  el: (id) => document.getElementById(id),

  init() {
    const menu = this.el("hazMenu"), btn = this.el("hazMenuBtn"), panel = this.el("hazMenuPanel");
    if (!menu) return;
    const place = () => {
      panel.style.top = window.matchMedia("(max-width: 560px)").matches ? `${Math.round(btn.getBoundingClientRect().bottom + 4)}px` : "";
    };
    const open = (show) => {
      panel.hidden = !show;
      btn.setAttribute("aria-expanded", String(show));
      if (show) { this.render(); place(); this.el("hazEvSearch").focus(); }
    };
    window.addEventListener("resize", () => { if (!panel.hidden) place(); });
    btn.addEventListener("click", () => open(panel.hidden));
    document.addEventListener("click", (e) => {
      if (!panel.hidden && !e.target.closest("#hazMenu")) open(false);
    });
    menu.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !panel.hidden) { open(false); btn.focus(); }
    });
    this.el("hazEvSearch").addEventListener("input", () => this.filter());
    this.el("hazEvNewBtn").addEventListener("click", () => { open(false); HazEditor.open(null); });
    dixMeReady.then(() => { this.el("hazEvNewBtn").hidden = !canWriteHaz(); });
    // map only (default) or also the query's places and period
    this.el("hazEvQueryChk").addEventListener("change", () => {
      this.el("hazEvAfterSelect").disabled = !this.inQuery();
      this.apply();
    });
    // the months after the events the period also covers (their effects are often recorded later)
    this.el("hazEvAfterSelect").addEventListener("change", () => { if (this.applied) this.apply(); });
    // the places are the units of the totalization's Geographic level: a new level, a new match
    this.el("geoLevelSelect").addEventListener("change", () => { if (this.applied) this.apply(); });
    this.el("hazEvClearBtn").addEventListener("click", () => {
      if (!this.selected.size) return;
      this.selected.forEach(g => map.setHazEventVisible(g, false));
      this.selected.clear();
      this.render();
      this.apply();
    });
    document.getElementById("languageSelect")?.addEventListener("change", () => setTimeout(() => { this.render(); this.updateButton(); }, 0));
  },

  // the region's events (at start and on a region change, after map.resetHazEvents())
  async load() {
    // its own counter: the Reset that follows a region change must not drop the new region's list
    const my = ++this.loadToken;
    this.token++;
    this.selected.clear();
    this.applied = false;
    this.events = [];
    this.loading = true;
    this.render();
    const events = await map.loadHazEvents(state.reg_id);
    if (my !== this.loadToken) return;
    this.loading = false;
    // the event's region among the shown ones (its units are matched in that region's levels)
    const regs = regionList(state.reg_id);
    this.events = events.map(ev => ({ ...ev, reg: (ev.regions || []).find(r => regs.includes(r)) || regs[0],
      footprint: hasFootprint(ev.geometry) }))
      .sort((a, b) => String(b.date_from || "").localeCompare(String(a.date_from || "")));
    this.render();
    this.updateButton();
  },

  // After an event is created, edited or deleted: the list and the map again, keeping the selection
  // of the events still there (and drawing them).
  async reload(showId) {
    const keep = new Set(this.selected);
    if (showId) keep.add(showId);
    map.resetHazEvents();
    await this.load();
    keep.forEach(g => { if (this.events.some(e => e.guuid === g)) { this.selected.add(g); map.setHazEventVisible(g, true); } });
    if (showId && this.events.some(e => e.guuid === showId && e.footprint)) map.fitHazEvents();
    this.render();
    this.updateButton();
    if (this.applied || this.inQuery()) this.apply();
  },

  // Unselects without touching the query (the Reset of the query panel clears it itself).
  reset() {
    this.selected.forEach(g => map.setHazEventVisible(g, false));
    this.selected.clear();
    this.applied = false;
    this.token++;
    this.render();
    this.updateButton();
  },

  inQuery() {
    return this.el("hazEvQueryChk").checked;
  },

  // outside the records' whole period: the query would find nothing
  _outside(ev) {
    const min = DateSlider.fullMin, max = DateSlider.fullMax;
    return !!(ev.date_from && ((max && ev.date_from > max) || (min && ev.date_to < min)));
  },

  render() {
    const list = this.el("hazEventsList");
    if (!list) return;
    if (this.loading) { list.innerHTML = `<p class="hint">${esc(t("loading"))}</p>`; return; }
    if (!this.events.length) { list.innerHTML = `<p class="hint">${esc(t("none_for_region"))}</p>`; this._status(); return; }
    list.innerHTML = this.events.map(ev => `
      <div class="haz-ev-row haz-ev-option" data-text="${esc(fold(`${hazEventLabel(ev)} ${ev.source || ""} ${ev.hip_type || ""} ${ev.hip_cluster || ""} ${ev.hip_hazard || ""} ${ev.event_type || ""}`))}">
        <label class="map-layer-option">
          <input type="checkbox" data-guuid="${esc(ev.guuid)}" ${this.selected.has(ev.guuid) ? "checked" : ""}>
          <span class="map-layer-swatch" style="background:${esc(ev.color)}"></span>
          <span class="haz-ev-text">
            <span class="haz-ev-name">${ev.severity ? `<span class="haz-sev haz-sev-${esc(ev.severity)}" title="${esc(t(`haz_sev_${ev.severity}`))}"></span>` : ""}${esc(hazEventLabel(ev))}</span>
            <span class="haz-ev-meta">${esc(hazEventPeriod(ev))} · ${esc(ev.source || "")}${this._outside(ev) ? ` · <em>${esc(t("haz_ev_outside"))}</em>` : ""}${ev.footprint ? "" : ` · <em>${esc(t("haz_ev_no_footprint"))}</em>`}</span>
          </span>
        </label>
        <button type="button" class="haz-ev-open" data-id="${esc(ev.guuid)}" title="${esc(t(canWriteHaz() ? "haz_edit" : "haz_view"))}" aria-label="${esc(t(canWriteHaz() ? "haz_edit" : "haz_view"))}">${canWriteHaz() ? "✎" : "ⓘ"}</button>
      </div>`).join("");
    list.querySelectorAll(".haz-ev-open").forEach(b => b.addEventListener("click", () => {
      this.el("hazMenuPanel").hidden = true;
      this.el("hazMenuBtn").setAttribute("aria-expanded", "false");
      HazEditor.open(b.dataset.id);
    }));
    list.querySelectorAll("input[type=checkbox]").forEach(cb => cb.addEventListener("change", () => {
      const g = cb.dataset.guuid;
      if (cb.checked) this.selected.add(g); else this.selected.delete(g);
      map.setHazEventVisible(g, cb.checked);
      if (cb.checked) map.fitHazEvents();
      this.apply();
    }));
    this.filter();
    this._status();
  },

  filter() {
    const q = fold(this.el("hazEvSearch").value.trim());
    this.el("hazEventsList").querySelectorAll(".haz-ev-option").forEach(o => { o.hidden = !!q && !o.dataset.text.includes(q); });
  },

  updateButton() {
    const btn = this.el("hazMenuBtn");
    if (!btn) return;
    const n = this.selected.size;
    btn.querySelector(".ref-menu-dot").hidden = !n;
    btn.classList.toggle("active", !!n);
    btn.title = n ? `${t("map_haz_events")}: ${t("haz_ev_selected").replace("{n}", n)}` : t("haz_ev_title");
    this.el("hazEvClearBtn").disabled = !n;
  },

  _status(msg) {
    const box = this.el("hazEvStatus");
    if (!box) return;
    if (msg != null) { box.textContent = msg; return; }
    const n = this.selected.size;
    box.textContent = n ? `${t("haz_ev_selected").replace("{n}", n)}${this.inQuery() ? "" : ` · ${t("haz_ev_map_only")}`}` : "";
  },

  // With "Use in the query", the selection sets the query's period and places; otherwise the events
  // are on the map only, and the query is the user's (given back as it was before the events set it).
  async apply() {
    const my = ++this.token;
    this.updateButton();
    const evs = this.inQuery() ? this.events.filter(e => this.selected.has(e.guuid)) : [];
    if (!evs.length) {
      if (this.applied) {
        this.applied = false;
        state.dateFrom = DateSlider.fullMin || null;
        state.dateTo = DateSlider.fullMax || null;
        syncDateInputs();
        if (geoTreeControl.checked.size) geoTreeControl.clear(); else scheduleAutoApply();
      }
      this._status();
      return;
    }
    this.applied = true;
    const dated = evs.filter(e => e.date_from);
    if (dated.length) {
      state.dateFrom = dated.map(e => e.date_from).sort()[0];
      const after = Number(this.el("hazEvAfterSelect").value) || 0;
      state.dateTo = addMonths(dated.map(e => e.date_to).sort().slice(-1)[0], after);
      syncDateInputs();
    }
    // an event without a footprint selects no unit (its period still counts)
    const located = evs.filter(e => e.footprint);
    if (!located.length) {
      if (geoTreeControl.checked.size) geoTreeControl.clear(); else scheduleAutoApply();
      this._status(`${t("haz_ev_selected").replace("{n}", evs.length)} · ${t("haz_ev_no_units")}`);
      return;
    }
    this._status(t("geo_pick_matching"));
    try {
      // the units of the totalization's Geographic level (top bar), in each event's own region
      const layIds = GeoPick._layIds();
      const layFor = (ev) => (layIds.length > 1 ? layIds.filter(l => l.startsWith(`${ev.reg}_`)) : layIds);
      const hits = (await Promise.all(located.flatMap(ev => layFor(ev).map(layId =>
        apiPost("/geo/v1/geography/intersecting", { geometry: ev.geometry, lay_id: layId }))))).flat();
      if (my !== this.token) return;
      const ids = [...new Set(hits.map(h => h.geo_id))];
      const full = await Api.geoTree(undefined, undefined, state.reg_id);
      if (my !== this.token) return;
      // the events' places replace the geography selection (one change: one refresh)
      geoTreeControl.checked.clear();
      if (ids.length) geoTreeControl.setChecked(ids, true, full);
      else geoTreeControl.clear();
      this._status(ids.length
        ? `${t("haz_ev_selected").replace("{n}", evs.length)} · ${t("haz_ev_units").replace("{n}", ids.length).replace("{level}", GeoPick._levelLabel())}`
        : t("geo_pick_none"));
    } catch (e) {
      console.warn("hazardous events", e);
      this._status(String(e && e.message ? e.message : e));
      scheduleAutoApply();
    }
  },
};

// The event dialog: everyone views an event (its fields, read-only); editors (haz:write) create,
// edit and delete. The HIP is chosen as type (required), then cluster and specific hazard
// (optional): the most specific one chosen is saved. The footprint is kept, removed, drawn on the
// map (one or more polygons) or loaded from a GeoJSON file (geometry, Feature or FeatureCollection).
const HazEditor = {
  id: null,
  hips: null,             // the HIPs tree (Damages), loaded once
  footprint: undefined,   // undefined: unchanged; null: removed; a GeoJSON object: new
  fpSource: null,
  fpText: "",
  drawing: null,
  armedDelete: false,

  el: (id) => document.getElementById(id),

  init() {
    this.dialog = this.el("hazEventDialog");
    if (!this.dialog) return;
    this.el("hazTypeSel").addEventListener("change", () => this._fillLevel(2, "hazClusterSel", this.el("hazTypeSel").value));
    this.el("hazClusterSel").addEventListener("change", () => this._fillLevel(3, "hazHazardSel", this.el("hazClusterSel").value));
    this.el("hazSaveBtn").addEventListener("click", () => this.save());
    this.el("hazCancelBtn").addEventListener("click", () => this.dialog.close());
    this.el("hazDeleteBtn").addEventListener("click", () => this.remove());
    this.el("hazShowBtn").addEventListener("click", () => this.showOnMap());
    this.el("hazFpDrawBtn").addEventListener("click", () => this.startDraw());
    this.el("hazFpFileBtn").addEventListener("click", () => this.el("hazFpFile").click());
    this.el("hazFpFile").addEventListener("change", (e) => this.loadFile(e.target.files[0]));
    this.el("hazFpRemoveBtn").addEventListener("click", () => { this.footprint = null; this.fpSource = null; this._showFootprint(); });
    this.el("hazDrawUndoBtn").addEventListener("click", () => {
      const f = this.drawing && this.drawing.src.getFeatures().slice(-1)[0];
      if (f) this.drawing.src.removeFeature(f);
    });
    this.el("hazDrawDoneBtn").addEventListener("click", () => this.endDraw(true));
    this.el("hazDrawCancelBtn").addEventListener("click", () => this.endDraw(false));
  },

  async _tree() {
    if (!this.hips) this.hips = await Api.hipsCatalogue();
    return this.hips;
  },

  _nodes(level, parentId) {
    const walk = (ns, out = []) => { ns.forEach(n => { out.push(n); walk(n.children || [], out); }); return out; };
    const all = walk(this.hips || []);
    if (level === 1) return all.filter(n => n.level === 1);
    const parent = all.find(n => n.id === parentId);
    return parent ? (parent.children || []).filter(n => n.level === level) : [];
  },

  _fillLevel(level, selId, parentId, value) {
    const sel = this.el(selId);
    const nodes = this._nodes(level, parentId);
    const short = (n) => String(n.label || n.code || n.id).split("/").pop();
    sel.innerHTML = `<option value="">${esc(level === 1 ? t("haz_choose") : t("haz_any"))}</option>` +
      nodes.map(n => `<option value="${esc(n.id)}">${esc(short(n))}</option>`).join("");
    sel.value = value && nodes.some(n => n.id === value) ? value : "";
    sel.disabled = this.readonly || (level > 1 && !nodes.length);
    if (level === 2) this._fillLevel(3, "hazHazardSel", sel.value);
  },

  _set(id, v) { this.el(id).value = v == null ? "" : v; },
  _num(id) { const v = this.el(id).value.trim(); return v === "" ? null : Number(v); },

  async open(id) {
    this.id = id;
    this.readonly = !canWriteHaz();
    this.footprint = undefined;
    this.fpSource = null;
    this.armedDelete = false;
    this._msg("");
    let ev;
    try {
      await this._tree();
      ev = id ? await Api.hazEvent(id) : { start_year: new Date().getFullYear(), countries: regionList(state.reg_id) };
    } catch (e) {
      HazEvents._status(String(e.message || e).replace(/^API error \d+: /, ""));
      return;
    }
    this.ev = ev;
    this.el("hazDialogTitle").textContent = id ? (this.readonly ? hazEventLabel(ev) : t("haz_edit_title")) : t("haz_new_title");
    this._fillLevel(1, "hazTypeSel", null, ev.hip_type_id);
    this._fillLevel(2, "hazClusterSel", this.el("hazTypeSel").value, ev.hip_cluster_id);
    this._fillLevel(3, "hazHazardSel", this.el("hazClusterSel").value, ev.hip_hazard_id);
    this._set("hazName", ev.name);
    ["start_year", "start_month", "start_day", "end_year", "end_month", "end_day"].forEach(k => this._set(`haz_${k}`, ev[k]));
    this._set("hazSeverity", ev.severity);
    this._set("hazCountries", (ev.countries || []).join(", "));
    this._set("hazSource", ev.source);
    this._set("hazDescription", ev.description);
    // what the source said (GDACS): intensity and its report page
    const extra = [ev.event_type && `${ev.source} ${ev.event_type}`, ev.intensity_text || (ev.intensity != null && `${ev.intensity} ${ev.intensity_unit || ""}`),
      ev.glide && `GLIDE ${ev.glide}`].filter(Boolean).map(esc).join(" · ");
    const url = /^https?:\/\//i.test(ev.url || "") ? ` · <a href="${esc(ev.url)}" target="_blank" rel="noopener">${esc(t("haz_report"))}</a>` : "";
    this.el("hazSourceInfo").innerHTML = extra + (extra ? url : url.replace(/^ · /, ""));
    this.el("hazMeta").textContent = id ? [ev.event_id, ev.created_by ? `${t("haz_entered_by")} ${ev.created_by}` : t("haz_imported"),
      ev.updated_by ? `${t("haz_edited_by")} ${ev.updated_by}` : ""].filter(Boolean).join(" · ") : "";
    this.fpText = ev.footprint_type ? `${ev.footprint_type}${ev.footprint_km2 != null ? `, ${Number(ev.footprint_km2).toLocaleString()} km²` : ""}${ev.footprint_source ? ` (${ev.footprint_source})` : ""}` : "";
    this._showFootprint();
    this.dialog.querySelectorAll("input, select, textarea").forEach(x => { if (!x.closest(".haz-hip-row")) x.disabled = this.readonly; });
    ["hazSaveBtn", "hazFpDrawBtn", "hazFpFileBtn", "hazFpRemoveBtn"].forEach(b => { this.el(b).hidden = this.readonly; });
    this.el("hazDeleteBtn").hidden = this.readonly || !id;
    this.el("hazDeleteBtn").textContent = t("haz_delete");
    this.el("hazShowBtn").hidden = !(id && ev.footprint_type);
    this.el("hazCancelBtn").textContent = t(this.readonly ? "close" : "haz_cancel");
    this.dialog.showModal();
  },

  _showFootprint() {
    const s = this.footprint === null ? t("haz_fp_removed")
      : this.footprint ? `${t("haz_fp_new")}${this.fpSource ? ` (${this.fpSource})` : ""}`
      : (this.fpText || t("haz_fp_none"));
    this.el("hazFpStatus").textContent = s;
    this.el("hazFpRemoveBtn").disabled = this.footprint === null || (!this.footprint && !this.fpText);
  },

  _msg(text, ok) {
    const m = this.el("hazFormMsg");
    m.textContent = text;
    m.classList.toggle("ok", !!ok);
  },

  body() {
    const b = {
      hip_id: this.el("hazHazardSel").value || this.el("hazClusterSel").value || this.el("hazTypeSel").value,
      name: this.el("hazName").value.trim() || null,
      source: this.el("hazSource").value.trim(),
      description: this.el("hazDescription").value.trim() || null,
      severity: this.el("hazSeverity").value || null,
      countries: this.el("hazCountries").value.split(/[\s,;]+/).map(c => c.trim().toUpperCase()).filter(Boolean),
    };
    ["start_year", "start_month", "start_day", "end_year", "end_month", "end_day"].forEach(k => { b[k] = this._num(`haz_${k}`); });
    if (this.footprint !== undefined) { b.footprint = this.footprint; b.footprint_source = this.fpSource; }
    return b;
  },

  async save() {
    const b = this.body();
    if (!b.hip_id) return this._msg(t("haz_need_type"));
    if (!b.start_year) return this._msg(t("haz_need_year"));
    if (!b.source) return this._msg(t("haz_need_source"));
    this._msg(t("haz_saving"));
    this.el("hazSaveBtn").disabled = true;
    try {
      const ev = this.id ? await Api.updateHazEvent(this.id, b) : await Api.createHazEvent(b);
      this.dialog.close();
      await HazEvents.reload(ev.event_id);
      window.dispatchEvent(new CustomEvent("dix-haz-changed", { detail: { saved: ev.event_id, fromPanel: true } }));
    } catch (e) {
      this._msg(String(e.message || e).replace(/^API error \d+: /, ""));
    } finally {
      this.el("hazSaveBtn").disabled = false;
    }
  },

  // A second click deletes (no browser dialog).
  async remove() {
    if (!this.armedDelete) {
      this.armedDelete = true;
      this.el("hazDeleteBtn").textContent = t("haz_delete_confirm");
      return;
    }
    try {
      await Api.deleteHazEvent(this.id);
      HazEvents.selected.delete(this.id);
      map.setHazEventVisible(this.id, false);
      this.dialog.close();
      await HazEvents.reload();
      window.dispatchEvent(new CustomEvent("dix-haz-changed", { detail: { deleted: this.id, fromPanel: true } }));
    } catch (e) {
      this._msg(String(e.message || e).replace(/^API error \d+: /, ""));
    }
  },

  showOnMap() {
    this.dialog.close();
    HazEvents.selected.add(this.id);
    map.setHazEventVisible(this.id, true);
    map.fitHazEvents();
    HazEvents.render();
    HazEvents.updateButton();
    HazEvents.apply();
  },

  async loadFile(file) {
    this.el("hazFpFile").value = "";
    if (!file) return;
    if (file.size > 25 * 1024 * 1024) return this._msg(t("haz_fp_too_big"));
    try {
      const g = JSON.parse(await file.text());
      const ok = ["Feature", "FeatureCollection", "Point", "MultiPoint", "LineString", "MultiLineString", "Polygon", "MultiPolygon", "GeometryCollection"];
      if (!g || !ok.includes(g.type)) throw new Error(t("haz_fp_not_geojson"));
      this.footprint = g;
      this.fpSource = file.name.slice(0, 200);
      this._msg("");
      this._showFootprint();
    } catch (e) {
      this._msg(`${t("haz_fp_not_geojson")}: ${e.message || e}`);
    }
  },

  // Polygons are drawn on the map with the dialog hidden; Done keeps them as the footprint.
  startDraw() {
    this.dialog.close();
    const src = new ol.source.Vector();
    const layer = new ol.layer.Vector({
      source: src, zIndex: 30,
      style: new ol.style.Style({ fill: new ol.style.Fill({ color: "rgba(214, 69, 65, 0.25)" }), stroke: new ol.style.Stroke({ color: "#d64541", width: 2 }) }),
    });
    const draw = new ol.interaction.Draw({ source: src, type: "Polygon" });
    map.map.addLayer(layer);
    map.map.addInteraction(draw);
    this.drawing = { src, layer, draw };
    this.el("hazDrawBar").hidden = false;
  },

  endDraw(keep) {
    const d = this.drawing;
    if (!d) return;
    const polys = d.src.getFeatures().map(f => f.getGeometry().getCoordinates());
    if (keep && polys.length) {
      this.footprint = new ol.format.GeoJSON().writeGeometryObject(new ol.geom.MultiPolygon(polys),
        { featureProjection: "EPSG:3857", dataProjection: "EPSG:4326", decimals: 6 });
      this.fpSource = t("haz_fp_drawn");
    }
    map.map.removeInteraction(d.draw);
    map.map.removeLayer(d.layer);
    this.drawing = null;
    this.el("hazDrawBar").hidden = true;
    this._showFootprint();
    this.dialog.showModal();
  },
};

document.addEventListener("DOMContentLoaded", () => { HazEvents.init(); HazEditor.init(); });
