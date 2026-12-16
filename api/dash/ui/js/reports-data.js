/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: Reports: a result's data and its preview - each stored query replayed against Damages
 * (RESULT_DATA_FETCHERS), drawn as a map, chart or table. Loaded before reports.js.
 */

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
// A query stored before it kept its region reads the report's region(s), else the dashboard's.
function queryRegion(q) {
  if (q.reg_id) return q.reg_id;
  const regions = (currentReport && currentReport.regions) || [];
  return regions.length ? regions.join(",") : (state.reg_id || undefined);
}

function previewFiltersFor(query) {
  return { reg_id: queryRegion(query.query || {}), ...previewFiltersForTarget(query) };
}

function previewFiltersForTarget(query) {
  const q = query.query || {};
  const target = resolveQueryTarget(q);
  const hips_ids = (q.hips_ids || []).length ? q.hips_ids.join(",") : undefined;
  const geo_ids = (q.geo_ids || []).length ? q.geo_ids.join(",") : undefined;
  const date_from = q.date_from || undefined;
  const date_to = q.date_to || undefined;

  if (target === "human") {
    return {
      humaneff_ids: (q.human_effect_ids || []).length ? q.human_effect_ids.join(",") : undefined,
      // several effects are a sum (the dashboard's "Sum values"); results.rs filters() alike
      combine: (q.human_effect_ids || []).length > 1 ? true : undefined,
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
    // several assets only with Economic, added up
    combine: q.metric === "economic" && (q.asset_ids || []).length > 1 ? true : undefined,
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
  // the Disaster Severity Index: one route per shape, the totalization in its parameters
  dsi: {
    map: (f, q) => Api.dsiByGeography(q.geo_level ? { ...f, geo_level: q.geo_level } : f),
    hazard: (f, q) => Api.dsiByHips(q.hazard_level ? { ...f, hazard_level: q.hazard_level } : f),
    timeseries: (f, q) => Api.dsiTimeseries({ ...f, temporal_bucket: q.temporal_bucket || "month" }),
    distribution: (f, q) => Api.geographyDistributionDsi(q.geo_level ? { ...f, geo_level: q.geo_level } : f),
    table: (f, q) => Api.totalsTableDsi(withTableTotalization(f, q)),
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
// A stored query that draws several variables on their own (Reports results.rs variables()): several
// human effects not added together, or more than one asset and metric.
function queryVariables(q) {
  const target = resolveQueryTarget(q);
  if (target === "human") return q.human_sum === false && (q.human_effect_ids || []).length > 1 ? q.human_effect_ids.length : 0;
  if (target !== "assets" || !q.asset_metrics) return 0;
  const sum = "asset_sum" in q ? !!q.asset_sum : q.metric === "damaged_destroyed";
  const n = (q.asset_ids || []).reduce((a, id) => {
    const p = q.asset_metrics[id] || metricParts(q.metric || "total");
    return a + (p.length === 2 && sum ? 1 : p.length);
  }, 0);
  return n > 1 ? n : 0;
}

function fetchResultData(query, kind) {
  const q = query.query || {};
  const target = resolveQueryTarget(q);
  // several variables: computed by Reports, one row (or table column, or figure) per variable
  if (queryVariables(q) && query.qry_id) return Api.queryData(query.qry_id, kind);
  const filters = previewFiltersFor(query);
  if (kind === "figure") {
    return target === "dsi"
      ? Promise.reject(new Error("The DSI is relative: it has no total."))
      : Api.total(target, filters);
  }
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
  if (queryVariables(q)) return "Value";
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
// A result with "Loading…" under it while its data is computed (a map also waits for its
// geometries, which can take a while).
async function renderResultPreview(container, ...args) {
  const drawing = renderResultPreviewNow(container, ...args);  // its box is added at once
  const loading = Object.assign(document.createElement("p"), { className: "hint rp-loading", textContent: "Loading…" });
  container.appendChild(loading);
  try { await drawing; } finally { loading.remove(); }
}

async function renderResultPreviewNow(container, result, query, myToken, sectionLabel, opts = {}) {
  const style = result.style || {};
  const kind = style.kind;

  const box = document.createElement("div");
  box.className = sectionLabel ? "rp-infocard" : "rp-result";
  box.innerHTML = `
    ${sectionLabel ? `<div class="rp-infocard-section">${esc(sectionLabel)}</div>` : ""}
    ${opts.editable
      ? editable("result.name", result.res_id, result.name, "Block title", { single: true, cls: "rp-result-title" })
        + editable("result.description", result.res_id, result.description, "Add a note…", { cls: "rp-result-desc" })
      : `<div class="rp-result-title">${esc(result.name)}</div>
    ${result.description ? `<div class="rp-result-desc">${esc(result.description)}</div>` : ""}`}
  `;
  container.appendChild(box);

  if (!kind) {
    box.insertAdjacentHTML("beforeend", `<p class="hint">No style captured for this result.</p>`);
    return;
  }

  // "scenario_*" results aren't captured from a live dashboard view -
  // they're produced by integrating a Scenario (see
  // backend/app/routers/reports.py's run_scenario()). Re-running that
  // scenario here (rather than storing its computed values) keeps the
  // same "never store frozen data" principle every other result already
  // follows.
  const isScenario = kind.startsWith("scenario_");

  // the map or graph as the analytics window showed it when it was added (reports.js captureResult)
  if (!isScenario && typeof style.image === "string" && /^data:image\/(png|jpeg);base64,/.test(style.image)) {
    const img = Object.assign(document.createElement("img"), { src: style.image, alt: result.name || "", className: "rp-result-img" });
    box.appendChild(img);
    await img.decode().catch(() => null);
    return;
  }

  let rows, scenarioRun = null;
  try {
    if (isScenario) {
      scenarioRun = await Api.runScenario(style.sce_id);
      rows = scenarioRun.rows;
    } else {
      rows = await fetchResultData(query, kind);
    }
  } catch (e) {
    box.insertAdjacentHTML("beforeend", `<p class="hint">Could not load data: ${esc(e.message)}</p>`);
    return;
  }
  if (myToken !== previewRenderToken) return;

  // a headline figure: one big number, the block's title under it, then its unit
  // several variables: one figure each, its name under it
  if (kind === "figure" && Array.isArray(rows)) {
    box.classList.add("rp-result-figure");
    box.insertAdjacentHTML("afterbegin", `<div class="rp-figures">${rows.map(r => `<div><div class="rp-figure-value">${r.value != null ? formatFigure(r.value) : "—"}</div><div class="rp-figure-unit">${esc(r.asset || "")}</div></div>`).join("")}</div>`);
    return;
  }
  if (kind === "figure") {
    const v = rows && rows.value;
    box.classList.add("rp-result-figure");
    box.insertAdjacentHTML("afterbegin", `<div class="rp-figure-value">${v != null ? formatFigure(v) : "—"}</div>`);
    box.insertAdjacentHTML("beforeend", `<div class="rp-figure-unit">${esc(metricLabelFor(query))}</div>`);
    return;
  }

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
      box.insertAdjacentHTML("beforeend", `<p class="hint">No data for the captured filters.</p>`);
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
    box.insertAdjacentHTML("beforeend", `<p class="hint">No data for the captured filters.</p>`);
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
  document.getElementById("reportTypeSwitch").hidden = !visible;
}
