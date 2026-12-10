/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: The dashboard's second variable - a Reference dataset with
 * values in the selected region(s), picked in the Reference menu next to the
 * "?" of the top bar. The map stays the target's choropleth; for a reference
 * with values below the country level the "Multivariate" option adds the
 * reference as proportional circles over it (map.js). The reference is also
 * on a second axis of the By Geography and Time Series charts.
 * Series references (values per pentad... in ref_series, `series: true`) are
 * drawn in the Time Series only, their periods regrouped into its buckets.
 */

// Loaded before app.js; everything here runs only after all scripts are
// parsed, so app.js globals (state, map, selectedRegions...) are available.
const RefVar = {
  // ref_id -> merged entry over the selected regions:
  // {ref_id, name, description, reftype, metric, aggre_function, min_year, max_year, levels, regions: [reg_id]}
  byId: new Map(),
  // reg_id -> the region's level 0 geo_id (prefix of every geo_id of the region)
  countryOf: new Map(),
  refId: "",
  // "" = automatic: the year the date filter ends in, within the reference's years
  year: "",
  // the map with a subnational reference: "multivariate" (the target's colours and the reference's
  // circles) or "thematic" (the target only); a national-only reference always leaves the thematic map
  mapMode: "multivariate",
  // request cache: "agg|ref|reg|level|year" and "series|ref|geo" -> promise
  cache: new Map(),
  regsKey: "",
};

function currentReference() {
  return RefVar.refId ? RefVar.byId.get(RefVar.refId) || null : null;
}

// The reference year shown: the chosen one, else the date filter's end
// year (else the reference's latest) clamped to the reference's years.
function referenceYear() {
  const ref = currentReference();
  if (!ref) return null;
  return RefVar.year ? Number(RefVar.year) : autoReferenceYear(ref);
}

function autoReferenceYear(ref) {
  const end = state.dateTo ? Number(String(state.dateTo).slice(0, 4)) : NaN;
  const y = Number.isFinite(end) ? end : ref.max_year;
  return Math.max(ref.min_year, Math.min(ref.max_year, y));
}

// The admin level the map shows: the Totalization's geographic level (COL_lev2 -> 2,
// COL_country -> 0); null without one (the records' own places, of mixed levels).
function mapAdminLevel() {
  const m = /_(?:country|lev(\d+))$/.exec(state.geoLevel || "");
  return m ? (m[1] ? Number(m[1]) : 0) : null;
}

// Whether the Reference service's aggregate gives the units of `level` values, by its rules:
// stored at that level; combined from deeper units (an aggre_function it knows); or copied
// down from a parent below the country (disagg_function equal / copy / same - a country value
// copied to every unit would not vary across the map).
const REF_ROLL_UP = ["sum", "average", "avg", "min", "max", "first", "last"];
const REF_COPY_DOWN = ["equal", "copy", "same"];
function referenceHasLevel(ref, level) {
  const f = (v) => String(v || "").toLowerCase();
  return ref.levels.includes(level)
    || (REF_ROLL_UP.includes(f(ref.aggre_function)) && ref.levels.some(l => l > level))
    || (REF_COPY_DOWN.includes(f(ref.disagg_function)) && ref.levels.some(l => l > 0 && l < level));
}

// The level whose reference values the map draws for its `level`: that level when the reference
// has values there (stored, or combined from deeper units with its aggre_function), else the
// deepest coarser one that has, but never the country for a subnational map (one circle for the
// whole country says nothing about its places); null when none.
function referenceLevelFor(ref, level) {
  for (let l = level; l >= (level > 0 ? 1 : 0); l--) if (referenceHasLevel(ref, l)) return l;
  return null;
}

// A reference the map can draw (per year, not per period): with values for the map's admin level
// or a coarser subnational one (referenceLevelFor); at the country level, with a country value;
// when the map has no level of its own, with values anywhere below the country level.
function isSubnationalReference(ref) {
  if (!ref || ref.series || !Array.isArray(ref.levels) || !ref.levels.length) return false;
  const level = mapAdminLevel();
  return level == null ? Math.max(...ref.levels) > 0 : referenceLevelFor(ref, level) != null;
}

