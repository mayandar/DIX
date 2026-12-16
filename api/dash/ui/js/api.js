/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: API client for the dix services, reached through the
 * dashboard's own origin (/geo, /ref, /dmg, /rpt are proxied by dix-dash).
 * Keeps DIX_4's Api.* names and response shapes so app.js / reports.js
 * stay as they were: analysis calls map to /dmg/v1/analysis/{target}/...,
 * filter trees are built here from the Damages and Geography lookups.
 * The token (shared with the embedded Reference module) is sent as Bearer.
 */

const TOKEN_KEY = "dix.token";

const Auth = {
  get() {
    try { return localStorage.getItem(TOKEN_KEY) || ""; } catch (e) { return ""; }
  },
  set(token) {
    try { token ? localStorage.setItem(TOKEN_KEY, token) : localStorage.removeItem(TOKEN_KEY); } catch (e) { /* ignore */ }
  },
  // Opens the sign-in dialog (index.html) on one of its panels (users.js authPanel) - on a 401,
  // or from Settings > Login.
  ask(message, panel = "login") {
    const dlg = document.getElementById("tokenDialog");
    if (!dlg || dlg.open) return;
    document.getElementById("tokenDialogMessage").textContent = message || "";
    document.getElementById("tokenInput").value = Auth.get();
    if (typeof authPanel === "function") authPanel(panel);
    dlg.showModal();
  },
};

function authHeaders(extra = {}) {
  const token = Auth.get();
  return token ? { ...extra, Authorization: `Bearer ${token}` } : extra;
}

// FastAPI errors carry {detail: string | [{loc, msg}] | {...}} - one readable line.
async function apiError(resp) {
  let detail = await resp.text();
  try {
    const d = JSON.parse(detail).detail;
    detail = typeof d === "string" ? d
      : Array.isArray(d) ? d.map(e => `${(e.loc || []).slice(1).join(".")}: ${e.msg}`).join("; ")
      : JSON.stringify(d);
  } catch (e) { /* not JSON */ }
  if (resp.status === 401) Auth.ask("This service needs a token.");
  if (resp.status === 403) Auth.ask(`Your token does not allow this: ${detail}`);
  return new Error(`API error ${resp.status}: ${detail}`);
}

// Names of sectors, assets and references in the dashboard's language (migration 017): every
// Damages / Reference read carries ?lang=xx unless English (the stored names) or set by the caller.
const LANG_PATHS = /^\/(dmg|ref)\/v1\//;
function uiLang() { return typeof currentLang === "string" ? currentLang : "en"; }

async function apiRequest(method, path, params, body) {
  const url = new URL(path, window.location.origin);
  Object.entries(params || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, v);
  });
  if (method === "GET" && uiLang() !== "en" && LANG_PATHS.test(url.pathname) && !url.searchParams.has("lang")) {
    url.searchParams.set("lang", uiLang());
  }
  const resp = await fetch(url.toString(), {
    method,
    headers: authHeaders(body !== undefined ? { "Content-Type": "application/json" } : {}),
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!resp.ok) throw await apiError(resp);
  // a report's content changed (not its publishing): a published one refreshes its web page (reports.js)
  if (method !== "GET" && REPORT_EDIT_PATHS.test(url.pathname) && !/\/published$/.test(url.pathname)) {
    window.dispatchEvent(new CustomEvent("dix-report-changed"));
  }
  return resp.json();
}
const REPORT_EDIT_PATHS = /^\/rpt\/v1\/(reports|sections|queries|results|scenarios|citations)(\/|$)/;

// A file download through fetch (so the token goes in the Authorization header, which a plain link
// cannot send): saved under the name the service gives in Content-Disposition, else `fallbackName`.
async function apiDownload(path, params, fallbackName) {
  const url = new URL(path, window.location.origin);
  Object.entries(params || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, v);
  });
  const resp = await fetch(url.toString(), { headers: authHeaders() });
  if (!resp.ok) throw await apiError(resp);
  const disposition = resp.headers.get("content-disposition") || "";
  const m = /filename\*=UTF-8''([^;]+)|filename="?([^";]+)"?/i.exec(disposition);
  const name = m ? decodeURIComponent(m[1] || m[2]) : fallbackName;
  const href = URL.createObjectURL(await resp.blob());
  const a = Object.assign(document.createElement("a"), { href, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 60000);
}

