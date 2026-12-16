/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: Main dashboard controller: global state, Target switching,
 * filters, region selector and refresh of map and charts.
 */

const state = {
  // Which region(s) every fetch is scoped to - one id, or several comma
  // separated ("ETH,KEN") analysed together. Starts null - resolved once
  // initRegionSelector() runs (persisted choice from a prior session if
  // there is one, else the backend's own configured default) - every
  // current*Filters() builder below sends it as reg_id, falling back
  // server-side to that same configured default if it's still null for
  // any reason (an unfetched region list, say), so nothing breaks
  // before it resolves.
  reg_id: null,
  sectorIds: [],
  assetIds: [],
  hipsIds: [],
  geoIds: [],
  humanEffectIds: [],
  // Human effects: one at a time, or several added together ("Sum values")
  humanSum: false,
  // Assets: the metrics checked under each selected asset ({asset_id: ["damaged", "destroyed"] | ["total"] |
  // ["economic"] | ...}, in state.assetIds' order) and whether an asset's Damaged and Destroyed are added
  // into one value ("Sum values" of the asset list); assets themselves are never added together
  assetMetrics: {},
  assetSum: false,
  dateFrom: null,
  dateTo: null,
  metric: "total",
  // Totalization (results top bar) - which level to group the map/By
  // Hazard chart/Time Series chart by, instead of each dimension's
  // natural leaf grouping. Null by default (no regrouping) for hazard/
  // temporal; picking one re-fetches from the matching totals/*
  // endpoint instead of the plain endpoint (see refreshMap()/
  // refreshCharts()). geoLevel instead defaults to the region's
  // department-equivalent level (set once that's known - see
  // initTotalizationControls()) - null here is just the placeholder
  // before that first assignment happens.
  hazardLevel: null,
  geoLevel: null,
  // Spatial concentration: how the map shows where its values concentrate inside the admin units -
  // "" the admin units themselves, "dasymetric" the values spread over a layer's H3 hexagons, "heatmap" the
  // same hexagons drawn as a heatmap. Kept in localStorage (MAP_CONC_KEY).
  concMethod: "",
  // Dasymetric layer (Dasymetric service, /dsm/v1/layers: a weight preset at one H3 resolution) the values
  // are spread by when concMethod is set. Kept in localStorage (MAP_DSM_KEY).
  dsmLayer: "",
  temporalBucket: null,
  tablePage: 0,
  // Matching-records table (results column): shown instead of the charts
  // while recordsView is on; recordsPage is its 0-based page.
  recordsView: false,
  recordsPage: 0,
  // Which of the 5 mutually-exclusive target variables (see TARGET_DEFS
  // below) is deployed in the map/charts/table right now. Default
  // matches index.html's default-checked radio.
  target: "dsi",
  // Currency for the "economic" target only (records.eff_econusd vs
  // eff_econlcu - see analysis.py's ECONOMIC_METRIC_COLUMNS). Default
  // matches index.html's default-checked radio.
  currency: "usd",
  // Totalization function (results top bar): how the records of each group combine - "sum", or
  // "max" / "avg" of the per-record values (Damages analysis ?agg=).
  agg: "sum",
};

// The agg parameter of every analysis request (left out for the default sum).
const aggParam = () => (state.agg && state.agg !== "sum" ? state.agg : undefined);

const TABLE_PAGE_SIZE = 15;
const RECORDS_PAGE_SIZE = 50;

// Department-equivalent default geo_level id (index 1 of the current
// region's admin layers, when it exists) - populated once in
// initTotalizationControls() and read by resetFiltersBtn.
let defaultGeoLevel = null;

// Derived from state.target (see setTarget() below) - kept only
// because reports.js's captureCurrentQuery() reads this global
// directly, and Reports' query builder still only understands
// "sector"/"human" mode (out of scope for the 3 newer targets: for
// those, this is simply left at whatever it last was, not updated).
let filterMode = "sector";

const map = new ChoroplethMap("map", "mapLegend");
const charts = new ChartsPanel();
let sectorTreeControl, hipsTreeControl, geoTreeControl, humanEffectTreeControl;

// Labels in the dashboard's language (i18n.js), read when drawn: getters, not fixed strings.
const metricLabels = {
  get total() { return t("metric_total"); },
  get damaged() { return t("metric_damaged"); },
  get destroyed() { return t("metric_destroyed"); },
  get damaged_destroyed() { return t("metric_damaged_destroyed"); },
  get economic() { return t("metric_economic"); },
};

const humanMetricLabel = () => t("human_metric");
const sectorMetricLabel = () => t("sector_metric");

function findTreeNodeLabel(nodes, id) {
  for (const n of nodes) {
    if (n.id === id) return (n.extra && n.extra.full) || n.label; // a hazard's or breakdown's whole name
    if (n.children && n.children.length) {
      const found = findTreeNodeLabel(n.children, id);
      if (found) return found;
    }
  }
  return null;
}

// A tree node by id, at any depth; null when absent.
function findTreeNode(nodes, id) {
  for (const n of nodes || []) {
    if (n.id === id) return n;
    const found = findTreeNode(n.children, id);
    if (found) return found;
  }
  return null;
}

// Human mode's equivalent of metricLabels[state.metric]: with exactly
// one human-effect indicator selected, that indicator IS the target
// variable (e.g. "Deaths"), so chart titles should say so instead of
// the generic humanMetricLabel() fallback - same principle as the
// damages side always naming its selected metric. Zero or 2+ selected
// have no single specific indicator to name, so those fall back to the
// generic label (an aggregate across indicators isn't "the" any one of
// them).
function humanTargetLabel() {
  if (state.humanEffectIds.length === 1 && humanEffectTreeControl) {
    const label = findTreeNodeLabel(humanEffectTreeControl.nodes, state.humanEffectIds[0]);
    if (label) return label;
  }
  // several summed: their names joined, or how many when the list is long
  if (state.humanSum && state.humanEffectIds.length > 1 && humanEffectTreeControl) {
    return summedLabel(state.humanEffectIds.map(id => findTreeNodeLabel(humanEffectTreeControl.nodes, id)));
  }
  // several side by side: their names, or how many
  if (humanMulti() && humanEffectTreeControl) {
    const names = state.humanEffectIds.map(id => findTreeNodeLabel(humanEffectTreeControl.nodes, id)).filter(Boolean);
    return names.length && names.length <= 3 ? names.join(", ") : t("effects_n").replace("{n}", state.humanEffectIds.length);
  }
  return humanMetricLabel();
}

// Several human effects checked without "Sum values": each is drawn on its own (grouped bars by
// geography and in the time series, one pie each by hazard), never added together.
function humanMulti() {
  return state.target === "human" && !state.humanSum && state.humanEffectIds.length > 1;
}

// The human effects' names in the order they were checked (the charts' series order).
function humanEffectNames() {
  return state.humanEffectIds.map(id => (humanEffectTreeControl && findTreeNodeLabel(humanEffectTreeControl.nodes, id)) || id);
}

// By Geography for several variables from the by-geography rows (one per unit and variable): the
// same units for every variable - the 10 largest by their values together, then one 'Other' and, with
// a geographic level, one 'Not disaggregated' (what is recorded at a coarser level), as the Damages
// geography-distribution does for one variable. Values in a merged group combine with the
// totalization function (sum, max, mean).
function multiGeoDistribution(rows, names, palette, top = 10) {
  const level = geoLevelNumber(state.geoLevel);
  const width = level == null ? null : (level + 1) * GUUID_SEGMENT;
  const keyOf = (r) => (width != null && !(typeof r.geo_id === "string" && r.geo_id.length === width) ? "_nd" : r.geo_id || "");
  const units = new Map();
  rows.forEach(r => {
    const k = keyOf(r);
    const u = units.get(k) || { key: k, geo_id: k.startsWith("_") ? null : r.geo_id, label: r.geo_name || "—", total: 0 };
    u.total += Number(r.value) || 0;
    units.set(k, u);
  });
  const ranked = [...units.values()].filter(u => u.key !== "_nd").sort((a, b) => b.total - a.total);
  const kept = new Set(ranked.slice(0, top).map(u => u.key));
  const groupOf = (r) => { const k = keyOf(r); return k === "_nd" || kept.has(k) ? k : "_other"; };
  const order = ranked.slice(0, top).map(u => u.key);
  if (ranked.length > top) order.push("_other");
  if (units.has("_nd")) order.push("_nd");
  const cells = new Map();
  rows.forEach(r => {
    const c = `${groupOf(r)}\u0000${r.asset}`;
    (cells.get(c) || cells.set(c, []).get(c)).push(Number(r.value) || 0);
  });
  const fn = aggParam();
  const combine = (v) => (!v || !v.length ? null : fn === "max" ? Math.max(...v) : fn === "avg" ? v.reduce((a, b) => a + b, 0) / v.length : v.reduce((a, b) => a + b, 0));
  const present = new Set(rows.map(r => r.asset));
  const vars = names.filter(n => present.has(n));
  [...present].forEach(n => { if (!vars.includes(n)) vars.push(n); });
  return {
    units: order.map(k => (k === "_other" ? { other: true } : k === "_nd" ? { nd: true } : units.get(k))),
    series: vars.map((n, i) => ({ name: n, color: palette[i % palette.length], values: order.map(k => combine(cells.get(`${k}\u0000${n}`))) })),
  };
}

// "A + B + C", or "N items (sum)" past three names.
function summedLabel(names) {
  const known = names.filter(Boolean);
  return known.length && known.length <= 3 ? known.join(" + ") : t("summed_n").replace("{n}", names.length);
}

// The Sectors target's equivalent of humanTargetLabel()/assetTargetLabel():
// with exactly one sector selected, the map legend/chart titles name
// that specific sector alongside the metric (e.g. "Health - Disruption
// (days)") instead of showing the metric alone. Multiple sectors CAN be
// selected at once here (unlike Assets' now-exclusive selection), so -
// same rule as Human Effect - 0 or 2+ selected falls back to the
// generic label (no single sector to name).
function sectorTargetLabel() {
  if (state.sectorIds.length === 1 && sectorTreeControl) {
    const label = findTreeNodeLabel(sectorTreeControl.nodes, state.sectorIds[0]);
    if (label) return `${label} - ${sectorMetricLabel()}`;
  }
  return sectorMetricLabel();
}

function currentFilters() {
  return {
    reg_id: state.reg_id || undefined,
    sector_ids: state.sectorIds.length ? state.sectorIds.join(",") : undefined,
    asset_ids: state.assetIds.length ? state.assetIds.join(",") : undefined,
    hips_ids: state.hipsIds.length ? state.hipsIds.join(",") : undefined,
    geo_ids: state.geoIds.length ? state.geoIds.join(",") : undefined,
    date_from: state.dateFrom || undefined,
    date_to: state.dateTo || undefined,
    agg: aggParam(),
  };
}

function currentHumanFilters() {
  return {
    reg_id: state.reg_id || undefined,
    humaneff_ids: state.humanEffectIds.length ? state.humanEffectIds.join(",") : undefined,
    combine: state.humanSum && state.humanEffectIds.length > 1 ? true : undefined,
    hips_ids: state.hipsIds.length ? state.hipsIds.join(",") : undefined,
    geo_ids: state.geoIds.length ? state.geoIds.join(",") : undefined,
    date_from: state.dateFrom || undefined,
    date_to: state.dateTo || undefined,
    agg: aggParam(),
  };
}

function currentDurationFilters() {
  return {
    reg_id: state.reg_id || undefined,
    sector_ids: state.sectorIds.length ? state.sectorIds.join(",") : undefined,
    hips_ids: state.hipsIds.length ? state.hipsIds.join(",") : undefined,
    geo_ids: state.geoIds.length ? state.geoIds.join(",") : undefined,
    date_from: state.dateFrom || undefined,
    date_to: state.dateTo || undefined,
    agg: aggParam(),
  };
}

function currentDsiFilters() {
  return {
    reg_id: state.reg_id || undefined,
    hips_ids: state.hipsIds.length ? state.hipsIds.join(",") : undefined,
    geo_ids: state.geoIds.length ? state.geoIds.join(",") : undefined,
    date_from: state.dateFrom || undefined,
    date_to: state.dateTo || undefined,
    agg: aggParam(),
  };
}

function currentEconomicFilters() {
  return {
    reg_id: state.reg_id || undefined,
    hips_ids: state.hipsIds.length ? state.hipsIds.join(",") : undefined,
    geo_ids: state.geoIds.length ? state.geoIds.join(",") : undefined,
    date_from: state.dateFrom || undefined,
    date_to: state.dateTo || undefined,
    currency: state.currency,
    agg: aggParam(),
  };
}

// ---------------- Totalization fetchers ----------------
//
// Each pair (plain vs. human) picks between the ordinary endpoint (the
// default - state.*Level/*Bucket is null) and the matching totals/*
// endpoint (state.*Level/*Bucket set), so refreshMap()/refreshCharts()
// below don't need their own branching - same response shape either
// way, since the backend's totals/* endpoints deliberately mirror the
// plain ones field-for-field.
function byGeographyFetch(filters) {
  return state.geoLevel
    ? Api.totalsGeography({ ...filters, geo_level: state.geoLevel })
    : Api.byGeography(filters);
}
function humanByGeographyFetch(filters) {
  return state.geoLevel
    ? Api.totalsGeographyHuman({ ...filters, geo_level: state.geoLevel })
    : Api.humanByGeography(filters);
}
// The by-hazard fetchers take the HIPS level to group by (default: the HIPS totalization); the By
// Hazard pie always asks for 3, the Specific Hazard (refreshCharts).
function byHipsFetch(filters, level = state.hazardLevel) {
  return level
    ? Api.totalsHazards({ ...filters, hazard_level: level })
    : Api.byHips(filters);
}
function humanByHipsFetch(filters, level = state.hazardLevel) {
  return level
    ? Api.totalsHazardsHuman({ ...filters, hazard_level: level })
    : Api.humanByHips(filters);
}
function timeseriesFetch(filters) {
  return state.temporalBucket
    ? Api.totalsTemporal({ ...filters, temporal_bucket: state.temporalBucket })
    : Api.timeseries(filters);
}
function humanTimeseriesFetch(filters) {
  return state.temporalBucket
    ? Api.totalsTemporalHuman({ ...filters, temporal_bucket: state.temporalBucket })
    : Api.humanTimeseries(filters);
}
// Geography Distribution (1st results card) always uses the dedicated
// top-10+Other endpoint, unlike the other fetchers above which only
// switch endpoints when a totalization is active - there is no "plain"
// equivalent to fall back to here. geo_level is included only when
// Geography totalization is active; omitted, the endpoint defaults to
// leaf level on its own.
function geographyDistributionFetch(filters) {
  return Api.geographyDistribution(state.geoLevel ? { ...filters, geo_level: state.geoLevel } : filters);
}
function humanGeographyDistributionFetch(filters) {
  return Api.geographyDistributionHuman(state.geoLevel ? { ...filters, geo_level: state.geoLevel } : filters);
}

// Sectors (duration, in days) target - same plain-vs-totals dispatch
// pattern as the damages/human fetchers above.
function durationByGeographyFetch(filters) {
  return state.geoLevel
    ? Api.totalsGeographyDuration({ ...filters, geo_level: state.geoLevel })
    : Api.durationByGeography(filters);
}
function durationByHipsFetch(filters, level = state.hazardLevel) {
  return level
    ? Api.totalsHazardsDuration({ ...filters, hazard_level: level })
    : Api.durationByHips(filters);
}
function durationTimeseriesFetch(filters) {
  return state.temporalBucket
    ? Api.totalsTemporalDuration({ ...filters, temporal_bucket: state.temporalBucket })
    : Api.durationTimeseries(filters);
}
function durationGeographyDistributionFetch(filters) {
  return Api.geographyDistributionDuration(state.geoLevel ? { ...filters, geo_level: state.geoLevel } : filters);
}

// Disaster Severity Index target - geography and temporal totalization
// work like every other target's (state.geoLevel/state.temporalBucket
// just travel as extra geo_level/temporal_bucket params on the SAME
// endpoints, not separate totals/* routes - see analysis.py's
// dsi_by_geography()/dsi_timeseries()); hazard totalization doesn't
// yet (still out of scope - see analysis.py's DSI section docstring),
// so that one keeps showing the same leaf-level DSI unchanged when
// picked.
function dsiByGeographyFetch(filters) {
  return Api.dsiByGeography(state.geoLevel ? { ...filters, geo_level: state.geoLevel } : filters);
}
function dsiByHipsFetch(filters, level = state.hazardLevel) {
  return Api.dsiByHips(level ? { ...filters, hazard_level: level } : filters);
}
function dsiTimeseriesFetch(filters) {
  return Api.dsiTimeseries(state.temporalBucket ? { ...filters, temporal_bucket: state.temporalBucket } : filters);
}
function dsiGeographyDistributionFetch(filters) {
  return Api.geographyDistributionDsi(state.geoLevel ? { ...filters, geo_level: state.geoLevel } : filters);
}

