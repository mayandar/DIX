/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: Geography selection from the map. The icon next to the Geography
 * filter's title turns the map into a picker: it shows only the boundaries of the
 * units at the top bar's Geographic level (the choropleth, hazard events and map
 * boxes step aside) and a toolbar to draw a circle, a square or a free polygon, or
 * to click units. Every unit a shape covers, even partly, is matched by Geography
 * (POST /geo/v1/geography/intersecting, PostGIS) and checked in the Geography tree,
 * so the selection is the query's own filter: it applies to the whole dashboard and
 * shows in the tree. Clicking a unit toggles it. Done gives the map back.
 */

const GeoPick = {
  on: false,
  tool: "click",          // click | circle | square | polygon
  layIds: [],             // the layers shown (one per region of the query)
  cache: new Map(),       // lay_id -> features (EPSG:3857)
  draw: null,
  token: 0,

  el: (id) => document.getElementById(id),

  init() {
    if (typeof map === "undefined" || !this.el("geoPickBtn")) return;
    this.unitSource = new ol.source.Vector();
    this.unitLayer = new ol.layer.Vector({ source: this.unitSource, style: (f) => this._style(f), visible: false, zIndex: 20 });
    this.shapeSource = new ol.source.Vector();
    this.shapeLayer = new ol.layer.Vector({ source: this.shapeSource, style: GeoPick._shapeStyle(), visible: false, zIndex: 21 });
    this.shapeLayer.set("spatialOverlay", true); // not a place: no tooltip
    map.map.addLayer(this.unitLayer);
    map.map.addLayer(this.shapeLayer);

    this.el("geoPickBtn").addEventListener("click", () => (this.on ? this.close() : this.open()));
    this.el("geoPickDoneBtn").addEventListener("click", () => this.close());
    this.el("geoPickClearBtn").addEventListener("click", () => this.clear());
    document.querySelectorAll("#geoPickBar [data-tool]").forEach(b => b.addEventListener("click", () => this.setTool(b.dataset.tool)));
    // the top bar's Geographic level decides which boundaries are shown
    this.el("geoLevelSelect").addEventListener("change", () => { if (this.on) this.load(); });
    map.map.on("singleclick", (e) => this._click(e));
    document.addEventListener("keydown", (e) => { if (this.on && e.key === "Escape" && this.draw) this.draw.abortDrawing(); });
    document.getElementById("languageSelect")?.addEventListener("change", () => setTimeout(() => this._info(), 0));
  },

  // the level's layer in every region of the query (Department, Municipality...)
  _layIds() {
    // the select itself: its change may reach here before app.js sets state.geoLevel
    const layId = this.el("geoLevelSelect").value || defaultGeoLevel;
    if (!layId) return [];
    const regions = typeof regionList === "function" ? regionList() : [];
    // one region: a lay_id ("COL_lev1"); several: the level number ("1", "0" = country)
    const m = /^\d+$/.test(layId) ? [, layId === "0" ? "country" : `lev${layId}`] : /_(country|lev\d+)$/.exec(layId);
    if (!m) return [layId];
    return regions.length > 1 ? regions.map(r => `${r}_${m[1]}`) : regions.length ? [`${regions[0]}_${m[1]}`] : [layId];
  },
  _levelLabel() {
    const sel = this.el("geoLevelSelect"), opt = sel && sel.selectedOptions[0];
    return opt && opt.value ? opt.textContent : (sel && [...sel.options].find(o => o.value === defaultGeoLevel)?.textContent) || "";
  },

  open() {
    this.on = true;
    map.picking = true;
    this.el("geoPickBtn").classList.add("active");
    this.el("geoPickBtn").setAttribute("aria-pressed", "true");
    document.body.classList.add("geo-picking");
    this.el("geoPickBar").hidden = false;
    map.vectorLayer.setVisible(false);
    map.hazEventsLayer.setVisible(false);
    this.unitLayer.setVisible(true);
    this.shapeLayer.setVisible(true);
    this.setTool(this.tool);
    this.load();
  },

  close() {
    if (!this.on) return;
    this.on = false;
    map.picking = false;
    this._stopDraw();
    this.token++;
    this.el("geoPickBtn").classList.remove("active");
    this.el("geoPickBtn").setAttribute("aria-pressed", "false");
    document.body.classList.remove("geo-picking");
    this.el("geoPickBar").hidden = true;
    this.unitLayer.setVisible(false);
    this.shapeLayer.setVisible(false);
    this.shapeSource.clear();
    map.vectorLayer.setVisible(true);
    map.hazEventsLayer.setVisible(true);
    // back to the query's places
    if (map.vectorSource.getFeatures().length) map.map.getView().fit(map.vectorSource.getExtent(), { padding: [40, 40, 40, 40], maxZoom: 12, duration: 250 });
  },

  // The boundaries of the level, once per layer.
  async load() {
    const my = ++this.token;
    this.layIds = this._layIds();
    this.unitSource.clear();
    this._info(t("geo_pick_loading"));
    try {
      const format = new ol.format.GeoJSON();
      const sets = await Promise.all(this.layIds.map(async (layId) => {
        if (!this.cache.has(layId)) {
          const fc = await apiGet("/geo/v1/geography/features", { lay_id: layId, simplify: 0.002, limit: 20000 });
          const feats = format.readFeatures(fc, { featureProjection: "EPSG:3857", dataProjection: "EPSG:4326" });
          feats.forEach(f => f.set("__pick", true));
          this.cache.set(layId, feats);
        }
        return this.cache.get(layId);
      }));
      if (my !== this.token || !this.on) return;
      this.unitSource.addFeatures(sets.flat());
      if (this.unitSource.getFeatures().length) map.map.getView().fit(this.unitSource.getExtent(), { padding: [30, 30, 30, 30], maxZoom: 12, duration: 250 });
      this.treeChanged();
    } catch (e) {
      if (my !== this.token) return;
      console.warn("geography from the map", e);
      this._info(String(e && e.message ? e.message : e));
    }
  },

  setTool(tool) {
    this.tool = tool;
    document.querySelectorAll("#geoPickBar [data-tool]").forEach(b => b.classList.toggle("active", b.dataset.tool === tool));
    this._stopDraw();
    if (!this.on || tool === "click") return;
    const opts = { source: this.shapeSource, type: tool === "polygon" ? "Polygon" : "Circle", style: GeoPick._shapeStyle(true) };
    // circle and square: drag from the centre (the map does not pan meanwhile)
    if (tool !== "polygon") opts.freehandCondition = ol.events.condition.always;
    if (tool === "square") opts.geometryFunction = GeoPick._square;
    this.draw = new ol.interaction.Draw(opts);
    this.draw.on("drawend", (e) => this._shapeDrawn(e.feature.getGeometry()));
    map.map.addInteraction(this.draw);
  },
  _stopDraw() {
    if (this.draw) { map.map.removeInteraction(this.draw); this.draw = null; }
  },

  // a square centred where the drag starts, with a side of twice the drag, square to the screen
  _square(coords, geom) {
    const [c, p] = coords, h = Math.max(Math.abs(p[0] - c[0]), Math.abs(p[1] - c[1]));
    const ring = [[c[0] - h, c[1] - h], [c[0] + h, c[1] - h], [c[0] + h, c[1] + h], [c[0] - h, c[1] + h], [c[0] - h, c[1] - h]];
    if (!geom) geom = new ol.geom.Polygon([ring]); else geom.setCoordinates([ring]);
    return geom;
  },

  // The units a shape covers, even partly, join the query.
  async _shapeDrawn(geom) {
    let poly = geom;
    if (geom.getType() === "Circle") {
      const c = geom.getCenter(), r = geom.getRadius(), ring = [];
      for (let i = 0; i <= 64; i++) { const a = (2 * Math.PI * i) / 64; ring.push([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]); }
      poly = new ol.geom.Polygon([ring]);
    }
    const g4326 = new ol.format.GeoJSON().writeGeometryObject(poly, { featureProjection: "EPSG:3857", dataProjection: "EPSG:4326", decimals: 6 });
    this._info(t("geo_pick_matching"));
    try {
      const hits = (await Promise.all(this.layIds.map(layId => apiPost("/geo/v1/geography/intersecting", { geometry: g4326, lay_id: layId })))).flat();
      if (!this.on) return;
      if (hits.length) await this._setChecked(hits.map(h => h.geo_id), true);
      else this._info(t("geo_pick_none"));
    } catch (e) {
      console.warn("geography from the map", e);
      this._info(String(e && e.message ? e.message : e));
    }
  },

  // a click on a unit (click tool) toggles it
  _click(e) {
    if (!this.on || this.tool !== "click") return;
    const f = map.map.forEachFeatureAtPixel(e.pixel, (x) => x, { layerFilter: (l) => l === this.unitLayer });
    if (!f) return;
    const id = f.get("geo_id");
    this._setChecked([id], !geoTreeControl.checked.has(id));
  },

  // The Geography tree holds the selection: checking there is the query's filter.
  async _setChecked(ids, on) {
    const full = await Api.geoTree(undefined, undefined, state.reg_id);
    geoTreeControl.setChecked(ids, on, full);
  },

  clear() {
    this.shapeSource.clear();
    if (geoTreeControl.checked.size) geoTreeControl.clear();
  },

  // the tree changed (here, in the sidebar or by Reset): the map shows it
  treeChanged() {
    if (!this.on) return;
    const checked = geoTreeControl.checked, partial = new Set();
    checked.forEach(id => { for (let k = 5; k < id.length; k += 5) partial.add(id.slice(0, k)); });
    this._partial = partial;
    this.unitSource.changed();
    this._info();
  },

  _info(msg) {
    const box = this.el("geoPickInfo");
    if (!box) return;
    this.el("geoPickLevel").textContent = this._levelLabel();
    if (msg) { box.textContent = msg; return; }
    if (!this.on) return;
    const feats = this.unitSource.getFeatures(), checked = geoTreeControl.checked;
    const sel = feats.filter(f => checked.has(f.get("geo_id")));
    const names = sel.slice(0, 4).map(f => f.get("display_name")).join(", ");
    box.textContent = sel.length
      ? t("geo_pick_count").replace("{n}", sel.length).replace("{total}", feats.length) + (names ? `: ${names}${sel.length > 4 ? "…" : ""}` : "")
      : t("geo_pick_hint");
  },

  _style(f) {
    const id = f.get("geo_id"), checked = geoTreeControl && geoTreeControl.checked.has(id);
    const part = !checked && this._partial && this._partial.has(id);
    const key = checked ? "on" : part ? "part" : "off";
    if (!this._styles) {
      const mk = (fill, stroke, width) => new ol.style.Style({ fill: new ol.style.Fill({ color: fill }), stroke: new ol.style.Stroke({ color: stroke, width }) });
      this._styles = {
        off: mk("rgba(255,255,255,0.05)", "#3a5f8a", 0.8),
        part: mk("rgba(232,89,12,0.18)", "#c2410c", 1),
        on: mk("rgba(232,89,12,0.5)", "#c2410c", 1.6),
      };
    }
    return this._styles[key];
  },

  _shapeStyle(drawing) {
    return new ol.style.Style({
      fill: new ol.style.Fill({ color: "rgba(28,126,214,0.10)" }),
      stroke: new ol.style.Stroke({ color: "#1c7ed6", width: 2, lineDash: drawing ? [6, 4] : [4, 4] }),
      image: new ol.style.Circle({ radius: 4, fill: new ol.style.Fill({ color: "#1c7ed6" }) }),
    });
  },
};

document.addEventListener("DOMContentLoaded", () => GeoPick.init());