const apiGet = (path, params) => apiRequest("GET", path, params);
const apiPost = (path, body) => apiRequest("POST", path, undefined, body ?? {});
const apiPut = (path, body) => apiRequest("PUT", path, undefined, body ?? {});
const apiDelete = (path) => apiRequest("DELETE", path);
const enc = encodeURIComponent;

// The region(s) every call is scoped to: the caller's, else the dashboard's current ones (app.js
// state.reg_id, comma separated when several regions are analysed together, e.g. "ETH,KEN").
function regionOf(regId) {
  return regId || (typeof state !== "undefined" && state.reg_id) || undefined;
}
const regionList = (regId) => String(regionOf(regId) || "").split(",").filter(Boolean);
// Reports and the Reference module work on one region: the first one selected.
const firstRegion = (regId) => regionList(regId)[0];

// ---------------- filter trees (DIX_4 TreeNode shape: id, label, parent_id, extra, children) ----------------

function sortTree(nodes) {
  nodes.sort((a, b) => (a.label || "").localeCompare(b.label || ""));
  nodes.forEach(n => sortTree(n.children));
  return nodes;
}

function buildTree(rows, idField, parentField, labelField, extraFields = []) {
  const nodes = new Map();
  rows.forEach(r => nodes.set(String(r[idField]), {
    id: String(r[idField]),
    label: r[labelField] || String(r[idField]),
    parent_id: r[parentField] ? String(r[parentField]) : null,
    extra: extraFields.length ? Object.fromEntries(extraFields.map(f => [f, r[f] ?? null])) : null,
    children: [],
  }));
  const roots = [];
  nodes.forEach(n => (n.parent_id && nodes.has(n.parent_id) ? nodes.get(n.parent_id).children : roots).push(n));
  return sortTree(roots);
}

const fold = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

// DIX_4 search semantics: the nodes that match (label or extra.code, accents ignored) plus their ancestors.
function filterTree(nodes, q) {
  if (!q) return nodes;
  const needle = fold(q);
  const keep = (n) => {
    const children = n.children.map(keep).filter(Boolean);
    const hit = fold(n.label).includes(needle) || fold(n.extra && n.extra.code).includes(needle);
    return hit || children.length ? { ...n, children } : null;
  };
  return nodes.map(keep).filter(Boolean);
}

const HUMANEFF_TYPE_LABELS = {
  deaths: "Deaths", missing: "Missing", injured: "Injured", directaffected: "Directly Affected",
  indirectaffected: "Indirectly Affected", evacuated: "Evacuated", relocated: "Relocated",
  displaced: "Displaced", otherhuman: "Other",
};

// Region trees are cached: the geography tree of a large region is several thousand nodes.
const treeCache = new Map();
function cached(key, load) {
  key = `${uiLang()}:${key}`; // names are per language
  if (!treeCache.has(key)) treeCache.set(key, load().catch(e => { treeCache.delete(key); throw e; }));
  return treeCache.get(key);
}

async function hipsNodes(regId) {
  const roots = await apiGet("/dmg/v1/hips/tree", { reg_id: regId });
  // only hazards recorded in the region, plus their ancestors (records_total counts descendants);
  // a node shows its own name only ("Infectious Diseases", not "Biological/Infectious Diseases"):
  // the full name stays in extra.full for titles and reports
  const convert = (n, parent) => n.records_total > 0 ? {
    id: n.id, label: shortHipsName(n.label, parent && parent.label), parent_id: parent ? parent.id : null,
    extra: { code: n.code, full: n.label },
    children: n.children.map(c => convert(c, n)).filter(Boolean),
  } : null;
  return sortTree(roots.map(r => convert(r, null)).filter(Boolean));
}

// A HIP's name without its parent's: the catalogue names a cluster "Type/Cluster" and a specific
// hazard "Type/Cluster/Hazard" (or "Cluster/Hazard").
function shortHipsName(label, parentLabel) {
  const name = String(label || "");
  if (parentLabel && name.startsWith(parentLabel + "/")) return name.slice(parentLabel.length + 1).trim() || name;
  const i = name.lastIndexOf("/");
  return i > 0 && i < name.length - 1 ? name.slice(i + 1).trim() : name;
}