function multivariateOn() {
  return RefVar.mapMode === "multivariate" && isSubnationalReference(currentReference());
}

function referenceLabel() {
  const ref = currentReference();
  if (!ref) return "";
  // geographic references with no values in the period use their nearest year
  return ref.in_period === false ? `${ref.name} (${referenceYear()}, ${t("ref_nearest_year")})` : `${ref.name} (${referenceYear()})`;
}

function cachedRef(key, load) {
  if (!RefVar.cache.has(key)) RefVar.cache.set(key, load().catch(e => { RefVar.cache.delete(key); throw e; }));
  return RefVar.cache.get(key);
}

function regionOfGeoId(geoId) {
  for (const [reg, country] of RefVar.countryOf) if (country && geoId.startsWith(country)) return reg;
  return null;
}

// Reference values for the given geo_ids at the reference year, from the
// Reference service's aggregate (direct values, children combined with the
// reference's aggre_function, or the parent's copied down - as everywhere in
// DIX). One call per (region, admin level) present; level = guuid length / 5 - 1.
// Returns {label, year, values: Map geo_id -> value} or null with no reference.
// forMap: places whose level the reference has no values for take them from their ancestor at
// referenceLevelFor() instead, returned apart (the charts keep values of the places' own level):
// coarse: Map ancestor geo_id -> {value, name, level, geometry}, the circles the map draws there.
async function referenceValuesFor(geoIds, forMap = false) {
  const ref = currentReference();
  if (!ref || ref.series) return null; // per-period references: Time Series only
  return referenceValuesOf(ref, referenceYear(), referenceLabel(), geoIds, forMap);
}

// The same for any reference at a given year.
async function referenceValuesOf(ref, year, label, geoIds, forMap = false) {
  const groups = new Map(); // "reg|level" -> the places' ids
  geoIds.forEach(id => {
    if (!id || id.length % 5) return;
    const reg = regionOfGeoId(id);
    if (!reg || !ref.regions.includes(reg)) return;
    const g = `${reg}|${id.length / 5 - 1}`;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(id);
  });
  const values = new Map(), coarse = new Map();
  const unitsAt = (reg, level) => cachedRef(`agg|${ref.ref_id}|${reg}|${level}|${year}`,
    () => Api.referenceAggregate(ref.ref_id, reg, level, year)).then(agg => agg.units || []);
  await Promise.all([...groups].map(async ([g, ids]) => {
    const [reg, lv] = g.split("|");
    const level = Number(lv);
    const at = forMap ? referenceLevelFor(ref, level) : level;
    if (at == null) return;
    try {
      const units = await unitsAt(reg, at);
      if (at === level) {
        units.forEach(u => { if (u.value != null) values.set(u.geo_id, u.value); });
        return;
      }
      const wanted = new Set(ids.map(id => id.slice(0, (at + 1) * 5)));
      units.forEach(u => { if (u.value != null && wanted.has(u.geo_id)) coarse.set(u.geo_id, { value: u.value, name: u.geo_name, level: at }); });
    } catch (e) {
      console.warn("reference values", ref.ref_id, g, e);
    }
  }));
  if (coarse.size) {
    // the coarser units' shapes, for where their circles go
    const geoms = await Api.geometries([...coarse.keys()]).catch(() => ({}));
    coarse.forEach((c, id) => { c.geometry = geoms[id] || null; });
  }
  return { label, year, values, coarse };
}

// Year(s) a time-series bucket label spans: "2015", "2015-03", "2015-P14", "2015-03-02"
// -> [2015, 2015]; decades / quinquennia "1990-1999" -> [1990, 1999].
// Seasonal buckets (quarters, months, pentads, days of year) fold the years
// together, so they have none.
function bucketYears(label) {
  const s = String(label);
  let m = /^(\d{4})-(\d{4})$/.exec(s);
  if (m) return [Number(m[1]), Number(m[2])];
  m = /^(\d{4})((-\d{2}){0,2}|-P\d{2})$/.exec(s);
  return m ? [Number(m[1]), Number(m[1])] : null;
}

