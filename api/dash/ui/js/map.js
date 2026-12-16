/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: OpenLayers map: choropleth classification algorithms,
 * styling, legend and hover tooltips.
 */

// Weight of one hexagon's point at the top value in the spatial concentration heatmap (MapView._fillHeat).
const HEAT_POINT_WEIGHT = 0.35;
// Standard heatmap colours (OpenLayers' default: blue, cyan, green, yellow, red), the heatmap's default.
const HEAT_STANDARD_GRADIENT = ["#0000ff", "#00ffff", "#00ff00", "#ffff00", "#ff0000"];

// ---------------- Classification algorithms ----------------
//
// Each takes the raw (unsorted, possibly containing null/NaN) values
// column and a class count, and returns exactly `numClasses` upper-
// bound breakpoints (the last one always the max value) - the same
// convention the map's rendering code already expected from the
// original hardcoded quantile-ish logic this replaces.

// How many decimal places a value of this magnitude needs to show at
// least ~2 significant figures - shared by the legend (renderLegend's
// _legendDecimals, applied once across a whole break list so every row
// reads at consistent precision) and the hover tooltip (formatMetric
// Value, applied per single value). >=100 rounds to whole numbers
// (record counts/economic amounts/human counts, unchanged from this
// map's original behavior); smaller magnitudes - e.g. Disaster
// Severity Index, typically 0.0001-0.9, Max-Min normalized - get
// progressively more decimals instead of silently collapsing to "0".
function decimalsForMagnitude(absVal) {
  if (!absVal || absVal >= 100) return 0;
  if (absVal >= 1) return 1;
  const magnitude = Math.floor(Math.log10(absVal));
  return Math.min(6, Math.max(2, -magnitude + 1));
}

function formatMetricValue(v) {
  if (v == null) return t("map_na");
  const decimals = decimalsForMagnitude(Math.abs(v));
  return v.toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

function cleanSortedValues(values) {
  return values.filter(v => v != null && !isNaN(v)).sort((a, b) => a - b);
}

function quantileBreaks(values, numClasses) {
  const clean = cleanSortedValues(values);
  if (clean.length === 0) return new Array(numClasses).fill(0);
  const breaks = [];
  for (let i = 1; i < numClasses; i++) {
    const idx = Math.floor((i / numClasses) * (clean.length - 1));
    breaks.push(clean[idx]);
  }
  breaks.push(clean[clean.length - 1]);
  return breaks;
}

function arithmeticBreaks(values, numClasses) {
  const clean = cleanSortedValues(values);
  if (clean.length === 0) return new Array(numClasses).fill(0);
  const min = clean[0];
  const max = clean[clean.length - 1];
  const step = (max - min) / numClasses;
  const breaks = [];
  for (let i = 1; i < numClasses; i++) breaks.push(min + step * i);
  breaks.push(max);
  return breaks;
}

// Geometric interval - each break is a fixed multiplicative step from
// the previous (good for skewed, long-tailed damage/economic data).
// Needs a strictly positive base, so non-positive values are excluded
// from the ratio computation (they'll simply fall in the lowest class
// via colorForValue's `<=` scan) and falls back to arithmetic when
// there's no positive spread to build a ratio from.
function geometricBreaks(values, numClasses) {
  const positive = cleanSortedValues(values).filter(v => v > 0);
  if (positive.length === 0) return arithmeticBreaks(values, numClasses);
  const min = positive[0];
  const max = positive[positive.length - 1];
  if (min === max) return new Array(numClasses).fill(max);
  const factor = Math.pow(max / min, 1 / numClasses);
  const breaks = [];
  for (let i = 1; i < numClasses; i++) breaks.push(min * Math.pow(factor, i));
  breaks.push(max);
  return breaks;
}

// Natural Breaks (Jenks) - minimizes within-class variance / maximizes
// between-class variance via the standard Fisher-Jenks dynamic-
// programming algorithm. Returns [min, b1, b2, ..., max] (numClasses+1
// values); the caller drops the leading min to match the "upper bounds
// only" convention the other 3 methods already use.
function jenksAllBreaks(sortedClean, numClasses) {
  const n = sortedClean.length;
  const mat1 = [];
  const mat2 = [];
  for (let i = 0; i <= n; i++) {
    mat1.push(new Array(numClasses + 1).fill(0));
    mat2.push(new Array(numClasses + 1).fill(0));
  }
  for (let i = 1; i <= numClasses; i++) {
    mat1[1][i] = 1;
    mat2[1][i] = 0;
    for (let j = 2; j <= n; j++) mat2[j][i] = Infinity;
  }
  let v = 0;
  for (let l = 2; l <= n; l++) {
    let s1 = 0, s2 = 0, w = 0;
    for (let m = 1; m <= l; m++) {
      const i3 = l - m + 1;
      const val = sortedClean[i3 - 1];
      s2 += val * val;
      s1 += val;
      w++;
      v = s2 - (s1 * s1) / w;
      const i4 = i3 - 1;
      if (i4 !== 0) {
        for (let j = 2; j <= numClasses; j++) {
          if (mat2[l][j] >= v + mat2[i4][j - 1]) {
            mat1[l][j] = i3;
            mat2[l][j] = v + mat2[i4][j - 1];
          }
        }
      }
    }
    mat1[l][1] = 1;
    mat2[l][1] = v;
  }
  const kClass = new Array(numClasses + 1).fill(0);
  kClass[numClasses] = sortedClean[n - 1];
  kClass[0] = sortedClean[0];
  let k = n;
  for (let j = numClasses; j >= 2; j--) {
    const id = mat1[k][j] - 2;
    kClass[j - 1] = sortedClean[id];
    k = mat1[k][j] - 1;
  }
  return kClass;
}

function jenksBreaks(values, numClasses) {
  const clean = cleanSortedValues(values);
  if (clean.length === 0) return new Array(numClasses).fill(0);
  // The DP matrix needs at least as many distinct data points as
  // classes - fall back to quantile (which degrades gracefully via
  // Math.floor index reuse) rather than crash on sparse data.
  const distinctCount = new Set(clean).size;
  if (distinctCount < numClasses) return quantileBreaks(values, numClasses);
  return jenksAllBreaks(clean, numClasses).slice(1);
}

const CLASSIFICATION_METHODS = {
  quantile: quantileBreaks,
  jenks: jenksBreaks,
  geometric: geometricBreaks,
  arithmetic: arithmeticBreaks,
};

// ---------------- Color ramp ----------------
//
// One base color (the "color base" control) -> a sequential ramp of
// `n` shades from a light tint of it (15% saturation, mostly white -
// the lowest class) up to the full base color (the highest class).

function hexToRgb(hex) {
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex || "");
  return m ? { r: parseInt(m[1], 16), g: parseInt(m[2], 16), b: parseInt(m[3], 16) } : { r: 0, g: 104, b: 55 };
}