// Legacy Number of Records target - kept only so a Report query
// captured before this target was replaced by Disaster Severity Index
// still previews/replays correctly (see TARGET_DEFS.records below and
// reports.js's resolveQueryTarget()); not offered via the Targets radio
// (see index.html) or state.target's default (see currentDsiFilters()
// above/the `target` field at the top of this file).
function recordsByGeographyFetch(filters) {
  return Api.recordsByGeography(filters);
}
function recordsByHipsFetch(filters, level = null) {
  return Api.recordsByHips(level ? { ...filters, hazard_level: level } : filters);
}
function recordsTimeseriesFetch(filters) {
  return Api.recordsTimeseries(filters);
}
function recordsGeographyDistributionFetch(filters) {
  return Api.geographyDistributionRecords(filters);
}
function currentRecordsFilters() {
  return currentDsiFilters(); // identical shape (hips_ids/geo_ids/date only)
}

// Total Economic Damage target - records.eff_econusd/eff_econlcu (a
// per-record field, not damages.economic which is per-asset), so it
// gets its own endpoint family like Sectors above - no per-asset
// breakdown, one row per group already, no client-side collapse needed.
function economicByGeographyFetch(filters) {
  return state.geoLevel
    ? Api.totalsGeographyEconomic({ ...filters, geo_level: state.geoLevel })
    : Api.economicByGeography(filters);
}
function economicByHipsFetch(filters, level = state.hazardLevel) {
  return level
    ? Api.totalsHazardsEconomic({ ...filters, hazard_level: level })
    : Api.economicByHips(filters);
}
function economicTimeseriesFetch(filters) {
  return state.temporalBucket
    ? Api.totalsTemporalEconomic({ ...filters, temporal_bucket: state.temporalBucket })
    : Api.economicTimeseries(filters);
}
function economicGeographyDistributionFetch(filters) {
  return Api.geographyDistributionEconomic(state.geoLevel ? { ...filters, geo_level: state.geoLevel } : filters);
}

// ---------------- Target dispatch table ----------------
//
// Every chart/map renderer (map.js/charts.js) and the results table
// consume a target-agnostic row shape: geo_id/geo_name, hips_name,
// bucket, asset_id/asset, value - Human Effect already proved this out
// (humaneff fields aliased to asset_id/asset in SQL). refreshMap()/
// refreshCharts()/refreshResultsTable() are generic over this table
// instead of branching per target, so adding a target here is the only
// place that needs to change to plug a new one in.
const TARGET_DEFS = {
  sectors: {
    filters: () => currentDurationFilters(),
    valueLabel: () => sectorTargetLabel(),
    mapTitle: () => sectorTargetLabel(),
    byGeography: durationByGeographyFetch,
    byHips: durationByHipsFetch,
    timeseries: durationTimeseriesFetch,
    geographyDistribution: durationGeographyDistributionFetch,
    totalsTable: (params) => Api.totalsTableDuration(params),
  },
  assets: {
    // Don't fetch/aggregate across every asset just because the target
    // was picked - wait for the user to settle on exactly one asset
    // (picking a metric now implies picking one too, see
    // refreshAssetList()) before showing anything.
    ready: () => assetVariables().length > 0,
    emptyHint: () => t("select_asset_hint"),
    filters: () => ({ ...currentFilters(), metric: state.metric }),
    valueLabel: () => assetTargetLabel(),
    // the map draws one variable: the first
    mapTitle: () => (assetsMulti() ? assetVariables()[0].name : assetTargetLabel()),
    // the map's variable among the rows of several assets
    primaryId: () => state.assetIds[0],
    byGeography: byGeographyFetch,
    byHips: byHipsFetch,
    timeseries: timeseriesFetch,
    geographyDistribution: geographyDistributionFetch,
    totalsTable: (params) => Api.totalsTable(params),
  },
  human: {
    filters: () => currentHumanFilters(),
    valueLabel: () => humanTargetLabel(),
    mapTitle: (rows) => rows[0]?.asset || humanTargetLabel(),
    get chartTitlePrefix() { return t("chart_by_geography_human"); },
    // Human-side endpoints alias their breakdown dimension as
    // `humaneff_id`, not `asset_id` (see analysis.py's human_by_
    // geography()) - refreshMap()'s "never mix different X" dedup
    // needs to key off the field that's ACTUALLY populated on these
    // rows, or it silently mixes every indicator into one map.
    breakdownIdField: "humaneff_id",
    primaryId: () => state.humanEffectIds[0],
    byGeography: humanByGeographyFetch,
    byHips: humanByHipsFetch,
    timeseries: humanTimeseriesFetch,
    geographyDistribution: humanGeographyDistributionFetch,
    totalsTable: (params) => Api.totalsTableHuman(params),
  },
  economic: {
    filters: () => currentEconomicFilters(),
    valueLabel: () => t("economic_label").replace("{cur}", state.currency.toUpperCase()),
    mapTitle: () => t("economic_label").replace("{cur}", state.currency.toUpperCase()),
    byGeography: economicByGeographyFetch,
    byHips: economicByHipsFetch,
    timeseries: economicTimeseriesFetch,
    geographyDistribution: economicGeographyDistributionFetch,
    totalsTable: (params) => Api.totalsTableEconomic(params),
  },
  dsi: {
    // an index, not a count: on a dasymetric layer each hexagon takes the weight-averaged value
    dsmMode: "assign",
    filters: () => currentDsiFilters(),
    valueLabel: () => t("target_dsi"),
    mapTitle: () => t("target_dsi"),
    byGeography: dsiByGeographyFetch,
    byHips: dsiByHipsFetch,
    timeseries: dsiTimeseriesFetch,
    geographyDistribution: dsiGeographyDistributionFetch,
    totalsTable: (params) => Api.totalsTableDsi(params),
  },
  // Legacy - see recordsByGeographyFetch() above. Not reachable from the
  // Targets radio; only resolveQueryTarget() in reports.js looks this
  // key up, for a pre-existing stored query.
  records: {
    filters: () => currentRecordsFilters(),
    valueLabel: () => t("records_count_label"),
    mapTitle: () => t("records_count_label"),
    byGeography: recordsByGeographyFetch,
    byHips: recordsByHipsFetch,
    timeseries: recordsTimeseriesFetch,
    geographyDistribution: recordsGeographyDistributionFetch,
    totalsTable: (params) => Api.totalsTableRecords(params),
  },
};

// With the Max or Average function, the titles and legends say so ("Average per record: Deaths").
function aggLabel(label) {
  if (!aggParam() || state.target === "records") return label;
  return `${t(state.agg === "max" ? "agg_max_prefix" : "agg_avg_prefix")} ${label}`;
}
Object.values(TARGET_DEFS).forEach(def => {
  ["valueLabel", "mapTitle"].forEach(k => {
    const f = def[k];
    def[k] = (...args) => aggLabel(f(...args));
  });
});

// Populates the Geography totalization dropdown from the region's
// actual admin layers (depth varies by region - LAO has 4 levels, COL
// has 3, confirmed against the live DB). Region-scoped data only - safe
// to re-run on a region change (see changeRegion()); the option list is
// cleared and rebuilt from scratch each time rather than appended to,
// so re-running never accumulates stale options from a prior region.
async function loadGeographyLevels() {
  const levels = await Api.totalsGeographyLevels(state.reg_id);
  const select = document.getElementById("geoLevelSelect");
  select.innerHTML = `<option value="" data-i18n="none_option">${t("none_option")}</option>`;
  levels.forEach(lvl => {
    const opt = document.createElement("option");
    opt.value = lvl.lay_id;
    opt.textContent = lvl.label;
    select.appendChild(opt);
  });

  // Department (index 1, the first level under country) is the
  // starting default totalization level.
  defaultGeoLevel = levels[1] ? levels[1].lay_id : (levels[0] ? levels[0].lay_id : null);
  state.geoLevel = defaultGeoLevel;
  select.value = state.geoLevel || "";
}

// One-time listener wiring, run once at startup - loadGeographyLevels()
// above is the region-scoped half of what used to be this same
// function, re-run on its own by changeRegion() instead.
async function initTotalizationControls() {
  await loadGeographyLevels();

  document.getElementById("aggSelect").addEventListener("change", (e) => {
    state.agg = e.target.value || "sum";
    scheduleAutoApply();
  });
  document.getElementById("hazardLevelSelect").addEventListener("change", (e) => {
    state.hazardLevel = e.target.value ? Number(e.target.value) : null;
    scheduleAutoApply();
  });
  document.getElementById("geoLevelSelect").addEventListener("change", (e) => {
    state.geoLevel = e.target.value || null;
    scheduleAutoApply();
  });
  document.getElementById("temporalBucketSelect").addEventListener("change", (e) => {
    state.temporalBucket = e.target.value || null;
    scheduleAutoApply();
  });

  document.getElementById("resultsTablePrevBtn").addEventListener("click", () => {
    if (state.tablePage > 0) { state.tablePage -= 1; withLoading(refreshResultsTable()); }
  });
  document.getElementById("resultsTableNextBtn").addEventListener("click", () => {
    state.tablePage += 1;
    withLoading(refreshResultsTable());
  });

  document.getElementById("recordsShowLink").addEventListener("click", (e) => {
    e.preventDefault();
    setRecordsView(true);
  });
  document.getElementById("recordsBackLink").addEventListener("click", (e) => {
    e.preventDefault();
    setRecordsView(false);
  });
  document.getElementById("recordsDownloadLink").addEventListener("click", (e) => {
    e.preventDefault();
    downloadRecordsXlsx();
  });
  document.getElementById("recordsPrevBtn").addEventListener("click", () => {
    if (state.recordsPage > 0) { state.recordsPage -= 1; withLoading(refreshRecords()); }
  });
  document.getElementById("recordsNextBtn").addEventListener("click", () => {
    state.recordsPage += 1;
    withLoading(refreshRecords());
  });
}

// ---------------- Auto-apply ----------------

let autoApplyTimer = null;

// Debounced so rapid successive filter changes (checking several tree
// nodes) collapse into a single refresh instead of firing overlapping
// requests.
function scheduleAutoApply() {
  clearTimeout(autoApplyTimer);
  // Any filter change invalidates the results table's current page
  // (whatever page 3 meant under the old filters may not exist, or mean
  // something different, under the new ones) - back to page 1. Pager
  // clicks bypass this entirely (they call refreshResultsTable()
  // directly, not scheduleAutoApply()), so paging itself never resets.
  state.tablePage = 0;
  state.recordsPage = 0;
  autoApplyTimer = setTimeout(() => {
    refreshDashboard();
  }, 300);
}

// ---------------- Trees ----------------

async function initSectorTree() {
  const nodes = await Api.sectorsTree(undefined, state.reg_id);
  sectorTreeControl = new TreeControl(document.getElementById("sectorTree"), nodes, async (selected) => {
    state.sectorIds = selected;
    await refreshAssetList();
    scheduleAutoApply();
  });
}

async function initHipsTree() {
  const nodes = await Api.hipsTree(undefined, state.reg_id);
  hipsTreeControl = new TreeControl(document.getElementById("hipsTree"), nodes, (selected) => {
    state.hipsIds = selected;
    scheduleAutoApply();
  });
}

async function initGeoTree() {
  const nodes = await Api.geoTree(undefined, undefined, state.reg_id);
  geoTreeControl = new TreeControl(document.getElementById("geoTree"), nodes, (selected) => {
    state.geoIds = selected;
    if (typeof GeoPick !== "undefined") GeoPick.treeChanged();
    scheduleAutoApply();
  });

  // Narrows only the displayed Geography options; checked ids persist
  // across searches (see TreeControl.updateNodes()).
  const searchInput = document.getElementById("geoSearchInput");
  let searchTimer = null;
  let searchSeq = 0;
  searchInput.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      const seq = ++searchSeq;
      const q = searchInput.value.trim();
      const filtered = await Api.geoTree(undefined, q || undefined, state.reg_id);
      if (seq === searchSeq) geoTreeControl.updateNodes(filtered);
    }, 250);
  });
}

// Human effects are nested: type > headline effect (Deaths) > its Sendai disaggregations (0-14,
// female, ...). Each node is selected on its own (no cascade): a headline and its breakdowns count
// the same people, so one headline family keeps either the headline or the breakdowns of ONE
// dimension (age, sex, disability or poverty) - checking another drops the rest of the family.
function humanEffectConflicts(node) {
  // not summed, every effect is drawn on its own: any can be checked together
  if (!state.humanSum) return [];
  const fam = node.extra && node.extra.family;
  if (!fam || !humanEffectTreeControl) return [];
  const out = [];
  const walk = (nodes) => nodes.forEach(n => {
    if (n.extra && n.extra.family === fam && n.id !== node.id && n.extra.dim !== node.extra.dim) out.push(n.id);
    walk(n.children || []);
  });
  walk(humanEffectTreeControl.nodes);
  return out;
}

// "Sum values": on, the checked effects are added together into one value (a headline and its
// breakdowns of another dimension count the same people: turning it on keeps the first checked of
// those); off, each checked effect is drawn on its own.
function initHumanSumValues() {
  const box = document.getElementById("humanSumValues");
  box.checked = state.humanSum;
  box.addEventListener("change", () => {
    state.humanSum = box.checked;
    if (state.humanSum && state.humanEffectIds.length > 1) {
      const keep = [];
      state.humanEffectIds.forEach(id => {
        const node = findTreeNode(humanEffectTreeControl.nodes, id);
        const clash = node && humanEffectConflicts(node).some(c => keep.includes(c));
        if (!clash) keep.push(id);
      });
      state.humanEffectIds = keep;
      humanEffectTreeControl.checked = new Set(keep);
      humanEffectTreeControl.updateNodes(humanEffectTreeControl.nodes);
    }
    if (state.humanEffectIds.length > 1) scheduleAutoApply();
  });
}

async function initHumanEffectTree() {
  const nodes = await Api.humanEffectTree(undefined, state.reg_id);
  humanEffectTreeControl = new TreeControl(document.getElementById("humanEffectTree"), nodes, (selected) => {
    state.humanEffectIds = selected;
    scheduleAutoApply();
  }, { independent: true, conflicts: humanEffectConflicts });
}

// Choosing the Human Effect target with no effect selected selects the first in the list (the first
// node with a checkbox, in the tree's order: groups have none), so the value is one indicator rather
// than every headline effect added together.
function selectDefaultHumanEffect() {
  if (!humanEffectTreeControl || state.humanEffectIds.length) return;
  const first = humanEffectTreeControl.checkboxes.keys().next().value;
  if (!first) return;
  humanEffectTreeControl.checked = new Set([first]);
  humanEffectTreeControl.updateNodes(humanEffectTreeControl.nodes);
  state.humanEffectIds = [first];
}

// ---------------- Target selection (5-way, mutually exclusive) ----------------
//
// Which sub-panel(s) each target shows - "sectors" and "assets" both
// use the sector tree (sectors alone for the former, + the asset list
// for the latter); "economic" shows the currency choice; "dsi"
// shows neither, just the #targetNoSubpanelHint one-liner instead.
const TARGET_SUBPANELS = {
  sectors: { sector: true, asset: false, human: false, economic: false },
  assets: { sector: true, asset: true, human: false, economic: false },
  human: { sector: false, asset: false, human: true, economic: false },
  economic: { sector: false, asset: false, human: false, economic: true },
  dsi: { sector: false, asset: false, human: false, economic: false },
  records: { sector: false, asset: false, human: false, economic: false }, // legacy, see TARGET_DEFS.records
};