// Several regions: one country branch each.
async function geoNodes(regId) {
  const regions = regionList(regId);
  if (regions.length < 2) return geoNodesOf(regions[0] || regId);
  return sortTree((await Promise.all(regions.map(geoNodesOf))).flat());
}

async function geoNodesOf(regId) {
  const roots = await apiGet(`/geo/v1/regions/${enc(regId)}/tree`, { max_level: 6 });
  const convert = (n, parentId) => ({
    id: n.id, label: n.label, parent_id: parentId, extra: { level: n.level },
    children: n.children.map(c => convert(c, n.id)),
  });
  const nodes = roots.map(r => convert(r, null));
  // units missing their parent in the source data go under one "Unknown / Unlinked" group (as DIX_4)
  const country = nodes.find(n => n.extra.level === 0);
  const orphans = nodes.filter(n => n !== country);
  if (!country || !orphans.length) return sortTree(nodes);
  country.children.push({
    id: "__unlinked__", label: "Unknown / Unlinked", parent_id: country.id, extra: null,
    children: orphans.map(o => ({ ...o, parent_id: "__unlinked__" })),
  });
  return sortTree([country]);
}

// Sendai disaggregations of a headline effect: <base>_tot is the headline, <base>_<suffix> its
// breakdowns, by dimension (selecting across dimensions, or a breakdown with its headline, counts
// the same people twice: the tree keeps one dimension per headline, see app.js humanEffectConflicts()).
const HUMANEFF_DISAGG = {
  children: "age", adults: "age", elder: "age", female: "sex", male: "sex", disabled: "disabled", poor: "poor",
};
const HUMANEFF_DISAGG_ORDER = ["children", "adults", "elder", "female", "male", "disabled", "poor"];

async function humanEffectNodes(regId) {
  const rows = await apiGet("/dmg/v1/human-effects", { reg_id: regId });
  const label = (r) => r.name || (r.description || "").slice(0, 40).trim() || r.id; // some effects have no name
  const parts = (id) => (/=/.test(id) ? null : id.match(/^(.+)_(tot|adults|children|disabled|elder|female|male|poor)$/));
  const headlines = new Map(); // base -> headline node
  rows.forEach(r => {
    const m = parts(r.id);
    if (m && m[2] === "tot") headlines.set(m[1], null);
  });
  const groups = new Map();
  const group = (type) => {
    if (!groups.has(type)) {
      groups.set(type, { id: `type:${type}`, label: HUMANEFF_TYPE_LABELS[type] || type, parent_id: null,
        extra: { group: true }, children: [] });
    }
    return groups.get(type);
  };
  // headlines and standalone effects first, under their type
  rows.forEach(r => {
    const m = parts(r.id);
    if (m && m[2] !== "tot" && headlines.has(m[1])) return;
    const type = r.type || "otherhuman";
    const node = {
      id: r.id, label: label(r), parent_id: `type:${type}`,
      extra: { type: r.type, description: r.description, code: r.description, full: label(r), collapsed: true },
      children: [],
    };
    if (m && m[2] === "tot") { node.extra.family = m[1]; node.extra.dim = "total"; headlines.set(m[1], node); }
    group(type).children.push(node);
  });
  // then each breakdown under its headline, named without the headline's name ("0-14", "female")
  rows.forEach(r => {
    const m = parts(r.id);
    const head = m && m[2] !== "tot" && headlines.get(m[1]);
    if (!head) return;
    let short = label(r);
    if (short.startsWith(head.label)) short = short.slice(head.label.length).replace(/^[\s\-–:]+/, "") || short;
    head.children.push({
      id: r.id, label: short, parent_id: head.id,
      extra: { type: r.type, description: r.description, code: r.description, full: label(r),
        family: m[1], dim: HUMANEFF_DISAGG[m[2]], order: HUMANEFF_DISAGG_ORDER.indexOf(m[2]) },
      children: [],
    });
  });
  headlines.forEach(h => h && h.children.sort((a, b) => a.extra.order - b.extra.order));
  const out = [...groups.values()];
  out.sort((a, b) => a.label.localeCompare(b.label));
  out.forEach(g => g.children.sort((a, b) => a.label.localeCompare(b.label)));
  return out;
}

// ---------------- geometries ----------------