// The query's period as years ([from, to], either null when open).
function queryYears() {
  const y = (d) => (d ? Number(String(d).slice(0, 4)) : null);
  return [y(state.dateFrom), y(state.dateTo)];
}

// The Geography filter's places, without "Unknown / Unlinked" and without
// places whose ancestor is also picked (the ancestor already covers them).
function queryPlaces() {
  const ids = state.geoIds.filter(id => id && id !== "__unlinked__" && id.length % 5 === 0);
  return ids.filter(id => !ids.some(o => o !== id && id.startsWith(o)));
}

// How several places' values of one year combine (the reference's own
// aggre_function); null = they cannot be combined, one line each.
const SERIES_COMBINE = {
  sum: (v) => v.reduce((a, x) => a + x, 0),
  average: (v) => v.reduce((a, x) => a + x, 0) / v.length,
  avg: (v) => v.reduce((a, x) => a + x, 0) / v.length,
  min: (v) => Math.min(...v),
  max: (v) => Math.max(...v),
};
const MAX_SEPARATE_SERIES = 5;

// The reference by year for the Time Series chart, matching the query: the
// places of the Geography filter (else each selected region's country) and
// only the years of the period. Several places are combined with the
// reference's aggre_function (a year counts only if every place has a value,
// so a sum is never partial), else drawn one line each (at most 5).
// Each series gives valuesFor(buckets): the value of the bucket's year (the
// mean over a decade's years), null where the reference has none.
async function referenceSeries() {
  const ref = currentReference();
  if (!ref) return null;
  if (ref.series) return periodSeries(ref);
  if (state.temporalBucket && !["year", "year_month", "year_pentad", "year_month_day", "decade", "quinquennium"].includes(state.temporalBucket)) {
    return { series: [], note: t("ref_seasonal_note"), axisLabel: ref.name };
  }
  if (ref.in_period === false) {
    return { series: [], note: t("ref_outside_period_note").replace("{name}", ref.name).replace("{year}", referenceYear()), axisLabel: ref.name };
  }
  const placeName = (id) => findTreeNodeLabel(geoTreeControl ? geoTreeControl.nodes : [], id) || id;
  const picked = queryPlaces();
  const places = picked.length
    ? picked.map(id => ({ geo_id: id, name: placeName(id) }))
    : ref.regions.filter(reg => selectedRegions().includes(reg)).map(reg => ({
        geo_id: RefVar.countryOf.get(reg),
        name: (regionChoices.find(r => r.region_id === reg) || {}).name || reg,
      })).filter(p => p.geo_id);
  const [y0, y1] = queryYears();
  const yearly = await Promise.all(places.map(async p => {
    let rows = [];
    try {
      rows = await cachedRef(`series|${ref.ref_id}|${p.geo_id}`, () => Api.referenceSeries(ref.ref_id, p.geo_id));
    } catch (e) {
      console.warn("reference series", ref.ref_id, p.geo_id, e);
    }
    const byYear = new Map();
    rows.forEach(r => {
      if (r.value == null) return;
      for (let y = r.year_ini; y <= (r.year_end || r.year_ini); y++) {
        if ((y0 == null || y >= y0) && (y1 == null || y <= y1) && !byYear.has(y)) byYear.set(y, r.value);
      }
    });
    return byYear;
  }));

  const toSeries = (label, axisLabel, byYear) => ({
    label, axisLabel,
    valuesFor: (buckets) => buckets.map(b => {
      const span = bucketYears(b);
      if (!span) return null;
      const vals = [];
      for (let y = span[0]; y <= span[1]; y++) if (byYear.has(y)) vals.push(byYear.get(y));
      return vals.length ? vals.reduce((a, v) => a + v, 0) / vals.length : null;
    }),
  });

  if (places.length <= 1) {
    return { series: places.map((p, i) => toSeries(ref.name, `${ref.name} - ${p.name}`, yearly[i])), note: "", axisLabel: ref.name };
  }
  const combine = SERIES_COMBINE[(ref.aggre_function || "").toLowerCase()];
  if (combine) {
    const combined = new Map();
    [...new Set(yearly.flatMap(m => [...m.keys()]))].forEach(y => {
      if (yearly.every(m => m.has(y))) combined.set(y, combine(yearly.map(m => m.get(y))));
    });
    const what = picked.length ? `${places.length} ${t("ref_places")}` : places.map(p => p.name).join(" + ");
    const label = `${ref.name} (${t(`ref_combine_${(ref.aggre_function || "").toLowerCase()}`)}, ${what})`;
    return { series: [toSeries(label, ref.name, combined)], note: "", axisLabel: ref.name };
  }
  const shown = places.slice(0, MAX_SEPARATE_SERIES);
  return {
    series: shown.map((p, i) => toSeries(`${ref.name} - ${p.name}`, ref.name, yearly[i])),
    note: places.length > shown.length ? t("ref_series_first").replace("{n}", shown.length) : "",
    axisLabel: ref.name,
  };
}