async function setTarget(target) {
  if (target === state.target) return;
  const prevPanels = TARGET_SUBPANELS[state.target];
  state.target = target;
  const panels = TARGET_SUBPANELS[target];

  // Reports' query capture (reports.js's captureCurrentQuery()) only
  // understands "sector"/"human" mode - left unchanged for the 3 newer
  // targets rather than guessing (documented scope boundary).
  if (target === "assets") filterMode = "sector";
  else if (target === "human") filterMode = "human";

  document.getElementById("sectorBlock").hidden = !panels.sector;
  document.getElementById("assetBlock").hidden = !panels.asset;
  document.getElementById("humanEffectBlock").hidden = !panels.human;
  document.getElementById("economicBlock").hidden = !panels.economic;
  document.getElementById("targetNoSubpanelHint").hidden = panels.sector || panels.asset || panels.human || panels.economic;

  // Mutually exclusive: leaving a target clears the sub-selection it
  // alone owned.
  if (prevPanels.human && !panels.human) {
    state.humanEffectIds = [];
    humanEffectTreeControl.checked.clear();
    humanEffectTreeControl.updateNodes(humanEffectTreeControl.nodes);
  } else if (!prevPanels.human && panels.human) {
    selectDefaultHumanEffect();
  }
  if (prevPanels.sector && !panels.sector) {
    state.sectorIds = [];
    state.assetIds = [];
    sectorTreeControl.checked.clear();
    sectorTreeControl.updateNodes(sectorTreeControl.nodes);
    document.getElementById("assetList").innerHTML = `<p class="hint">${t("select_sector_hint")}</p>`;
  } else if (prevPanels.asset && !panels.asset) {
    // "assets" -> "sectors": the sector tree's own selection is still
    // meaningful there, only the asset sub-selection is asset-specific.
    state.assetIds = [];
  } else if (!prevPanels.asset && panels.asset) {
    // "sectors" -> "assets" (or a fresh switch into "assets"): the
    // asset list was never populated while hidden - refresh it now
    // against whatever sectors are already selected.
    await refreshAssetList(true);
  }

  scheduleAutoApply();
}

// The Targets list right of the title: a button showing the chosen target (icon and name) that
// opens the list of targets; the options are the target radios themselves.
function syncTargetSelect() {
  const input = document.querySelector(`input[name="target"][value="${state.target}"]`);
  if (input) input.checked = true;
  const opt = (input || document.querySelector('input[name="target"]:checked'))?.closest(".tsel-option");
  if (!opt) return;
  document.getElementById("targetSelectIcon").innerHTML = opt.querySelector(".tsel-icon").innerHTML;
  const name = opt.querySelector(".tsel-text [data-i18n]").textContent;
  document.getElementById("targetSelectName").textContent = name;
  document.getElementById("targetSelectBtn").title = `${t("targets")}: ${name}`;
}

function initTargetControls() {
  const btn = document.getElementById("targetSelectBtn");
  const list = document.getElementById("targetList");
  const open = (on) => {
    list.hidden = !on;
    btn.setAttribute("aria-expanded", String(on));
    if (on) list.querySelector("input:checked")?.focus({ preventScroll: true });
  };
  btn.addEventListener("click", (e) => { e.stopPropagation(); open(list.hidden); });
  document.addEventListener("click", (e) => { if (!list.hidden && !e.target.closest("#targetSelect")) open(false); });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !list.hidden) { open(false); btn.focus(); }
  });
  // a click on the chosen target (no change event) closes the list too
  list.addEventListener("click", (e) => {
    const opt = e.target.closest(".tsel-option");
    if (opt && !e.target.closest("a") && opt.querySelector("input").checked) open(false);
  });
  document.querySelectorAll('input[name="target"]').forEach(input => {
    input.addEventListener("change", () => {
      if (!input.checked) return;
      open(false);
      setTarget(input.value).then(syncTargetSelect);
      syncTargetSelect();
    });
  });
  syncTargetSelect();
}

function initCurrencyControls() {
  document.querySelectorAll('input[name="currency"]').forEach(input => {
    input.addEventListener("change", () => {
      if (input.checked) {
        state.currency = input.value;
        scheduleAutoApply();
      }
    });
  });
}

// The 4 metric options (Total/Damaged/Destroyed/Economic) are one
// value global to the whole dashboard (state.metric) - not per-asset -
// but rendered under EVERY asset (see refreshAssetList() below) so the
// choice sits right where the user is picking assets instead of a
// separate dropdown. They are checkboxes with these rules: Total and
// Economic are each exclusive; Damaged and Destroyed exclude those two
// but can be checked together, and then are added up (metric
// "damaged_destroyed": a unit is either damaged or destroyed, not both).
// One stays checked at least: unchecking the last one is undone.
const METRIC_OPTIONS = [
  { value: "total", get label() { return metricLabels.total; } },
  { value: "damaged", get label() { return metricLabels.damaged; } },
  { value: "destroyed", get label() { return metricLabels.destroyed; } },
  { value: "economic", get label() { return metricLabels.economic; } },
];

// The metric options checked for a state.metric value, and the metric for a set of checked options.
const metricParts = (metric) => (metric === "damaged_destroyed" ? ["damaged", "destroyed"] : [metric]);
function metricAfterToggle(metric, option, on) {
  let parts = metricParts(metric);
  if (on) {
    const pair = option === "damaged" || option === "destroyed";
    parts = pair ? parts.filter(p => p === "damaged" || p === "destroyed").concat(option) : [option];
  } else {
    parts = parts.filter(p => p !== option);
  }
  if (!parts.length) return metric; // one stays checked
  return parts.length === 2 ? "damaged_destroyed" : parts[0];
}

// Each selected asset's metric checkboxes show its own metrics (state.assetMetrics).
function syncMetricChecks() {
  syncAssetMetrics();
  document.querySelectorAll('#assetList .asset-node').forEach(node => {
    const input = node.querySelector('input[name="assetSelect"]');
    const parts = state.assetMetrics[input.value];
    input.checked = !!parts;
    node.querySelectorAll('input[name="assetMetric"]').forEach(cb => { cb.checked = !!parts && parts.includes(cb.value); });
  });
}

// Money and counts never share an axis: Economic under one asset puts every selected asset on
// Economic, a count (Total, Damaged, Destroyed) puts the Economic ones on Total.
function alignAssetUnits(changedId) {
  const money = state.assetMetrics[changedId].includes("economic");
  state.assetIds.forEach(id => {
    if (id !== changedId && state.assetMetrics[id].includes("economic") !== money) state.assetMetrics[id] = [money ? "economic" : "total"];
  });
}

// "Sum values" of the asset list: an asset's Damaged and Destroyed added into one value, or two variables.
function initAssetSumValues() {
  const box = document.getElementById("assetSumValues");
  box.checked = state.assetSum;
  box.addEventListener("change", () => {
    state.assetSum = box.checked;
    syncAssetMetrics();
    if (state.assetIds.some(id => state.assetMetrics[id].length === 2)) scheduleAutoApply();
  });
}

// Populated by refreshAssetList() below (id -> name) - lets
// assetTargetLabel() name the currently selected asset without waiting
// on a fetch (refreshResultsTable() calls it before any data comes
// back, to build the table header up front).
let assetsById = {};

// The Assets target's equivalent of humanTargetLabel(): with exactly
// one asset selected (now always true-or-none, since asset selection
// is exclusive - see refreshAssetList()), the map legend/chart/table
// titles name that specific asset alongside the metric (e.g.
// "Roads - Total") instead of showing the metric alone, which used to
// read as if it applied to every asset at once.
function assetTargetLabel() {
  const vars = assetVariables();
  if (vars.length === 1) return vars[0].name;
  if (vars.length > 1) return vars.length <= 3 ? vars.map(v => v.name).join(", ") : t("variables_n").replace("{n}", vars.length);
  return metricLabels[state.metric];
}

// The metric for a set of checked options of one asset (Damaged and Destroyed: "damaged_destroyed").
const partsMetric = (parts) => (parts.length === 2 ? "damaged_destroyed" : parts[0]);

// Keeps state.assetMetrics in step with state.assetIds (an asset set from code - a saved view, the
// AI - takes state.metric's options) and state.metric on the first variable's metric (the map, the
// OGC link and the single-variable charts use it).
function syncAssetMetrics() {
  const m = {};
  state.assetIds.forEach(id => { m[id] = state.assetMetrics[id] || metricParts(state.metric); });
  state.assetMetrics = m;
  const first = state.assetIds[0];
  if (first) {
    const parts = m[first];
    state.metric = parts.length === 2 && !state.assetSum ? parts[0] : partsMetric(parts);
  }
}

// The Assets target's variables, one per asset and checked metric: [{asset_id, metric, name}]. An
// asset's Damaged and Destroyed are one variable ("damaged_destroyed") only with "Sum values".
function assetVariables() {
  syncAssetMetrics();
  const out = [];
  state.assetIds.forEach(id => {
    const parts = state.assetMetrics[id];
    if (parts.length === 2 && state.assetSum) out.push({ asset_id: id, metric: "damaged_destroyed" });
    else parts.forEach(metric => out.push({ asset_id: id, metric }));
  });
  return out.map(v => ({ ...v, name: `${assetsById[v.asset_id] || v.asset_id} - ${metricLabels[v.metric]}` }));
}

// Several asset variables: each drawn on its own, as several human effects without "Sum values".
function assetsMulti() {
  return state.target === "assets" && assetVariables().length > 1;
}

async function refreshAssetList(preserveSelection = false) {
  const container = document.getElementById("assetList");
  const assets = await Api.assets(state.sectorIds.length ? state.sectorIds : null, undefined, state.reg_id);

  if (!preserveSelection) state.assetIds = [];

  assetsById = {};
  assets.forEach(a => { assetsById[a.id] = a.name; });

  if (assets.length === 0) {
    container.innerHTML = `<p class="hint">${t("select_sector_hint")}</p>`;
    return;
  }

  container.innerHTML = "";
  const bySector = {};
  assets.forEach(a => {
    bySector[a.sector_name] = bySector[a.sector_name] || [];
    bySector[a.sector_name].push(a);
  });

  Object.entries(bySector).forEach(([sectorName, list]) => {
    const groupTitle = document.createElement("div");
    groupTitle.style.fontWeight = "600";
    groupTitle.style.margin = "6px 0 2px";
    groupTitle.textContent = sectorName || t("other_group");
    container.appendChild(groupTitle);

    list.forEach(asset => {
      const node = document.createElement("div");
      node.className = "asset-node";

      const row = document.createElement("label");
      row.className = "asset-row";
      // Exclusive - one asset at a time (like Target/Metric/Currency
      // elsewhere in this panel), not a multi-select checkbox list. All
      // instances share one native radio group (name="assetSelect"), so
      // picking a different asset natively replaces the previous one.
      // No selection is the default/"show all" state (matches every
      // other radio group in this panel having no explicit "clear").
      // Several assets can be checked: each is its own variable (never added to another asset)
      const assetRadio = document.createElement("input");
      assetRadio.type = "checkbox";
      assetRadio.name = "assetSelect";
      assetRadio.value = asset.id;
      assetRadio.checked = state.assetIds.includes(asset.id);
      assetRadio.addEventListener("change", () => {
        syncAssetMetrics();
        if (assetRadio.checked) {
          // a new asset takes the selection's kind of value: Economic, or Total
          const money = state.assetIds.some(id => state.assetMetrics[id].includes("economic"));
          state.assetIds = [...state.assetIds, asset.id];
          state.assetMetrics[asset.id] = [money ? "economic" : "total"];
        } else {
          state.assetIds = state.assetIds.filter(id => id !== asset.id);
          delete state.assetMetrics[asset.id];
        }
        syncMetricChecks();
        scheduleAutoApply();
      });
      row.appendChild(assetRadio);
      row.appendChild(document.createTextNode(" " + asset.name));
      node.appendChild(row);

      const metrics = document.createElement("div");
      metrics.className = "asset-metrics";
      METRIC_OPTIONS.forEach(m => {
        const mLabel = document.createElement("label");
        const metricRadio = document.createElement("input");
        metricRadio.type = "checkbox";
        metricRadio.name = "assetMetric";
        metricRadio.value = m.value;
        metricRadio.checked = state.assetIds.includes(asset.id) && metricParts(state.metric).includes(m.value);
        metricRadio.addEventListener("change", async () => {
          // Picking a metric under an asset picks that asset too. Its metrics are Total, Economic, or
          // Damaged and/or Destroyed (added together only with "Sum values"); another asset keeps its own.
          syncAssetMetrics();
          const cur = state.assetMetrics[asset.id];
          const parts = cur ? metricParts(metricAfterToggle(partsMetric(cur), m.value, metricRadio.checked)) : [m.value];
          const changed = !cur || parts.join() !== cur.join();
          if (!cur) state.assetIds = [...state.assetIds, asset.id];
          state.assetMetrics[asset.id] = parts;
          alignAssetUnits(asset.id);
          syncMetricChecks();
          if (!changed) return;
          await refreshDashboard();
        });
        mLabel.appendChild(metricRadio);
        mLabel.appendChild(document.createTextNode(" " + m.label));
        metrics.appendChild(mLabel);
      });
      node.appendChild(metrics);

      container.appendChild(node);
    });
  });
  if (optionAvailability) applyAvailability();
}

// ---------------- Period slider ----------------
//
// Two handles over the region's first..last event date (Damages records/date-range). Spans longer
// than two years move by whole months (from = the month's first day, to = its last, kept inside the
// bounds), shorter ones by days. Dragging shows the period; releasing applies it.

const DAY_MS = 86400000;
const isoDay = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY_MS);
const dayIso = (day) => new Date(day * DAY_MS).toISOString().slice(0, 10);
const monthOf = (iso) => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1;

// Zoom: the slider's scale can be narrowed to the selected period (min..max become that period, so
// a span of two years or less moves by days); the back arrow returns to the complete period
// (fullMin..fullMax). The selected dates are kept either way.
const DateSlider = {
  min: null, max: null, unit: "day", count: 0,
  fullMin: null, fullMax: null,

  get zoomed() {
    return !!this.min && (this.min !== this.fullMin || this.max !== this.fullMax);
  },

  // the region's complete period; drops any zoom
  setBounds(min, max) {
    this.fullMin = min || null;
    this.fullMax = max || null;
    this.scale(this.fullMin, this.fullMax);
  },

  zoom(from, to) {
    if (from && to && from < to) this.scale(from, to);
  },

  unzoom() {
    this.scale(this.fullMin, this.fullMax);
  },

  // slider scale over min..max
  scale(min, max) {
    this.min = min || null;
    this.max = max || null;
    if (!this.min || !this.max) {
      this.count = 0;
    } else if (isoDay(this.max) - isoDay(this.min) > 730) {
      this.unit = "month";
      this.count = monthOf(this.max) - monthOf(this.min);
    } else {
      this.unit = "day";
      this.count = isoDay(this.max) - isoDay(this.min);
    }
    ["dateFromRange", "dateToRange"].forEach(id => {
      const el = document.getElementById(id);
      el.max = String(this.count);
      el.disabled = !this.count;
    });
    document.getElementById("dateSliderMin").textContent = this.min || "";
    document.getElementById("dateSliderMax").textContent = this.max || "";
    document.getElementById("dateSlider").classList.toggle("zoomed", this.zoomed);
    document.getElementById("dateZoomBackBtn").hidden = !this.zoomed;
  },

  // the zoom button is useful only when the selection is narrower than the scale
  updateZoomBtn(fi, ti) {
    const btn = document.getElementById("dateZoomBtn");
    btn.disabled = !this.count || (fi <= 0 && ti >= this.count) || this.date(fi, false) >= this.date(ti, true);
  },

  // slider position of a date (clamped to the ends)
  index(iso) {
    if (!iso || !this.min) return null;
    const i = this.unit === "month" ? monthOf(iso) - monthOf(this.min) : isoDay(iso) - isoDay(this.min);
    return Math.max(0, Math.min(this.count, i));
  },

  // date of a slider position: a month's first day (from) or last day (to), kept inside the ends
  date(i, end) {
    if (!this.min) return null;
    let iso;
    if (this.unit === "day") {
      iso = dayIso(isoDay(this.min) + i);
    } else {
      const m = monthOf(this.min) + i;
      const y = Math.floor(m / 12), mo = m % 12;
      iso = dayIso(Math.round((end ? Date.UTC(y, mo + 1, 0) : Date.UTC(y, mo, 1)) / DAY_MS));
    }
    if (iso < this.min) iso = this.min;
    if (iso > this.max) iso = this.max;
    return iso;
  },

  // handles, fill and label from two dates
  show(from, to) {
    const fi = this.index(from) ?? 0;
    const ti = this.index(to) ?? this.count;
    document.getElementById("dateFromRange").value = String(fi);
    document.getElementById("dateToRange").value = String(ti);
    this.paint(fi, ti, from || this.min, to || this.max);
  },

  paint(fi, ti, from, to) {
    const pct = (i) => (this.count ? (100 * i) / this.count : 0);
    const fill = document.getElementById("dateSliderFill");
    fill.style.left = `${pct(fi)}%`;
    fill.style.width = `${Math.max(0, pct(ti) - pct(fi))}%`;
    // both handles at the right end: the From handle on top, so it can be moved back
    document.getElementById("dateFromRange").style.zIndex = fi >= this.count ? "3" : "1";
    document.getElementById("dateSliderValue").textContent = from && to ? `${from} – ${to}` : "";
    this.updateZoomBtn(fi, ti);
  },
};

