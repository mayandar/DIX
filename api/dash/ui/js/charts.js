/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: ChartsPanel class: builds and updates the Chart.js charts (by
 * geography, sector, hazard, time).
 */

// the zoom plugin registers itself when loaded; once more is harmless and covers builds that do not
if (typeof Chart !== "undefined" && typeof ChartZoom !== "undefined") Chart.register(ChartZoom);

class ChartsPanel {
  constructor() {
    this.charts = {};
    // the Time Series' zoom buttons (index.html .ts-zoom)
    document.addEventListener("click", (e) => {
      const b = e.target.closest && e.target.closest(".ts-zoom [data-zoom]");
      const chart = this.charts.chartTimeseries;
      if (!b || !chart || typeof chart.zoom !== "function") return;
      if (b.dataset.zoom === "reset") chart.resetZoom();
      else chart.zoom(b.dataset.zoom === "in" ? 1.25 : 0.8);
      this._zoomState(chart);
    });
  }

  // Zoom and pan of a chart's time axis (chartjs-plugin-zoom): wheel or pinch, drag to pan,
  // never past the series' own first and last period, at least 3 periods in sight.
  _zoomOptions() {
    const done = ({ chart }) => this._zoomState(chart);
    return {
      limits: { x: { min: "original", max: "original", minRange: 2 } },
      pan: { enabled: true, mode: "x", onPanComplete: done },
      zoom: { wheel: { enabled: true }, pinch: { enabled: true }, mode: "x", onZoomComplete: done },
    };
  }

  _zoomState(chart) {
    const zoomed = !!(chart.isZoomedOrPanned && chart.isZoomedOrPanned());
    chart.canvas.closest(".chart-card")?.querySelector(".ts-zoom")?.classList.toggle("zoomed", zoomed);
  }

  _makeOrUpdate(canvasId, config) {
    const ctx = document.getElementById(canvasId).getContext("2d");
    if (this.charts[canvasId]) {
      this.charts[canvasId].destroy();
    }
    this.charts[canvasId] = new Chart(ctx, config);
  }

  // The chart-card <h4> titles were removed to save vertical space, so
  // each chart's own Chart.js title carries both what it is and the
  // current metric (e.g. "By Geography - Total") instead of relying on
  // external DOM text for the former and Chart.js only for the latter.