// ---------------- Series references (values per period) ----------------

// The Damages bucket label of a day (UTC Date), as analysis.TEMPORAL_BUCKETS writes it.
const MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad2 = (n, w = 2) => String(n).padStart(w, "0");
function dayOfYear(d) {
  return Math.round((d - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000) + 1;
}
const BUCKET_OF_DAY = {
  year: (d) => String(d.getUTCFullYear()),
  year_month: (d) => `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}`,
  year_month_day: (d) => d.toISOString().slice(0, 10),
  // six pentads a month (1-5 ... 26-end), as CHIRPS: "2015-P14"
  year_pentad: (d) => `${d.getUTCFullYear()}-P${pad2(d.getUTCMonth() * 6 + Math.min(6, Math.ceil(d.getUTCDate() / 5)))}`,
  month: (d) => `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-01`,
  decade: (d) => { const y = Math.floor(d.getUTCFullYear() / 10) * 10; return `${y}-${y + 9}`; },
  quinquennium: (d) => { const y = Math.floor(d.getUTCFullYear() / 5) * 5; return `${y}-${y + 4}`; },
  quarterly: (d) => {
    const q = Math.floor(d.getUTCMonth() / 3);
    return `Q${q + 1} (${MONTH_ABBR[3 * q]}-${MONTH_ABBR[3 * q + 2]})`;
  },
  monthly: (d) => `${pad2(d.getUTCMonth() + 1)}-${MONTH_ABBR[d.getUTCMonth()]}`,
  pentad: (d) => pad2(Math.ceil(dayOfYear(d) / 5)),
  day_of_year: (d) => pad2(dayOfYear(d), 3),
};

// The chart's bucket kind: the Temporality chosen, else guessed from its labels.
function bucketKind(buckets) {
  if (state.temporalBucket && BUCKET_OF_DAY[state.temporalBucket]) return state.temporalBucket;
  if (!state.temporalBucket) return "month"; // the Damages default: YYYY-MM-01 per month
  const s = String(buckets.find(b => b != null) || "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return "year_month_day";
  if (/^\d{4}-\d{2}$/.test(s)) return "year_month";
  return "year";
}

// One place's periods -> (kind -> Map label -> value), computed per kind on demand.
// Each period is spread over its days (sum: value / days a day; average: the value each
// day), days outside the query's dates are dropped, days are added up (sum) or averaged
// per (year, label), then a label's years are averaged: one year for period buckets,
// several for seasons, decades and quinquennia (e.g. a decade's mean yearly total).
function periodValues(rows, sum) {
  const d0 = state.dateFrom ? String(state.dateFrom).slice(0, 10) : null;
  const d1 = state.dateTo ? String(state.dateTo).slice(0, 10) : null;
  const days = [];
  rows.forEach(r => {
    if (r.value == null) return;
    const [y, m, dd] = String(r.date_ini).split("-").map(Number);
    for (let i = 0; i < r.days; i++) {
      const day = new Date(Date.UTC(y, m - 1, dd + i));
      const iso = day.toISOString().slice(0, 10);
      if ((d0 && iso < d0) || (d1 && iso > d1)) continue;
      days.push([day, sum ? r.value / r.days : r.value]);
    }
  });
  const byKind = new Map();
  return (kind) => {
    if (byKind.has(kind)) return byKind.get(kind);
    const labelOf = BUCKET_OF_DAY[kind];
    const acc = new Map(); // label -> Map year -> [total, days]
    days.forEach(([day, v]) => {
      const label = labelOf(day);
      if (!acc.has(label)) acc.set(label, new Map());
      const years = acc.get(label);
      const y = day.getUTCFullYear();
      const cell = years.get(y) || [0, 0];
      cell[0] += v;
      cell[1] += 1;
      years.set(y, cell);
    });
    const out = new Map();
    acc.forEach((years, label) => {
      const vals = [...years.values()].map(([total, n]) => (sum ? total : total / n));
      out.set(label, vals.reduce((a, x) => a + x, 0) / vals.length);
    });
    byKind.set(kind, out);
    return out;
  };
}

// A series reference in the Time Series: the places as for yearly references (the
// Geography filter's, else each region's country), the periods within the query's
// dates, regrouped into whatever buckets the chart has (period or seasonal).
async function periodSeries(ref) {
  const sum = (ref.time_aggregation || "").toLowerCase() === "sum";
  const placeName = (id) => findTreeNodeLabel(geoTreeControl ? geoTreeControl.nodes : [], id) || id;
  const picked = queryPlaces();
  const places = picked.length
    ? picked.map(id => ({ geo_id: id, name: placeName(id) }))
    : ref.regions.filter(reg => selectedRegions().includes(reg)).map(reg => ({
        geo_id: RefVar.countryOf.get(reg),
        name: (regionChoices.find(r => r.region_id === reg) || {}).name || reg,
      })).filter(p => p.geo_id);
  const d0 = state.dateFrom ? String(state.dateFrom).slice(0, 10) : "";
  const d1 = state.dateTo ? String(state.dateTo).slice(0, 10) : "";
  const perPlace = await Promise.all(places.map(async p => {
    let res = { periods: [] };
    try {
      res = await cachedRef(`periods|${ref.ref_id}|${p.geo_id}|${d0}|${d1}`,
        () => Api.referencePeriods(ref.ref_id, p.geo_id, d0, d1));
    } catch (e) {
      console.warn("reference periods", ref.ref_id, p.geo_id, e);
    }
    return periodValues(res.periods || [], sum);
  }));
  const note = t(sum ? "ref_periods_sum" : "ref_periods_mean").replace("{name}", ref.name);
  const toSeries = (label, axisLabel, valuesOf) => ({
    label, axisLabel,
    valuesFor: (buckets, kind) => {
      const values = valuesOf(kind && BUCKET_OF_DAY[kind] ? kind : bucketKind(buckets));
      return buckets.map(b => (values.has(String(b)) ? values.get(String(b)) : null));
    },
  });
  if (places.length <= 1) {
    return { series: places.map((p, i) => toSeries(ref.name, `${ref.name} - ${p.name}`, perPlace[i])), note, axisLabel: ref.name };
  }
  const combine = SERIES_COMBINE[(ref.aggre_function || "").toLowerCase()];
  if (combine) {
    const valuesOf = (kind) => {
      const maps = perPlace.map(f => f(kind));
      const out = new Map();
      [...new Set(maps.flatMap(m => [...m.keys()]))].forEach(label => {
        if (maps.every(m => m.has(label))) out.set(label, combine(maps.map(m => m.get(label))));
      });
      return out;
    };
    const what = picked.length ? `${places.length} ${t("ref_places")}` : places.map(p => p.name).join(" + ");
    const label = `${ref.name} (${t(`ref_combine_${(ref.aggre_function || "").toLowerCase()}`)}, ${what})`;
    return { series: [toSeries(label, ref.name, valuesOf)], note, axisLabel: ref.name };
  }
  const shown = places.slice(0, MAX_SEPARATE_SERIES);
  return {
    series: shown.map((p, i) => toSeries(`${ref.name} - ${p.name}`, ref.name, perPlace[i])),
    note: places.length > shown.length ? `${note} · ${t("ref_series_first").replace("{n}", shown.length)}` : note,
    axisLabel: ref.name,
  };
}

// ---------------- Controls ----------------

function renderReferenceYearOptions() {
  const sel = document.getElementById("refYearSelect");
  const ref = currentReference();
  document.getElementById("refYearRow").hidden = !ref || !!ref.series;
  sel.replaceChildren();
  if (!ref || ref.series) return;
  const auto = document.createElement("option");
  auto.value = "";
  auto.textContent = `${t("ref_year_auto")} (${autoReferenceYear(ref)})`;
  sel.appendChild(auto);
  for (let y = ref.max_year; y >= ref.min_year; y--) {
    const o = document.createElement("option");
    o.value = String(y);
    o.textContent = String(y);
    sel.appendChild(o);
  }
  if (RefVar.year && (Number(RefVar.year) < ref.min_year || Number(RefVar.year) > ref.max_year)) RefVar.year = "";
  sel.value = RefVar.year;
}

// The name of the map's geographic level (the Totalization's option), or "".
function mapLevelName() {
  const opt = document.getElementById("geoLevelSelect").selectedOptions[0];
  return opt && opt.value ? opt.textContent : "";
}

// The name of an admin level as the Totalization lists it (0 = country), else the number.
function adminLevelName(level) {
  const re = new RegExp(level ? `_lev${level}$` : "_country$");
  const opt = [...document.getElementById("geoLevelSelect").options].find(o => re.test(o.value));
  return opt ? opt.textContent : String(level);
}

// How the reference is drawn at the map's level: there, or per a coarser level.
function mapAvailableText(ref) {
  const level = mapAdminLevel();
  if (level == null) return t("ref_map_available");
  const at = referenceLevelFor(ref, level);
  return at === level ? t("ref_map_available_level").replace("{level}", mapLevelName())
    : t("ref_map_coarse").replace("{level}", adminLevelName(at));
}

function renderReferenceOptions() {
  const sel = document.getElementById("refVariableSelect");
  const none = document.createElement("option");
  none.value = "";
  none.textContent = t("none_option");
  none.setAttribute("data-i18n", "none_option");
  const groups = new Map();
  [...RefVar.byId.values()]
    .sort((a, b) => (a.name || "").localeCompare(b.name || ""))
    .forEach(r => {
      const key = r.reftype || "other";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    });
  const children = [none];
  [...groups.keys()].sort().forEach(key => {
    const og = document.createElement("optgroup");
    og.label = t(`reftype_${key}`);
    groups.get(key).forEach(r => {
      const o = document.createElement("option");
      o.value = r.ref_id;
      // national-only references cannot vary across the map's places
      const national = (Math.max(...r.levels) === 0 ? ` · ${t("ref_national")}` : "")
        + (r.series ? ` · ${t("ref_per_period")}` : "");
      const years = r.in_period === false ? `${r.min_year}, ${t("ref_nearest_year")}` : `${r.min_year}-${r.max_year}`;
      // a map icon first when the reference can be drawn on the map (circles over the choropleth)
      const mappable = isSubnationalReference(r);
      o.textContent = `${mappable ? "🗺️ " : ""}${r.name} (${years})${national}`;
      o.title = [r.description, mappable ? mapAvailableText(r) : "", `${r.ref_id} · ${t("ref_levels")}: ${r.levels.join(", ")}`,
        r.citation ? `${t("ref_source")}: ${r.citation}` : ""].filter(Boolean).join("\n");
      og.appendChild(o);
    });
    children.push(og);
  });
  sel.replaceChildren(...children);
  sel.value = RefVar.refId;
  sel.title = currentReference() ? sel.selectedOptions[0].title : t("ref_variable_title");
}

// (Re)loads the references that match the query: values in the selected
// region(s), for the places of the Geography filter and overlapping the
// From-To period (Reference /regions/{reg}/references; years clipped to the
// period; geographic references without values in the period come with
// in_period false and their nearest year). A chosen reference that no longer
// matches is dropped, with a note.
// Called at start, on region change and on every filter change.
let refChoicesToken = 0;
async function loadReferenceChoices() {
  const myToken = ++refChoicesToken;
  const regs = selectedRegions();
  const prev = currentReference();
  const places = queryPlaces();
  const [y0, y1] = queryYears();
  const query = { geo_ids: places.length ? places.join(",") : undefined, year_from: y0, year_to: y1 };
  const results = await Promise.all(regs.map(reg => Api.regionReferences(reg, query).catch(e => {
    console.warn("references of", reg, e);
    return null;
  })));
  if (myToken !== refChoicesToken) return;
  if (regs.join(",") !== RefVar.regsKey) {
    RefVar.cache = new Map(); // values are per region: start afresh on a region change
    RefVar.regsKey = regs.join(",");
  }
  RefVar.byId = new Map();
  RefVar.countryOf = new Map();
  results.forEach((res, i) => {
    if (!res) return;
    RefVar.countryOf.set(regs[i], res.country_geo_id);
    res.references.forEach(r => {
      const cur = RefVar.byId.get(r.ref_id);
      if (!cur) {
        RefVar.byId.set(r.ref_id, { ...r, levels: [...r.levels], regions: [regs[i]] });
      } else {
        cur.min_year = Math.min(cur.min_year, r.min_year);
        cur.max_year = Math.max(cur.max_year, r.max_year);
        cur.items += r.items;
        cur.in_period = cur.in_period !== false || r.in_period !== false;
        cur.levels = [...new Set([...cur.levels, ...r.levels])].sort((a, b) => a - b);
        cur.regions.push(regs[i]);
      }
    });
  });
  const msg = document.getElementById("refMessage");
  if (prev && !RefVar.byId.has(prev.ref_id)) {
    msg.textContent = t("ref_dropped").replace("{name}", prev.name);
    msg.hidden = false;
    RefVar.refId = "";
    RefVar.year = "";
  } else if (prev && RefVar.byId.get(prev.ref_id).series) {
    msg.textContent = t("ref_series_only").replace("{name}", prev.name);
    msg.hidden = false;
  } else if (prev) {
    msg.hidden = true;
  }
  renderReferenceOptions();
  renderReferenceYearOptions();
  renderReferenceMapMode();
}

// The map part of the menu: thematic / multivariate (offered only for a subnational
// reference); and the dot on the menu's button that tells a reference is in use.
function renderReferenceMapMode() {
  const ref = currentReference();
  const box = document.getElementById("refMapMode");
  box.hidden = !ref || !!ref.series;
  const sub = isSubnationalReference(ref);
  box.querySelector('input[value="multivariate"]').disabled = !sub;
  document.getElementById("refMultiOption").classList.toggle("disabled", !sub);
  const hint = document.getElementById("refMultiHint");
  hint.hidden = !ref || sub || !!ref.series;
  if (!hint.hidden) {
    // values below the country, but not for the map's level: name the level
    hint.textContent = mapAdminLevel() > 0 && Math.max(...ref.levels) > 0
      ? t("ref_multi_level").replace("{level}", mapLevelName())
      : t("ref_multi_national");
  }
  const multi = multivariateOn();
  box.querySelector(`input[value="${multi ? "multivariate" : "thematic"}"]`).checked = true;

  renderReferenceSource(ref);
  const btn = document.getElementById("refMenuBtn");
  btn.querySelector(".ref-menu-dot").hidden = !ref;
  btn.classList.toggle("active", !!ref);
  btn.title = ref ? `${t("ref_variable_label")}: ${ref.name}${multi ? ` · ${t("ref_map_multivariate")}` : ""}` : t("ref_variable_title");
  btn.setAttribute("aria-label", t("ref_variable_label"));
}

// The chosen reference's source: its citation, the URL in it as a link opening in a new tab.
function renderReferenceSource(ref) {
  const el = document.getElementById("refSource");
  el.hidden = !(ref && ref.citation);
  if (el.hidden) { el.replaceChildren(); return; }
  const text = ref.citation;
  const m = /https?:\/\/[^\s,;)]+/.exec(text);
  const parts = [`${t("ref_source")}: `, m ? text.slice(0, m.index) : text];
  if (m) {
    const a = document.createElement("a");
    a.href = m[0]; a.target = "_blank"; a.rel = "noopener noreferrer"; a.textContent = m[0];
    parts.push(a, text.slice(m.index + m[0].length));
  }
  el.replaceChildren(...parts);
}

// Back to no reference (the Reset of the query panel).
function resetReference() {
  RefVar.refId = "";
  RefVar.year = "";
  RefVar.mapMode = "multivariate";
  document.getElementById("refVariableSelect").value = "";
  document.getElementById("refMessage").hidden = true;
  renderReferenceYearOptions();
  renderReferenceMapMode();
}

// The menu opens under its button, next to the "?"; an outside click or Escape closes it. On a
// narrow screen (style.css: fixed, from edge to edge) it is placed just under the button.
const REF_MENU_NARROW = "(max-width: 560px)";
function initReferenceMenu() {
  const menu = document.getElementById("refMenu");
  const btn = document.getElementById("refMenuBtn");
  const panel = document.getElementById("refMenuPanel");
  const place = () => {
    panel.style.top = window.matchMedia(REF_MENU_NARROW).matches ? `${Math.round(btn.getBoundingClientRect().bottom + 4)}px` : "";
  };
  const open = (show) => {
    panel.hidden = !show;
    btn.setAttribute("aria-expanded", String(show));
    if (show) place();
  };
  window.addEventListener("resize", () => { if (!panel.hidden) place(); });
  window.addEventListener("scroll", () => { if (!panel.hidden) place(); }, { passive: true });
  btn.title = t("ref_variable_title");
  btn.addEventListener("click", () => open(panel.hidden));
  document.addEventListener("click", (e) => {
    if (!panel.hidden && !e.target.closest("#refMenu")) open(false);
  });
  menu.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !panel.hidden) { open(false); btn.focus(); }
  });
}

