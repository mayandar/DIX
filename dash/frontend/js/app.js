const state = {
  sectorIds: [],
  humanIds: [],
  assetIds: [],
  hipsIds: [],
  geoIds: [],
  dateFrom: null,
  dateTo: null,
  metric: "total",
  granularity: "month",
};

const map = new ChoroplethMap("map", "mapLegend");
const charts = new ChartsPanel();
let timeSlider;

const metricLabels = {
  total: "Total",
  damaged: "Damaged",
  destroyed: "Destroyed",
  economic: "Economic (USD)",
};

function currentFilters() {
  return {
    sector_ids: state.sectorIds.length ? state.sectorIds.join(",") : undefined,
    human_ids: state.humanIds.length ? state.humanIds.join(",") : undefined,
    asset_ids: state.assetIds.length ? state.assetIds.join(",") : undefined,
    hips_ids: state.hipsIds.length ? state.hipsIds.join(",") : undefined,
    geo_ids: state.geoIds.length ? state.geoIds.join(",") : undefined,
    date_from: state.dateFrom || undefined,
    date_to: state.dateTo || undefined,
  };
}

// ---------------- Trees ----------------

async function initSectorTree() {
  const nodes = await Api.sectorsTree();
  new TreeControl(document.getElementById("sectorTree"), nodes, async (selected) => {
    state.sectorIds = selected;
    await refreshAssetList();
    // do not auto-refresh dashboard here; user clicks "Apply Filters"
  });
}

async function initHumanTree() {
  const nodes = await Api.humanTree();
  new TreeControl(document.getElementById("humanTree"), nodes, (selected) => {
    // Exclude the synthetic "type:<...>" group nodes; keep only humaneff ids.
    state.humanIds = selected.filter(id => !id.startsWith("type:"));
  });
}

async function initHipsTree() {
  const nodes = await Api.hipsTree();
  new TreeControl(document.getElementById("hipsTree"), nodes, (selected) => {
    state.hipsIds = selected;
  });
}

async function initGeoTree() {
  const nodes = await Api.geoTree();
  new TreeControl(document.getElementById("geoTree"), nodes, (selected) => {
    state.geoIds = selected;
  });
}

async function refreshAssetList() {
  const container = document.getElementById("assetList");
  const assets = await Api.assets(state.sectorIds.length ? state.sectorIds : null);

  if (assets.length === 0) {
    container.innerHTML = `<p class="hint">No assets for current sector selection.</p>`;
    state.assetIds = [];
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
    groupTitle.textContent = sectorName || "Other";
    container.appendChild(groupTitle);

    list.forEach(asset => {
      const label = document.createElement("label");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.value = asset.id;
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) {
          if (!state.assetIds.includes(asset.id)) state.assetIds.push(asset.id);
        } else {
          state.assetIds = state.assetIds.filter(id => id !== asset.id);
        }
      });
      label.appendChild(checkbox);
      label.appendChild(document.createTextNode(" " + asset.name));
      container.appendChild(label);
    });
  });

  // reset asset selection when sector list changes
  state.assetIds = [];
}

// ---------------- Sectors / Human tabs + Assets dropdown ----------------

// The Sectors panel has two tabs: "Human" (human-effect options) and
// "Sectors". Assets are meaningful only for sectors, so the Assets control
// (now in the topbar next to Metric) is hidden while the Human tab is active.
function setupFilterTabs() {
  const tabs = document.querySelectorAll(".filter-tab");
  const panels = {
    human: document.getElementById("tab-human"),
    sectors: document.getElementById("tab-sectors"),
  };
  const assetControl = document.getElementById("assetControl");

  function activate(which) {
    tabs.forEach(t => t.classList.toggle("active", t.dataset.tab === which));
    Object.entries(panels).forEach(([k, p]) => p.classList.toggle("active", k === which));
    assetControl.style.display = which === "human" ? "none" : "";
  }

  tabs.forEach(tab => tab.addEventListener("click", () => activate(tab.dataset.tab)));

  // Default active tab is "Human" (per markup), so start with Assets hidden.
  activate("human");
}

function setupAssetDropdown() {
  const toggle = document.getElementById("assetToggle");
  const panel = document.getElementById("assetList");
  toggle.addEventListener("click", (e) => {
    e.stopPropagation();
    panel.classList.toggle("hidden");
  });
  // Close the dropdown when clicking outside of it.
  document.addEventListener("click", (e) => {
    if (!panel.contains(e.target) && e.target !== toggle) panel.classList.add("hidden");
  });
}

// ---------------- Time slider ----------------

async function initTimeSlider() {
  // The time slider is a thematic-map animation control: dragging or
  // playing it steps the selected metric through time at the selected
  // granularity, re-rendering ONLY the map. Charts keep showing the
  // applied filter period (they are not collapsed to a single bucket).
  timeSlider = new TimeSlider(
    "timeSlider", "timeSliderLabel", "timeMin", "timeMax", "playBtn",
    async () => { await refreshMap({ fitView: false }); }
  );
  await reloadTimeSliderRange();
}

async function reloadTimeSliderRange() {
  const range = await Api.dateRange({
    sector_ids: state.sectorIds.length ? state.sectorIds.join(",") : undefined,
    asset_ids: state.assetIds.length ? state.assetIds.join(",") : undefined,
    hips_ids: state.hipsIds.length ? state.hipsIds.join(",") : undefined,
    geo_ids: state.geoIds.length ? state.geoIds.join(",") : undefined,
  });
  if (range.min_date && range.max_date) {
    timeSlider.setRange(range.min_date, range.max_date, state.granularity);
  }
}