  /**
   * rows: [{label, value}] -- the target variable's distribution by
   * geography: the top 10 individually, everything past rank 10
   * collapsed into one final "Other" bar (see backend/app/routers/
   * analysis.py's totals_geography_distribution()) - always <=11 bars
   * regardless of how many geographies actually match. Renders into
   * the SAME canvas ("chartBySector") the dashboard's old "By Sector"
   * chart used - reused rather than renamed so
   * frontend/js/reports.js's RESULT_CHART_CANVAS/captureChartStyle()
   * (which reads this exact canvas id to snapshot a "sector"-kind
   * report result's live style) keeps working unmodified; only what's
   * drawn into it changed, not the element itself. "Other" gets a
   * fixed neutral gray, distinct from the ranked bars' palette color,
   * so it reads visually as "everything else" rather than one more
   * ranked entry.
   */
  // reference (optional): {label, values: [one per row, null for none]} -
  // the dashboard's second variable, drawn as points on a right-hand axis.
  // cross (optional): {rows, ref} - the geography x hazard cross (Damages /cross): stacked bars,
  // one segment per hazard in every unit (_renderGeoCross); rows stay the plain distribution, which
  // the spatial analysis reads.
  renderByGeography(rows, metricLabel, titlePrefix = null, reference = null, cross = null) {
    // kept so the spatial analysis (spatial.js) can take the canvas and give it back
    this.geoInput = [rows, metricLabel, titlePrefix, reference, cross];
    this.geoMultiInput = null;
    this._hideTitleLeft("geoCrossSelect");
    if (typeof SpAnalysis !== "undefined" && SpAnalysis.drawChart(this, metricLabel)) return;
    if (cross) return this._renderGeoCross(cross, metricLabel, titlePrefix);
    // with a geographic level, the last bar holds what is recorded at a coarser level (not_disaggregated:
    // the country, a department when municipalities are asked): darker than "Other", never ranked
    const labels = rows.map(r => r.not_disaggregated ? t("geo_not_disaggregated") : r.label);
    const data = rows.map(r => r.value);
    const palette = this._palette(labels.length);
    const colors = rows.map((r, i) => r.not_disaggregated ? "#5c6670" : r.label === "Other" ? "#999999" : palette[i]);
    const datasets = [{ label: metricLabel, data, backgroundColor: colors, yAxisID: "y" }];
    if (reference) datasets.push(this._referenceDataset(reference.label, reference.values, false));

    this._makeOrUpdate("chartBySector", {
      type: "bar",
      data: { labels, datasets },
      options: {
        responsive: true,
        // Fill whatever height .chart-card actually has (see style.css)
        // instead of deriving height from width via a fixed aspect
        // ratio - the default (maintainAspectRatio:true) is what made
        // these charts look "distorted"/squashed whenever #chartsPanel
        // got relocated into Reports mode's narrower reduced-view grid,
        // since these Chart.js instances are moved, not recreated, so
        // whatever aspect ratio they picked up at first render stuck
        // even as the actual available width changed.
        maintainAspectRatio: false,
        plugins: {
          // with a reference the legend tells the bars from the points (one swatch each)
          legend: reference ? { display: true, position: "bottom", labels: { boxWidth: 10, font: { size: 10 }, generateLabels: (chart) =>
            Chart.defaults.plugins.legend.labels.generateLabels(chart).map((l, i) => i === 0 ? { ...l, fillStyle: "#888", strokeStyle: "#888" } : l) } }
            : { display: false },
          title: { display: true, text: `${titlePrefix || t("chart_by_geography")} - ${metricLabel}` },
        },
        scales: {
          x: { ticks: { autoSkip: false, maxRotation: 60, minRotation: 0, font: { size: 9 } } },
          y: { beginAtZero: true },
          ...(reference ? { y1: this._referenceAxis(reference.label) } : {}),
        },
      },
      plugins: [{ id: "spaIcon", afterRender: (chart) => { this._placeTitleIcon(chart, "spaOpenBtn"); this._placeTitleLeft(chart, "geoCrossSelect"); } }],
    });
  }

