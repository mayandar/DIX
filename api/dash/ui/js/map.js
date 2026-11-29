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

function generateColorRamp(baseColor, numClasses) {
  const base = hexToRgb(baseColor);
  const tint = {
    r: 255 + (base.r - 255) * 0.15,
    g: 255 + (base.g - 255) * 0.15,
    b: 255 + (base.b - 255) * 0.15,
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

// ---------------- Bivariate scheme ----------------
//
// Joshua Stevens, "Bivariate Choropleth Maps: A How-to Guide" (2015):
// 3 classes per variable (9 in all), each variable classified on its own,
// two sequential single-hue ramps of neighbouring-complementary hues blended
// (darken/multiply) so that every path - only the target high, only the
// reference high, both high - grows darker and more saturated. These are his
// published 3x3 colours. Rows = reference class (0 low .. 2 high, bottom to
// top), columns = target (damage) class (0 low .. 2 high, left to right):
// bottom-left low/low (light grey), top-right high/high (darkest).
const BIVARIATE_COLORS = [
  ["#e8e8e8", "#e4acac", "#c85a5a"],
  ["#b0d5df", "#ad9ea5", "#985356"],
  ["#64acbe", "#627f8c", "#574249"],
];
const BIVARIATE_X_COLOR = "#c85a5a"; // target (damage) hue
const BIVARIATE_Y_COLOR = "#64acbe"; // reference hue
const NO_DATA_COLOR = "#cccccc";

// Tertile class (0, 1, 2) of a value against quantileBreaks(values, 3)
// upper bounds; null when there is no value. A variable with a single
// distinct value has no spread to classify: everything is the low class.
function tertileClass(value, breaks) {
  if (value == null || isNaN(value)) return null;
  for (let i = 0; i < breaks.length; i++) if (value <= breaks[i]) return i;
  return breaks.length - 1;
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
  return new ol.source.XYZ({ url: b.url, attributions: b.attributions, maxZoom: b.maxZoom || 19 });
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
    // hazEvents(), backed by ogc.py's "hazevents" collection), listed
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

    this.baseLayer = new ol.layer.Tile({ source: baseMapSource("osm") });
    this.baseMap = "osm";

    this.map = new ol.Map({
      target: targetId,
      layers: [
        this.baseLayer,
        this.heatLayer,
        this.vectorLayer,
        this.boundaryLayer,
        this.hazEventsLayer,
      ],
      view: new ol.View({ center: ol.proj.fromLonLat([-74.3, 4.6]), zoom: 5 }),
    });
    this.map.getView().on("change:resolution", () => this._fitHeatRadius());

    this.legendEl = document.getElementById(legendId);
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
    // Second variable (a Reference dataset) - set by render(); when present
    // the map is a bivariate choropleth (see BIVARIATE_COLORS) and the
    // classification/ranges/color controls do not apply.
    // {label, year, values: Map geo_id -> value}, plus its tertile breaks.
    this.reference = null;
    this.xBreaks = [];
    this.yBreaks = [];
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
            `<strong>${props.fullname || props.name || t("map_haz_event")}</strong>` +
            (props.alert_level ? `<br>Alert level: ${props.alert_level}` : "");
        } else {
          const val = props.__value;
          let html =
            `<strong>${escapeHtml(props.geo_name || t("map_unknown"))}</strong><br>${escapeHtml(this.metricLabel)}: ${val != null ? formatMetricValue(val) : t("map_na")}`;
          if (this.reference) {
            const ref = props.__ref;
            html += `<br>${escapeHtml(this.reference.label)}: ${ref != null ? formatMetricValue(ref) : "N/A"}`;
            const cls = this._bivariateClasses(val, ref);
            if (cls) html += `<br><em>${escapeHtml(this._bivariateClassText(cls.x, cls.y))}</em>`;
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
  // COLLECTIONS["hazevents"] in ogc.py, no per-part attribute exists to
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
    if (geom.getType() !== "MultiPolygon") return [feature];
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
  // list of {guuid, name, fullname, alert_level, color} for the caller
  // (app.js) to build one checkbox per event from (color for a
  // matching swatch, so the list and the map agree on which color is
  // which event). A region with no hazevents layer (see ogc.py's
  // COLLECTIONS["hazevents"]) just yields an empty list, not an error.
  // `regId` isn't compared against what a cached promise was fetched
  // with - resetHazEvents() (called by app.js's changeRegion()) clears
  // the cache instead, so a stale region's promise is never reused.
  loadHazEvents(regId) {
    if (!this._hazEventsPromise) {
      this._hazEventsPromise = Api.hazEvents(regId).then(fc => {
        const format = new ol.format.GeoJSON();
        const rawFeatures = format.readFeatures(fc, { featureProjection: "EPSG:3857", dataProjection: "EPSG:4326" });
        rawFeatures.forEach(f => f.set("__hazEvent", true));
        const features = rawFeatures.flatMap(f => this._explodeHazEventParts(f));
        this.hazEventsSource.addFeatures(features);
        const palette = charts._palette(rawFeatures.length);
        this.hazEventColors = new Map(rawFeatures.map((f, i) => [f.get("guuid"), palette[i]]));
        return rawFeatures.map((f, i) => ({
          guuid: f.get("guuid"), name: f.get("name"), fullname: f.get("fullname"), alert_level: f.get("alert_level"),
          color: palette[i],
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
  }

  setHazEventVisible(guuid, visible) {
    if (visible) this.hazEventsChecked.add(guuid); else this.hazEventsChecked.delete(guuid);
    this.hazEventsLayer.changed();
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
    if (value == null || isNaN(value)) return "#cccccc";
    if (this._breaksAreDegenerate) return this.colors[this.colors.length - 1];
    for (let i = 0; i < this.breaks.length; i++) {
      if (value <= this.breaks[i]) return this.colors[i];
    }
    return this.colors[this.colors.length - 1];
  }

  // {x, y} tertile classes of a (target, reference) pair, or null when
  // either is missing - such places are painted NO_DATA_COLOR.
  _bivariateClasses(value, refValue) {
    const x = tertileClass(value, this.xBreaks);
    const y = tertileClass(refValue, this.yBreaks);
    return x == null || y == null ? null : { x, y };
  }

  _bivariateClassText(x, y) {
    const lvl = (i) => t(["level_low", "level_medium", "level_high"][i]);
    return `${this.metricLabel}: ${lvl(x)} · ${this.reference.label}: ${lvl(y)}`;
  }

  styleFeature(feature) {
    const value = feature.get("__value");
    let fill;
    if (this.reference) {
      const cls = this._bivariateClasses(value, feature.get("__ref"));
      fill = cls ? BIVARIATE_COLORS[cls.y][cls.x] : NO_DATA_COLOR;
    } else {
      fill = this.colorForValue(value);
    }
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
   * second variable; given, the map is bivariate (target x reference).
   */
  render(rows, geoJsonByGeoId, metricLabel, reference = null, note = "") {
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
    this._computeBivariateBreaks();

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
    // new places and values: the spatial analysis, if its window is open, runs again
    if (typeof SpAnalysis !== "undefined") SpAnalysis.dataChanged();

    // not while geography is picked on the map (geopick.js): its view stays put
    if (features.length > 0 && !this.picking) {
      const extent = this.vectorSource.getExtent();
      this.map.getView().fit(extent, { padding: [40, 40, 40, 40], maxZoom: 12 });
    }

    this.renderLegend(metricLabel);
  }

  /**
   * The values spread over a dasymetric layer's H3 hexagons (Dasymetric service,
   * POST /dsm/v1/layers/{id}/distribute): fc is its GeoJSON FeatureCollection
   * (properties h3, value, area_ha, units), names a Map geo_id -> name of the
   * places the values came from. Same classification, ramp and legend as the
   * admin choropleth; no bivariate mode (the reference is per admin unit).
   * heat: drawn as a heatmap of the hexagons (one point per hexagon, weighted by its value) instead.
   */
  renderHexagons(fc, metricLabel, names = new Map(), boundaries = {}, heat = false) {
    this.metricLabel = metricLabel;
    this.reference = null;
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
    this._computeBivariateBreaks();
    this.vectorSource.addFeatures(features);
    this._clearHeat();
    if (heat) this._fillHeat(features);
    // the units of the selected level, outlined over the hexagons
    this.boundarySource.clear();
    const fmt = new ol.format.GeoJSON();
    this.boundarySource.addFeatures(Object.entries(boundaries).filter(([, g]) => g).map(([id, g]) =>
      fmt.readFeature({ type: "Feature", id, geometry: g, properties: {} },
        { featureProjection: "EPSG:3857", dataProjection: "EPSG:4326" })));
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

  // Tertiles of each variable over the places that have BOTH values (the
  // ones the 3x3 scheme can colour), so each axis splits the mapped places
  // into thirds.
  _computeBivariateBreaks() {
    this.xBreaks = [];
    this.yBreaks = [];
    if (!this.reference) return;
    const pairs = this._lastRows
      .map(r => [r.value, this.reference.values.get(r.geo_id)])
      .filter(([x, y]) => x != null && !isNaN(x) && y != null && !isNaN(y));
    this.xBreaks = quantileBreaks(pairs.map(p => p[0]), 3);
    this.yBreaks = quantileBreaks(pairs.map(p => p[1]), 3);
    this._bivariatePairs = pairs.length;
    this._bivariateSummary = this._summarizeBivariate();
  }

  // The numbers behind the bivariate map, over the places with both values:
  // how many there are, Pearson r and Spearman rho (TsMath, tsanalysis.js),
  // how many fall in each of the 9 classes, how many sit in the same third of
  // both variables, and the names (highest target first) in three corners.
  _summarizeBivariate() {
    const ref = this.reference;
    const places = this._lastRows
      .map(r => ({ name: r.geo_name || r.geo_id, x: r.value, y: ref.values.get(r.geo_id) }))
      .filter(p => p.x != null && !isNaN(p.x) && p.y != null && !isNaN(p.y));
    if (!places.length) return null;
    const counts = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]; // [reference class][target class]
    const corner = { both: [], target: [], reference: [] };
    places.forEach(p => {
      const cx = tertileClass(p.x, this.xBreaks), cy = tertileClass(p.y, this.yBreaks);
      counts[cy][cx]++;
      if (cx === 2 && cy === 2) corner.both.push(p);
      else if (cx === 2 && cy === 0) corner.target.push(p);
      else if (cx === 0 && cy === 2) corner.reference.push(p);
    });
    corner.both.sort((a, b) => b.x - a.x);
    corner.target.sort((a, b) => b.x - a.x);
    corner.reference.sort((a, b) => b.y - a.y);
    const xs = places.map(p => p.x), ys = places.map(p => p.y);
    return {
      n: places.length,
      pearson: TsMath.pearson(xs, ys),
      spearman: TsMath.pearson(TsMath.ranks(xs), TsMath.ranks(ys)),
      counts,
      same: counts[0][0] + counts[1][1] + counts[2][2],
      corner,
    };
  }

  _bivariateSummaryHtml() {
    const s = this._bivariateSummary;
    if (!s) return "";
    const esc = escapeHtml;
    const row = (label, value, title = "") =>
      `<div class="bv-srow"${title ? ` title="${esc(title)}"` : ""}><span>${esc(label)}</span><span>${value}</span></div>`;
    const pct = (k) => `${k} <span class="bv-dim">(${Math.round(100 * k / s.n)}%)</span>`;
    const f = (v) => (v == null ? "–" : v.toFixed(2));
    let html = `<div class="bv-summary"><div class="bv-stitle">${esc(t("bv_summary"))}</div>`;
    html += row(t("bv_s_places"), s.n);
    html += row(t("bv_s_corr"), `r ${f(s.pearson)} · ρ ${f(s.spearman)}`, t("bv_s_corr_t"));
    if (s.spearman != null) {
      const a = Math.abs(s.spearman);
      const text = a < 0.1 ? t("bv_s_none")
        : t("bv_s_relation")
          .replace("{strength}", t(a < 0.3 ? "bv_s_weak" : a < 0.5 ? "bv_s_moderate" : "bv_s_strong"))
          .replace("{direction}", t(s.spearman > 0 ? "bv_s_positive" : "bv_s_negative"));
      html += `<div class="bv-sread">${esc(text)}</div>`;
    }
    html += row(t("bv_s_same"), pct(s.same), t("bv_s_same_t"));
    const names = (list) => {
      if (!list.length) return "";
      const shown = list.slice(0, 3).map(p => p.name).join(", ");
      return `<div class="bv-snames" title="${esc(list.map(p => p.name).join(", "))}">${esc(shown)}${list.length > 3 ? ` +${list.length - 3}` : ""}</div>`;
    };
    html += row(t("bv_corner_both"), pct(s.corner.both.length)) + names(s.corner.both);
    html += row(t("bv_s_target_only"), pct(s.corner.target.length)) + names(s.corner.target);
    html += row(t("bv_s_ref_only"), pct(s.corner.reference.length)) + names(s.corner.reference);
    return html + "</div>";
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

  // 3x3 key, high reference on top, high target on the right. No value
  // ranges in the key: the axes say which variable grows where, the corners
  // name the four extreme cases, each cell shows how many places are in its
  // class and its title (and the map tooltip) names the class; the values
  // are in the tooltip. Under the key, the analysis summary
  // (_bivariateSummaryHtml).
  _renderBivariateLegend(metricLabel) {
    const ref = this.reference;
    const missing = this._lastRows.filter(r => r.value == null || ref.values.get(r.geo_id) == null).length;
    const counts = this._bivariateSummary ? this._bivariateSummary.counts : null;
    let cells = "";
    for (let y = 2; y >= 0; y--) {
      for (let x = 0; x <= 2; x++) {
        const n = counts ? counts[y][x] : "";
        const title = this._bivariateClassText(x, y) + (counts ? ` (${n})` : "");
        cells += `<span class="bv-cell${x + y >= 3 ? " bv-dark" : ""}" style="background:${BIVARIATE_COLORS[y][x]}" title="${escapeHtml(title)}">${n}</span>`;
      }
    }
    const flat = (b) => b.length && b.every(v => v === b[0]);
    let notes = "";
    if (!this._bivariatePairs) {
      notes += `<div class="bv-note">${escapeHtml(t("bv_no_pairs"))}</div>`;
    } else if (flat(this.yBreaks)) {
      notes += `<div class="bv-note">${escapeHtml(t("bv_flat_reference"))}</div>`;
    }
    this.legendEl.innerHTML = `
      <div class="legend-title">${escapeHtml(metricLabel)} × ${escapeHtml(ref.label)}</div>
      ${this._periodHtml()}
      <div class="bv-legend">
        <span class="bv-axis-y" style="color:${BIVARIATE_Y_COLOR}">${escapeHtml(ref.label)} &rarr;</span>
        <div class="bv-key">
          <span class="bv-corner bv-tl">${escapeHtml(t("bv_corner_ref_only"))}</span>
          <span class="bv-corner bv-tr">${escapeHtml(t("bv_corner_both"))}</span>
          <div class="bv-grid">${cells}</div>
          <span class="bv-corner bv-bl">${escapeHtml(t("bv_corner_neither"))}</span>
          <span class="bv-corner bv-br">${escapeHtml(t("bv_corner_target_only"))}</span>
        </div>
      </div>
      <div class="bv-axis-x" style="color:${BIVARIATE_X_COLOR}">${escapeHtml(metricLabel)} &rarr;</div>
      <div class="bv-note">${escapeHtml(t("bv_tertiles"))}</div>
      ${missing ? `<div class="legend-row"><span class="legend-swatch" style="background:${NO_DATA_COLOR}"></span><span>${escapeHtml(t("bv_missing"))} (${missing})</span></div>` : ""}
      ${notes}
      ${this._bivariateSummaryHtml()}`;
  }

  renderLegend(metricLabel) {
    if (!this.legendEl) return;
    if (this.analysis) {
      this.legendEl.innerHTML = this.analysis.legend();
      return;
    }
    if (this.reference) {
      this._renderBivariateLegend(metricLabel);
      return;
    }
    let html = `<div class="legend-title">${metricLabel}</div>` + this._periodHtml() + this._legendNoteHtml();
    if (this.hexMode && this.hexMode.heat) {
      // a continuous surface: a light-to-dark bar, darkest from the hexagon value it saturates at
      const max = formatMetricValue(this.heatMax || 0);
      html += `<div class="legend-heat" style="background:linear-gradient(to right, ${this._heatGradient().join(", ")})"></div>` +
        `<div class="legend-heat-labels"><span>${escapeHtml(t("level_low"))}</span>` +
        `<span>${escapeHtml(t("level_high"))} (≥ ${escapeHtml(max)} ${escapeHtml(t("map_conc_per_hex"))})</span></div>`;
      this.legendEl.innerHTML = html;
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
        <span class="legend-swatch" style="background:#cccccc"></span>
        <span>${t("map_no_data")}</span>
      </div>`;
      this.legendEl.innerHTML = html;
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
      <span class="legend-swatch" style="background:#cccccc"></span>
      <span>${t("map_no_data")}</span>
    </div>`;
    this.legendEl.innerHTML = html;
  }
}