// GET URLs have a length limit: ask for geometries in batches; result is DIX_4's {geo_id: GeoJSON geometry}.
async function geometries(geoIds) {
  const ids = [...new Set(geoIds)].filter(Boolean);
  const out = {};
  for (let i = 0; i < ids.length; i += 250) {
    const fc = await apiGet("/geo/v1/geography/features", { geo_ids: ids.slice(i, i + 250).join(","), simplify: 0.0005 });
    fc.features.forEach(f => { if (f.geometry) out[f.id] = f.geometry; });
  }
  return out;
}

// ---------------- Damages analysis ----------------

// DIX_4's per-target endpoint families are one route per target in dix; the
// "totals/*" variants are the same route with geo_level / hazard_level / temporal_bucket.
const analysis = (target, shape) => (filters) => apiGet(`/dmg/v1/analysis/${target}/${shape}`, filters);

function targetFamily(target) {
  return {
    byGeography: analysis(target, "by-geography"),
    byHips: analysis(target, "by-hips"),
    timeseries: analysis(target, "timeseries"),
    table: analysis(target, "table"),
    distribution: analysis(target, "geography-distribution"),
    // two dimensions crossed (dims: geography,time | hazard,time | geography,hazard), top groups + Other
    cross: analysis(target, "cross"),
    // the one total of the filters ({value}); none for the relative dsi
    total: analysis(target, "total"),
    dateRange: analysis(target, "date-range"),
  };
}

const T = {
  assets: targetFamily("assets"), human: targetFamily("human"), sectors: targetFamily("sectors"),
  economic: targetFamily("economic"), dsi: targetFamily("dsi"), records: targetFamily("records"),
};