  // By Geography crossed with the hazards: one bar per unit (largest first, then Other and Not
  // disaggregated), stacked by hazard (largest first, Other last, grey); the reference as points.
  _renderGeoCross(cross, metricLabel, titlePrefix) {
    const unitKey = (r) => (r.not_disaggregated ? "_nd" : r.geo_other ? "_other" : r.geo_id || "");
    const hazKey = (r) => (r.hips_other ? "_other" : r.hips_id || "");
    const units = new Map(), hazards = new Map(), cell = new Map();
    cross.rows.forEach(r => {
      const u = unitKey(r), h = hazKey(r), v = Number(r.value) || 0;
      const un = units.get(u) || { key: u, geo_id: r.geo_id, total: 0,
        label: u === "_nd" ? t("geo_not_disaggregated") : u === "_other" ? t("other_group") : r.geo_name || "" };
      un.total += v; units.set(u, un);
      const hz = hazards.get(h) || { key: h, total: 0, path: r.hips_name || "",
        name: h === "_other" ? t("other_group") : this.hazardName(r.hips_id, r.hips_name) };
      hz.total += v; hazards.set(h, hz);
      cell.set(`${u}\u0000${h}`, (cell.get(`${u}\u0000${h}`) || 0) + v);
    });
    const last = (k) => (k === "_nd" ? 2 : k === "_other" ? 1 : 0);
    const order = (a, b) => last(a.key) - last(b.key) || b.total - a.total;
    const U = [...units.values()].sort(order), H = [...hazards.values()].sort(order);
    const palette = this._palette(H.length);
    const datasets = H.map((h, i) => ({
      label: h.name, hipsPath: h.path, stack: "hazards", yAxisID: "y",
      backgroundColor: h.key === "_other" ? "#999999" : (this.hazardColors && this.hazardColors.get(h.key)) || palette[i],
      data: U.map(u => cell.get(`${u.key}\u0000${h.key}`) ?? null),
    }));
    const ref = cross.ref;
    if (ref) datasets.push(this._referenceDataset(ref.label, U.map(u => (u.geo_id ? ref.values.get(u.geo_id) ?? null : null)), false));
    this._makeOrUpdate("chartBySector", {
      type: "bar",
      data: { labels: U.map(u => u.label), datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: true, position: "bottom", labels: { boxWidth: 10, font: { size: 10 } } },
          title: { display: true, text: `${titlePrefix || t("chart_by_geography")} - ${metricLabel}` },
          tooltip: { callbacks: { label: (c) => `${c.dataset.hipsPath || c.dataset.label}: ${Number(c.raw).toLocaleString()}` } },
        },
        scales: {
          x: { stacked: true, ticks: { autoSkip: false, maxRotation: 60, minRotation: 0, font: { size: 9 } } },
          y: { stacked: true, beginAtZero: true },
          ...(ref ? { y1: this._referenceAxis(ref.label) } : {}),
        },
      },
      plugins: [{ id: "spaIcon", afterRender: (chart) => { this._placeTitleIcon(chart, "spaOpenBtn"); this._placeTitleLeft(chart, "geoCrossSelect"); } }],
    });
  }

  // A hazard's own name as in the query panel's hazard tree (a name may hold a "/" itself: "Power
  // Outage/ or Blackout"), else the last part of its HIPS path.
  hazardName(id, path) {
    const tree = typeof hipsTreeControl !== "undefined" && hipsTreeControl ? hipsTreeControl.nodes : [];
    const find = (nodes) => {
      for (const n of nodes || []) {
        if (n.id === id) return n.label;
        const found = find(n.children);
        if (found) return found;
      }
      return null;
    };
    return (id && find(tree)) || (typeof shortHipsName === "function" ? shortHipsName(path || "") : path) || path || "";
  }

  // Draw By Geography again from its last input (the spatial analysis changed or closed).
  rerenderGeography() {
    if (this.geoMultiInput) this.renderByGeographyMulti(...this.geoMultiInput);
    else if (this.geoInput) this.renderByGeography(...this.geoInput);
  }

  /**
   * By Geography with several variables not added together (Human Effect, "Sum values" off): one bar
   * per variable in every unit, side by side, in the variable's colour (the same in the Time Series).
   * data: {units: [{label, geo_id, other, nd}], series: [{name, color, values: [one per unit]}]}
   * (app.js multiGeoDistribution); reference as in renderByGeography.
   */
  renderByGeographyMulti(data, metricLabel, titlePrefix = null, reference = null) {
    this.geoMultiInput = [data, metricLabel, titlePrefix, reference];
    this.geoInput = null;
    this._hideTitleLeft("geoCrossSelect");
    const spa = document.getElementById("spaOpenBtn");
    if (spa) spa.hidden = true;
    const labels = data.units.map(u => (u.nd ? t("geo_not_disaggregated") : u.other ? t("other_group") : u.label));
    const datasets = data.series.map(s => ({ label: s.name, data: s.values, backgroundColor: s.color, yAxisID: "y" }));
    if (reference) datasets.push(this._referenceDataset(reference.label, reference.values, false));
    this._makeOrUpdate("chartBySector", {
      type: "bar",
      data: { labels, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: true, position: "bottom", labels: { boxWidth: 10, font: { size: 10 } } },
          title: { display: true, text: `${titlePrefix || t("chart_by_geography")} - ${metricLabel}` },
          tooltip: { mode: "index", intersect: false },
        },
        scales: {
          x: { ticks: { autoSkip: false, maxRotation: 60, minRotation: 0, font: { size: 9 } } },
          y: { beginAtZero: true },
          ...(reference ? { y1: this._referenceAxis(reference.label) } : {}),
        },
      },
    });
  }

  /**
   * By Hazard with several variables not added together: one pie per variable, side by side, the
   * hazards in the same colours and order in every pie, under one shared legend (a click on a hazard
   * hides or shows it in every pie). rows: by-hips rows with `asset` (the variable's name);
   * names: the variables in the order to draw them.
   */
  renderByHazardMulti(rows, metricLabel, names) {
    this.hazInput = null;
    this.hazMultiInput = [rows, metricLabel, names];
    const box = document.getElementById("hazMulti");
    const canvas = document.getElementById("chartByHazard");
    this._clearHazMulti();
    if (this.charts.chartByHazard) { this.charts.chartByHazard.destroy(); delete this.charts.chartByHazard; }
    const mha = document.getElementById("mhaOpenBtn");
    if (mha) mha.hidden = true;
    canvas.hidden = true;
    box.hidden = false;

    const hazards = new Map();
    rows.forEach(r => {
      const key = r.hips_id || r.hips_name || "";
      const h = hazards.get(key) || { key, id: r.hips_id, path: r.hips_name || "", total: 0, by: new Map() };
      const v = Number(r.value) || 0;
      h.total += v;
      h.by.set(r.asset, (h.by.get(r.asset) || 0) + v);
      hazards.set(key, h);
    });
    const slices = [...hazards.values()].map(h => ({ ...h, name: this.hazardName(h.id, h.path) })).sort((a, b) => b.total - a.total);
    const palette = this._palette(slices.length);
    this.hazardColors = new Map(slices.map((s, i) => [s.id, palette[i]]));
    const present = new Set(rows.map(r => r.asset));
    const vars = (names || []).filter(n => present.has(n));
    [...present].forEach(n => { if (!vars.includes(n)) vars.push(n); });

    const esc = (x) => String(x).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    box.innerHTML = `<div class="haz-multi-title">${esc(`${t("chart_by_hazard")} - ${metricLabel}`)}</div>`
      + `<div class="haz-multi-pies">${vars.map((_, i) => `<div class="haz-pie"><canvas id="hazPie${i}"></canvas></div>`).join("")}</div>`
      + `<div class="haz-multi-legend">${slices.map((s, i) => `<button type="button" data-i="${i}" title="${esc(s.path)}"><span style="background:${palette[i]}"></span>${esc(s.name)}</button>`).join("")}</div>`;
    if (!slices.length) {
      box.querySelector(".haz-multi-pies").innerHTML = `<p class="hint">${esc(t("no_results"))}</p>`;
      return;
    }
    this.hazPies = vars.map((name, i) => new Chart(document.getElementById(`hazPie${i}`).getContext("2d"), {
      type: "pie",
      data: { labels: slices.map(s => s.name), datasets: [{ data: slices.map(s => s.by.get(name) || 0), backgroundColor: palette, hipsPaths: slices.map(s => s.path) }] },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          title: { display: true, text: name, font: { size: 11 } },
          tooltip: { callbacks: { title: (items) => items.length ? (items[0].dataset.hipsPaths || [])[items[0].dataIndex] || items[0].label : "" } },
        },
      },
    }));
    box.querySelectorAll(".haz-multi-legend button").forEach(b => b.addEventListener("click", () => {
      const i = Number(b.dataset.i);
      this.hazPies.forEach(c => { c.toggleDataVisibility(i); c.update(); });
      b.classList.toggle("off", !this.hazPies[0].getDataVisibility(i));
    }));
  }

  _clearHazMulti() {
    (this.hazPies || []).forEach(c => c.destroy());
    this.hazPies = [];
  }

  // Back from several pies to the one pie.
  _leaveHazMulti() {
    this.hazMultiInput = null;
    this._clearHazMulti();
    const box = document.getElementById("hazMulti");
    if (box) { box.hidden = true; box.innerHTML = ""; }
    document.getElementById("chartByHazard").hidden = false;
  }

  renderByHazard(rows, metricLabel) {
    // kept so the multi-hazard analysis (multihazard.js) can take the card and give it back
    this.hazInput = [rows, metricLabel];
    this._leaveHazMulti();
    if (typeof MhAnalysis !== "undefined" && MhAnalysis.onChart(metricLabel)) return;
    // hips_name is the HIPS path ("Type/Cluster/Specific Hazard"): a slice is named by the hazard's
    // own name, as in the query panel's hazard tree (a name may hold a "/" itself: "Power Outage/ or
    // Blackout"); the full path stays in the tooltip; largest first
    const agg = new Map();
    rows.forEach(r => {
      const key = r.hips_id || r.hips_name || "";
      const s = agg.get(key) || { path: r.hips_name || "", id: r.hips_id, value: 0 };
      s.value += r.value || 0;
      agg.set(key, s);
    });
    const ownName = (s) => this.hazardName(s.id, s.path);
    const slices = [...agg.values()].map(s => ({ ...s, name: ownName(s) })).sort((a, b) => b.value - a.value);
    const labels = slices.map(s => s.name);
    const data = slices.map(s => s.value);
    const palette = this._palette(labels.length);
    // each hazard keeps its slice's colour in the cross views (stacked bars, Time Series by hazard)
    this.hazardColors = new Map(slices.map((s, i) => [s.id, palette[i]]));

    this._makeOrUpdate("chartByHazard", {
      type: "pie",
      data: { labels, datasets: [{ data, backgroundColor: palette, hipsPaths: slices.map(s => s.path) }] },
      options: {
        responsive: true,
        // Fill whatever height .chart-card actually has (see style.css)
        // instead of deriving height from width via a fixed aspect
        // ratio - the default (maintainAspectRatio:true) is what made
        // these charts look "distorted"/squashed whenever #chartsPanel
        // got relocated into Reports mode's narrower reduced-view grid,
        // since these Chart.js instances are moved, not recreated, so
        // whatever aspect ratio they picked up at first render stuck
        // even as the actual available width changed.
        maintainAspectRatio: false,
        plugins: {
          legend: { position: "bottom", labels: { boxWidth: 10, font: { size: 10 } } },
          title: { display: true, text: `${t("chart_by_hazard")} - ${metricLabel}` },
          tooltip: { callbacks: { title: (items) => items.length ? (items[0].dataset.hipsPaths || [])[items[0].dataIndex] || items[0].label : "" } },
        },
      },
      plugins: [{ id: "mhaIcon", afterRender: (chart) => this._placeTitleIcon(chart, "mhaOpenBtn") }],
    });
  }

  // reference (optional): {series: [{label, valuesFor(buckets, kind)}], note}
  // - the dashboard's second variable, dashed lines on a right-hand axis.
  // The series go through the Time Series analysis (tsanalysis.js: regrouping,
  // transforms, trend, forecasts...) when it is loaded; the input is kept so the
  // analysis window can redraw without querying again (rerenderTimeseries).
  // kind: the period kind the rows were queried with (default: the current Temporality)
  // colors (optional): {series label: colour} - the cross view's Other and Not disaggregated
  // preferBars: several variables not added together (Human Effect, "Sum values" off) - bars side
  // by side in every period unless another chart type is chosen in the Time Series analysis (View)
  renderTimeseries(rows, metricLabel, reference = null, kind = null, colors = null, preferBars = false) {
    const tsa = typeof TsAnalysis !== "undefined" ? TsAnalysis : null;
    kind = kind || (tsa ? tsa.kind() : null);
    this.tsInput = { rows, metricLabel, reference, kind, colors, preferBars };
    const buckets = [...new Set(rows.map(r => r.bucket))].sort();
    const assets = [...new Set(rows.map(r => r.asset))];
    const byKey = new Map(rows.map(r => [`${r.bucket}\u0000${r.asset}`, r.value]));
    let view = {
      labels: buckets, kind: null, extra: [], history: buckets.length, note: "", log: false, chartType: "line",
      // a period without data stays blank (null); the Time Series analysis completes the periods
      series: assets.map(asset => ({ label: asset, values: buckets.map(b => byKey.get(`${b}\u0000${asset}`) ?? null) })),
    };
    if (tsa && buckets.length) view = tsa.apply({ buckets, series: view.series, kind, reference });
    else if (tsa) tsa.last = null;
    const labels = view.labels;
    // dark colours, so every series reads well (a colour from the cross views darkened if light)
    const palette = this._darkPalette(view.series.length).map((c, i) => this._dark((colors && colors[view.series[i].label]) || c));

    // the View step's chart type: lines, filled areas, bars side by side or stacked
    let type = view.chartType || "line";
    if (preferBars && type === "line" && view.series.length > 1) type = "bar";
    const bars = type === "bar" || type === "stacked";
    const datasets = view.series.map((s, i) => ({
      label: s.label,
      data: s.values,
      borderColor: palette[i],
      backgroundColor: type === "area" ? this._alpha(palette[i], 0.25) : palette[i],
      yAxisID: "y",
      ...(bars
        ? { type: "bar", stack: type === "stacked" ? "series" : undefined }
        : { type: "line", tension: 0.25, fill: type === "area" ? "origin" : false, spanGaps: false,
            // a long series hides its points, except a value standing alone between blanks (no line to show it)
            pointRadius: labels.length > 120 ? (ctx) => this._lonePoint(ctx) : 3 }),
    }));
    view.extra.forEach(e => datasets.push(this._analysisDataset(e, palette[e.of])));
    const refSeries = reference ? reference.series : [];
    let firstRef = null;
    refSeries.forEach(sr => {
      const values = sr.valuesFor(labels, view.kind);
      if (!firstRef) firstRef = values;
      datasets.push(this._referenceDataset(sr.label, values, true));
    });
    const note = [view.note, reference && reference.note].filter(Boolean).join(" · ");

    // a zoomed time axis stays on the same periods when the chart is drawn again
    const old = this.charts.chartTimeseries;
    let keep = null;
    if (old && old.isZoomedOrPanned && old.isZoomedOrPanned()) {
      const L = old.data.labels, a = labels.indexOf(L[Math.round(old.scales.x.min)]), b = labels.indexOf(L[Math.round(old.scales.x.max)]);
      if (a >= 0 && b > a) keep = { min: a, max: b };
    }

    this._makeOrUpdate("chartTimeseries", {
      type: "line",
      data: { labels, datasets },
      options: {
        responsive: true,
        // Fill whatever height .chart-card actually has (see style.css)
        // instead of deriving height from width via a fixed aspect
        // ratio - the default (maintainAspectRatio:true) is what made
        // these charts look "distorted"/squashed whenever #chartsPanel
        // got relocated into Reports mode's narrower reduced-view grid,
        // since these Chart.js instances are moved, not recreated, so
        // whatever aspect ratio they picked up at first render stuck
        // even as the actual available width changed.
        maintainAspectRatio: false,
        plugins: {
          legend: {
            display: datasets.length > 1, position: "bottom",
            // the interval bounds share one swatch (the upper one), the lower is hidden
            labels: { boxWidth: 10, font: { size: 10 }, filter: (item, data) => !["lower", "band_lo"].includes(data.datasets[item.datasetIndex].tsaKind) },
          },
          title: { display: true, text: `${t("chart_time_series")} - ${metricLabel}` },
          subtitle: { display: !!note, text: note, font: { size: 10 } },
          ...(typeof ChartZoom !== "undefined" ? { zoom: this._zoomOptions() } : {}),
        },
        scales: {
          x: { stacked: type === "stacked" },
          y: { ...(view.log ? { type: "logarithmic" } : { beginAtZero: !view.series.some(s => s.values.some(v => v < 0)) }), stacked: type === "stacked" },
          ...(refSeries.length ? { y1: this._referenceAxis(refSeries.length === 1 ? refSeries[0].axisLabel : reference.axisLabel) } : {}),
        },
      },
      plugins: [{ id: "tsaIcon", afterRender: (chart) => { this._placeTitleIcon(chart, "tsaOpenBtn"); if (preferBars) this._hideTitleLeft("tsCrossSelect"); else this._placeTitleLeft(chart, "tsCrossSelect"); } }],
    });
    const ts = this.charts.chartTimeseries;
    if (keep && typeof ts.zoomScale === "function") ts.zoomScale("x", keep, "none");
    this._zoomState(ts);
    if (tsa) tsa.afterRender(firstRef);
  }

  // 2 for a value with no value on either side (a blank period around it), else 0
  _lonePoint(ctx) {
    const d = ctx.dataset.data, i = ctx.dataIndex;
    if (d[i] == null) return 0;
    return (i === 0 || d[i - 1] == null) && (i === d.length - 1 || d[i + 1] == null) ? 2 : 0;
  }

  // Draw the Time Series again from its last input (the analysis options changed).
  rerenderTimeseries() {
    if (this.tsInput) this.renderTimeseries(this.tsInput.rows, this.tsInput.metricLabel, this.tsInput.reference, this.tsInput.kind, this.tsInput.colors, this.tsInput.preferBars);
  }

  // The analysis' extra lines. Patterns: trend, seasonal fit and rolling mean (dotted),
  // cycle (smooth, solid), rolling deviation (a band) and anomaly marks. Forecast:
  // dashed, with its interval as a band between the lower and upper bounds. Always
  // lines, drawn over the series whatever its chart type, and never stacked.
  _analysisDataset(e, color) {
    const base = { type: "line", order: -2, label: e.label, data: e.data, yAxisID: "y", tsaKind: e.kind, borderColor: color, backgroundColor: color, fill: false, spanGaps: false };
    switch (e.kind) {
      case "trend": case "rollmean": return { ...base, borderDash: [2, 3], borderWidth: 2, pointRadius: 0, tension: 0 };
      case "seasonal": return { ...base, borderDash: [2, 3], borderWidth: 1.5, pointRadius: 0, tension: 0.25 };
      case "cycle": return { ...base, borderWidth: 2.5, pointRadius: 0, tension: 0.4, borderColor: this._alpha(color, 0.7) };
      case "band_lo": return { ...base, borderWidth: 0, pointRadius: 0, tension: 0.25 };
      case "band_hi": return { ...base, borderWidth: 0, pointRadius: 0, tension: 0.25, fill: "-1", backgroundColor: this._alpha(color, 0.15) };
      case "forecast": return { ...base, borderDash: [6, 4], borderWidth: 2, pointRadius: 2, tension: 0 };
      case "lower": return { ...base, borderWidth: 0, pointRadius: 0, tension: 0 };
      case "upper": return { ...base, borderWidth: 0, pointRadius: 0, tension: 0, fill: "-1", backgroundColor: this._alpha(color, 0.18) };
      // what the reference explains (regression): a dash-dot line in the reference's hue
      case "reffit": {
        const hue = typeof REFERENCE_COLOR !== "undefined" ? REFERENCE_COLOR : "#2f7fa8";
        return { ...base, borderDash: [9, 3, 2, 3], borderWidth: 2, pointRadius: 0, tension: 0, spanGaps: true, borderColor: hue, backgroundColor: hue };
      }
      case "anomaly": return { ...base, showLine: false, pointRadius: 6, pointHoverRadius: 8, pointStyle: "triangle", borderColor: "#b3382c", backgroundColor: "#b3382c" };
      default: return base;
    }
  }

  _alpha(hex, a) {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || "");
    return m ? `rgba(${parseInt(m[1], 16)},${parseInt(m[2], 16)},${parseInt(m[3], 16)},${a})` : hex;
  }

  // Put a button (absolutely positioned in the chart's card) just right of the chart's title text.
  _placeTitleIcon(chart, buttonId) {
    const btn = document.getElementById(buttonId);
    const tb = chart.titleBlock;
    if (!btn || !tb || !tb.options.display) return;
    const ctx = chart.ctx;
    ctx.save();
    ctx.font = Chart.helpers.toFont(tb.options.font).string;
    const w = ctx.measureText(tb.options.text).width;
    ctx.restore();
    const canvas = chart.canvas;
    const x = canvas.offsetLeft + (tb.left + tb.right) / 2 + w / 2 + 6;
    const y = canvas.offsetTop + tb.top + tb.height / 2;
    btn.style.left = `${Math.round(x)}px`;
    btn.style.top = `${Math.round(y - btn.offsetHeight / 2)}px`;
    btn.hidden = false;
  }

  // Put a control (absolutely positioned in the chart's card) at the start of the title's row, on the
  // left: the title itself stays centred.
  _placeTitleLeft(chart, elId) {
    const el = document.getElementById(elId);
    const tb = chart.titleBlock;
    if (!el || !tb || !tb.options.display) return;
    const canvas = chart.canvas;
    el.hidden = false;
    el.style.left = `${Math.round(canvas.offsetLeft + 4)}px`;
    el.style.top = `${Math.round(canvas.offsetTop + tb.top + tb.height / 2 - el.offsetHeight / 2)}px`;
  }

  _hideTitleLeft(elId) {
    const el = document.getElementById(elId);
    if (el) el.hidden = true;
  }

  // Chart.js sizes each canvas's internal pixel buffer from its parent's
  // layout box at render time. Moving the canvases between the reports-
  // mode 2x2 grid and the normal full-height column (see reports.js's
  // enterReportsMode()/exitReportsMode(), which reparent #chartsPanel
  // wholesale) changes that box without Chart.js necessarily seeing it -
  // ResizeObserver doesn't fire reliably when the move happens while the
  // container is still `hidden` (zero size), which is exactly when both
  // functions do it. Left uncorrected, a chart keeps its old pixel
  // buffer and renders visibly stretched/squished into the new box.
  // Call this once the container is actually visible again - see
  // reports.js's resizeChartsWhenSettled(), which calls this via a
  // double requestAnimationFrame plus a short timeout fallback (the
  // Reports layout's DOM has grown heavier over time, so 2 frames alone
  // isn't always enough to guarantee the browser has actually finished
  // one full layout+paint pass before resizing).
  resizeAll() {
    Object.values(this.charts).forEach(c => c.resize());
    (this.hazPies || []).forEach(c => c.resize());
  }

  // The reference's hue is the map's reference circles' (REFERENCE_COLOR, map.js), so
  // the second variable reads the same in the map and the charts.
  _referenceDataset(label, values, asLine) {
    const color = typeof REFERENCE_COLOR !== "undefined" ? REFERENCE_COLOR : "#2f7fa8";
    return {
      type: "line", label, data: values, yAxisID: "y1", order: -1,
      borderColor: color, backgroundColor: color,
      ...(asLine
        ? { borderDash: [5, 4], borderWidth: 2, pointRadius: 2, tension: 0, spanGaps: true, fill: false }
        : { showLine: false, pointRadius: 5, pointHoverRadius: 7, pointStyle: "rectRot" }),
    };
  }

  _referenceAxis(title) {
    const color = typeof REFERENCE_COLOR !== "undefined" ? REFERENCE_COLOR : "#2f7fa8";
    return {
      position: "right", beginAtZero: true,
      grid: { drawOnChartArea: false },
      ticks: { color, font: { size: 9 } },
      // long reference names are clipped by the canvas height: shortened (full name in the legend)
      title: { display: true, text: title.length > 32 ? title.slice(0, 31) + "…" : title, color, font: { size: 10 } },
    };
  }

  // Dark, well separated colours for the Time Series (and the bars that share their colours): every
  // series readable on the light card, none close to the reference's blue (REFERENCE_COLOR).
  _darkPalette(n) {
    const base = ["#1f3a93", "#b2182b", "#1b7837", "#6a3d9a", "#b35806", "#01665e",
                  "#8e0152", "#4d4d4d", "#7f6000", "#543005", "#3f007d", "#00441b"];
    const out = [];
    for (let i = 0; i < n; i++) out.push(base[i % base.length]);
    return out;
  }

  // A colour dark enough for a line or a thin bar on the light card: a light one (relative luminance
  // over 0.3, e.g. the yellow of a hazard's slice) is scaled down to it, keeping its hue.
  _dark(hex) {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || "");
    if (!m) return hex;
    const c = [m[1], m[2], m[3]].map(x => parseInt(x, 16));
    const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    const lum = 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
    if (lum <= 0.3) return hex;
    const f = Math.pow(0.3 / lum, 1 / 2.2);
    return "#" + c.map(v => Math.round(v * f).toString(16).padStart(2, "0")).join("");
  }

  _palette(n) {
    const base = ["#e6194b","#3cb44b","#ffe119","#4363d8","#f58231","#911eb4",
                  "#46f0f0","#f032e6","#bcf60c","#fabebe","#008080","#e6beff"];
    const out = [];
    for (let i = 0; i < n; i++) out.push(base[i % base.length]);
    return out;
  }
}