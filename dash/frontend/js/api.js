const API_BASE = "http://localhost:8000";

async function apiGet(path, params = {}) {
  const url = new URL(API_BASE + path);
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, v);
  });
  const resp = await fetch(url.toString());
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`API error ${resp.status}: ${text}`);
  }
  return resp.json();
}

const Api = {
  sectorsTree: () => apiGet("/api/trees/sectors"),
  humanTree: () => apiGet("/api/trees/human"),
  hipsTree: () => apiGet("/api/trees/hips"),
  geoTree: (layId) => apiGet("/api/trees/geography", layId ? { lay_id: layId } : {}),
  assets: (sectorIds) => apiGet("/api/trees/assets", sectorIds ? { sector_ids: sectorIds.join(",") } : {}),

  byAsset: (filters) => apiGet("/api/analytics/summary/by-asset", filters),
  byGeography: (filters) => apiGet("/api/analytics/summary/by-geography", filters),
  byHips: (filters) => apiGet("/api/analytics/summary/by-hips", filters),
  timeseries: (filters) => apiGet("/api/analytics/summary/timeseries", filters),
  dateRange: (filters) => apiGet("/api/analytics/date-range", filters),

  chartBySector: (filters) => apiGet("/api/charts/by-sector", filters),
  chartByHazard: (filters) => apiGet("/api/charts/by-hazard", filters),
  chartByGeo: (filters) => apiGet("/api/charts/by-geography", filters),
  chartTimeseries: (filters) => apiGet("/api/charts/timeseries", filters),

  ogcItems: (params) => apiGet("/ogc/collections/damages/items", params),
};