const Api = {
  // The charts' cross views (app.js refreshCharts): Damages /analysis/{target}/cross.
  cross: (target, params) => T[target].cross(params),
  // Reports' headline figures: Damages /analysis/{target}/total
  total: (target, params) => T[target].total(params),

  // Regions with published records - the Settings menu's region switcher.
  listRegions: () => apiGet("/dmg/v1/regions"),

  sectorsTree: async (q, regId) => {
    const reg = regionOf(regId);
    const nodes = await cached(`sectors:${reg}`, async () =>
      buildTree(await apiGet("/dmg/v1/sectors", { reg_id: reg }), "id", "parent_id", "name"));
    return filterTree(nodes, q);
  },
  hipsTree: async (q, regId) => {
    const reg = regionOf(regId);
    return filterTree(await cached(`hips:${reg}`, () => hipsNodes(reg)), q);
  },
  geoTree: async (layId, q, regId) => {
    const reg = regionOf(regId) || (await Api.listRegions())[0]?.region_id;
    return filterTree(await cached(`geo:${reg}`, () => geoNodes(reg)), q);
  },
  assets: async (sectorIds, q, regId) => {
    const rows = await apiGet("/dmg/v1/assets", { sector_id: sectorIds ? sectorIds.join(",") : undefined, reg_id: regionOf(regId) });
    return q ? rows.filter(r => fold(r.name).includes(fold(q))) : rows;
  },
  humanEffectTree: async (q, regId) => {
    const reg = regionOf(regId);
    return filterTree(await cached(`human:${reg}`, () => humanEffectNodes(reg)), q);
  },
  // Which hazards, places, items and targets still give results with the rest of the query
  // ({hips_ids, geo_ids, items, sector_ids, targets: {target: bool}}).
  availability: (target, params) => apiGet(`/dmg/v1/analysis/${target}/availability`, params),
  // first and last event date of the region's published records (the Period slider's ends)
  dateBounds: (regId) => apiGet("/dmg/v1/analysis/records/date-range", { reg_id: regionOf(regId) }),
  geometries,
  // Hazardous events of the region(s) for the Hazardous events menu and the map (Hazards service):
  // those with a footprint or entered by hand, as GeoJSON (geometry null without a footprint).
  hazEvents: (regId) => apiGet("/haz/v1/events.geojson", {
    reg_id: regionList(regId).join(","), footprint_or_manual: true, limit: 5000, simplify: 0.0005, lang: uiLang(),
  }),
  hazEvent: (id) => apiGet(`/haz/v1/events/${encodeURIComponent(id)}`, { lang: uiLang() }),
  hazSources: () => apiGet("/haz/v1/sources"),
  createHazEvent: (body) => apiPost("/haz/v1/events", body),
  updateHazEvent: (id, body) => apiPut(`/haz/v1/events/${encodeURIComponent(id)}`, body),
  deleteHazEvent: (id) => apiDelete(`/haz/v1/events/${encodeURIComponent(id)}`),
  // the Reports menu's Hazardous events view: a page of events (no geometry), the external repositories,
  // a live search of one and the import of the records chosen (both haz:write)
  hazEventList: (params) => apiGet("/haz/v1/events", params),
  hazRepositories: () => apiGet("/haz/v1/repositories"),
  searchHazRepository: (repo, params) => apiGet(`/haz/v1/repositories/${encodeURIComponent(repo)}/events`, params),
  importHazRepository: (repo, ids) => apiPost(`/haz/v1/repositories/${encodeURIComponent(repo)}/import`, { event_ids: ids }),
  hipsCatalogue: () => apiGet("/dmg/v1/hips/tree", { lang: uiLang() }),
  // Dasymetric hexagon layers of the region(s) (the Map options box's list); none when the
  // Dasymetric service is not running.
  dsmLayers: async (regId) => {
    const lists = await Promise.all(regionList(regId).map(reg =>
      apiGet("/dsm/v1/layers", { reg_id: reg }).catch(() => [])));
    return lists.flat();
  },
  // The Dasymetric service's classes, schemes, presets and each classification's publication;
  // null when the service is not running.
  dsmMeta: () => apiGet("/dsm/v1/meta").catch(() => null),
  // Values per admin unit [{geo_id, value}] spread over a layer's H3 hexagons: a GeoJSON
  // FeatureCollection (properties h3, value, area_ha, units) plus the summary of the spread.
  dsmDistribute: (layerId, values, mode = "spread") =>
    apiPost(`/dsm/v1/layers/${enc(layerId)}/distribute`, { values, mode }),

  // The records behind any target's figures (same filters), newest first: {total_count, records}.
  analysisRecords: (target, params) => apiGet(`/dmg/v1/analysis/${target}/records`, params),
  // Same records as an Excel workbook (records, human effects, damages, disruptions, hazards, places).
  downloadRecordsXlsx: (target, params) =>
    apiDownload(`/dmg/v1/analysis/${target}/records.xlsx`, params, `dix_records_${target}.xlsx`),

  // ---- Assets (damages) ----
  byGeography: T.assets.byGeography,
  bySector: analysis("assets", "by-sector"),
  byHips: T.assets.byHips,
  timeseries: T.assets.timeseries,
  dateRange: T.assets.dateRange,
  ogcItems: (params) => apiGet("/dmg/v1/ogc/collections/assets/items", params),
  totalsHazards: T.assets.byHips,
  totalsGeography: T.assets.byGeography,
  totalsTemporal: T.assets.timeseries,
  // Admin levels of the region ([{level, lay_id, label}], country first).
  totalsGeographyLevels: async (regId) => (await apiGet("/dmg/v1/analysis/options", { reg_id: regionOf(regId) })).geo_levels,
  totalsTable: T.assets.table,
  geographyDistribution: T.assets.distribution,

  // ---- Human effects ----
  humanByGeography: T.human.byGeography,
  humanByHumanEffect: analysis("human", "by-humaneffect"),
  humanByHips: T.human.byHips,
  humanTimeseries: T.human.timeseries,
  humanDateRange: T.human.dateRange,
  totalsHazardsHuman: T.human.byHips,
  totalsGeographyHuman: T.human.byGeography,
  totalsTemporalHuman: T.human.timeseries,
  totalsTableHuman: T.human.table,
  geographyDistributionHuman: T.human.distribution,

  // ---- Sectors (disruption in days) ----
  durationByGeography: T.sectors.byGeography,
  durationByHips: T.sectors.byHips,
  durationTimeseries: T.sectors.timeseries,
  totalsHazardsDuration: T.sectors.byHips,
  totalsGeographyDuration: T.sectors.byGeography,
  totalsTemporalDuration: T.sectors.timeseries,
  totalsTableDuration: T.sectors.table,
  geographyDistributionDuration: T.sectors.distribution,

  // ---- Disaster Severity Index (hazard_level works too in dix) ----
  dsiByGeography: T.dsi.byGeography,
  dsiByHips: T.dsi.byHips,
  dsiTimeseries: T.dsi.timeseries,
  totalsTableDsi: T.dsi.table,
  geographyDistributionDsi: T.dsi.distribution,

  // ---- Number of records (legacy report queries) ----
  recordsByGeography: T.records.byGeography,
  recordsByHips: T.records.byHips,
  recordsTimeseries: T.records.timeseries,
  totalsGeographyRecords: T.records.byGeography,
  totalsHazardsRecords: T.records.byHips,
  totalsTemporalRecords: T.records.timeseries,
  totalsTableRecords: T.records.table,
  geographyDistributionRecords: T.records.distribution,

  // ---- Total economic damage (currency usd | lcu) ----
  economicByGeography: T.economic.byGeography,
  economicByHips: T.economic.byHips,
  economicTimeseries: T.economic.timeseries,
  totalsHazardsEconomic: T.economic.byHips,
  totalsGeographyEconomic: T.economic.byGeography,
  totalsTemporalEconomic: T.economic.timeseries,
  totalsTableEconomic: T.economic.table,
  geographyDistributionEconomic: T.economic.distribution,

  // ---- Reports (authoring: reports > sections > queries > {results, scenarios}) ----
  listReports: () => apiGet("/rpt/v1/reports", { reg_id: firstRegion() }),
  getReport: (repId) => apiGet(`/rpt/v1/reports/${enc(repId)}`),
  createReport: (body) => apiPost("/rpt/v1/reports", { ...body, regions: body.regions ?? (regionList().length ? regionList() : undefined) }),
  updateReport: (repId, body) => apiPut(`/rpt/v1/reports/${enc(repId)}`, body),
  deleteReport: (repId) => apiDelete(`/rpt/v1/reports/${enc(repId)}`),
  publishReport: (repId, html) => apiPut(`/rpt/v1/reports/${enc(repId)}/published`, { html }),
  unpublishReport: (repId) => apiDelete(`/rpt/v1/reports/${enc(repId)}/published`),
  syncReport: (repId) => apiPost(`/rpt/v1/reports/${enc(repId)}/sync`),
  createSection: (repId, body) => apiPost(`/rpt/v1/reports/${enc(repId)}/sections`, body),
  moveSection: (sctId, direction) => apiPost(`/rpt/v1/sections/${enc(sctId)}/move`, { direction }),
  createQuery: (sctId, body) => apiPost(`/rpt/v1/sections/${enc(sctId)}/queries`, body),
  createResult: (qryId, body) => apiPost(`/rpt/v1/queries/${enc(qryId)}/results`, body),
  createScenario: (sctId, body) => apiPost(`/rpt/v1/sections/${enc(sctId)}/scenarios`, body),
  setScenarioDetail: (sceId, body) => apiPut(`/rpt/v1/scenarios/${enc(sceId)}/details`, body),
  getScenarioDetail: async (sceId) => (await apiGet(`/rpt/v1/scenarios/${enc(sceId)}`)).detail,
  runScenario: (sceId) => apiGet(`/rpt/v1/scenarios/${enc(sceId)}/run`),
  // for a query and a function: per $REF, the reference datasets with values for the query's places
  scenarioOptions: (fncId, qryId) => apiGet(`/rpt/v1/functions/${enc(fncId)}/scenario-options`, { qry_id: qryId }),
  integrateScenario: (sceId, body) => apiPost(`/rpt/v1/scenarios/${enc(sceId)}/integrate`, body || {}),
  createCitation: (repId, body) => apiPost(`/rpt/v1/reports/${enc(repId)}/citations`, body),

  updateSection: (sctId, body) => apiPut(`/rpt/v1/sections/${enc(sctId)}`, body),
  deleteSection: (sctId) => apiDelete(`/rpt/v1/sections/${enc(sctId)}`),
  updateQuery: (qryId, body) => apiPut(`/rpt/v1/queries/${enc(qryId)}`, body),
  // one view of a stored query computed by Reports (several variables drawn on their own: results.rs)
  queryData: (qryId, kind) => apiGet(`/rpt/v1/queries/${enc(qryId)}/data`, { kind }),
  deleteQuery: (qryId) => apiDelete(`/rpt/v1/queries/${enc(qryId)}`),
  updateResult: (resId, body) => apiPut(`/rpt/v1/results/${enc(resId)}`, body),
  deleteResult: (resId) => apiDelete(`/rpt/v1/results/${enc(resId)}`),
  updateScenario: (sceId, body) => apiPut(`/rpt/v1/scenarios/${enc(sceId)}`, body),
  deleteScenario: (sceId) => apiDelete(`/rpt/v1/scenarios/${enc(sceId)}`),
  updateCitation: (citId, body) => apiPut(`/rpt/v1/citations/${enc(citId)}`, body),
  deleteCitation: (citId) => apiDelete(`/rpt/v1/citations/${enc(citId)}`),

  // Export documents come back as a Blob for the caller to save (fetched with the token, not opened as a link).
  exportReport: async (repId, format) => {
    const resp = await fetch(`/rpt/v1/reports/${enc(repId)}/export?format=${enc(format)}`, { headers: authHeaders() });
    if (!resp.ok) throw await apiError(resp);
    return resp.blob();
  },
  importReport: (spec, title) => apiRequest("POST", "/rpt/v1/reports/import", { title }, spec),

  // Section-drafting agent (draft -> review; apply writes it into the section).
  draftFacts: (sctId) => apiGet(`/rpt/v1/sections/${enc(sctId)}/draft-facts`),
  draftSection: (sctId, body) => apiPost(`/rpt/v1/sections/${enc(sctId)}/draft`, body),
  reviewDraft: (runId, body) => apiPost(`/rpt/v1/ai/runs/${enc(runId)}/review`, body),
  aiProviders: () => apiGet("/rpt/v1/ai/providers"),

  // References are managed in the Reference module (/ref/ui, embedded); scenarios only list them.
  listReferences: () => apiGet("/ref/v1/references", { reg_id: firstRegion() }),
  // The dashboard's second variable: references with values in one region (query: geo_ids, year_from,
  // year_to - only values for those places and years)
  // ({reg_id, country_geo_id, references: [{ref_id, name, reftype, min_year, max_year, levels, ...}]}),
  // one value per admin unit at a level and year, and one place's values by year.
  regionReferences: (regId, query) => apiGet(`/ref/v1/regions/${enc(regId)}/references`, query),
  referenceAggregate: (refId, regId, level, year) =>
    apiGet(`/ref/v1/references/${enc(refId)}/aggregate`, { reg_id: regId, level, year }),
  referenceSeries: (refId, geoId) => apiGet(`/ref/v1/references/${enc(refId)}/series`, { geo_id: geoId }),
  // a series reference's values per period (pentads...) for one place: {source, periods: [{date_ini, days, value}]}
  referencePeriods: (refId, geoId, dateFrom, dateTo) => apiGet(`/ref/v1/references/${enc(refId)}/periods`,
    { geo_id: geoId, date_from: dateFrom || undefined, date_to: dateTo || undefined }),

  // ---- AI (Reports) ----
  aiProviders: () => apiGet("/rpt/v1/ai/providers"),
  // The analytics assistant: {question, context, provider} -> {answer, view, tools_called, run_id, ...}
  aiAsk: (body) => apiPost("/rpt/v1/ai/ask", body),

  listFunctions: () => apiGet("/rpt/v1/functions"),
  createFunction: (body) => apiPut(`/rpt/v1/functions/${enc(body.fnc_id || "fnc_" + Math.random().toString(16).slice(2, 12))}`, body),
  updateFunction: (fncId, body) => apiPut(`/rpt/v1/functions/${enc(fncId)}`, body),
  getFunction: (fncId) => apiGet(`/rpt/v1/functions/${enc(fncId)}`),
  deleteFunction: (fncId) => apiDelete(`/rpt/v1/functions/${enc(fncId)}`),
  testFormula: (formula, dummyArgs, dummyRefs, currentYear) =>
    apiPost("/rpt/v1/functions/test", { formula, dummy_args: dummyArgs, dummy_refs: dummyRefs, current_year: currentYear }),
};

// Token dialog (index.html): a new or removed token reloads the page so every panel refetches with it.
document.getElementById("tokenSaveBtn").addEventListener("click", () => {
  Auth.set(document.getElementById("tokenInput").value.trim());
  window.location.reload();
});
document.getElementById("tokenClearBtn").addEventListener("click", () => {
  Auth.set("");
  window.location.reload();
});
