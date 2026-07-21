class ChartsPanel {
  constructor() {
    this.charts = {};
  }

  _makeOrUpdate(canvasId, config) {
    const ctx = document.getElementById(canvasId).getContext("2d");
    if (this.charts[canvasId]) {
      this.charts[canvasId].destroy();
    }
    this.charts[canvasId] = new Chart(ctx, config);
  }

  /**
   * rows: [{sector, asset, value}] -- grouped bars per sector, one
   * dataset per distinct asset so sums are never mixed across assets.
   */
  renderBySector(rows, metricLabel) {
    const sectors = [...new Set(rows.map(r => r.sector))];
    const assets = [...new Set(rows.map(r => r.asset))];
    const palette = this._palette(assets.length);

    const datasets = assets.map((asset, i) => ({
      label: asset,
      data: sectors.map(sec => {
        const match = rows.find(r => r.sector === sec && r.asset === asset);
        return match ? match.value : 0;
      }),
      backgroundColor: palette[i],
    }));

    this._makeOrUpdate("chartBySector", {
      type: "bar",
      data: { labels: sectors, datasets },
      options: {
        responsive: true,
        plugins: { legend: { display: assets.length > 1, position: "bottom" }, title: { display: true, text: metricLabel } },
        scales: { x: { stacked: true }, y: { stacked: true, beginAtZero: true } },
      },
    });
  }

  renderByHazard(rows, metricLabel) {
    const agg = {};
    rows.forEach(r => {
      agg[r.hips_name] = (agg[r.hips_name] || 0) + (r.value || 0);
    });
    const labels = Object.keys(agg);
    const data = Object.values(agg);
    const palette = this._palette(labels.length);

    this._makeOrUpdate("chartByHazard", {
      type: "pie",
      data: { labels, datasets: [{ data, backgroundColor: palette }] },
      options: {
        responsive: true,
        plugins: { legend: { position: "bottom", labels: { boxWidth: 10, font: { size: 10 } } }, title: { display: true, text: metricLabel } },
      },
    });
  }

  renderByGeo(rows, metricLabel) {
    const labels = rows.map(r => r.geo_name);
    const data = rows.map(r => r.value);

    this._makeOrUpdate("chartByGeo", {
      type: "bar",
      data: { labels, datasets: [{ label: metricLabel, data, backgroundColor: "#3182bd" }] },
      options: {
        indexAxis: "y",
        responsive: true,
        plugins: { legend: { display: false }, title: { display: true, text: metricLabel } },
      },
    });
  }

  renderTimeseries(rows, metricLabel) {
    const buckets = [...new Set(rows.map(r => r.bucket))].sort();
    const assets = [...new Set(rows.map(r => r.asset))];
    const palette = this._palette(assets.length);

    const datasets = assets.map((asset, i) => ({
      label: asset,
      data: buckets.map(b => {
        const match = rows.find(r => r.bucket === b && r.asset === asset);
        return match ? match.value : 0;
      }),
      borderColor: palette[i],
      backgroundColor: palette[i],
      tension: 0.25,
      fill: false,
    }));

    this._makeOrUpdate("chartTimeseries", {
      type: "line",
      data: { labels: buckets, datasets },
      options: {
        responsive: true,
        plugins: { legend: { display: assets.length > 1, position: "bottom" }, title: { display: true, text: metricLabel } },
        scales: { y: { beginAtZero: true } },
      },
    });
  }

  _palette(n) {
    const base = ["#e6194b","#3cb44b","#ffe119","#4363d8","#f58231","#911eb4",
                  "#46f0f0","#f032e6","#bcf60c","#fabebe","#008080","#e6beff"];
    const out = [];
    for (let i = 0; i < n; i++) out.push(base[i % base.length]);
    return out;
  }
}