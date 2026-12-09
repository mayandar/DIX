/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: Hazardous events (the top bar's icon left of the Reference one). The region's
 * hazard event footprints (Geography's OGC "hazevents" collection: GDACS / Copernicus earthquake,
 * cyclone, flood and drought polygons) are listed with checkboxes; several can be selected. The
 * selected events are drawn on the map and set the query: its places are the units their
 * footprints touch, at the totalization's Geographic level (matched again when it changes) (POST /geo/v1/geography/intersecting, checked
 * in the Geography tree), and its period runs from the first event's start to the last one's end plus
 * the months chosen in the panel (3 by default: damages are often recorded after the event).
 * Unselecting every event gives back the whole period and no place filter.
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

const HazEvents = {
  events: [],              // {guuid, lay_id, reg, name, fullname, alert_level, color, geometry, date_from, date_to}
  selected: new Set(),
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
    // the months after the events the period also covers (their effects are often recorded later)
    this.el("hazEvAfterSelect").addEventListener("change", () => { if (this.selected.size) this.apply(); });
    // the places are the units of the totalization's Geographic level: a new level, a new match
    this.el("geoLevelSelect").addEventListener("change", () => { if (this.selected.size) this.apply(); });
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
    this.events = [];
    this.loading = true;
    this.render();
    const events = await map.loadHazEvents(state.reg_id);
    if (my !== this.loadToken) return;
    this.loading = false;
    this.events = events.map(ev => {
      // the period is the end of the GDACS full name: "... (2010-12-19 - 2010-12-19)"
      const m = /\((\d{4}-\d{2}-\d{2})\s*-\s*(\d{4}-\d{2}-\d{2})\)\s*$/.exec(ev.fullname || "");
      return { ...ev, reg: String(ev.lay_id || "").split("_")[0], date_from: m ? m[1] : null, date_to: m ? m[2] : null,
        footprint: hasFootprint(ev.geometry) };
    }).sort((a, b) => String(b.date_from || "").localeCompare(String(a.date_from || "")));
    this.render();
    this.updateButton();
  },

  // Unselects without touching the query (the Reset of the query panel clears it itself).
  reset() {
    this.selected.forEach(g => map.setHazEventVisible(g, false));
    this.selected.clear();
    this.token++;
    this.render();
    this.updateButton();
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
      <label class="map-layer-option haz-ev-option" data-text="${esc(fold(`${ev.name} ${ev.fullname} ${ev.code || ""}`))}">
        <input type="checkbox" data-guuid="${esc(ev.guuid)}" ${this.selected.has(ev.guuid) ? "checked" : ""}>
        <span class="map-layer-swatch" style="background:${esc(ev.color)}"></span>
        <span class="haz-ev-text">
          <span class="haz-ev-name">${esc(ev.name || ev.guuid)}</span>
          <span class="haz-ev-meta">${esc(ev.date_from ? (ev.date_from === ev.date_to ? ev.date_from : `${ev.date_from} – ${ev.date_to}`) : "")}${ev.alert_level ? ` · ${esc(ev.alert_level)}` : ""}${this._outside(ev) ? ` · <em>${esc(t("haz_ev_outside"))}</em>` : ""}${ev.footprint ? "" : ` · <em>${esc(t("haz_ev_no_footprint"))}</em>`}</span>
        </span>
      </label>`).join("");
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
    box.textContent = n ? t("haz_ev_selected").replace("{n}", n) : "";
  },

  // The selection sets the query's period and places.
  async apply() {
    const my = ++this.token;
    this.updateButton();
    const evs = this.events.filter(e => this.selected.has(e.guuid));
    if (!evs.length) {
      state.dateFrom = DateSlider.fullMin || null;
      state.dateTo = DateSlider.fullMax || null;
      syncDateInputs();
      if (geoTreeControl.checked.size) geoTreeControl.clear(); else scheduleAutoApply();
      this._status();
      return;
    }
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

document.addEventListener("DOMContentLoaded", () => HazEvents.init());