function rgbToHex(r, g, b) {
  const c = (v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0");
  return `#${c(r)}${c(g)}${c(b)}`;
}

// White is kept for "No data" (NO_DATA_COLOR), so no class may be white or close to it: the lightest
// class is a 30% tint of the colour picked, at least MIN_CLASS_DISTANCE from white in its darkest channel,
// and a colour picked too light for that is darkened first (white itself gives a grey ramp).
const MIN_CLASS_DISTANCE = 40;   // 0-255, how far the lightest class stays from white
function generateColorRamp(baseColor, numClasses) {
  let base = hexToRgb(baseColor);
  const fromWhite = (c) => Math.max(255 - c.r, 255 - c.g, 255 - c.b);
  const TINT = 0.3;
  if (fromWhite(base) * TINT < MIN_CLASS_DISTANCE) {
    // too light: darken it (towards black) until its 30% tint is far enough from white
    const want = MIN_CLASS_DISTANCE / TINT, have = fromWhite(base);
    const k = (255 - want) / Math.max(1, 255 - have);
    base = { r: base.r * k, g: base.g * k, b: base.b * k };
  }
  const tint = {
    r: 255 + (base.r - 255) * TINT,
    g: 255 + (base.g - 255) * TINT,
    b: 255 + (base.b - 255) * TINT,
  };
  const colors = [];
  for (let i = 0; i < numClasses; i++) {
    const t = numClasses === 1 ? 1 : i / (numClasses - 1);
    colors.push(rgbToHex(
      tint.r + (base.r - tint.r) * t,
      tint.g + (base.g - tint.g) * t,
      tint.b + (base.b - tint.b) * t,
    ));
  }
  return colors;
}

// ---------------- Reference circles ----------------
//
// With a reference that has values below the country level (refvar.js, "Multivariate" in the
// Reference menu) the map keeps the target's choropleth and adds a circle in each unit for the
// reference: its AREA is proportional to the value (radius ~ square root), as proportional symbols
// are read. Its hue is the reference's in the charts (charts.js).
const REFERENCE_COLOR = "#2f7fa8";
const REF_CIRCLE_MAX_RADIUS = 24;
const REF_CIRCLE_MIN_RADIUS = 2;
// "No data" is always white, and only "No data" is (generateColorRamp keeps the classes off white)
const NO_DATA_COLOR = "#ffffff";

// Two significant digits, for the circles' key (12,345 -> 12,000).
function roundSignificant(v) {
  if (!v) return 0;
  const p = Math.pow(10, Math.floor(Math.log10(Math.abs(v))) - 1);
  return Math.round(v / p) * p;
}

// A point inside a unit for its circle: the interior point of the polygon, or of a multipolygon's largest part.
function interiorPoint(geom) {
  if (!geom) return null;
  const type = geom.getType();
  if (type === "Polygon") return geom.getInteriorPoint().getCoordinates().slice(0, 2);
  if (type === "MultiPolygon") {
    const parts = geom.getPolygons();
    if (!parts.length) return null;
    const big = parts.reduce((a, b) => (b.getArea() > a.getArea() ? b : a));
    return big.getInteriorPoint().getCoordinates().slice(0, 2);
  }
  return ol.extent.getCenter(geom.getExtent());
}

// Background maps, all OpenStreetMap data and free of keys (tile servers' usage policies apply: light,
// interactive use). CARTO's basemaps were left out: they now ask for an API key.
const OSM_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
const BASE_MAPS = {
  osm: { label: "OpenStreetMap" },
  hot: { label: "Humanitarian (HOT)", url: "https://{a-c}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png",
         attributions: OSM_ATTRIBUTION + ', tiles <a href="https://www.hotosm.org/">HOT</a> / <a href="https://openstreetmap.fr/">OSM France</a>' },
  topo: { label: "OpenTopoMap", url: "https://{a-c}.tile.opentopomap.org/{z}/{x}/{y}.png", maxZoom: 17,
          attributions: OSM_ATTRIBUTION + ', SRTM, style <a href="https://opentopomap.org/">OpenTopoMap</a> (CC-BY-SA)' },
  cyclosm: { label: "CyclOSM", url: "https://{a-c}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png",
             attributions: OSM_ATTRIBUTION + ', style <a href="https://www.cyclosm.org/">CyclOSM</a>' },
  osmde: { label: "OpenStreetMap Germany", url: "https://tile.openstreetmap.de/{z}/{x}/{y}.png", maxZoom: 18,
           attributions: OSM_ATTRIBUTION + ', tiles <a href="https://www.openstreetmap.de/">OSM Germany</a>' },
  osmfr: { label: "OpenStreetMap France", url: "https://{a-c}.tile.openstreetmap.fr/osmfr/{z}/{x}/{y}.png", maxZoom: 20,
           attributions: OSM_ATTRIBUTION + ', tiles <a href="https://openstreetmap.fr/">OSM France</a>' },
  none: { get label() { return t("map_base_none"); } },
};

function baseMapSource(key) {
  const b = BASE_MAPS[key];
  if (!b || key === "none") return null;
  if (key === "osm") return new ol.source.OSM();
  // crossOrigin: tiles a canvas can export (Reports stores the map as an image); every server above
  // answers with Access-Control-Allow-Origin: * (checked 2026-12-09), as OpenStreetMap's does for ol.source.OSM
  return new ol.source.XYZ({ url: b.url, attributions: b.attributions, maxZoom: b.maxZoom || 19, crossOrigin: "anonymous" });
}

class ChoroplethMap {
  constructor(targetId, legendId) {
    this.vectorSource = new ol.source.Vector();

    this.vectorLayer = new ol.layer.Vector({
      source: this.vectorSource,
      style: (feature) => this.styleFeature(feature),
      // Coarser units first, finer on top. A leaf-level map also carries
      // the records filed only at a higher level (a department's own
      // records next to its municipalities'), whose polygon covers its
      // children: drawn after them (the rows' order), its fill hid theirs
      // - Armenia (darkest class) showed in Quindio's light department
      // color. guuid length is the admin level (5 characters per level).
      // (hexagons do not overlap: no order, so tens of thousands of them are not sorted every frame)
      renderOrder: (a, b) => this.hexMode ? 0 : (a.get("geo_id") || "").length - (b.get("geo_id") || "").length
        || ((a.get("geo_id") || "") < (b.get("geo_id") || "") ? -1 : 1),
    });

    // Optional overlay - raw hazard-event footprint polygons (Api.
    // hazEvents(), the Hazards service's events.geojson), listed
    // individually (one checkbox per event) in the map's "Layers" box -
    // see loadHazEvents()/setHazEventVisible(). The LAYER itself stays
    // visible=true always; each feature's own visibility is tracked in
    // hazEventsChecked (a Set of guuids) and enforced in
    // _styleHazEvent() by returning no style at all for an unchecked
    // one - simpler than juggling N separate ol.layer.Vector instances
    // for what's really one dataset. Added AFTER vectorLayer so it
    // draws on top of the choropleth rather than under it.
    this.hazEventsSource = new ol.source.Vector();
    this.hazEventsLayer = new ol.layer.Vector({
      source: this.hazEventsSource,
      style: (feature) => this._styleHazEvent(feature),
      zIndex: 10,  // over the choropleth, the dasymetric hexagons and the reference circles
    });
    this.hazEventsChecked = new Set();
    this.hazEventColors = new Map();
    this._hazEventsPromise = null;

    // Background map: one of BASE_MAPS (all OpenStreetMap data), chosen in the map's
    // base map control (app.js initMapControls) and kept in localStorage.
    // Outlines of the admin units the values came from, drawn over the hexagons of a dasymetric
    // layer (renderHexagons()) so the selected level stays readable; empty on the admin map. Not
    // hoverable (the tooltip describes the hexagon under the pointer) and unaffected by Transparency.
    this.boundarySource = new ol.source.Vector();
    const boundaryStyle = [
      new ol.style.Style({ stroke: new ol.style.Stroke({ color: "#ffffffcc", width: 2.4 }) }),
      new ol.style.Style({ stroke: new ol.style.Stroke({ color: "#222222", width: 1 }) }),
    ];
    this.boundaryLayer = new ol.layer.Vector({ source: this.boundarySource, style: boundaryStyle });
    this.boundaryLayer.set("boundaryOverlay", true);

    // Spatial concentration as a heatmap (renderHexagons(..., heat)): one weighted point per hexagon of the
    // dasymetric layer; the hexagons stay on the vector layer, invisible, for the tooltip. Its radius
    // follows the zoom so neighbouring hexagons always blend (_fitHeatRadius()).
    this.heatSource = new ol.source.Vector();
    this.heatLayer = new ol.layer.Heatmap({
      source: this.heatSource, radius: 12, blur: 16, visible: false,
      weight: f => f.get("__w"),
    });
    this.heatMax = 0;
    // null: HEAT_STANDARD_GRADIENT; a colour (the Color control, picked while on the heatmap): its ramp
    this.heatColor = null;

    // The reference's circles (render(..., circles)): one point per unit, over the choropleth. The points
    // carry the unit's properties, so the tooltip describes the unit under a circle as well.
    this.circleSource = new ol.source.Vector();
    this.circleLayer = new ol.layer.Vector({
      source: this.circleSource,
      style: (feature) => this._styleCircle(feature),
      // big circles first, so the small ones stay on top and visible
      renderOrder: (a, b) => (b.get("__ref") || 0) - (a.get("__ref") || 0),
    });

    this.baseLayer = new ol.layer.Tile({ source: baseMapSource("osm") });
    this.baseMap = "osm";

    this.map = new ol.Map({
      target: targetId,
      layers: [
        this.baseLayer,
        this.heatLayer,
        this.vectorLayer,
        // the units' outlines under the reference's circles (both over the hexagons)
        this.boundaryLayer,
        this.circleLayer,
        this.hazEventsLayer,
      ],
      view: new ol.View({ center: ol.proj.fromLonLat([-74.3, 4.6]), zoom: 5 }),
    });
    this.map.getView().on("change:resolution", () => this._fitHeatRadius());

    this.legendEl = document.getElementById(legendId);
    // the shown hazardous events' key and transparency; the slider is wired once here because
    // _renderHazLegend() rewrites the box
    this.hazLegendEl = document.getElementById("mapHazLegend");
    if (this.hazLegendEl) this.hazLegendEl.addEventListener("input", (e) => {
      if (e.target.id !== "hazTransparencyInput") return;
      const pct = Number(e.target.value);
      this.hazEventsLayer.setOpacity(1 - pct / 100);
      document.getElementById("hazTransparencyValue").textContent = `${pct}%`;
    });
    this.breaks = [];
    // Classification/appearance controls - see setClassificationMethod()/
    // setNumClasses()/setBaseColor() below, wired to the map controls
    // toolbar in app.js. Natural Breaks (Jenks) is the default - it
    // groups values by their actual clustering in the data rather than
    // an arbitrary equal-count/equal-interval split, which reads better
    // for the skewed, long-tailed distributions typical of disaster
    // damage/impact figures. Must match index.html's <option selected>
    // on #mapClassificationSelect - keep both in sync.
    this.classificationMethod = "jenks";
    this.numClasses = 5;
    this.baseColor = "#006837";
    this.colors = generateColorRamp(this.baseColor, this.numClasses);
    this.metricLabel = "Total";
    this._lastRows = [];
    // Second variable (a Reference dataset) - set by render(): {label, year, values: Map geo_id -> value}.
    // Shown in the tooltip (and used by the spatial analysis); drawn as circles over the choropleth only
    // when refCircles is on (a reference with values below the country level, "Multivariate").
    this.reference = null;
    this.refCircles = false;
    this._circleMax = 0;
    // Set by spatial.js while its window is open: {fill(feature), legend(), tip(feature)}.
    this.analysis = null;
    // Set by renderHexagons(): the values are drawn as a dasymetric layer's H3 hexagons
    // (Dasymetric service) instead of the admin units - {name, res, mode, notes}.
    this.hexMode = null;
    this._hexStyles = new Map();
    this._hexAlpha = "cc";
    // A line shown above the legend (e.g. the hexagons could not be computed).
    this.note = "";

    this._setupTooltip();
  }

  _setupTooltip() {
    this.tooltipEl = document.createElement("div");
    this.tooltipEl.className = "ol-tooltip";
    this.tooltipEl.style.display = "none";
    document.body.appendChild(this.tooltipEl);

    this.map.on("pointermove", (evt) => {
      if (evt.dragging) { this.tooltipEl.style.display = "none"; return; }
      // the spatial analysis' own lines and marks (spatial.js) are not places
      const feature = this.map.forEachFeatureAtPixel(evt.pixel, f => f, { layerFilter: l => !l.get("spatialOverlay") && !l.get("boundaryOverlay") });
      if (feature) {
        const props = feature.getProperties();
        if (props.__pick) {
          // a boundary of the map's geography picker (geopick.js)
          const on = typeof geoTreeControl !== "undefined" && geoTreeControl.checked.has(props.geo_id);
          this.tooltipEl.innerHTML = `<strong>${escapeHtml(props.display_name || props.name || "")}</strong>`
            + (on ? `<br><em>${escapeHtml(t("geo_pick_selected"))}</em>` : "");
        } else if (props.__hex) {
          const val = props.__value;
          const names = props.__unitNames || [];
          const shown = names.slice(0, 4).map(escapeHtml).join(", ") + (names.length > 4 ? ` +${names.length - 4}` : "");
          this.tooltipEl.innerHTML =
            `<strong>${escapeHtml(t("map_dsm_hex"))} ${escapeHtml(props.h3 || "")}</strong>` +
            `<br>${escapeHtml(this.metricLabel)}: ${val != null ? formatMetricValue(val) : t("map_na")}` +
            `<br>${escapeHtml(t("map_dsm_land"))}: ${formatMetricValue((props.area_ha || 0) / 100)} km²` +
            (shown ? `<br><em>${escapeHtml(t("map_dsm_from"))}: ${shown}</em>` : "");
        } else if (props.__hazEvent) {
          this.tooltipEl.innerHTML =
            `<strong>${escapeHtml(hazEventLabel(props) || t("map_haz_event"))}</strong>` +
            `<br>${escapeHtml(hazEventPeriod(props))}` +
            (props.severity ? `<br>${escapeHtml(t("haz_severity"))}: ${escapeHtml(t(`haz_sev_${props.severity}`))}` : "");
        } else if (props.__coarse) {
          // a reference circle on a unit coarser than the map's places
          this.tooltipEl.innerHTML = `<strong>${escapeHtml(props.geo_name || t("map_unknown"))}</strong>` +
            `<br>${escapeHtml(this.reference ? this.reference.label : "")}: ${formatMetricValue(props.__ref)}`;
        } else {
          const val = props.__value;
          let html =
            `<strong>${escapeHtml(props.geo_name || t("map_unknown"))}</strong><br>${escapeHtml(this.metricLabel)}: ${val != null ? formatMetricValue(val) : t("map_na")}`;
          if (this.reference) {
            const ref = props.__ref;
            // a place deeper than the reference's values: its coarser unit's value, named
            const up = ref == null && this.reference.coarse && props.geo_id
              ? [...this.reference.coarse].find(([id]) => props.geo_id.startsWith(id)) : null;
            html += `<br>${escapeHtml(this.reference.label)}: ${ref != null ? formatMetricValue(ref)
              : up ? `${formatMetricValue(up[1].value)} (${escapeHtml(up[1].name || "")})` : "N/A"}`;
          }
          const tip = this.analysis && this.analysis.tip ? this.analysis.tip(feature) : "";
          if (tip) html += `<br><em>${escapeHtml(tip)}</em>`;
          this.tooltipEl.innerHTML = html;
        }
        this.tooltipEl.style.display = "block";
        this.tooltipEl.style.left = (evt.originalEvent.pageX + 12) + "px";
        this.tooltipEl.style.top = (evt.originalEvent.pageY + 12) + "px";
      } else {
        this.tooltipEl.style.display = "none";
      }
    });

    // pointermove alone leaves the tooltip stuck showing its last content
    // if the mouse leaves the map viewport entirely (e.g. switching to
    // Reports mode) rather than sliding off a feature onto bare map.
    this.map.getViewport().addEventListener("mouseout", () => {
      this.tooltipEl.style.display = "none";
    });
  }

  // One distinct color PER EVENT (not per alert_level) - most footprints
  // share the same GDACS alert_level ("Orange"), so coloring by that
  // made every one of several simultaneously-checked events render in
  // the same near-identical color, indistinguishable where they
  // overlap. hazEventColors (built in loadHazEvents()) assigns each
  // guuid its own color from charts.js's shared categorical palette -
  // the same palette/convention every other multi-series chart in this
  // app already uses - so each checked event is visually its own thing.
  // Within one event, fill opacity varies by _partOpacity (see
  // _explodeHazEventParts()) - smaller polygon parts read as more
  // opaque/concentrated, larger ones lighter, since some events (a
  // dense earthquake exposure grid can be thousands of parts - see
  // _explodeHazEventParts()) clearly carry multiple levels of impact
  // even though the DB stores no per-part attribute to name them by.
  // Returning no style at all (undefined) is how OL hides a feature
  // without a second layer/source - see hazEventsChecked above.
  _styleHazEvent(feature) {
    const guuid = feature.get("guuid");
    if (!this.hazEventsChecked.has(guuid)) return undefined;
    const color = this.hazEventColors.get(guuid) || "#e0a800";
    const opacity = feature.get("_partOpacity");
    const alpha = Math.round((opacity != null ? opacity : 0.55) * 255).toString(16).padStart(2, "0");
    return new ol.style.Style({
      fill: new ol.style.Fill({ color: color + alpha }),
      stroke: new ol.style.Stroke({ color, width: opacity != null ? 0.75 : 2 }),
    });
  }

  // A MultiPolygon feature with several disjoint parts (an earthquake's
  // population-exposure grid can be hundreds to thousands of them - see
  // haz.footprints: one geometry per event, no per-part attribute exists to
  // classify them by) is split into one plain ol.Feature PER part, each
  // still carrying the ORIGINAL event's properties (so the one checkbox
  // for that guuid still shows/hides all of them together - see
  // hazEventsChecked) plus a computed _partOpacity: smaller parts get a
  // higher opacity (read as "more concentrated/severe"), larger ones
  // lower - a visual proxy for "levels of impact" using only what the
  // geometry itself carries, not a claim about true intensity classes.
  // A single-part feature (most events) passes through unchanged.
  _explodeHazEventParts(feature) {
    const MIN_OPACITY = 0.12, MAX_OPACITY = 0.75;
    const geom = feature.getGeometry();
    if (!geom || geom.getType() !== "MultiPolygon") return [feature];
    const polygons = geom.getPolygons();
    if (polygons.length <= 1) return [feature];

    const props = feature.getProperties();
    delete props.geometry;
    const areas = polygons.map(p => p.getArea());
    const minArea = Math.min(...areas), maxArea = Math.max(...areas);
    return polygons.map((poly, i) => {
      const part = new ol.Feature({ geometry: poly });
      part.setProperties(props);
      const t = maxArea > minArea ? (areas[i] - minArea) / (maxArea - minArea) : 0;
      part.set("_partOpacity", MAX_OPACITY - t * (MAX_OPACITY - MIN_OPACITY));
      return part;
    });
  }

  // Fetched once per region (cached in _hazEventsPromise so repeat
  // calls - e.g. re-rendering the "Layers" box - reuse the same in-
  // flight/resolved request rather than re-fetching) - returns the
  // list of the events (their properties + guuid, color, geometry) for the caller
  // (app.js) to build one checkbox per event from (color for a
  // matching swatch, so the list and the map agree on which color is
  // which event). A region without events just yields an empty list,
  // not an error; events without a footprint are listed but not drawn.
  // `regId` isn't compared against what a cached promise was fetched
  // with - resetHazEvents() (called by app.js's changeRegion()) clears
  // the cache instead, so a stale region's promise is never reused.
  loadHazEvents(regId) {
    if (!this._hazEventsPromise) {
      this._hazEventsPromise = Api.hazEvents(regId).then(fc => {
        const format = new ol.format.GeoJSON();
        const rawFeatures = format.readFeatures(fc, { featureProjection: "EPSG:3857", dataProjection: "EPSG:4326" });
        // the event id is the key the menu and the checked set use (guuid, as for the former layers)
        rawFeatures.forEach(f => { f.set("__hazEvent", true); f.set("guuid", f.get("event_id")); });
        const features = rawFeatures.filter(f => f.getGeometry()).flatMap(f => this._explodeHazEventParts(f));
        this.hazEventsSource.addFeatures(features);
        const palette = charts._palette(rawFeatures.length);
        this.hazEventColors = new Map(rawFeatures.map((f, i) => [f.get("guuid"), palette[i]]));
        this._renderHazLegend(); // events checked before the features arrived
        // geometry (GeoJSON, EPSG:4326): the footprint the Hazardous events menu matches places with
        return rawFeatures.map((f, i) => ({
          ...(fc.features[i] || {}).properties, guuid: f.get("guuid"), color: palette[i],
          geometry: (fc.features[i] || {}).geometry,
        }));
      }).catch(() => { this._hazEventsPromise = null; return []; }); // allow a retry on failure
    }
    return this._hazEventsPromise;
  }

  // Discards the cached hazard-events fetch/features/colors/checked-set
  // so the next loadHazEvents() call re-fetches for whatever region is
  // now active, instead of silently keeping the previous region's
  // events on the map. Called by app.js's changeRegion().
  resetHazEvents() {
    this._hazEventsPromise = null;
    this.hazEventsSource.clear();
    this.hazEventColors = new Map();
    this.hazEventsChecked = new Set();
    this._renderHazLegend();
  }

  setHazEventVisible(guuid, visible) {
    if (visible) this.hazEventsChecked.add(guuid); else this.hazEventsChecked.delete(guuid);
    this.hazEventsLayer.changed();
    this._renderHazLegend();
  }

  // One row per shown event that has a footprint (its colour and name), then the transparency
  // slider for all of them. Empty, and so hidden, when no event is shown.
  _renderHazLegend() {
    if (!this.hazLegendEl) return;
    const shown = new Map();
    this.hazEventsSource.getFeatures().forEach(f => {
      const id = f.get("guuid");
      if (this.hazEventsChecked.has(id) && !shown.has(id)) shown.set(id, f.getProperties());
    });
    if (!shown.size) { this.hazLegendEl.innerHTML = ""; return; }
    const esc = escapeHtml;
    const pct = Math.round((1 - this.hazEventsLayer.getOpacity()) * 100);
    this.hazLegendEl.innerHTML = `<div class="legend-title">${esc(t("map_haz_events"))}</div>` +
      [...shown].map(([id, p]) => {
        const name = hazEventLabel(p) || t("map_haz_event"), period = hazEventPeriod(p);
        return `<div class="legend-row" title="${esc(name)}${period ? ` · ${esc(period)}` : ""}">` +
          `<span class="legend-swatch" style="background:${this.hazEventColors.get(id) || "#e0a800"}99"></span>` +
          `<span>${esc(name)}</span></div>`;
      }).join("") +
      `<div class="legend-row"><label for="hazTransparencyInput">${esc(t("map_transparency"))}</label>` +
      `<input type="range" id="hazTransparencyInput" min="0" max="90" step="5" value="${pct}">` +
      `<span id="hazTransparencyValue" class="map-range-value">${pct}%</span></div>`;
  }

  // Zooms the map to the shown events' footprints.
  fitHazEvents() {
    const feats = this.hazEventsSource.getFeatures().filter(f => this.hazEventsChecked.has(f.get("guuid")));
    if (!feats.length) return;
    const extent = ol.extent.createEmpty();
    feats.forEach(f => { if (f.getGeometry()) ol.extent.extend(extent, f.getGeometry().getExtent()); });
    if (!ol.extent.isEmpty(extent)) this.map.getView().fit(extent, { padding: [40, 40, 40, 40], maxZoom: 9, duration: 400 });
  }

  computeBreaks(values) {
    const fn = CLASSIFICATION_METHODS[this.classificationMethod] || quantileBreaks;
    // Natural Breaks is quadratic in the number of values: fine for municipalities, ~14 s for the
    // 31,000 hexagons of a dasymetric layer. Over 3,000 values it runs on an evenly spaced sample of
    // the sorted values (min and max kept), which keeps their distribution and so the breaks.
    const MAX = 3000;
    if (this.classificationMethod === "jenks" && values.length > MAX) {
      const sorted = values.filter(v => v != null && !isNaN(v)).sort((a, b) => a - b);
      if (sorted.length > MAX) {
        const step = (sorted.length - 1) / (MAX - 1);
        values = Array.from({ length: MAX }, (_, i) => sorted[Math.round(i * step)]);
      }
    }
    return fn(values, this.numClasses);
  }

  // All classification methods degenerate the same way when every
  // matching geography shares one identical value (most commonly: only
  // ONE geography is even present at all - e.g. a Geography filter
  // narrowed to one department, then totalized back UP to that same
  // department, so there's nothing left to spread across a range) -
  // every break collapses to that one value, and the `<=` scan below
  // would always match the FIRST (lightest, near-white) class, making
  // the only geography on the map look empty despite a real,correct
  // number being shown in its label. Since there's no actual range to
  // classify here, every value in that state gets the ramp's darkest
  // (last) color instead - clearly visible, not simply "whichever class
  // happens to be first".
  get _breaksAreDegenerate() {
    return this.breaks.length > 0 && this.breaks.every(b => b === this.breaks[0]);
  }

  colorForValue(value) {
    if (value == null || isNaN(value)) return NO_DATA_COLOR;
    if (this._breaksAreDegenerate) return this.colors[this.colors.length - 1];
    for (let i = 0; i < this.breaks.length; i++) {
      if (value <= this.breaks[i]) return this.colors[i];
    }
    return this.colors[this.colors.length - 1];
  }

  // A unit's circle: area proportional to the reference value over the largest one shown.
  _styleCircle(feature) {
    const v = feature.get("__ref");
    if (!this.refCircles || v == null || !(v > 0) || !this._circleMax) return undefined;
    const r = Math.max(REF_CIRCLE_MIN_RADIUS, REF_CIRCLE_MAX_RADIUS * Math.sqrt(v / this._circleMax));
    const key = Math.round(r * 2) / 2;
    this._circleStyles = this._circleStyles || new Map();
    let st = this._circleStyles.get(key);
    if (!st) {
      st = new ol.style.Style({
        image: new ol.style.Circle({
          radius: key,
          fill: new ol.style.Fill({ color: REFERENCE_COLOR + "99" }),
          stroke: new ol.style.Stroke({ color: "#ffffff", width: 1.2 }),
        }),
      });
      this._circleStyles.set(key, st);
    }
    return st;
  }

  styleFeature(feature) {
    const value = feature.get("__value");
    let fill = this.colorForValue(value);
    // While the spatial analysis window is open (spatial.js) the map shows its
    // result instead: distances, neighbours or clusters. {color, strokeColor, strokeWidth}
    const sp = this.analysis ? this.analysis.fill(feature) : null;
    if (sp) fill = sp.color;
    // Hexagons (renderHexagons()): tens of thousands of them, no labels - one cached style per colour
    // instead of a new Style (with a Text) per feature per frame, which froze the page.
    const hex = feature.get("__hex");
    // heatmap: the hexagons are not drawn, but a transparent fill keeps them under the pointer (tooltip)
    if (hex && this.hexMode && this.hexMode.heat && !sp) {
      return this._heatHitStyle || (this._heatHitStyle = new ol.style.Style({
        fill: new ol.style.Fill({ color: "rgba(0,0,0,0)" }) }));
    }
    if (hex && !(sp && sp.strokeWidth)) {
      const key = fill + this._hexAlpha;
      let st = this._hexStyles.get(key);
      if (!st) {
        st = new ol.style.Style({
          fill: new ol.style.Fill({ color: fill + this._hexAlpha }),
          stroke: new ol.style.Stroke({ color: "#55555530", width: 0.3 }),
        });
        this._hexStyles.set(key, st);
      }
      return st;
    }
    // The geography's own name, not its value - the value is already
    // readable from the fill color (via the legend) and the tooltip on
    // hover (see _setupTooltip()); labeling every polygon with its raw
    // number instead of what it actually IS made a dense cluster of
    // small polygons unreadable either way, so name reads better.
    const label = hex ? "" : feature.get("geo_name") || "";
    return new ol.style.Style({
      fill: new ol.style.Fill({ color: fill + "cc" }),
      // A dense cluster of many small adjacent polygons (leaf-level
      // municipalities/villages, zoomed out) packs their borders close
      // enough together that a 1px solid #555 (dark gray) stroke per
      // polygon visually ACCUMULATES across the cluster into a near-
      // solid dark/black mass, regardless of the fills' own (correct)
      // classification colors underneath - reading as "wrong"/darker-
      // than-a-higher-value-neighbor even though the actual fill colors
      // are unaffected (confirmed directly: colorForValue() is strictly
      // monotonic with value, no color-mapping bug). Thinner and
      // lighter stops the accumulation without losing the border
      // entirely for isolated/larger polygons.
      stroke: new ol.style.Stroke({ color: (sp && sp.strokeColor) || (hex ? "#55555540" : "#55555599"), width: (sp && sp.strokeWidth) || (hex ? 0.3 : 0.5) }),
      zIndex: sp && sp.strokeWidth ? 1 : 0,
      text: new ol.style.Text({
        text: label,
        font: "11px sans-serif",
        fill: new ol.style.Fill({ color: "#111" }),
        stroke: new ol.style.Stroke({ color: "#fff", width: 3 }),
      }),
    });
  }

  /**
   * rows: [{geo_id, geo_name, value, geometry(GeoJSON)}]
   * geoJsonByGeoId: map geo_id -> GeoJSON geometry (fetched separately via OGC items)
   */
  /**
   * reference (optional): {label, year, values: Map geo_id -> value} - the
   * second variable, in the tooltip; circles: also draw it as proportional circles over the
   * target's choropleth (the multivariate map of the Reference menu).
   */
  render(rows, geoJsonByGeoId, metricLabel, reference = null, note = "", circles = false) {
    this.hexMode = null;
    this._clearHeat();
    this.boundarySource.clear();
    this.note = note;
    this.metricLabel = metricLabel;
    this._lastRows = rows;
    this.reference = reference;
    this.vectorSource.clear();

    const values = rows.map(r => r.value);
    this.breaks = this.computeBreaks(values);
    this.refCircles = !!(circles && reference);
    this.circleSource.clear();

    const format = new ol.format.GeoJSON();
    const features = [];

    rows.forEach(row => {
      const geom = geoJsonByGeoId[row.geo_id];
      if (!geom) return;
      const feature = format.readFeature(
        { type: "Feature", geometry: geom, properties: {} },
        { featureProjection: "EPSG:3857", dataProjection: "EPSG:4326" }
      );
      feature.setProperties({
        geo_id: row.geo_id,
        geo_name: row.geo_name,
        __value: row.value,
        __ref: reference ? reference.values.get(row.geo_id) ?? null : null,
      });
      features.push(feature);
    });

    this.vectorSource.addFeatures(features);
    this._circleRows = rows;
    if (this.refCircles) this._addCircles(features, reference);
    // new places and values: the spatial analysis, if its window is open, runs again
    if (typeof SpAnalysis !== "undefined") SpAnalysis.dataChanged();

    // not while geography is picked on the map (geopick.js): its view stays put
    if (features.length > 0 && !this.picking) {
      const extent = this.vectorSource.getExtent();
      this.map.getView().fit(extent, { padding: [40, 40, 40, 40], maxZoom: 12 });
    }

    this.renderLegend(metricLabel);
  }

  // The reference's circles: one per unit with a reference value (features: the units, with geo_id,
  // geo_name, __value, __ref), plus one per coarser unit holding deeper places (refvar.js).
  _addCircles(features, reference) {
    const format = new ol.format.GeoJSON();
    const pts = [];
    features.forEach(f => {
      const v = f.get("__ref");
      if (v == null || !(v > 0)) return;
      const at = interiorPoint(f.getGeometry());
      if (!at) return;
      const p = new ol.Feature({ geometry: new ol.geom.Point(at) });
      p.setProperties({ geo_id: f.get("geo_id"), geo_name: f.get("geo_name"), __value: f.get("__value"), __ref: v, __circle: true });
      pts.push(p);
    });
    (reference.coarse || new Map()).forEach((c, id) => {
      if (!c.geometry || !(c.value > 0)) return;
      const at = interiorPoint(format.readGeometry(c.geometry, { featureProjection: "EPSG:3857", dataProjection: "EPSG:4326" }));
      if (!at) return;
      const p = new ol.Feature({ geometry: new ol.geom.Point(at) });
      p.setProperties({ geo_id: id, geo_name: c.name, __ref: c.value, __circle: true, __coarse: true });
      pts.push(p);
    });
    this._circleMax = pts.reduce((m, p) => Math.max(m, p.get("__ref")), 0);
    this.circleSource.addFeatures(pts);
  }

  /**
   * The values spread over a dasymetric layer's H3 hexagons (Dasymetric service,
   * POST /dsm/v1/layers/{id}/distribute): fc is its GeoJSON FeatureCollection
   * (properties h3, value, area_ha, units), names a Map geo_id -> name of the
   * places the values came from. Same classification, ramp and legend as the
   * admin choropleth.
   * heat: drawn as a heatmap of the hexagons (one point per hexagon, weighted by its value) instead.
   * reference, circles, units ([{geo_id, geo_name, value}], the admin units the values came from): the
   * reference's proportional circles over the hexagons, one per unit (the reference is per admin unit),
   * as on the multivariate admin map.
   */
  renderHexagons(fc, metricLabel, names = new Map(), boundaries = {}, heat = false, reference = null, circles = false, units = []) {
    this.metricLabel = metricLabel;
    this.reference = reference;
    this.refCircles = !!(circles && reference);
    this.circleSource.clear();
    this.note = "";
    this.hexMode = { name: fc.name, period: fc.period || "", res: fc.h3_res, mode: fc.mode, notes: fc.notes || [], heat };
    this.vectorSource.clear();
    const features = new ol.format.GeoJSON().readFeatures(fc, { featureProjection: "EPSG:3857", dataProjection: "EPSG:4326" });
    features.forEach(f => {
      const h3 = f.get("h3");
      // geo_id / geo_name let the spatial analysis (spatial.js) treat each hexagon as a place
      f.setProperties({
        __hex: true, __value: f.get("value"), __ref: null, geo_id: h3, geo_name: `H3 ${h3}`,
        __unitNames: (f.get("units") || []).map(g => names.get(g) || g),
      });
    });
    this._lastRows = features.map(f => ({ geo_id: f.get("h3"), geo_name: f.get("geo_name"), value: f.get("value") }));
    this.breaks = this.computeBreaks(this._lastRows.map(r => r.value));
    this.vectorSource.addFeatures(features);
    this._clearHeat();
    if (heat) this._fillHeat(features);
    // the units of the selected level, outlined over the hexagons
    this.boundarySource.clear();
    const fmt = new ol.format.GeoJSON();
    this.boundarySource.addFeatures(Object.entries(boundaries).filter(([, g]) => g).map(([id, g]) =>
      fmt.readFeature({ type: "Feature", id, geometry: g, properties: {} },
        { featureProjection: "EPSG:3857", dataProjection: "EPSG:4326" })));
    // the reference's circles on the units' outlines
    this._circleRows = units;
    if (this.refCircles) {
      const unitFeatures = units.filter(u => boundaries[u.geo_id]).map(u => {
        const f = fmt.readFeature({ type: "Feature", geometry: boundaries[u.geo_id], properties: {} },
          { featureProjection: "EPSG:3857", dataProjection: "EPSG:4326" });
        f.setProperties({ geo_id: u.geo_id, geo_name: u.geo_name, __value: u.value, __ref: reference.values.get(u.geo_id) ?? null });
        return f;
      });
      this._addCircles(unitFeatures, reference);
    }
    if (typeof SpAnalysis !== "undefined") SpAnalysis.dataChanged();
    if (features.length > 0 && !this.picking) {
      this.map.getView().fit(this.vectorSource.getExtent(), { padding: [40, 40, 40, 40], maxZoom: 12 });
    }
    this.renderLegend(metricLabel);
  }

  // Heatmap points: each hexagon's centre, weighted by its value over the 98th percentile of the values
  // (capped at 1), so a few extreme hexagons do not wash out the rest; times HEAT_POINT_WEIGHT, as the
  // kernels of about four neighbours overlap on every spot (with weight w they add to 1 - (1 - w)^4: a
  // field of top values reaches ~0.8, not a flat saturated colour).
  _fillHeat(features) {
    const vals = features.map(f => f.get("__value")).filter(v => v != null && isFinite(v) && v > 0).sort((a, b) => a - b);
    const cap = vals.length ? vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.98))] : 1;
    this.heatMax = cap;
    this.heatSource.addFeatures(features.filter(f => f.get("__value") > 0).map(f => new ol.Feature({
      geometry: new ol.geom.Point(ol.extent.getCenter(f.getGeometry().getExtent())),
      __w: HEAT_POINT_WEIGHT * Math.min(1, f.get("__value") / (cap || 1)),
    })));
    this.heatLayer.setGradient(this._heatGradient());
    this.heatLayer.setVisible(true);
    this._fitHeatRadius();
  }

  _clearHeat() {
    this.heatSource.clear();
    this.heatLayer.setVisible(false);
  }

  // The standard heatmap colours, or light to dark in a picked colour (as the choropleth's ramp).
  _heatGradient() {
    return this.heatColor ? generateColorRamp(this.heatColor, 7) : HEAT_STANDARD_GRADIENT;
  }

  setHeatColor(color) {
    this.heatColor = color || null;
    this.heatLayer.setGradient(this._heatGradient());
    if (this.hexMode && this.hexMode.heat) this.renderLegend(this.metricLabel);
  }

  // Radius about the spacing of the layer's hexagons on screen at the current zoom (H3 mean edge length
  // per resolution; ground metres per pixel shrink with the cosine of the latitude), so they blend into
  // one surface; blur a bit wider.
  _fitHeatRadius() {
    if (!this.hexMode || !this.hexMode.heat) return;
    const edge = { 3: 59810, 4: 22606, 5: 8544, 6: 3229, 7: 1220, 8: 461 }[this.hexMode.res] || 3229;
    const view = this.map.getView();
    const lat = ol.proj.toLonLat(view.getCenter() || [0, 0])[1];
    const mPerPx = (view.getResolution() || 1) * Math.cos(lat * Math.PI / 180);
    const px = Math.max(3, Math.min(120, Math.sqrt(3) * edge / mPerPx));
    this.heatLayer.setRadius(px);
    this.heatLayer.setBlur(px * 1.3);
  }

  // The date range of the figures on the map (set by app.js refreshMap from the From / To filter).
  _periodHtml() {
    return this.dataPeriod ? `<div class="legend-note">${escapeHtml(t("map_legend_period"))}: ${escapeHtml(this.dataPeriod)}</div>` : "";
  }

  // Lines under the legend title: the dasymetric layer the hexagons come from, and its notes;
  // or a note on the admin map (e.g. why the hexagons could not be drawn).
  _legendNoteHtml() {
    if (this.hexMode) {
      const h = this.hexMode;
      return `<div class="legend-note">${escapeHtml(t(h.heat ? "map_conc_legend_heat" : "map_dsm_legend"))}: ${escapeHtml(h.name || "")}` +
        `${h.period ? ` (${escapeHtml(h.period)})` : ""}</div>` +
        h.notes.map(n => `<div class="legend-note legend-note-dim">${escapeHtml(n)}</div>`).join("");
    }
    return this.note ? `<div class="legend-note legend-note-warn">${escapeHtml(this.note)}</div>` : "";
  }

  // Recompute breaks/legend from the last rendered data and force
  // OpenLayers to re-invoke styleFeature() for every existing feature -
  // classification method/class count/color controls only change how
  // the SAME values are bucketed/painted, not what data is shown, so
  // there's no need to refetch or rebuild features (unlike render()).
  restyle() {
    const values = this._lastRows.map(r => r.value);
    this.breaks = this.computeBreaks(values);
    this.vectorLayer.changed();
    this.renderLegend(this.metricLabel);
  }

  setClassificationMethod(method) {
    if (!CLASSIFICATION_METHODS[method]) return;
    this.classificationMethod = method;
    this.restyle();
  }

  setNumClasses(n) {
    const clamped = Math.max(3, Math.min(7, Math.round(n) || this.numClasses));
    this.numClasses = clamped;
    this.colors = generateColorRamp(this.baseColor, this.numClasses);
    this.restyle();
  }

  // Background map (BASE_MAPS key; "none" hides it).
  setBaseMap(key) {
    if (!BASE_MAPS[key]) key = "osm";
    this.baseMap = key;
    const src = baseMapSource(key);
    this.baseLayer.setVisible(!!src);
    if (src) this.baseLayer.setSource(src);
  }

  // Transparency of the choropleth (0 = opaque, 100 = invisible); the base map shows through.
  setTransparency(pct) {
    const t = Math.max(0, Math.min(100, Number(pct) || 0));
    this.vectorLayer.setOpacity(1 - t / 100);
    this.heatLayer.setOpacity(1 - t / 100);
  }

  setBaseColor(color) {
    this.baseColor = color;
    this.colors = generateColorRamp(this.baseColor, this.numClasses);
    this.restyle();
  }

  // How many decimal places to display breaks at, based on the overall
  // max break value's magnitude - Math.round() alone (this method's
  // previous behavior) is right for record counts/economic amounts/
  // human counts but collapses every class to "0 - 0" for a target
  // whose values live under 1, like Disaster Severity Index (typically
  // 0.0001-0.9 - Max-Min normalized, see analysis.py). >=100 still
  // rounds to whole numbers (unchanged for existing large-value
  // targets); smaller max values get progressively more decimals so at
  // least ~2 significant figures of the SMALLEST nonzero break remain
  // visible.
  _legendDecimals(maxVal) {
    return decimalsForMagnitude(maxVal);
  }

  // The circles' key: three nested circles (the largest value shown, about a third and a tenth of
  // it), the places without a reference value, and how the two variables go together across the
  // units that have both (Pearson r and Spearman rho, TsMath in tsanalysis.js).
  _circleLegendHtml() {
    if (!this.refCircles || !this.reference) return "";
    const esc = escapeHtml;
    const ref = this.reference;
    const coarse = ref.coarse || new Map();
    const covered = (id) => ref.values.get(id) != null || [...coarse.keys()].some(c => String(id || "").startsWith(c));
    const rows = this._circleRows || this._lastRows;
    const missing = rows.filter(r => !covered(r.geo_id)).length;
    // the circles stand on coarser units: name their level
    const coarseLevel = coarse.size ? [...coarse.values()][0].level : null;
    let key = "";
    if (this._circleMax > 0) {
      const R = REF_CIRCLE_MAX_RADIUS;
      const vals = [this._circleMax, roundSignificant(this._circleMax / 3), roundSignificant(this._circleMax / 10)];
      const h = 2 * R + 12; // room above the largest circle for its label
      const circles = vals.map(v => {
        const r = Math.max(REF_CIRCLE_MIN_RADIUS, R * Math.sqrt(v / this._circleMax));
        const cy = h - 2 - r;
        return `<circle cx="${R + 2}" cy="${cy}" r="${r}" fill="${REFERENCE_COLOR}33" stroke="${REFERENCE_COLOR}" stroke-width="1"/>` +
          `<line x1="${R + 2}" y1="${cy - r}" x2="${2 * R + 10}" y2="${cy - r}" stroke="${REFERENCE_COLOR}" stroke-width="0.6" stroke-dasharray="2 2"/>` +
          `<text x="${2 * R + 12}" y="${cy - r + 3}" font-size="10" fill="currentColor">${esc(formatMetricValue(v))}</text>`;
      }).join("");
      key = `<svg class="ref-circle-key" width="${2 * R + 90}" height="${h}" aria-hidden="true">${circles}</svg>`;
    }
    const both = rows
      .map(r => [r.value, ref.values.get(r.geo_id)])
      .filter(([x, y]) => x != null && !isNaN(x) && y != null && !isNaN(y));
    let corr = "";
    if (both.length >= 3 && typeof TsMath !== "undefined") {
      const xs = both.map(p => p[0]), ys = both.map(p => p[1]);
      const r = TsMath.pearson(xs, ys), rho = TsMath.pearson(TsMath.ranks(xs), TsMath.ranks(ys));
      const f = (v) => (v == null ? "–" : v.toFixed(2));
      corr = `<div class="legend-note" title="${esc(t("refc_corr_t"))}">${esc(t("refc_corr"))}: r ${f(r)} · ρ ${f(rho)} (${both.length})</div>`;
    }
    return `<div class="ref-circle-legend">
      <div class="legend-title" style="color:${REFERENCE_COLOR}">&#9679; ${esc(ref.label)}</div>
      ${key}
      ${coarseLevel != null ? `<div class="legend-note">${esc(t("refc_coarse").replace("{level}", adminLevelName(coarseLevel)))}</div>` : ""}
      ${missing ? `<div class="legend-note legend-note-dim">${esc(t("refc_missing"))} (${missing})</div>` : ""}
      ${corr}</div>`;
  }

  renderLegend(metricLabel) {
    if (!this.legendEl) return;
    if (this.analysis) {
      this.legendEl.innerHTML = this.analysis.legend();
      return;
    }
    let html = `<div class="legend-title">${metricLabel}</div>` + this._periodHtml() + this._legendNoteHtml();
    if (this.hexMode && this.hexMode.heat) {
      // a continuous surface: a light-to-dark bar, darkest from the hexagon value it saturates at
      const max = formatMetricValue(this.heatMax || 0);
      html += `<div class="legend-heat" style="background:linear-gradient(to right, ${this._heatGradient().join(", ")})"></div>` +
        `<div class="legend-heat-labels"><span>${escapeHtml(t("level_low"))}</span>` +
        `<span>${escapeHtml(t("level_high"))} (≥ ${escapeHtml(max)} ${escapeHtml(t("map_conc_per_hex"))})</span></div>`;
      this.legendEl.innerHTML = html + this._circleLegendHtml();
      return;
    }
    const decimals = this._legendDecimals(this.breaks[this.breaks.length - 1]);
    const fmt = (v) => v.toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    // See _breaksAreDegenerate / colorForValue() - one flat row instead
    // of N identical-looking "1,488 - 1,488" ones, matching the single
    // darkest color colorForValue() actually paints every geography with
    // in this state.
    if (this._breaksAreDegenerate) {
      html += `<div class="legend-row">
        <span class="legend-swatch" style="background:${this.colors[this.colors.length - 1]}"></span>
        <span>${fmt(this.breaks[0])}</span>
      </div>`;
      html += `<div class="legend-row">
        <span class="legend-swatch" style="background:${NO_DATA_COLOR}"></span>
        <span>${t("map_no_data")}</span>
      </div>`;
      this.legendEl.innerHTML = html + this._circleLegendHtml();
      return;
    }
    let prev = 0;
    this.breaks.forEach((b, i) => {
      // Round once (to `decimals` places) and carry that SAME rounded
      // value forward as the next row's displayed floor - carrying the
      // raw `b` instead (as this used to) let a class's displayed
      // ceiling (rounded up, e.g. 5.6 -> "6") sit ABOVE the next
      // class's displayed floor (still raw, "5.6"), reading as
      // overlapping ranges. Most visible with small integer counts
      // (e.g. Human Effect/Deaths) where rounding is a large fraction
      // of the class width.
      const upper = Number(b.toFixed(decimals));
      html += `<div class="legend-row">
        <span class="legend-swatch" style="background:${this.colors[i]}"></span>
        <span>${fmt(prev)} - ${fmt(upper)}</span>
      </div>`;
      prev = upper;
    });
    html += `<div class="legend-row">
      <span class="legend-swatch" style="background:${NO_DATA_COLOR}"></span>
      <span>${t("map_no_data")}</span>
    </div>`;
    this.legendEl.innerHTML = html + this._circleLegendHtml();
  }
}
