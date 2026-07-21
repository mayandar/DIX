/**
 * Jenks natural breaks (Fisher-Jenks optimization). Given data sorted
 * ascending and a class count, returns nClasses+1 boundaries
 * [min, b1, ..., b(n-1), max] that minimize within-class variance.
 * Standard dynamic-programming implementation (as in simple-statistics).
 */
function jenksBreaks(data, nClasses) {
  const n = data.length;

  const lowerClassLimits = [];
  const varianceCombinations = [];
  for (let i = 0; i <= n; i++) {
    lowerClassLimits.push(new Array(nClasses + 1).fill(0));
    varianceCombinations.push(new Array(nClasses + 1).fill(0));
  }

  for (let c = 1; c <= nClasses; c++) {
    lowerClassLimits[1][c] = 1;
    varianceCombinations[1][c] = 0;
    for (let j = 2; j <= n; j++) varianceCombinations[j][c] = Infinity;
  }

  for (let l = 2; l <= n; l++) {
    let sum = 0, sumSquares = 0, w = 0, variance = 0;
    for (let m = 1; m <= l; m++) {
      const lowerClassLimit = l - m + 1;
      const val = data[lowerClassLimit - 1];
      w++;
      sum += val;
      sumSquares += val * val;
      variance = sumSquares - (sum * sum) / w;
      const prevIdx = lowerClassLimit - 1;
      if (prevIdx !== 0) {
        for (let c = 2; c <= nClasses; c++) {
          if (varianceCombinations[l][c] >= (variance + varianceCombinations[prevIdx][c - 1])) {
            lowerClassLimits[l][c] = lowerClassLimit;
            varianceCombinations[l][c] = variance + varianceCombinations[prevIdx][c - 1];
          }
        }
      }
    }
    lowerClassLimits[l][1] = 1;
    varianceCombinations[l][1] = variance;
  }

  const kclass = new Array(nClasses + 1).fill(0);
  kclass[0] = data[0];
  kclass[nClasses] = data[n - 1];
  let k = n;
  for (let c = nClasses; c >= 2; c--) {
    const id = lowerClassLimits[k][c] - 2;
    kclass[c - 1] = data[id];
    k = lowerClassLimits[k][c] - 1;
  }
  return kclass;
}

class ChoroplethMap {
  constructor(targetId, legendId) {
    this.vectorSource = new ol.source.Vector();

    this.vectorLayer = new ol.layer.Vector({
      source: this.vectorSource,
      style: (feature) => this.styleFeature(feature),
    });

    this.map = new ol.Map({
      target: targetId,
      layers: [
        new ol.layer.Tile({ source: new ol.source.OSM() }),
        this.vectorLayer,
      ],
      view: new ol.View({ center: ol.proj.fromLonLat([-74.3, 4.6]), zoom: 5 }),
    });

    this.legendEl = document.getElementById(legendId);
    this.breaks = [];
    this.lowerBound = 0;
    this.colors = ["#ffffcc", "#c2e699", "#78c679", "#31a354", "#006837"];
    this.metricLabel = "Total";

    this._setupTooltip();
  }

  _setupTooltip() {
    this.tooltipEl = document.createElement("div");
    this.tooltipEl.className = "ol-tooltip";
    this.tooltipEl.style.display = "none";
    document.body.appendChild(this.tooltipEl);

    this.map.on("pointermove", (evt) => {
      if (evt.dragging) { this.tooltipEl.style.display = "none"; return; }
      const feature = this.map.forEachFeatureAtPixel(evt.pixel, f => f);
      if (feature) {
        const props = feature.getProperties();
        const val = props.__value;
        this.tooltipEl.innerHTML =
          `<strong>${props.geo_name || "Unknown"}</strong><br>${this.metricLabel}: ${val != null ? val.toLocaleString() : "N/A"}`;
        this.tooltipEl.style.display = "block";
        this.tooltipEl.style.left = (evt.originalEvent.pageX + 12) + "px";
        this.tooltipEl.style.top = (evt.originalEvent.pageY + 12) + "px";
      } else {
        this.tooltipEl.style.display = "none";
      }
    });
  }

  /**
   * Natural Breaks (Jenks) classification. Returns the upper bound of each
   * of the `colors.length` classes (last = data max) and records the data
   * minimum (`this.lowerBound`) so the legend can show true class ranges.
   */
  computeBreaks(values) {
    const n = this.colors.length;
    const clean = values.filter(v => v != null && !isNaN(v)).sort((a, b) => a - b);

    if (clean.length === 0) {
      this.lowerBound = 0;
      return new Array(n).fill(0);
    }

    this.lowerBound = clean[0];

    // With fewer distinct values than classes, Jenks is degenerate; use the
    // distinct values directly as upper bounds, padded with the max.
    const distinct = [...new Set(clean)];
    if (distinct.length <= n) {
      const ub = distinct.slice();
      while (ub.length < n) ub.push(clean[clean.length - 1]);
      return ub;
    }

    // kclass = [min, b1, ..., b(n-1), max]; upper bounds are kclass[1..n].
    const kclass = jenksBreaks(clean, n);
    return kclass.slice(1);
  }

  colorForValue(value) {
    if (value == null || isNaN(value)) return "#cccccc";
    for (let i = 0; i < this.breaks.length; i++) {
      if (value <= this.breaks[i]) return this.colors[i];
    }
    return this.colors[this.colors.length - 1];
  }

  styleFeature(feature) {
    const value = feature.get("__value");
    const fill = this.colorForValue(value);
    const label = value != null ? Math.round(value).toLocaleString() : "";
    return new ol.style.Style({
      fill: new ol.style.Fill({ color: fill + "cc" }),
      stroke: new ol.style.Stroke({ color: "#555", width: 1 }),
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
  render(rows, geoJsonByGeoId, metricLabel, { fitView = true } = {}) {
    this.metricLabel = metricLabel;
    this.vectorSource.clear();

    const values = rows.map(r => r.value);
    this.breaks = this.computeBreaks(values);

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
      });
      features.push(feature);
    });

    this.vectorSource.addFeatures(features);

    if (features.length > 0 && fitView) {
      const extent = this.vectorSource.getExtent();
      this.map.getView().fit(extent, { padding: [40, 40, 40, 40], maxZoom: 12 });
    }

    this.renderLegend(metricLabel);
  }

  renderLegend(metricLabel) {
    if (!this.legendEl) return;
    let html = `<div class="legend-title">${metricLabel}` +
      `<div class="legend-method">Natural Breaks (Jenks)</div></div>`;
    let prev = this.lowerBound != null ? this.lowerBound : 0;
    this.breaks.forEach((b, i) => {
      // Skip empty classes (upper bound == lower bound) so the legend shows
      // only the real Jenks ranges (e.g. when few distinct values exist).
      if (i > 0 && b <= prev) return;
      html += `<div class="legend-row">
        <span class="legend-swatch" style="background:${this.colors[i]}"></span>
        <span>${Math.round(prev).toLocaleString()} - ${Math.round(b).toLocaleString()}</span>
      </div>`;
      prev = b;
    });
    html += `<div class="legend-row">
      <span class="legend-swatch" style="background:#cccccc"></span>
      <span>No data</span>
    </div>`;
    this.legendEl.innerHTML = html;
  }
}