function syncDateInputs() {
  // a period set from elsewhere (reset, saved or AI view) outside the zoomed scale: back to the whole
  if (DateSlider.zoomed && (!state.dateFrom || !state.dateTo
      || state.dateFrom < DateSlider.min || state.dateTo > DateSlider.max)) {
    DateSlider.unzoom();
  }
  DateSlider.show(state.dateFrom, state.dateTo);
}

// Region-scoped data only - safe to re-run on a region change (see changeRegion()); the slider's
// listeners are bound once in initDateRangeInputs().
async function loadDateBounds() {
  const bounds = await Api.dateBounds(state.reg_id);
  DateSlider.setBounds(bounds.min_date, bounds.max_date);
  state.dateFrom = bounds.min_date || null;
  state.dateTo = bounds.max_date || null;
  syncDateInputs();
}

async function initDateRangeInputs() {
  await loadDateBounds();
  const fromEl = document.getElementById("dateFromRange");
  const toEl = document.getElementById("dateToRange");
  // the two handles never cross: the one moved stops at the other
  const positions = (moved) => {
    let fi = Number(fromEl.value), ti = Number(toEl.value);
    if (fi > ti) {
      if (moved === fromEl) fi = ti; else ti = fi;
      fromEl.value = String(fi);
      toEl.value = String(ti);
    }
    return [fi, ti];
  };
  [fromEl, toEl].forEach(el => {
    el.addEventListener("input", () => {
      const [fi, ti] = positions(el);
      DateSlider.paint(fi, ti, DateSlider.date(fi, false), DateSlider.date(ti, true));
    });
    el.addEventListener("change", () => {
      const [fi, ti] = positions(el);
      state.dateFrom = DateSlider.date(fi, false);
      state.dateTo = DateSlider.date(ti, true);
      syncDateInputs();
      scheduleAutoApply();
    });
  });
  // zoom to the selection (the dates stay, the handles move to the ends) / back to the whole period
  document.getElementById("dateZoomBtn").addEventListener("click", () => {
    DateSlider.zoom(state.dateFrom || DateSlider.min, state.dateTo || DateSlider.max);
    syncDateInputs();
  });
  document.getElementById("dateZoomBackBtn").addEventListener("click", () => {
    DateSlider.unzoom();
    syncDateInputs();
    document.getElementById("dateZoomBtn").focus();
  });
}

// ---------------- Options with no results ----------------
//
// With each refresh, one Damages request (/analysis/{target}/availability) says which hazards,
// places, target items (human effects; sectors and assets) and targets still give results with the
// rest of the query; the others are greyed out and cannot be picked (a checked one can still be
// unchecked). Each dimension is reviewed without its own selection, so picking one hazard does not
// grey out the other hazards.

let optionAvailability = null;
let reviewToken = 0;

async function reviewOptions() {
  const myToken = ++reviewToken;
  const params = { ...TARGET_DEFS[state.target].filters() };
  delete params.agg;
  let av;
  try {
    av = await Api.availability(state.target, params);
  } catch (e) {
    console.warn("option review", e);
    return;
  }
  if (myToken !== reviewToken) return;
  optionAvailability = { target: state.target, ...av };
  applyAvailability();
}

// fn(node): the node, or something under it, has results (a hazard type or a department is
// available when one of its members is).
function availableIn(has) {
  const memo = new WeakMap();
  const ok = (n) => {
    if (memo.has(n)) return memo.get(n);
    const v = has(n.id) || (n.children || []).some(ok);
    memo.set(n, v);
    return v;
  };
  return ok;
}

function applyAvailability() {
  const av = optionAvailability;
  if (!av) return;
  const hips = new Set(av.hips_ids || []);
  hipsTreeControl.setAvailable(availableIn(id => hips.has(id)));
  // a place has results when a record is in it or under it (guuid prefixes)
  const places = new Set();
  (av.geo_ids || []).forEach(g => { for (let l = 5; l <= g.length; l += 5) places.add(g.slice(0, l)); });
  geoTreeControl.setAvailable(availableIn(id => places.has(id)));
  const sameTarget = av.target === state.target;
  const items = new Set(av.items || []);
  const sectors = new Set(av.sector_ids || []);
  humanEffectTreeControl.setAvailable(sameTarget && state.target === "human" ? availableIn(id => items.has(id)) : null);
  sectorTreeControl.setAvailable(sameTarget && (state.target === "sectors" || state.target === "assets")
    ? availableIn(id => sectors.has(id)) : null);
  document.querySelectorAll('input[name="assetSelect"]').forEach(radio => {
    const row = radio.closest(".asset-row");
    const empty = sameTarget && state.target === "assets" && !items.has(radio.value) && !radio.checked;
    radio.disabled = empty;
    if (row) {
      row.classList.toggle("asset-empty", empty);
      row.title = empty ? t("option_empty") : "";
    }
  });
  document.querySelectorAll('input[name="target"]').forEach(input => {
    const empty = !!av.targets && av.targets[input.value] === false && input.value !== state.target;
    input.disabled = empty;
    const opt = input.closest(".tsel-option");
    if (!opt) return;
    if (opt.dataset.title === undefined) opt.dataset.title = opt.title || "";
    opt.classList.toggle("tsel-empty", empty);
    opt.title = empty ? t("target_empty") : opt.dataset.title;
  });
}

// ---------------- Map data loading ----------------
//
// Generic over TARGET_DEFS - every target's by-geography fetch returns
// the same geo_id/geo_name/asset_id/asset/value shape (Human Effect's
// humaneff fields already aliased that way; Sectors/Disaster Severity
// Index/Total Economic Damage alias their own breakdown dimension the
// same way server-side - see analysis.py). A target can declare `ready()` -
// when it returns false (e.g. Assets before a specific asset is
// picked), nothing is fetched at all rather than aggregating across
// everything that target could mean.

// characters per admin level in a guuid (dix_common.sql.GUUID_SEGMENT): level n is (n + 1) * 5 long
const GUUID_SEGMENT = 5;

// Bumped on every call, checked after each await below - refreshMap()
// has two: def.byGeography() and Api.geometries(). Two filter changes
// close enough together (well within a normal network round trip, not
// just the 300ms debounce window - see scheduleAutoApply()) each start
// their own refreshMap() call, and their fetches can resolve in EITHER
// order - the caller has no way to know a call is stale until it's
// already back. Without this, whichever call's LAST await happens to
// resolve last wins and calls map.render(), even if it was the OLDER
// (now-irrelevant) request - confirmed live: switching target+geo_level
// in quick succession could leave the map showing one target's leaf-
// level numbers under the OTHER target's totalized labels indefinitely,
// not just as a briefly-visible flash. Mirrors reports.js's
// previewRenderToken - same problem, same fix, just per dashboard panel
// instead of per report-preview render.
let mapRefreshToken = 0;

async function refreshMap() {
  const myToken = ++mapRefreshToken;
  const def = TARGET_DEFS[state.target];
  map.dataPeriod = dataPeriodText();
  updateOgcUrlBox();

  if (def.ready && !def.ready()) {
    map.render([], {}, def.emptyHint ? def.emptyHint() : def.valueLabel());
    return;
  }

  const geoRows = await def.byGeography(def.filters());
  if (myToken !== mapRefreshToken) return;

  if (geoRows.length === 0) {
    map.render([], {}, def.valueLabel());
    return;
  }

  // Group strictly by geo_id + breakdown dimension (never mixing
  // assets/sectors/indicators); if multiple are selected, pick the
  // first's rows for the single-value choropleth view (a clean,
  // unambiguous map). Most targets key this off `asset_id`; Human
  // Effect keys it off `humaneff_id` instead (see TARGET_DEFS.human).
  const idField = def.breakdownIdField || "asset_id";
  const idsPresent = [...new Set(geoRows.map(r => r[idField]))];
  // the first selected item when several are drawn on their own (the map shows one variable)
  const wanted = def.primaryId ? def.primaryId() : null;
  const primaryId = idsPresent.includes(wanted) ? wanted : idsPresent[0];
  // With a geographic level picked, only that level's units are drawn: a record placed at a coarser
  // level (the country, a department when municipalities are asked) comes back keyed by that coarser unit,
  // whose polygon would lie under the others; By Geography shows its total in a last bar instead.
  const level = geoLevelNumber(state.geoLevel);
  const atLevel = (r) => level == null
    || (typeof r.geo_id === "string" && r.geo_id.length === (level + 1) * GUUID_SEGMENT);
  const filteredRows = geoRows.filter(r => r[idField] === primaryId && atLevel(r));

  // Geometry lookup by geo_id directly against layer_data - not the
  // OGC-items fact-table filter, which only matches a record's own
  // LEAF geography assignment. That breaks the moment Geography
  // totalization is active: filteredRows' geo_ids are then coarser
  // admin-level ancestors (see byGeographyFetch()/the duration/records
  // equivalents), which the OGC items endpoint would never find a
  // match for.
  // Spatial concentration picked in the Map options box: the same values spread over a dasymetric
  // layer's H3 hexagons by land cover (counts divided, indices averaged - TARGET_DEFS[].dsmMode), drawn as
  // the hexagons or as a heatmap of them.
  let dsmNote = "";
  if (state.concMethod && state.dsmLayer) {
    try {
      // the units' outlines come along (drawn over the hexagons); without them the hexagons still show
      // with a reference that has values below the country level ("Multivariate"), its circles over the hexagons
      const [fc, outlines, reference] = await Promise.all([
        // a maximum or an average is not split over the hexagons: each takes its unit's value
        Api.dsmDistribute(state.dsmLayer, filteredRows.map(r => ({ geo_id: r.geo_id, value: r.value })),
          aggParam() ? "assign" : (def.dsmMode || "spread")),
        Api.geometries(filteredRows.map(r => r.geo_id)).catch(() => ({})),
        referenceValuesFor(filteredRows.map(r => r.geo_id), true),
      ]);
      if (myToken !== mapRefreshToken) return;
      fc.period = dsmPeriod(dsmLayers.find(l => l.layer_id === state.dsmLayer));
      map.renderHexagons(fc, def.mapTitle(filteredRows), new Map(filteredRows.map(r => [r.geo_id, r.geo_name])), outlines,
        state.concMethod === "heatmap", reference, multivariateOn(), filteredRows);
      return;
    } catch (e) {
      if (myToken !== mapRefreshToken) return;
      dsmNote = t("map_dsm_failed").replace("{msg}", e.message || String(e));
    }
  }

  const geoIds = filteredRows.map(r => r.geo_id);
  // With a reference picked (refvar.js) its values for the same places come with the geometries: in
  // the tooltip, and as circles over the target's colours when the map is multivariate.
  const [geoJsonByGeoId, reference] = await Promise.all([
    geoIds.length ? Api.geometries(geoIds) : {},
    referenceValuesFor(geoIds, true),
  ]);
  if (myToken !== mapRefreshToken) return;

  map.render(filteredRows, geoJsonByGeoId, def.mapTitle(filteredRows), reference, dsmNote, multivariateOn());
}

// ---------------- OGC API Features URL ----------------

// The OGC API Features URL of what the map shows: the Damages map-<target> collection, one feature per
// admin unit with the same totals as the map (same parameters as by-geography: period as the standard
// `datetime`, geography level, item and hazard filters, metric, max/avg). Absolute, not API_BASE: it is
// meant to be opened outside the app (a GIS tool, shared with someone else).
function buildOgcMapUrl() {
  const def = TARGET_DEFS[state.target];
  const params = new URLSearchParams();
  const { date_from, date_to, ...filters } = def.filters();
  for (const [k, v] of Object.entries(filters)) if (v !== undefined && v !== null && v !== "") params.set(k, v);
  if (date_from || date_to) params.set("datetime", `${date_from || ".."}/${date_to || ".."}`);
  const level = geoLevelNumber(state.geoLevel);
  if (level != null) params.set("geo_level", level);
  params.set("limit", "2000");
  return `${window.location.origin}/dmg/v1/ogc/collections/map-${state.target}/items?${params}`;
}

function updateOgcUrlBox() {
  const input = document.getElementById("ogcUrlInput");
  const openLink = document.getElementById("ogcUrlOpenLink");
  const copyBtn = document.getElementById("ogcUrlCopyBtn");

  const url = buildOgcMapUrl();
  if (!url) {
    input.value = "";
    input.placeholder = "Not available for this target";
    openLink.removeAttribute("href");
    copyBtn.disabled = true;
    return;
  }
  input.value = url;
  input.placeholder = "";
  openLink.href = url;
  copyBtn.disabled = false;
}

function initOgcUrlBox() {
  document.getElementById("ogcUrlCopyBtn").addEventListener("click", async () => {
    const input = document.getElementById("ogcUrlInput");
    if (!input.value) return;
    try {
      await navigator.clipboard.writeText(input.value);
    } catch (e) {
      input.removeAttribute("readonly");
      input.select();
      document.execCommand("copy");
      input.setAttribute("readonly", "readonly");
    }
  });
}

// ---------------- Map controls (classification / ranges / color) ----------------
//
// These only change how the map's ALREADY-loaded values are bucketed
// and painted (see ChoroplethMap.restyle() in map.js) - no refetch, no
// dashboard refresh, so they apply instantly without going through
// scheduleAutoApply()/refreshDashboard().
const MAP_BASE_KEY = "dix.mapBase";
const MAP_TRANSPARENCY_KEY = "dix.mapTransparency";
const MAP_DSM_KEY = "dix.mapDsmLayer";
const MAP_CONC_KEY = "dix.mapConc";
const MAP_HEX_RES_KEY = "dix.mapHexRes";
// Hexagon size of the dasymetric map (H3 resolution: 5 big, 6 medium, 7 small); the heatmap always uses
// HEAT_HEX_RES, fine enough for a smooth surface and light enough to draw (COL: 31,000 hexagons, not 216,000).
const HEAT_HEX_RES = 6;
let hexRes = 6;
try { hexRes = parseInt(localStorage.getItem(MAP_HEX_RES_KEY), 10) || 6; } catch (e) { /* ignore */ }

// The Map options box's "Spatial concentration" (Admin units, Dasymetric, Heatmap) and, for the last
// two, its "Distribute by" list: every layer of the region(s) -
// each weight preset at each H3 resolution (5, 6, 7) - grouped by classification (land cover, vegetation
// disturbance...). Reloaded on region change; a remembered layer of another region is dropped. The field
// stay hidden when there is no layer (or no Dasymetric service). A saved preset name (from the
// resolution-by-area version) maps to that preset's H3 6 layer.
let dsmLayers = [];
let dsmMeta = null;

// One entry per weight preset (and region): "<reg>:<preset>"; its layers at H3 5, 6 and 7 are picked by
// the hexagon size icons (dasymetric) or HEAT_HEX_RES (heatmap).
const dsmKey = l => `${l.reg_id}:${l.preset}`;
const dsmPresetName = l => String(l.name || l.preset).replace(/\s*·\s*H3\s*\d+\s*$/, "");

// The layer of a preset entry at a resolution, or the nearest resolution it has.
function dsmLayerFor(key, res) {
  const ls = dsmLayers.filter(l => dsmKey(l) === key);
  if (!ls.length) return null;
  return ls.reduce((best, l) => Math.abs(l.h3_res - res) < Math.abs(best.h3_res - res) ? l : best);
}

// The layer the map uses now: the picked preset at the size of the method.
function pickDsmLayer() {
  const cur = dsmLayers.find(l => l.layer_id === state.dsmLayer);
  const key = cur ? dsmKey(cur) : (dsmLayers[0] ? dsmKey(dsmLayers[0]) : "");
  const l = key ? dsmLayerFor(key, state.concMethod === "heatmap" ? HEAT_HEX_RES : hexRes) : null;
  state.dsmLayer = l ? l.layer_id : "";
}