// ---------------- Map data loading ----------------

// Geometry for a geo_id is invariant across time buckets and metric, so we
// cache it and only fetch geo_ids not seen yet. This keeps slider playback
// (year-by-year animation) smooth instead of refetching polygons every frame.
let mapGeomCache = {};

async function loadGeometriesFor(geoIds) {
  const result = {};
  if (!geoIds || geoIds.length === 0) return result;

  const missing = [];
  geoIds.forEach(id => {
    if (mapGeomCache[id]) result[id] = mapGeomCache[id];
    else missing.push(id);
  });

  if (missing.length > 0) {
    // fetch geometries via OGC items endpoint (bbox/datetime/cql all supported there too)
    const params = {
      geo_ids: missing.join(","),
      limit: 2000,
      sector_ids: state.sectorIds.length ? state.sectorIds.join(",") : undefined,
      asset_ids: state.assetIds.length ? state.assetIds.join(",") : undefined,
      hips_ids: state.hipsIds.length ? state.hipsIds.join(",") : undefined,
    };
    const fc = await Api.ogcItems(params);
    fc.features.forEach(f => {
      if (f.properties && f.properties.geo_id && f.geometry) {
        mapGeomCache[f.properties.geo_id] = f.geometry;
        result[f.properties.geo_id] = f.geometry;
      }
    });
  }
  return result;
}

async function refreshMap({ fitView = true } = {}) {
  // Time window for the thematic map: the active time-slider bucket when the
  // user is animating through time, otherwise the dashboard-wide date filter.
  const bucket = timeSlider ? timeSlider.getCurrentRange() : null;
  const dateFrom = bucket ? bucket.from : state.dateFrom;
  const dateTo   = bucket ? bucket.to   : state.dateTo;
  const periodLabel = bucket ? ` [${bucket.label}]` : "";

  const geoRows = await Api.byGeography({
    ...currentFilters(),
    date_from: dateFrom || undefined,
    date_to: dateTo || undefined,
    metric: state.metric,
  });

  if (geoRows.length === 0) {
    map.render([], {}, `${metricLabels[state.metric]}${periodLabel}`, { fitView });
    return;
  }

  // Group strictly by geo_id + asset_id (never mixing assets); if
  // multiple assets are selected, pick the first asset's rows for the
  // single-value choropleth view (a clean, unambiguous per-asset map).
  const assetIdsPresent = [...new Set(geoRows.map(r => r.asset_id))];
  const primaryAsset = assetIdsPresent[0];
  const filteredRows = geoRows.filter(r => r.asset_id === primaryAsset);

  const geoIds = filteredRows.map(r => r.geo_id);
  const geoJsonByGeoId = await loadGeometriesFor(geoIds);

  map.render(
    filteredRows,
    geoJsonByGeoId,
    `${metricLabels[state.metric]} - ${filteredRows[0]?.asset || ""}${periodLabel}`,
    { fitView }
  );
}

// ---------------- Charts loading ----------------

async function refreshCharts() {
  const filters = { ...currentFilters(), metric: state.metric };

  const [bySector, byHazard, byGeo, timeseries] = await Promise.all([
    Api.chartBySector(filters),
    Api.chartByHazard(filters),
    Api.chartByGeo({ ...filters, top: 15 }),
    Api.chartTimeseries({ ...currentFilters(), granularity: state.granularity, metric: state.metric }),
  ]);

  charts.renderBySector(bySector, metricLabels[state.metric]);
  charts.renderByHazard(byHazard, metricLabels[state.metric]);
  charts.renderByGeo(byGeo, metricLabels[state.metric]);
  charts.renderTimeseries(timeseries, metricLabels[state.metric]);
}

async function refreshDashboard() {
  await Promise.all([refreshMap(), refreshCharts()]);
}

// ---------------- UI events ----------------

document.getElementById("applyFiltersBtn").addEventListener("click", async () => {
  await reloadTimeSliderRange();
  await refreshDashboard();
});

document.getElementById("resetFiltersBtn").addEventListener("click", async () => {
  state.sectorIds = [];
  state.humanIds = [];
  state.assetIds = [];
  state.hipsIds = [];
  state.geoIds = [];
  state.dateFrom = null;
  state.dateTo = null;
  location.reload();
});

// Time Period (From - To). Update state on change; applied via "Apply Filters".
const dateFromInput = document.getElementById("dateFrom");
const dateToInput = document.getElementById("dateTo");

function syncDateBounds() {
  // Keep the pickers from producing an inverted range.
  dateToInput.min = dateFromInput.value || "";
  dateFromInput.max = dateToInput.value || "";
}

dateFromInput.addEventListener("change", () => {
  state.dateFrom = dateFromInput.value || null;
  syncDateBounds();
});

dateToInput.addEventListener("change", () => {
  state.dateTo = dateToInput.value || null;
  syncDateBounds();
});

document.getElementById("metricSelect").addEventListener("change", async (e) => {
  state.metric = e.target.value;
  await refreshDashboard();
});

document.getElementById("granularitySelect").addEventListener("change", async (e) => {
  state.granularity = e.target.value;
  await reloadTimeSliderRange();
  await refreshDashboard();
});

// ---------------- Init ----------------

(async function init() {
  setupFilterTabs();
  setupAssetDropdown();
  await Promise.all([initSectorTree(), initHumanTree(), initHipsTree(), initGeoTree()]);
  await initTimeSlider();
  await refreshDashboard();
})();