function initReferenceControls() {
  initReferenceMenu();
  const redrawMap = () => withLoading(refreshMap());
  document.querySelectorAll('input[name="refMapMode"]').forEach(r => r.addEventListener("change", (e) => {
    if (!e.target.checked) return;
    RefVar.mapMode = e.target.value;
    renderReferenceMapMode();
    redrawMap();
  }));

  document.getElementById("refVariableSelect").addEventListener("change", (e) => {
    RefVar.refId = e.target.value;
    RefVar.year = "";
    const msg = document.getElementById("refMessage");
    const picked = currentReference();
    msg.hidden = !(picked && picked.series);
    if (picked && picked.series) msg.textContent = t("ref_series_only").replace("{name}", picked.name);
    e.target.title = currentReference() ? e.target.selectedOptions[0].title : t("ref_variable_title");
    renderReferenceYearOptions();
    renderReferenceMapMode();
    withLoading(Promise.all([refreshMap(), refreshCharts()]));
  });
  document.getElementById("refYearSelect").addEventListener("change", (e) => {
    RefVar.year = e.target.value;
    withLoading(Promise.all([refreshMap(), refreshCharts()]));
  });
  document.getElementById("languageSelect").addEventListener("change", () => {
    renderReferenceOptions();
    renderReferenceYearOptions();
    renderReferenceMapMode();
  });
}