function fillDsmSelect() {
  const select = document.getElementById("mapDsmSelect");
  const groups = new Map();
  const seen = new Set();
  for (const l of dsmLayers) {
    if (seen.has(dsmKey(l))) continue;
    seen.add(dsmKey(l));
    const k = l.scheme || "";
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(l);
  }
  const option = l => `<option value="${esc(dsmKey(l))}" title="${esc(l.description || "")}">${esc(dsmPresetName(l))}` +
    `${regionList().length > 1 ? ` (${esc(l.reg_id)})` : ""}</option>`;
  const label = k => { const key = `map_dsm_group_${k}`; const v = t(key); return v && v !== key ? v : (k || "-"); };
  select.innerHTML = [...groups].map(([k, ls]) => `<optgroup label="${esc(label(k))}">${ls.map(option).join("")}</optgroup>`).join("");
  const cur = dsmLayers.find(l => l.layer_id === state.dsmLayer);
  select.value = cur ? dsmKey(cur) : "";
  document.getElementById("mapConcSelect").value = state.concMethod;
  document.getElementById("mapDsmField").hidden = !state.concMethod || dsmLayers.length === 0;
  // size icons only on the dasymetric map, the ones the preset has; classes do not apply to a heatmap
  const sizes = document.getElementById("mapHexSizeField");
  sizes.hidden = state.concMethod !== "dasymetric" || !cur;
  const have = new Set(dsmLayers.filter(l => cur && dsmKey(l) === dsmKey(cur)).map(l => l.h3_res));
  sizes.querySelectorAll(".hex-size-btn").forEach(b => {
    const r = parseInt(b.dataset.res, 10);
    b.hidden = !have.has(r);
    b.classList.toggle("active", !!cur && cur.h3_res === r);
    b.setAttribute("aria-pressed", String(!!cur && cur.h3_res === r));
  });
  const heat = state.concMethod === "heatmap";
  document.getElementById("mapClassificationField").hidden = heat;
  document.getElementById("mapClassesField").hidden = heat;
}

// The dates of the data a layer disaggregates by: a land cover map's year, or the first and last day
// of an observation product (OPERA DIST-ALERT); "" when unknown.
function dsmPeriod(layer) {
  if (!layer) return "";
  if (layer.date_from && layer.date_to) return `${layer.date_from} – ${layer.date_to}`;
  return layer.date_to || (layer.lulc_year ? String(layer.lulc_year) : "");
}

// Under the list: the picked layer's classification - its source, the date of its data, and the
// publication that describes it, with a link to its data.
function renderDsmInfo() {
  const box = document.getElementById("mapDsmInfo");
  const layer = state.concMethod && dsmLayers.find(l => l.layer_id === state.dsmLayer);
  if (!layer) { box.hidden = true; box.innerHTML = ""; return; }
  const pub = dsmMeta?.publications?.[layer.scheme];
  const link = (url, text) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(text)}</a>`;
  box.innerHTML =
    `<div class="map-dsm-info-title">${esc(pub?.name || layer.source || "")}</div>` +
    (dsmPeriod(layer) ? `<div>${esc(t(layer.date_from ? "map_dsm_observed" : "map_dsm_year"))}: ` +
      `<span class="w">${esc(dsmPeriod(layer))}</span></div>` : "") +
    (pub ? `<div>${esc(t("map_dsm_publication"))}: ${link(pub.url, pub.citation)}` +
      `${pub.data_url ? ` · ${link(pub.data_url, t("map_dsm_data"))}` : ""}</div>` : "");
  box.hidden = false;
}

// The date range of the figures on the map (the From / To filter, else the dates the inputs show).
function dataPeriodText() {
  const from = state.dateFrom || DateSlider.fullMin || "";
  const to = state.dateTo || DateSlider.fullMax || "";
  return from || to ? `${from || "…"} – ${to || "…"}` : "";
}

// "Spatial concentration" offers Dasymetric and Heatmap only while the Dasymetric service runs (its
// meta answers); otherwise only Admin units. Running but no layer for the region: they show, disabled.
// The options are taken out rather than hidden (Safari ignores hidden <option>s).
let concExtraOptions = null;
function setConcOptions(running, hasLayers) {
  const select = document.getElementById("mapConcSelect");
  concExtraOptions = concExtraOptions || [...select.querySelectorAll('option[value="dasymetric"], option[value="heatmap"]')];
  for (const o of concExtraOptions) {
    if (!running) { o.remove(); continue; }
    o.textContent = t(o.dataset.i18n);
    o.disabled = !hasLayers;
    o.title = hasLayers ? "" : t("map_conc_no_layers");
    if (!o.parentNode) select.appendChild(o);
  }
}

async function initDsmLayerList() {
  const field = document.getElementById("mapConcField");
  let saved = "", savedConc = null;
  try {
    saved = localStorage.getItem(MAP_DSM_KEY) || "";
    savedConc = localStorage.getItem(MAP_CONC_KEY);
  } catch (e) { /* ignore */ }
  const [layers, meta] = await Promise.all([Api.dsmLayers(state.reg_id), dsmMeta ? dsmMeta : Api.dsmMeta()]);
  const before = (state.concMethod && state.dsmLayer) || "";
  dsmLayers = layers;
  dsmMeta = meta;
  field.hidden = false;
  setConcOptions(!!meta, layers.length > 0);
  // a layer saved before the method existed was shown as hexagons
  if (savedConc === null) savedConc = saved ? "dasymetric" : "";
  if (!before && !state.concMethod) state.concMethod = savedConc;
  let want = state.dsmLayer || saved;
  if (want && !layers.some(l => l.layer_id === want)) {
    const same = layers.filter(l => l.preset === want);
    want = (same.find(l => l.h3_res === 6) || same[0] || {}).layer_id || "";
  }
  // a method with no layer of its own takes the region's first H3 6 layer
  if (!want && layers.length) want = (layers.find(l => l.h3_res === 6) || layers[0]).layer_id;
  if (!layers.length) state.concMethod = "";
  state.dsmLayer = want;
  pickDsmLayer();
  want = state.dsmLayer;
  fillDsmSelect();
  renderDsmInfo();
  if (want && want !== saved) { try { localStorage.setItem(MAP_DSM_KEY, want); } catch (e) { /* ignore */ } }
  return ((state.concMethod && state.dsmLayer) || "") !== before;
}

function initMapControls() {
  document.getElementById("mapConcSelect").addEventListener("change", (e) => {
    state.concMethod = e.target.value;
    try { localStorage.setItem(MAP_CONC_KEY, state.concMethod); } catch (err) { /* ignore */ }
    // a heatmap starts in the standard heatmap colours (the Color control can still change them)
    if (state.concMethod === "heatmap") map.setHeatColor(null);
    pickDsmLayer();
    fillDsmSelect();
    renderDsmInfo();
    refreshMap();
  });
  document.getElementById("mapDsmSelect").addEventListener("change", (e) => {
    const l = dsmLayerFor(e.target.value, state.concMethod === "heatmap" ? HEAT_HEX_RES : hexRes);
    state.dsmLayer = l ? l.layer_id : "";
    try { localStorage.setItem(MAP_DSM_KEY, state.dsmLayer); } catch (err) { /* ignore */ }
    fillDsmSelect();
    renderDsmInfo();
    refreshMap();
  });
  // hexagon size icons (dasymetric): the same preset at another H3 resolution
  document.querySelectorAll("#mapHexSizeField .hex-size-btn").forEach(b => b.addEventListener("click", () => {
    hexRes = parseInt(b.dataset.res, 10);
    try { localStorage.setItem(MAP_HEX_RES_KEY, String(hexRes)); } catch (err) { /* ignore */ }
    const before = state.dsmLayer;
    pickDsmLayer();
    try { localStorage.setItem(MAP_DSM_KEY, state.dsmLayer); } catch (err) { /* ignore */ }
    fillDsmSelect();
    if (state.dsmLayer !== before) refreshMap();
  }));
  // group titles and class names follow the language
  document.getElementById("languageSelect").addEventListener("change", () => setTimeout(() => {
    fillDsmSelect();
    renderDsmInfo();
  }, 0));
  // the saved layer is applied before the first map, if the list arrives first; otherwise it redraws
  initDsmLayerList().then(changed => { if (changed) refreshMap(); });
  document.getElementById("mapClassificationSelect").addEventListener("change", (e) => {
    map.setClassificationMethod(e.target.value);
  });
  document.getElementById("mapClassesInput").addEventListener("change", (e) => {
    const n = Math.max(3, Math.min(7, parseInt(e.target.value, 10) || 5));
    e.target.value = n;
    map.setNumClasses(n);
  });
  document.getElementById("mapColorInput").addEventListener("input", (e) => {
    if (state.concMethod === "heatmap") map.setHeatColor(e.target.value);
    map.setBaseColor(e.target.value);
  });
  // Transparency of the choropleth (the base map shows through) and the base map: kept for the next visit
  const transp = document.getElementById("mapTransparencyInput");
  const transpValue = document.getElementById("mapTransparencyValue");
  const setTransp = (v) => { transp.value = v; transpValue.textContent = `${v}%`; map.setTransparency(v); };
  transp.addEventListener("input", () => {
    setTransp(transp.value);
    try { localStorage.setItem(MAP_TRANSPARENCY_KEY, transp.value); } catch (e) { /* ignore */ }
  });
  // inside the map (an OpenLayers control), bottom left under the zoom buttons
  map.map.addControl(new ol.control.Control({ element: document.getElementById("mapBaseBox") }));
  const baseSelect = document.getElementById("mapBaseSelect");
  baseSelect.innerHTML = Object.entries(BASE_MAPS)
    .map(([k, b]) => `<option value="${k}">${escapeHtml(k === "none" ? t("map_base_none") : b.label)}</option>`).join("");
  document.getElementById("languageSelect").addEventListener("change", () => setTimeout(() => {
    const none = baseSelect.querySelector('option[value="none"]');
    if (none) none.textContent = t("map_base_none");
  }, 0));
  baseSelect.addEventListener("change", () => {
    map.setBaseMap(baseSelect.value);
    try { localStorage.setItem(MAP_BASE_KEY, baseSelect.value); } catch (e) { /* ignore */ }
  });
  try {
    const savedBase = localStorage.getItem(MAP_BASE_KEY);
    if (savedBase && BASE_MAPS[savedBase]) { baseSelect.value = savedBase; map.setBaseMap(savedBase); }
    const savedTransp = localStorage.getItem(MAP_TRANSPARENCY_KEY);
    if (savedTransp != null) setTransp(Math.max(0, Math.min(90, parseInt(savedTransp, 10) || 0)));
  } catch (e) { /* ignore */ }
  initMapBoxToggles();
  HazEvents.load();
}

// Collapse/expand icon shared by both map overlay boxes (Classification
// and Layers) - generic over whichever box the clicked button lives in,
// so one handler covers both without needing separate ids per box.
function initMapBoxToggles() {
  document.querySelectorAll(".map-box-toggle").forEach(btn => {
    const box = btn.closest(".map-controls, .map-legend-box");
    btn.addEventListener("click", () => {
      const collapsed = box.classList.toggle("collapsed");
      btn.innerHTML = collapsed ? "&#9656;" : "&#9662;";
      btn.title = t(collapsed ? "map_show" : "map_hide");
      btn.setAttribute("aria-expanded", String(!collapsed));
    });
    // small screens (style.css, max-width 900px): the option boxes start collapsed, the map stays in
    // sight; the legend stays open (it says what the colours mean)
    if (!box.classList.contains("map-legend-box") && window.matchMedia && window.matchMedia("(max-width: 900px)").matches) btn.click();
  });
}

// ---------------- Theme (day/night) ----------------
//
// A manual toggle (not prefers-color-scheme-following) - sets/clears
// data-theme="dark" on <html>, which every color in style.css now
// reads through a CSS variable for (see the :root/:root[data-theme=
// "dark"] blocks at the top of that file). Persisted so it survives a
// reload.

const THEME_STORAGE_KEY = "dixTheme";

function setTheme(theme) {
  const isDark = theme === "dark";
  document.documentElement.setAttribute("data-theme", isDark ? "dark" : "light");
  const btn = document.getElementById("themeToggleBtn");
  if (btn) btn.textContent = isDark ? "☀️" : "🌙";
  try { localStorage.setItem(THEME_STORAGE_KEY, isDark ? "dark" : "light"); } catch (e) { /* ignore */ }
}

function initThemeToggle() {
  let saved = "light";
  try { saved = localStorage.getItem(THEME_STORAGE_KEY) || "light"; } catch (e) { /* ignore */ }
  setTheme(saved);

  document.getElementById("themeToggleBtn").addEventListener("click", () => {
    const isDark = document.documentElement.getAttribute("data-theme") === "dark";
    setTheme(isDark ? "light" : "dark");
  });
}

// ---------------- Setup menu (Login/Language/Theme/version) ----------------
//
// Single source of truth for the version shown in #appVersionLabel (and
// anywhere else this is read from later, e.g. an About screen) - bump
// this and tag the matching commit (`git tag vX.Y`) together, see
// README's Versioning section.
const APP_VERSION = "6.0";

function initSetupMenu() {
  const btn = document.getElementById("setupMenuBtn");
  const panel = document.getElementById("setupMenuPanel");
  const versionLabel = document.getElementById("appVersionLabel");
  const loginBtn = document.getElementById("loginBtn");

  // the installation's name is added by initInstanceName() once dix-dash answers
  versionLabel.textContent = `v${APP_VERSION}`;

  btn.addEventListener("click", () => {
    panel.hidden = !panel.hidden;
  });
  // Standard dropdown behavior - same pattern as reports.js's "Open
  // Report" dropdown (initReportsMenu()'s outside-click handler).
  document.addEventListener("click", (e) => {
    if (panel.hidden) return;
    if (e.target.closest("#setupMenu")) return;
    panel.hidden = true;
  });

  // dix built-in tokens: Login stores a JWT or API key (see api.js Auth).
  // users.js: sign in, or the account (and users, for administrators); signed in, the ⚙ beside
  // the name replaces Login
  [loginBtn, document.getElementById("accountBtn")].forEach(b => b.addEventListener("click", () => {
    panel.hidden = true;
    openAccount();
  }));
}

// ---------------- Installation name (top bar) ----------------
//
// dix-dash's /instance gives the project title (DIX_TITLE, shown next to the logo) and the
// installation's name ("<DIX_INSTANCE>-dix", e.g. my-dix, shown with the version at the bottom of
// the settings menu); "DIX" and the version alone stay when it cannot be read.
async function initInstanceName() {
  try {
    const r = await fetch("/instance");
    if (!r.ok) return;
    const { name, title } = await r.json();
    if (title) document.getElementById("projectTitle").textContent = title;
    if (name) document.getElementById("appVersionLabel").textContent = `${name} · v${APP_VERSION}`;
  } catch (e) {
    /* keep the defaults */
  }
}

// ---------------- Region switching (Settings menu) ----------------
//
// Every OTHER init function (trees/date bounds/geography levels/hazard
// events) reads state.reg_id when it fetches - initRegionSelector()
// must finish (and set it) BEFORE any of those first run, so it's
// called early in init(), ahead of them.

const REGION_STORAGE_KEY = "dixRegion";
// Regions with published records ({region_id, name, records}), for the picker.
let regionChoices = [];
const selectedRegions = () => (state.reg_id || "").split(",").filter(Boolean);

async function initRegionSelector() {
  regionChoices = await Api.listRegions();
  let saved = [];
  try { saved = (localStorage.getItem(REGION_STORAGE_KEY) || "").split(",").filter(Boolean); } catch (e) { /* ignore */ }
  // Persisted regions from a prior session win if they are still in the
  // live list (a region can be re-imported/removed between sessions);
  // otherwise the first region alphabetically - same "just pick
  // something real" fallback pattern as initTheme()'s "light" default.
  const live = new Set(regionChoices.map(r => r.region_id));
  const kept = saved.filter(id => live.has(id));
  state.reg_id = (kept.length ? kept : regionChoices.slice(0, 1).map(r => r.region_id)).join(",") || null;
  updateRegionControls();

  const btn = document.getElementById("regionPickerBtn");
  const picker = document.getElementById("regionPicker");
  const search = document.getElementById("regionSearch");
  const message = document.getElementById("regionMessage");
  const open = (show) => {
    picker.hidden = !show;
    btn.setAttribute("aria-expanded", String(show));
    message.hidden = true;
    if (show) { search.value = ""; renderRegionList(); search.focus(); }
  };
  btn.addEventListener("click", () => open(picker.hidden));
  search.addEventListener("input", () => renderRegionList(search.value));
  document.getElementById("regionList").addEventListener("change", updateRegionCount);
  document.getElementById("regionClearBtn").addEventListener("click", () => {
    pickerChecked.clear();
    document.querySelectorAll("#regionList input").forEach(i => { i.checked = false; });
    updateRegionCount();
  });
  document.getElementById("regionApplyBtn").addEventListener("click", () => {
    const ids = regionChoices.map(r => r.region_id).filter(id => pickerChecked.has(id));
    if (!ids.length) {
      message.textContent = t("regions_none");
      message.hidden = false;
      return;
    }
    open(false);
    document.getElementById("setupMenuPanel").hidden = true;
    withLoading(changeRegion(ids.join(",")));
  });
}

// The picker's ticks live in pickerChecked while it is open, so searching
// (which re-renders the list) never loses a tick made before the search.
let pickerChecked = new Set();

function renderRegionList(q) {
  const list = document.getElementById("regionList");
  if (q === undefined) pickerChecked = new Set(selectedRegions());
  const needle = fold(q || "");
  list.innerHTML = "";
  regionChoices
    .filter(r => !needle || fold(r.name).includes(needle) || fold(r.region_id).includes(needle))
    .forEach(r => {
      const label = document.createElement("label");
      const box = Object.assign(document.createElement("input"), { type: "checkbox", value: r.region_id, checked: pickerChecked.has(r.region_id) });
      box.addEventListener("change", () => (box.checked ? pickerChecked.add(r.region_id) : pickerChecked.delete(r.region_id)));
      const name = document.createElement("span");
      name.textContent = r.name;
      const n = Object.assign(document.createElement("span"), { className: "n", textContent: Number(r.records || 0).toLocaleString() });
      label.append(box, name, n);
      list.appendChild(label);
    });
  updateRegionCount();
}

function updateRegionCount() {
  document.getElementById("regionCount").textContent = t("regions_selected").replace("{n}", pickerChecked.size);
}

// The Settings button's label (the selected regions' names) and the
// local-currency option, which only makes sense for a single region.
function updateRegionControls() {
  const names = selectedRegions().map(id => (regionChoices.find(r => r.region_id === id) || {}).name || id);
  const btn = document.getElementById("regionPickerBtn");
  btn.textContent = names.length > 2 ? `${names[0]} +${names.length - 1}` : names.join(", ");
  btn.title = names.join(", ");
  const several = names.length > 1;
  const lcu = document.querySelector('input[name="currency"][value="lcu"]');
  if (lcu) {
    lcu.disabled = several;
    lcu.closest("label").classList.toggle("disabled", several);
    lcu.closest("label").title = several ? t("lcu_single_region") : "";
    if (several && state.currency === "lcu") {
      state.currency = "usd";
      document.querySelector('input[name="currency"][value="usd"]').checked = true;
    }
  }
}

// Switches every region-scoped piece of dashboard state at once: the 4
// trees, asset list, date bounds and selections (resetFilterSelections()
// - shared with the Reset button, which does the same thing minus the
// region-only extras below), the geography-totalization levels
// (different admin depth per region - loadGeographyLevels() itself,
// unlike resetFilterSelections(), isn't shared with Reset since a plain
// reset keeps the SAME region's levels), and the map's hazard-events
// layer (map.resetHazEvents() discards the OLD region's cached
// features/colors first - loadHazEvents() alone would otherwise keep
// serving them from its cache, see map.js).
async function changeRegion(regId) {
  if (!regId || regId === state.reg_id) return;
  state.reg_id = regId;
  try { localStorage.setItem(REGION_STORAGE_KEY, regId); } catch (e) { /* ignore */ }
  updateRegionControls();
  if (typeof GeoPick !== "undefined") GeoPick.close();

  // Independent steps run together: the hazard-events layer list does not hold up the
  // panels, and the new region's geography levels load with the trees.
  map.resetHazEvents();
  const hazEvents = HazEvents.load();
  const dsmLayers = initDsmLayerList();

  // the new region's dasymetric layers before the map is drawn (a layer of the old one would show nothing)
  await Promise.all([resetFilterSelections(), loadGeographyLevels(), dsmLayers]);
  document.getElementById("geoLevelSelect").value = state.geoLevel || "";

  await Promise.all([refreshDashboard(), hazEvents]);
}

// ---------------- AI prompt (results top bar) ----------------
//
// Not implemented yet - the input just surfaces a "future
// implementation" message on submit rather than silently doing
// nothing, so it's clear the control is real but inactive.

// The question goes to Reports (POST /rpt/v1/ai/ask) with the dashboard's
// current analysis as context; the model answers with the DIX MCP tools
// (Geography, Damages, Reference) and may return a view, applied below.

const AI_PROVIDER_KEY = "dixAiProvider";
let aiProviders = null;
let aiLastAnswer = "";

function initAiPrompt() {
  const input = document.getElementById("aiPromptInput");
  const panel = document.getElementById("aiPanel");
  const select = document.getElementById("aiProviderSelect");

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      askAi(input.value.trim());
    }
  });
  document.getElementById("aiCloseBtn").addEventListener("click", () => { panel.hidden = true; input.focus(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !panel.hidden) panel.hidden = true; });
  document.getElementById("aiCopyBtn").addEventListener("click", async (e) => {
    try { await navigator.clipboard.writeText(aiLastAnswer); e.target.textContent = t("ai_copied"); } catch (err) { /* ignore */ }
    setTimeout(() => { e.target.textContent = t("ai_copy"); }, 1500);
  });
  select.addEventListener("change", () => { try { localStorage.setItem(AI_PROVIDER_KEY, select.value); } catch (e) { /* ignore */ } });
  document.getElementById("aiResultsGo").addEventListener("click", () => {
    panel.hidden = true;
    document.querySelector(".results-table-card")?.scrollIntoView({ behavior: "smooth", block: "start" });
  });
}

async function loadAiProviders() {
  if (aiProviders) return aiProviders;
  try { aiProviders = (await Api.aiProviders()).filter(p => p.enabled); } catch (e) { aiProviders = []; }
  const select = document.getElementById("aiProviderSelect");
  let saved = null;
  try { saved = localStorage.getItem(AI_PROVIDER_KEY); } catch (e) { /* ignore */ }
  select.innerHTML = "";
  aiProviders.forEach(p => {
    const opt = document.createElement("option");
    opt.value = p.provider;
    opt.textContent = `${p.provider} · ${p.model}`;
    select.appendChild(opt);
  });
  if (saved && aiProviders.some(p => p.provider === saved)) select.value = saved;
  select.disabled = aiProviders.length < 2;
  return aiProviders;
}

// What the model is told about the analysis on screen (ids with their names).
function aiContext() {
  const named = (control, ids) => ids.map(id => ({ id, name: (control && findTreeNodeLabel(control.nodes, id)) || id }));
  const regions = selectedRegions().map(id => ({ id, name: (regionChoices.find(r => r.region_id === id) || {}).name || id }));
  return {
    lang: currentLang, reg_id: state.reg_id, regions, target: state.target,
    filters: {
      hazards: named(hipsTreeControl, state.hipsIds), places: named(geoTreeControl, state.geoIds),
      sectors: named(sectorTreeControl, state.sectorIds), assets: state.assetIds.slice(),
      human_effects: named(humanEffectTreeControl, state.humanEffectIds),
      date_from: state.dateFrom, date_to: state.dateTo,
    },
    metric: state.metric, currency: state.currency,
    hazard_level: state.hazardLevel, geo_level: state.geoLevel, temporal_bucket: state.temporalBucket,
    // second variable on the map and charts (Reference dataset), if any
    reference: currentReference() ? { ref_id: RefVar.refId, name: currentReference().name, year: referenceYear() } : null,
  };
}

async function askAi(question) {
  if (!question) return;
  const input = document.getElementById("aiPromptInput");
  const panel = document.getElementById("aiPanel");
  const body = document.getElementById("aiBody");
  const note = document.getElementById("aiViewNote");
  const tools = document.getElementById("aiTools");
  const meta = document.getElementById("aiMeta");
  document.getElementById("aiQuestion").textContent = question;
  note.hidden = true; tools.hidden = true; meta.textContent = ""; aiLastAnswer = "";
  document.getElementById("aiQuery").hidden = true;
  document.getElementById("aiResults").hidden = true;
  panel.hidden = false;

  const providers = await loadAiProviders();
  if (!providers.length) {
    body.innerHTML = `<p class="ai-error">${escapeHtml(t("ai_no_provider"))}</p>`;
    return;
  }
  body.innerHTML = `<p class="ai-working">${escapeHtml(t("ai_working"))}</p>`;
  input.disabled = true;
  try {
    const res = await Api.aiAsk({ question, context: aiContext(), provider: document.getElementById("aiProviderSelect").value });
    aiLastAnswer = res.answer || "";
    body.innerHTML = markdownToHtml(aiLastAnswer);
    const calls = res.tools_called || [];
    if (calls.length) {
      document.getElementById("aiToolsSummary").textContent = t("ai_tools").replace("{n}", calls.length);
      document.getElementById("aiToolsList").innerHTML = calls.map(c =>
        `<li>${escapeHtml(c.service)}.<b>${escapeHtml(c.tool)}</b> <code>${escapeHtml(c.arguments || "")}</code>${c.is_error ? " ⚠" : ""}</li>`).join("");
      tools.hidden = false;
    }
    meta.textContent = t("ai_meta").replace("{model}", res.model || "").replace("{tin}", Number(res.tokens_in || 0).toLocaleString())
      .replace("{tout}", Number(res.tokens_out || 0).toLocaleString()).replace("{run}", (res.run_id || "").slice(0, 8));
    if (res.view) {
      await withLoading(applyAnalysisView(res.view));
      note.textContent = t("ai_view_applied");
      renderAiQuery();
      renderAiResults();
    } else {
      note.textContent = t("ai_no_view");
    }
    note.hidden = false;
  } catch (e) {
    body.innerHTML = `<p class="ai-error">${escapeHtml(t("ai_error"))} ${escapeHtml(e.message || String(e))}</p>`;
  } finally {
    input.disabled = false;
  }
}

// The query the answer built, as the dashboard now holds it (names, not ids).
function renderAiQuery() {
  const c = aiContext();
  const names = (list) => list.length ? list.map(x => x.name || x.id || x).join(", ") : t("ai_q_all");
  const targetLabel = (document.querySelector(`input[name="target"][value="${c.target}"]`)?.closest("label")?.textContent || c.target).trim();
  const levelText = (id) => { const o = document.getElementById(id); return o && o.value ? o.options[o.selectedIndex].text : ""; };
  const grouping = [levelText("hazardLevelSelect"), levelText("geoLevelSelect"), levelText("temporalBucketSelect")].filter(Boolean).join(" · ");
  const rows = [
    [t("ai_q_regions"), names(c.regions)],
    [t("ai_q_target"), targetLabel],
    [t("hazards"), names(c.filters.hazards)],
    [t("ai_q_places"), names(c.filters.places)],
    c.filters.sectors.length && [t("ai_q_sectors"), names(c.filters.sectors)],
    c.filters.assets.length && [t("ai_q_assets"), names(c.filters.assets)],
    c.target === "human" && [t("ai_q_human"), names(c.filters.human_effects)],
    [t("ai_q_dates"), `${c.filters.date_from || "…"} – ${c.filters.date_to || "…"}`],
    grouping && [t("ai_q_grouping"), grouping],
  ].filter(Boolean);
  document.getElementById("aiQueryList").innerHTML = rows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join("");
  document.getElementById("aiQuery").hidden = false;
}

// The query's matching results: the first rows of the dashboard's results table, just refreshed.
function renderAiResults(maxRows = 10) {
  const rows = [...document.querySelectorAll("#resultsTableBody tr")];
  if (!rows.length) return;
  document.getElementById("aiResultsTitle").textContent =
    t("ai_results").replace("{title}", document.getElementById("resultsTableTitle").textContent);
  document.getElementById("aiResultsHead").innerHTML = document.getElementById("resultsTableHead").innerHTML;
  document.getElementById("aiResultsBody").innerHTML = rows.slice(0, maxRows).map(r => r.outerHTML).join("");
  document.getElementById("aiResults").hidden = false;
}

// Applies an analysis view - from the AI assistant, or a saved report query (reports.js).
// A key that is absent keeps the dashboard's setting; ids lists replace the selection.
async function applyAnalysisView(v, { refresh = true } = {}) {
  clearTimeout(autoApplyTimer);
  if (v.reg_id && v.reg_id !== state.reg_id) {
    const live = new Set(regionChoices.map(r => r.region_id));
    const ids = v.reg_id.split(",").map(s => s.trim().toUpperCase()).filter(id => live.has(id));
    if (ids.length && ids.join(",") !== state.reg_id) await changeRegion(ids.join(","));
  }
  if (v.target) {
    await setTarget(v.target);
    // setTarget() follows the radios; a view set from code checks the matching one itself
    document.querySelectorAll('input[name="target"]').forEach(input => { input.checked = input.value === state.target; });
    syncTargetSelect();
  }
  const lists = { sector_ids: "sectorIds", asset_ids: "assetIds", human_effect_ids: "humanEffectIds", hips_ids: "hipsIds", geo_ids: "geoIds" };
  Object.entries(lists).forEach(([k, s]) => { if (Array.isArray(v[k])) state[s] = v[k].slice(); });
  if ("date_from" in v) state.dateFrom = v.date_from || null;
  if ("date_to" in v) state.dateTo = v.date_to || null;
  if (v.metric) state.metric = v.metric;
  // every asset of a view takes its metric; Damaged + Destroyed added together as before, unless it says
  if (Array.isArray(v.asset_ids) || v.metric) {
    // a view may give each asset its own metrics
    state.assetMetrics = v.asset_metrics && typeof v.asset_metrics === "object"
      ? Object.fromEntries(Object.entries(v.asset_metrics).filter(([, p]) => Array.isArray(p) && p.length).map(([id, p]) => [id, p.slice()]))
      : {};
    state.assetSum = "asset_sum" in v ? !!v.asset_sum : state.metric === "damaged_destroyed";
    document.getElementById("assetSumValues").checked = state.assetSum;
  }
  if (v.currency && !(v.currency === "lcu" && selectedRegions().length > 1)) {
    state.currency = v.currency;
    document.querySelectorAll('input[name="currency"]').forEach(input => { input.checked = input.value === state.currency; });
  }
  if ("hazard_level" in v) state.hazardLevel = v.hazard_level != null && v.hazard_level !== "" ? Number(v.hazard_level) : null;
  if ("geo_level" in v) state.geoLevel = geoLevelOption(v.geo_level);
  if ("temporal_bucket" in v) state.temporalBucket = v.temporal_bucket || null;
  // the totalization function is hidden and always Sum: a view asking for max / avg adds up too
  state.agg = "sum";
  document.getElementById("aggSelect").value = state.agg;
  document.getElementById("hazardLevelSelect").value = state.hazardLevel != null ? String(state.hazardLevel) : "";
  document.getElementById("geoLevelSelect").value = state.geoLevel || "";
  document.getElementById("temporalBucketSelect").value = state.temporalBucket || "";

  const [sectorNodes, hipsNodes, geoNodes, humanEffectNodes] = await Promise.all([
    Api.sectorsTree(), Api.hipsTree(), Api.geoTree(), Api.humanEffectTree(),
  ]);
  sectorTreeControl.checked = new Set(state.sectorIds);
  sectorTreeControl.updateNodes(sectorNodes);
  hipsTreeControl.checked = new Set(state.hipsIds);
  hipsTreeControl.updateNodes(hipsNodes);
  geoTreeControl.checked = new Set(state.geoIds);
  geoTreeControl.updateNodes(geoNodes);
  humanEffectTreeControl.checked = new Set(state.humanEffectIds);
  humanEffectTreeControl.updateNodes(humanEffectNodes);
  // a view says whether its effects are added together; one from before "Sum values" was optional did
  state.humanSum = "human_sum" in v ? !!v.human_sum : state.humanEffectIds.length > 1;
  document.getElementById("humanSumValues").checked = state.humanSum;
  syncDateInputs();
  // Metric radios are rendered per-asset (see refreshAssetList()) - this
  // repopulates the list and reflects state.metric in their checked state.
  await refreshAssetList(true);
  if (refresh) await refreshDashboard();
}

// The admin level number of a level select value ("COL_lev2" -> 2, "COL_country" -> 0, "1" -> 1), as the
// Damages service reads geo_level; null for none.
function geoLevelNumber(value) {
  if (value == null || value === "") return null;
  const n = Number(String(value).replace(/^.*_lev/, "").replace(/^.*_country$/, "0"));
  return Number.isInteger(n) && n >= 0 ? n : null;
}

// A geography level as one of the level select's values: the value itself
// (a lay_id such as "COL_lev1", or "1" with several regions), or by level number.
function geoLevelOption(level) {
  if (level == null || level === "") return null;
  const values = [...document.getElementById("geoLevelSelect").options].map(o => o.value).filter(Boolean);
  const text = String(level);
  if (values.includes(text)) return text;
  const n = Number(text.replace(/^.*_lev/, "").replace(/^.*_country$/, "0"));
  return values.find(val => val === String(n) || val.endsWith(`_lev${n}`) || (n === 0 && val.endsWith("_country"))) || null;
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// A small, safe Markdown renderer for AI answers: the text is escaped first, then
// headings, lists, tables, code, bold/italic and http(s) links are formatted.
function markdownToHtml(md) {
  const inline = (s) => escapeHtml(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, "$1<em>$2</em>")
    .replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, "$1<em>$2</em>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  const lines = String(md || "").replace(/\r/g, "").split("\n");
  const out = [];
  let i = 0;
  const isNum = (s) => /^[-+]?[\d.,\s%$]+[a-zA-Z%]{0,4}$/.test(s.trim());
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {
      const code = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) code.push(lines[i++]);
      i++;
      out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
    } else if (/^#{1,6}\s/.test(line)) {
      const level = Math.min(4, line.match(/^#+/)[0].length + 1);
      out.push(`<h${level}>${inline(line.replace(/^#+\s*/, ""))}</h${level}>`);
      i++;
    } else if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1])) {
      const cells = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map(c => c.trim());
      const head = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(cells(lines[i++]));
      out.push("<table><thead><tr>" + head.map(h => `<th>${inline(h)}</th>`).join("") + "</tr></thead><tbody>"
        + rows.map(r => "<tr>" + r.map(c => `<td${isNum(c) ? ' class="num"' : ""}>${inline(c)}</td>`).join("") + "</tr>").join("")
        + "</tbody></table>");
    } else if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items = [];
      while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*([-*]|\d+\.)\s+/, ""));
      out.push(`<${ordered ? "ol" : "ul"}>` + items.map(it => `<li>${inline(it)}</li>`).join("") + `</${ordered ? "ol" : "ul"}>`);
    } else if (!line.trim()) {
      i++;
    } else {
      const para = [];
      while (i < lines.length && lines[i].trim() && !/^(```|#{1,6}\s|\s*([-*]|\d+\.)\s+|\s*\|)/.test(lines[i])) para.push(lines[i++]);
      if (!para.length) para.push(lines[i++]);
      out.push(`<p>${inline(para.join(" "))}</p>`);
    }
  }
  return out.join("");
}

// ---------------- Charts loading ----------------

// Generic over TARGET_DEFS - every fetcher already returns rows shaped
// for its renderer with no further client-side massaging needed. See
// refreshMap() above for `ready()` - the same "don't fetch/aggregate
// until the user has settled on one specific value" rule applies here.
// See mapRefreshToken above - same out-of-order-response problem, same fix.
let chartsRefreshToken = 0;
// the By Hazard pie follows the Totalization's Hazards level: by Type (1) or Cluster (2) when one is
// picked, else by Specific Hazard (3); a record classified only at a coarser level keeps that name
const pieHazardLevel = () => (state.hazardLevel === 1 || state.hazardLevel === 2 ? state.hazardLevel : 3);

// Cross views (the select left of a chart's title, index.html .chart-cross): By Geography with the
// hazards (stacked bars), the Time Series with the geography or the hazards (one line each). Damages
// /analysis/{target}/cross groups them as everything else: the query's filters, the Totalization's
// geographic level, its hazard level (Specific Hazard with none, as the By Hazard pie) and its
// temporality; the top CROSS_TOP units or hazards by value, the rest in Other (grey), what is recorded
// above the geographic level in Not disaggregated (dark grey).
const CROSS_TOP = 10;
const crossState = { geography: "", timeseries: "" };

function crossParams(filters, dims) {
  return {
    ...filters, dims, top: CROSS_TOP, hazard_level: pieHazardLevel(),
    ...(state.geoLevel ? { geo_level: state.geoLevel } : {}),
    ...(dims.includes("time") ? { temporal_bucket: state.temporalBucket || "month" } : {}),
  };
}

// The Time Series' cross rows ({bucket, asset_id, asset, value}): series named in the dashboard's
// language (hazards by the hazard tree's names), largest first, then Other and Not disaggregated.
// colorOf(asset_id): the series' colour - a unit's By Geography bar, a hazard's By Hazard slice.
function crossSeries(rows, dim, colorOf) {
  const name = (r) => (r.asset_id === "_other" ? t("other_group")
    : r.asset_id === "_nd" ? t("geo_not_disaggregated")
    : dim === "hazard" ? charts.hazardName(r.asset_id, r.asset) : r.asset || "");
  const totals = new Map();
  rows.forEach(r => totals.set(r.asset_id, (totals.get(r.asset_id) || 0) + (Number(r.value) || 0)));
  const last = (id) => (id === "_nd" ? 2 : id === "_other" ? 1 : 0);
  const rank = new Map([...totals.keys()].sort((a, b) => last(a) - last(b) || totals.get(b) - totals.get(a)).map((id, i) => [id, i]));
  const out = rows.map(r => ({ ...r, asset: name(r) })).sort((a, b) => rank.get(a.asset_id) - rank.get(b.asset_id));
  const colors = { [t("other_group")]: "#999999", [t("geo_not_disaggregated")]: "#5c6670" };
  out.forEach(r => { const c = colorOf(r.asset_id); if (c && !colors[r.asset]) colors[r.asset] = c; });
  return { rows: out, colors };
}

function initCrossControls() {
  [["geoCrossSelect", "geography"], ["tsCrossSelect", "timeseries"]].forEach(([id, key]) => {
    const sel = document.getElementById(id);
    if (!sel) return;
    sel.addEventListener("change", () => {
      crossState[key] = sel.value;
      sel.classList.toggle("active", !!sel.value);
      refreshCharts();
    });
  });
}

async function refreshCharts() {
  const myToken = ++chartsRefreshToken;
  const def = TARGET_DEFS[state.target];
  const filters = def.filters();
  // the period kind these rows are queried with (the Temporality may change while they load)
  const tsKind = typeof TsAnalysis !== "undefined" ? TsAnalysis.kind() : null;

  if (def.ready && !def.ready()) {
    const emptyLabel = def.emptyHint ? def.emptyHint() : def.valueLabel();
    charts.renderByGeography([], emptyLabel, def.chartTitlePrefix);
    charts.renderByHazard([], emptyLabel);
    charts.renderTimeseries([], emptyLabel);
    return;
  }

  if (humanMulti()) {
    return refreshChartsMulti(myToken, def, tsKind, humanEffectNames(), (kind, ...extra) => def[kind](filters, ...extra));
  }
  if (assetsMulti()) return refreshChartsMulti(myToken, def, tsKind, assetVariables().map(v => v.name), assetRowsFetcher(filters));

  const tsDim = crossState.timeseries;
  const [geoDist, byHips, plainTs, geoCross, tsCross] = await Promise.all([
    def.geographyDistribution(filters),
    def.byHips(filters, pieHazardLevel()),
    tsDim ? null : def.timeseries(filters),
    crossState.geography ? Api.cross(state.target, crossParams(filters, "geography,hazard")) : null,
    tsDim ? Api.cross(state.target, crossParams(filters, `${tsDim},time`)) : null,
  ]);
  if (myToken !== chartsRefreshToken) return;

  // The reference (refvar.js), if one is picked, on a second axis: its value
  // at each charted place, and its yearly series.
  const [refValues, refSeries, crossRef] = await Promise.all([
    referenceValuesFor(geoDist.map(r => r.geo_id).filter(Boolean)),
    referenceSeries(),
    geoCross ? referenceValuesFor(geoCross.map(r => r.geo_id).filter(Boolean)) : null,
  ]);
  if (myToken !== chartsRefreshToken) return;

  const valueLabel = def.valueLabel();
  const geoRef = refValues && {
    label: refValues.label,
    values: geoDist.map(r => (r.geo_id ? refValues.values.get(r.geo_id) ?? null : null)),
  };

  // the pie first: its slices' colours are the hazards' colours in the cross views
  charts.renderByHazard(byHips, valueLabel);
  charts.renderByGeography(geoDist, valueLabel, def.chartTitlePrefix, geoRef, geoCross ? { rows: geoCross, ref: crossRef } : null);
  const geoPalette = charts._palette(geoDist.length);
  const geoColors = new Map(geoDist.map((r, i) => [r.geo_id, geoPalette[i]]).filter(([id]) => id));
  const tsx = tsCross ? crossSeries(tsCross, tsDim, (id) => (tsDim === "hazard" ? charts.hazardColors?.get(id) : geoColors.get(id))) : null;
  charts.renderTimeseries(tsx ? tsx.rows : plainTs, valueLabel, refSeries, tsKind, tsx ? tsx.colors : null);
}

// The charts for several human effects not summed: By Geography as grouped bars (one colour per
// effect, the same in the Time Series), By Hazard as one pie per effect sharing the hazards' legend,
// the Time Series as bars side by side in every period. The cross views (x Hazards...) need one
// variable and are left out.
// names: the variables in order; fetchRows(kind, ...extra): the rows of def[kind] for every variable,
// each named by its variable in `asset`.
async function refreshChartsMulti(myToken, def, tsKind, names, fetchRows) {
  const [geoRows, byHips, tsRows] = await Promise.all([
    fetchRows("byGeography"),
    fetchRows("byHips", pieHazardLevel()),
    fetchRows("timeseries"),
  ]);
  if (myToken !== chartsRefreshToken) return;
  // the Time Series' dark colours, so a variable has the same colour in both
  const geo = multiGeoDistribution(geoRows, names, charts._darkPalette(names.length));
  const geoIds = geo.units.map(u => u.geo_id).filter(Boolean);
  const [refValues, refSeries] = await Promise.all([referenceValuesFor(geoIds), referenceSeries()]);
  if (myToken !== chartsRefreshToken) return;
  const valueLabel = def.valueLabel();
  const geoRef = refValues && { label: refValues.label, values: geo.units.map(u => (u.geo_id ? refValues.values.get(u.geo_id) ?? null : null)) };
  charts.renderByHazardMulti(byHips, valueLabel, names);
  charts.renderByGeographyMulti(geo, valueLabel, def.chartTitlePrefix, geoRef);
  const colors = Object.fromEntries(geo.series.map(s => [s.name, s.color]));
  charts.renderTimeseries(tsRows, valueLabel, refSeries, tsKind, colors, true);
}

// The rows of several asset variables: one query per metric (the assets checked with it), each row
// named by its variable ("Roads - Damaged").
function assetRowsFetcher(filters) {
  const vars = assetVariables();
  const byMetric = new Map();
  vars.forEach(v => (byMetric.get(v.metric) || byMetric.set(v.metric, []).get(v.metric)).push(v.asset_id));
  const nameOf = new Map(vars.map(v => [`${v.asset_id}\u0000${v.metric}`, v.name]));
  return async (kind, ...extra) => {
    const lists = await Promise.all([...byMetric].map(async ([metric, ids]) => {
      const rows = await TARGET_DEFS.assets[kind]({ ...filters, asset_ids: ids.join(","), metric }, ...extra);
      return rows.filter(r => nameOf.has(`${r.asset_id}\u0000${metric}`))
        .map(r => ({ ...r, asset: nameOf.get(`${r.asset_id}\u0000${metric}`) }));
    }));
    return lists.flat();
  };
}

// ---------------- Results table (4th results card) ----------------
//
// Paginated, flat (one row per group) - reflects EVERY totalization
// control currently set, combined (not just one) - e.g. Hazard + Time
// bucket both set groups the table by both together, one row per
// (hazard, period) pair, matching what the backend's totals_table()
// computes (see analysis.py's _table_group_dimensions/_group_label_sql
// - row labels are the active dimensions' values joined with ' / ', in
// a fixed hazard -> geography -> temporal order). None active at all
// falls back to Geography at leaf level, matching this card's
// predecessor (a fixed "Top Geographies" chart)'s default appearance.
// esc() is reports.js's HTML-escaping helper - safe to call here even
// though app.js loads first, since this function only ever runs after
// every script has finished loading (never at parse time) - the same
// cross-file shared-scope pattern reports.js itself already relies on
// for app.js's own globals.

function activeTotalizationLabel(dimension) {
  const selectId = { hazard: "hazardLevelSelect", geography: "geoLevelSelect", temporal: "temporalBucketSelect" }[dimension];
  const opt = document.getElementById(selectId).selectedOptions[0];
  return opt ? opt.textContent : "";
}

// Which dimensions are active right now, in the same fixed order the
// backend combines/labels them in (hazard -> geography -> temporal).
function activeTotalizationDimensions() {
  const dims = [];
  if (state.hazardLevel) dims.push({ key: "hazard", name: t("hazards") });
  if (state.geoLevel) dims.push({ key: "geography", name: t("geographic_levels") });
  if (state.temporalBucket) dims.push({ key: "temporal", name: t("temporality") });
  return dims;
}

// See mapRefreshToken above - same out-of-order-response problem, same
// fix. Also guards the pager buttons' direct refreshResultsTable() calls
// (they bypass scheduleAutoApply()/refreshDashboard() entirely - see
// activeTotalizationDimensions()'s comment) against a still-in-flight
// filter-change refresh finishing after a page click and clobbering it.
let tableRefreshToken = 0;

async function refreshResultsTable() {
  const myToken = ++tableRefreshToken;
  const def = TARGET_DEFS[state.target];
  const active = activeTotalizationDimensions();
  // several effects not summed: the table names each in its own column, the value column is generic
  const valueLabel = humanMulti() || assetsMulti() ? t("tsa_value") : def.valueLabel();

  const params = {
    ...def.filters(),
    limit: TABLE_PAGE_SIZE,
    offset: state.tablePage * TABLE_PAGE_SIZE,
  };
  if (state.hazardLevel) params.hazard_level = state.hazardLevel;
  if (state.geoLevel) params.geo_level = state.geoLevel;
  if (state.temporalBucket) params.temporal_bucket = state.temporalBucket;

  const titleEl = document.getElementById("resultsTableTitle");
  const headEl = document.getElementById("resultsTableHead");
  const bodyEl = document.getElementById("resultsTableBody");
  const pageInfoEl = document.getElementById("resultsTablePageInfo");
  const prevBtn = document.getElementById("resultsTablePrevBtn");
  const nextBtn = document.getElementById("resultsTableNextBtn");

  titleEl.textContent = active.length
    ? active.map(d => `${d.name} (${activeTotalizationLabel(d.key)})`).join(" + ")
    : t("top_geographies");

  if (def.ready && !def.ready()) {
    const emptyLabel = def.emptyHint ? def.emptyHint() : valueLabel;
    headEl.innerHTML = `<tr><th>${esc(valueLabel)}</th></tr>`;
    bodyEl.innerHTML = `<tr><td class="rt-empty">${esc(emptyLabel)}</td></tr>`;
    prevBtn.disabled = true;
    nextBtn.disabled = true;
    pageInfoEl.textContent = "";
    return;
  }

  let result;
  try {
    result = assetsMulti() ? await assetsMultiTable(params) : await def.totalsTable(params);
  } catch (e) {
    if (myToken !== tableRefreshToken) return;
    headEl.innerHTML = `<tr><th>${esc(valueLabel)}</th></tr>`;
    bodyEl.innerHTML = `<tr><td class="rt-empty">${esc(t("could_not_load"))} ${esc(e.message)}</td></tr>`;
    prevBtn.disabled = true;
    nextBtn.disabled = true;
    pageInfoEl.textContent = "";
    return;
  }
  if (myToken !== tableRefreshToken) return;

  // One column per active totalization (the backend's own `columns`
  // list, e.g. ["Hazard", "Period"] when both are combined - see
  // analysis.py's _table_group_dimensions()), plus a value column
  // labeled with the target variable actually being totaled (the
  // selected metric, or the human-effect count) rather than a generic
  // "Value" - rebuilt every render since the column count/names change
  // with which totalization controls are active.
  const { total_count, columns, rows } = result;
  const colCount = columns.length + 1;
  const colKey = { "HIPS": "hips", "Geographic levels": "geographic_levels", "Temporality": "temporality", "Human effect": "target_human", "Variable": "variable_col" };
  headEl.innerHTML = `<tr>${columns.map(c => `<th>${esc(colKey[c] ? t(colKey[c]) : c)}</th>`).join("")}<th>${esc(valueLabel)}</th></tr>`;
  bodyEl.innerHTML = rows.length
    ? rows.map(r => `<tr>${r.parts.map(p => `<td>${esc(p)}</td>`).join("")}<td>${r.value != null ? Number(r.value).toLocaleString(undefined, { maximumFractionDigits: 2 }) : "—"}</td></tr>`).join("")
    : `<tr><td colspan="${colCount}" class="rt-empty">${esc(t("no_results"))}</td></tr>`;

  const totalPages = result.pages || Math.max(1, Math.ceil(total_count / TABLE_PAGE_SIZE));
  const currentPage = state.tablePage + 1;
  pageInfoEl.textContent = t("page_info").replace("{p}", currentPage).replace("{n}", totalPages).replace("{total}", Number(total_count).toLocaleString());
  prevBtn.disabled = state.tablePage <= 0;
  nextBtn.disabled = currentPage >= totalPages;
}

// The results table of several asset variables: one table per metric (the Damages table gives one
// row per asset when several are asked), merged into one with a Variable column ("Roads - Damaged").
// Each page holds that page of every metric's table, so the pages are as many as the longest one's.
async function assetsMultiTable(params) {
  const vars = assetVariables();
  const byMetric = new Map();
  vars.forEach(v => (byMetric.get(v.metric) || byMetric.set(v.metric, []).get(v.metric)).push(v));
  const results = await Promise.all([...byMetric].map(async ([metric, vs]) => {
    const r = await TARGET_DEFS.assets.totalsTable({ ...params, asset_ids: vs.map(v => v.asset_id).join(","), metric });
    const perAsset = r.columns.includes("Asset");
    const groupCols = r.columns.filter(c => c !== "Asset");
    const rows = r.rows.map(row => {
      const id = perAsset ? row.ids[row.ids.length - 1] : vs[0].asset_id;
      const v = vs.find(x => x.asset_id === id) || vs[0];
      return { ...row, parts: [...(perAsset ? row.parts.slice(0, -1) : row.parts), v.name] };
    });
    return { total_count: r.total_count, columns: groupCols, rows };
  }));
  const size = params.limit || TABLE_PAGE_SIZE;
  const longest = Math.max(0, ...results.map(r => r.total_count));
  const key = (r) => r.parts.map(p => (p == null ? "~" : String(p))).join("\u0000");
  return {
    // pages as the longest table's; the count says how many rows all of them hold
    total_count: results.reduce((a, r) => a + r.total_count, 0),
    pages: Math.max(1, Math.ceil(longest / size)),
    columns: [...(results[0] ? results[0].columns : []), "Variable"],
    rows: results.flatMap(r => r.rows).sort((a, b) => key(a).localeCompare(key(b))),
  };
}

// ---------------- Matching records (count line + table) ----------------
//
// The line above the charts always says how many records the current
// query matches (the records the target's figures come from - Damages
// /analysis/{target}/records, same filters as the charts). Its link swaps
// the chart cards for a paged table of those records (.records-mode on
// #chartsPanel) and back; the map is never touched. Outside the table
// view only the count is fetched (limit 1).

let recordsRefreshToken = 0;

function setRecordsView(on) {
  state.recordsView = on;
  state.recordsPage = 0;
  document.getElementById("chartsPanel").classList.toggle("records-mode", on);
  document.getElementById("recordsShowLink").hidden = on;
  document.getElementById("recordsBackLink").hidden = !on;
  if (on) {
    withLoading(refreshRecords());
  } else {
    // the charts were laid out while hidden (display:none) - let Chart.js measure them again
    window.dispatchEvent(new Event("resize"));
  }
}

const fmtNum = (v, digits = 2) => (v == null ? "" : Number(v).toLocaleString(undefined, { maximumFractionDigits: digits }));

// Every stored effect of a record, one line per kind: people (each human effect), damages (each asset:
// total in its unit, destroyed / damaged, economic value), disruptions per sector, the reported economic
// loss and other losses (Damages /analysis/{target}/records?details=true).
function recordEffectsHtml(e) {
  if (!e) return "";
  const nm = (v) => esc(String(v || "").replace(/[\s:]+$/, ""));  // region-defined names may end in ": "
  const line = (label, items) => items.length
    ? `<div class="rec-eff-line"><span class="rec-eff-kind">${esc(label)}:</span> ${items.join(" · ")}</div>` : "";
  const people = (e.human || []).map(h => `${nm(h.name)} <b>${fmtNum(h.value, 0)}</b>`);
  const damages = (e.damages || []).map(d => {
    const parts = [];
    if (d.total != null) parts.push(`<b>${fmtNum(d.total)}</b>${d.unit ? " " + esc(d.unit) : ""}`);
    if (d.destroyed != null) parts.push(`<b>${fmtNum(d.destroyed, 0)}</b> ${esc(t("records_eff_destroyed"))}`);
    if (d.damaged != null) parts.push(`<b>${fmtNum(d.damaged, 0)}</b> ${esc(t("records_eff_damaged"))}`);
    if (d.economic != null) parts.push(`${esc(t("records_eff_value"))} <b>${fmtNum(d.economic)}</b>`);
    return `<span title="${esc(d.sector || "")}">${nm(d.name)}</span> ${parts.join(", ")}`;
  });
  const disruptions = (e.disruptions || []).map(x => `${nm(x.name)} <b>${fmtNum(x.value, 0)}</b>`);
  const economic = [
    ...(e.economic_usd != null ? [`US$ <b>${fmtNum(e.economic_usd, 0)}</b>`] : []),
    ...(e.economic_lcu != null ? [`<b>${fmtNum(e.economic_lcu, 0)}</b> ${esc(t("records_eff_local"))}`] : []),
  ];
  const html = line(t("records_eff_people"), people) + line(t("records_eff_damages"), damages)
    + line(t("records_eff_disruptions"), disruptions) + line(t("records_eff_economic"), economic)
    + (e.other ? line(t("records_eff_other"), [esc(e.other)]) : "");
  return html || `<span class="hint">${esc(t("records_eff_none"))}</span>`;
}

async function refreshRecords() {
  const myToken = ++recordsRefreshToken;
  const def = TARGET_DEFS[state.target];
  const countEl = document.getElementById("recordsCount");
  const headEl = document.getElementById("recordsHead");
  const bodyEl = document.getElementById("recordsBody");
  const pageInfoEl = document.getElementById("recordsPageInfo");
  const prevBtn = document.getElementById("recordsPrevBtn");
  const nextBtn = document.getElementById("recordsNextBtn");
  const clearTable = (msg) => {
    headEl.innerHTML = "";
    bodyEl.innerHTML = msg ? `<tr><td class="rt-empty">${esc(msg)}</td></tr>` : "";
    pageInfoEl.textContent = "";
    prevBtn.disabled = true;
    nextBtn.disabled = true;
  };

  const downloadEl = document.getElementById("recordsDownloadLink");
  downloadEl.hidden = true;
  if (!recordsDownloading) document.getElementById("recordsDownloadMsg").textContent = ""; // a new query
  if (def.ready && !def.ready()) {
    countEl.textContent = def.emptyHint ? def.emptyHint() : "";
    clearTable(def.emptyHint ? def.emptyHint() : "");
    return;
  }

  const params = {
    ...def.filters(),
    limit: state.recordsView ? RECORDS_PAGE_SIZE : 1,
    offset: state.recordsView ? state.recordsPage * RECORDS_PAGE_SIZE : 0,
    // the list shows every stored effect of each record
    ...(state.recordsView ? { details: true } : {}),
  };
  let result;
  try {
    result = await Api.analysisRecords(state.target, params);
  } catch (e) {
    if (myToken !== recordsRefreshToken) return;
    countEl.textContent = "";
    clearTable(`${t("could_not_load")} ${e.message}`);
    return;
  }
  if (myToken !== recordsRefreshToken) return;

  const total = result.total_count || 0;
  countEl.textContent = t(total === 1 ? "records_count_one" : "records_count").replace("{n}", total.toLocaleString());
  downloadEl.hidden = total === 0;
  downloadEl.title = t("records_download_title");
  if (!state.recordsView) return;

  // The target's own value only when the API gives one (a single asset or
  // effect, sectors, economic) - otherwise the column is left out.
  const withValue = result.records.some(r => r.value != null);
  const cols = [
    [t("records_col_date"), ""], [t("records_col_hazard"), ""], [t("records_col_place"), ""],
    ...(withValue ? [[def.valueLabel(), "num"]] : []),
    [t("records_col_effects"), "rec-effects"], [t("records_col_serial"), ""],
  ];
  headEl.innerHTML = `<tr>${cols.map(([c, cls]) => `<th${cls ? ` class="${cls}"` : ""}>${esc(c)}</th>`).join("")}</tr>`;
  // places come as "Country/Department/Municipality": the country is the region, left out
  const place = (p) => (p || "").split("; ").map(x => x.replace(/^[^/]+\//, "")).join("; ");
  bodyEl.innerHTML = result.records.length
    ? result.records.map(r => `<tr>
        <td class="rec-serial">${esc(r.event_date || "")}</td>
        <td>${esc(r.hazards || "")}</td>
        <td>${esc(place(r.places))}</td>
        ${withValue ? `<td class="num">${fmtNum(r.value)}</td>` : ""}
        <td class="rec-effects">${recordEffectsHtml(r.effects)}</td>
        <td class="rec-serial" title="${esc(r.sources || "")}">${esc(r.serial || "")}</td>
      </tr>`).join("")
    : `<tr><td colspan="${cols.length}" class="rt-empty">${esc(t("records_none"))}</td></tr>`;

  const totalPages = Math.max(1, Math.ceil(total / RECORDS_PAGE_SIZE));
  const currentPage = state.recordsPage + 1;
  pageInfoEl.textContent = t("page_info_records").replace("{p}", currentPage).replace("{n}", totalPages).replace("{total}", total.toLocaleString());
  prevBtn.disabled = state.recordsPage <= 0;
  nextBtn.disabled = currentPage >= totalPages;
}

// "Download Excel": the same records, with everything stored for them, as a
// workbook built by Damages (/analysis/{target}/records.xlsx, same filters).
// One download at a time; the message line says it is being prepared, or
// why it failed (e.g. too many records - narrow the query).
let recordsDownloading = false;

async function downloadRecordsXlsx() {
  if (recordsDownloading) return;
  const def = TARGET_DEFS[state.target];
  if (def.ready && !def.ready()) return;
  const link = document.getElementById("recordsDownloadLink");
  const msg = document.getElementById("recordsDownloadMsg");
  recordsDownloading = true;
  link.classList.add("busy");
  msg.classList.remove("error");
  msg.textContent = t("records_download_busy");
  try {
    await withLoading(Api.downloadRecordsXlsx(state.target, def.filters()));
    msg.textContent = "";
  } catch (e) {
    msg.classList.add("error");
    msg.textContent = e.message.replace(/^API error \d+: /, "");
  } finally {
    recordsDownloading = false;
    link.classList.remove("busy");
  }
}

// ---------------- Loading indicator ----------------
//
// A reference count, not a plain flag: refreshDashboard()'s three
// fetches run concurrently, and a pager click can also fire while one
// of those is still in flight - hiding on the FIRST fetch to finish
// would flash the indicator off mid-load. It only actually hides once
// every in-flight call has completed.

let loadingCount = 0;

function showLoading() {
  loadingCount += 1;
  document.getElementById("resultsLoading").hidden = false;
}

function hideLoading() {
  loadingCount = Math.max(0, loadingCount - 1);
  if (loadingCount === 0) document.getElementById("resultsLoading").hidden = true;
}

async function withLoading(promise) {
  showLoading();
  try {
    return await promise;
  } finally {
    hideLoading();
  }
}

async function refreshDashboard() {
  reviewOptions(); // alongside: greys out the options with no results (not waited for)
  // The Reference list (and the chosen reference) follows the query's
  // geography and period, so it is matched before the panels redraw (refvar.js) - only
  // when one is chosen: otherwise the list (seconds for a large region) loads alongside.
  await withLoading((async () => {
    const refs = loadReferenceChoices();
    if (RefVar.refId) await refs;
    await Promise.all([refs, refreshMap(), refreshCharts(), refreshResultsTable(), refreshRecords()]);
  })());
}

// ---------------- UI events ----------------

// Shared by the Reset button and changeRegion() (a region switch is a
// reset PLUS a few region-only extras - new geography levels, a fresh
// hazard-events fetch - layered on by the caller, see changeRegion()
// below): clears every selection and reloads the 4 trees/asset list/
// date bounds for whatever region is CURRENTLY in state.reg_id (a plain
// reset keeps the current one; changeRegion() sets it first). Does not
// itself call refreshDashboard() - both callers do that once they've
// also applied their own extra steps.
async function resetFilterSelections() {
  clearTimeout(autoApplyTimer);

  state.sectorIds = [];
  state.assetIds = [];
  state.assetMetrics = {};
  state.assetSum = false;
  document.getElementById("assetSumValues").checked = false;
  state.hipsIds = [];
  state.geoIds = [];
  state.humanEffectIds = [];
  state.humanSum = false;
  document.getElementById("humanSumValues").checked = false;
  state.metric = "total";
  state.currency = "usd";
  state.hazardLevel = null;
  state.temporalBucket = null;
  state.agg = "sum";
  state.tablePage = 0;
  state.recordsPage = 0;

  document.getElementById("aggSelect").value = "sum";
  document.getElementById("hazardLevelSelect").value = "";
  document.getElementById("temporalBucketSelect").value = "";
  resetReference();
  if (typeof HazEvents !== "undefined") HazEvents.reset();

  // Reset to the default target directly (not via setTarget(), which
  // is built for transitions - everything it would clear is already
  // being cleared explicitly here).
  state.target = "dsi";
  document.querySelectorAll('input[name="target"]').forEach(input => {
    input.checked = input.value === "dsi";
  });
  syncTargetSelect();
  document.querySelectorAll('input[name="currency"]').forEach(input => {
    input.checked = input.value === "usd";
  });
  document.getElementById("sectorBlock").hidden = true;
  document.getElementById("assetBlock").hidden = true;
  document.getElementById("humanEffectBlock").hidden = true;
  document.getElementById("economicBlock").hidden = true;
  document.getElementById("targetNoSubpanelHint").hidden = false;

  sectorTreeControl.checked.clear();
  hipsTreeControl.checked.clear();
  geoTreeControl.checked.clear();
  document.getElementById("geoSearchInput").value = "";
  humanEffectTreeControl.checked.clear();

  // The trees, the asset list and the date bounds are independent: fetched together.
  const [[sectorNodes, hipsNodes, geoNodes, humanEffectNodes]] = await Promise.all([
    Promise.all([
      Api.sectorsTree(undefined, state.reg_id), Api.hipsTree(undefined, state.reg_id),
      Api.geoTree(undefined, undefined, state.reg_id), Api.humanEffectTree(undefined, state.reg_id),
    ]),
    refreshAssetList(false),
    loadDateBounds(),
  ]);
  sectorTreeControl.updateNodes(sectorNodes);
  hipsTreeControl.updateNodes(hipsNodes);
  geoTreeControl.updateNodes(geoNodes);
  humanEffectTreeControl.updateNodes(humanEffectNodes);
}

document.getElementById("resetFiltersBtn").addEventListener("click", async () => {
  await resetFilterSelections();
  // Back to the department-equivalent default (see initTotalizationControls()),
  // not "no totalization". Not part of resetFilterSelections() itself -
  // changeRegion() sets this AFTER reloading geography levels for the new
  // region instead, since defaultGeoLevel can change per-region.
  state.geoLevel = defaultGeoLevel;
  document.getElementById("geoLevelSelect").value = state.geoLevel || "";
  await refreshDashboard();
});

// ---------------- Init ----------------

(async function init() {
  initThemeToggle();
  initLanguageControl();
  initSetupMenu();
  initInstanceName();
  await initRegionSelector();
  await initDateRangeInputs();
  initHumanSumValues();
  initAssetSumValues();
  await Promise.all([initSectorTree(), initHipsTree(), initGeoTree(), initHumanEffectTree(), initTotalizationControls()]);
  initTargetControls();
  initCurrencyControls();
  initCrossControls();
  initOgcUrlBox();
  initMapControls();
  initAiPrompt();
  initReferenceControls();
  initLanguageReload();
  await refreshDashboard();
})();

// A language change re-reads what carries translated names (migrations 017, 018: sectors,
// assets, hazards, references; api.js adds ?lang) and redraws the panels; selections are kept.
function initLanguageReload() {
  document.getElementById("languageSelect").addEventListener("change", () => setTimeout(async () => {
    try {
      const [sectorNodes, hipsNodes] = await Promise.all([
        Api.sectorsTree(undefined, state.reg_id), Api.hipsTree(undefined, state.reg_id)]);
      sectorTreeControl.updateNodes(sectorNodes);
      hipsTreeControl.updateNodes(hipsNodes);
      if (typeof MhAnalysis !== "undefined") { MhAnalysis.net = null; MhAnalysis.g = null; } // hazard names of the network
      await refreshAssetList(true);
      syncTargetSelect();
    } catch (e) {
      console.warn("language reload", e);
    }
    await refreshDashboard();
  }, 0));
}
