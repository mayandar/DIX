/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: Time Series analysis: a floating window, opened from the icon next
 * to the Time Series chart title, that reworks the query's series without querying
 * again, in four steps (one tab each):
 *   1. View     - gap filling, regrouping periods (sum, mean, max...), combining
 *                 series, transforms (cumulative, moving average, differences, %
 *                 change, share, index, z-score), chart type, span shown, log scale,
 *                 summary statistics, return periods, correlation with the reference
 *   2. Patterns - one analysis pattern at a time, read from an additive
 *                 decomposition: trend (Mann-Kendall, Sen), seasonality (seasonal
 *                 indices, strength), cyclical (main period, turning points), noise
 *                 (Ljung-Box, anomalies) and stationarity (ADF, KPSS)
 *   3. Forecast - forecasting models with prediction intervals (mean, naive, drift,
 *                 seasonal naive, linear trend, exponential smoothing, Holt damped
 *                 trend, Holt-Winters), a backtest of all of them and an automatic
 *                 choice of the best
 *   4. Reference - with a reference variable picked (refvar.js): the series per
 *                 reference (a rate, which the other steps then analyse), and how
 *                 the two move together: correlation on levels and on changes,
 *                 cross-correlation by lag (which one leads), regression (slope,
 *                 elasticity, R2, Durbin-Watson) and Granger precedence both ways
 * and CSV export of what the chart shows.
 */

// ---------------- Period labels ----------------
//
// The Damages bucket kinds (analysis.TEMPORAL_BUCKETS). Period kinds follow each
// other in time and can be gap-filled, regrouped and forecast; seasonal kinds
// (quarterly, monthly, pentad, day of year) are cycles: only transforms and
// statistics apply to them.
const TS_PERIOD_KINDS = ["month", "year_month_day", "year_pentad", "year_month", "year", "quinquennium", "decade"];
// The period kinds a kind can be regrouped into (coarser ones only).
const TS_REGROUP_TO = {
  year_month_day: ["year_pentad", "year_month", "year", "quinquennium", "decade"],
  year_pentad: ["year_month", "year", "quinquennium", "decade"],
  month: ["year", "quinquennium", "decade"],
  year_month: ["year", "quinquennium", "decade"],
  year: ["quinquennium", "decade"],
  quinquennium: ["decade"],
  decade: [],
};
// The season length of a kind, for the seasonal methods.
const TS_SEASON = { month: 12, year_month: 12, year_pentad: 72 };

// Year-pentad: 72 pentads a year, six a month (days 1-5, 6-10, 11-15, 16-20, 21-25, 26 to the
// month's end), as CHIRPS counts them; labels "YYYY-Pnn" (P01..P72), Damages' year_pentad bucket.
const pentadOfDate = (date) => date.getUTCMonth() * 6 + Math.min(6, Math.ceil(date.getUTCDate() / 5));

const TsLabels = {
  // label -> Date (UTC, first day of the period)
  start(label, kind) {
    const s = String(label);
    const y = Number(s.slice(0, 4));
    if (kind === "year_pentad") {
      const p = Number(s.slice(6)) - 1;
      return new Date(Date.UTC(y, Math.floor(p / 6), (p % 6) * 5 + 1));
    }
    if (kind === "year_month_day" || kind === "month") return new Date(Date.UTC(y, Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)) || 1));
    if (kind === "year_month") return new Date(Date.UTC(y, Number(s.slice(5, 7)) - 1, 1));
    return new Date(Date.UTC(y, 0, 1));
  },
  // the label of the period starting at a date
  of(date, kind) {
    const y = date.getUTCFullYear();
    const m = String(date.getUTCMonth() + 1).padStart(2, "0");
    switch (kind) {
      case "year_month_day": return date.toISOString().slice(0, 10);
      case "year_pentad": return `${y}-P${String(pentadOfDate(date)).padStart(2, "0")}`;
      case "month": return `${y}-${m}-01`;
      case "year_month": return `${y}-${m}`;
      case "year": return String(y);
      case "quinquennium": { const q = Math.floor(y / 5) * 5; return `${q}-${q + 4}`; }
      case "decade": { const d = Math.floor(y / 10) * 10; return `${d}-${d + 9}`; }
      default: return null;
    }
  },
  // the label k periods after `label`
  next(label, kind, k = 1) {
    const d = TsLabels.start(label, kind);
    const y = d.getUTCFullYear(), mo = d.getUTCMonth();
    switch (kind) {
      case "year_month_day": return TsLabels.of(new Date(Date.UTC(y, mo, d.getUTCDate() + k)), kind);
      case "year_pentad": {
        const p = y * 72 + pentadOfDate(d) - 1 + k;
        const py = Math.floor(p / 72), pp = p - py * 72;
        return `${py}-P${String(pp + 1).padStart(2, "0")}`;
      }
      case "month": case "year_month": return TsLabels.of(new Date(Date.UTC(y, mo + k, 1)), kind);
      case "year": return String(y + k);
      case "quinquennium": return TsLabels.of(new Date(Date.UTC(y + 5 * k, 0, 1)), kind);
      case "decade": return TsLabels.of(new Date(Date.UTC(y + 10 * k, 0, 1)), kind);
      default: return null;
    }
  },
};

// ---------------- Math ----------------

const TsMath = {
  valid: (v) => v.filter(x => x != null && Number.isFinite(x)),
  sum: (v) => v.reduce((a, x) => a + x, 0),
  mean: (v) => (v.length ? TsMath.sum(v) / v.length : null),
  median(v) {
    if (!v.length) return null;
    const s = [...v].sort((a, b) => a - b), h = s.length >> 1;
    return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
  },
  sd(v) {
    if (v.length < 2) return null;
    const m = TsMath.mean(v);
    return Math.sqrt(TsMath.sum(v.map(x => (x - m) ** 2)) / (v.length - 1));
  },
  // standard normal CDF (Abramowitz & Stegun 7.1.26)
  phi(z) {
    const x = Math.abs(z) / Math.SQRT2, t = 1 / (1 + 0.3275911 * x);
    const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
    return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
  },
  Z: { 80: 1.2816, 90: 1.6449, 95: 1.96, 99: 2.5758 },

  lgamma(z) {
    const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
    let y = z, tmp = z + 5.5, ser = 1.000000000190015;
    tmp -= (z + 0.5) * Math.log(tmp);
    c.forEach(cj => { ser += cj / ++y; });
    return -tmp + Math.log(2.5066282746310005 * ser / z);
  },
  // regularized incomplete beta I_x(a, b) (continued fraction), for the t and F distributions
  betai(a, b, x) {
    if (!(x > 0)) return 0;
    if (x >= 1) return 1;
    const front = Math.exp(TsMath.lgamma(a + b) - TsMath.lgamma(a) - TsMath.lgamma(b) + a * Math.log(x) + b * Math.log(1 - x));
    const cf = (a2, b2, x2) => {
      const tiny = 1e-300;
      let c = 1, d = 1 - (a2 + b2) * x2 / (a2 + 1);
      if (Math.abs(d) < tiny) d = tiny;
      d = 1 / d;
      let h = d;
      for (let m = 1; m <= 300; m++) {
        const m2 = 2 * m;
        let aa = m * (b2 - m) * x2 / ((a2 + m2 - 1) * (a2 + m2));
        d = 1 + aa * d; if (Math.abs(d) < tiny) d = tiny;
        c = 1 + aa / c; if (Math.abs(c) < tiny) c = tiny;
        d = 1 / d; h *= d * c;
        aa = -(a2 + m) * (a2 + b2 + m) * x2 / ((a2 + m2) * (a2 + m2 + 1));
        d = 1 + aa * d; if (Math.abs(d) < tiny) d = tiny;
        c = 1 + aa / c; if (Math.abs(c) < tiny) c = tiny;
        d = 1 / d;
        const del = d * c;
        h *= del;
        if (Math.abs(del - 1) < 1e-12) break;
      }
      return h;
    };
    return x < (a + 1) / (a + b + 2) ? front * cf(a, b, x) / a : 1 - front * cf(b, a, 1 - x) / b;
  },
  // two-sided p of Student's t, and the upper tail of F
  tP: (tv, df) => (df > 0 && Number.isFinite(tv) ? TsMath.betai(df / 2, 0.5, df / (df + tv * tv)) : null),
  fP: (F, d1, d2) => (d1 > 0 && d2 > 0 && Number.isFinite(F) ? (F <= 0 ? 1 : TsMath.betai(d2 / 2, d1 / 2, d2 / (d2 + d1 * F))) : null),
  // p of a correlation r over n pairs
  corrP: (r, n) => (r == null || n < 4 ? null : Math.abs(r) >= 1 ? 0 : TsMath.tP(r * Math.sqrt((n - 2) / (1 - r * r)), n - 2)),

  // ordinary least squares on x = 0..n-1 (nulls skipped)
  ols(y) {
    const pts = y.map((v, i) => [i, v]).filter(([, v]) => v != null && Number.isFinite(v));
    const n = pts.length;
    if (n < 3) return null;
    const mx = TsMath.mean(pts.map(p => p[0])), my = TsMath.mean(pts.map(p => p[1]));
    let sxx = 0, sxy = 0, syy = 0;
    pts.forEach(([x, v]) => { sxx += (x - mx) ** 2; sxy += (x - mx) * (v - my); syy += (v - my) ** 2; });
    const b = sxy / sxx, a = my - b * mx;
    const sse = pts.reduce((acc, [x, v]) => acc + (v - a - b * x) ** 2, 0);
    return { a, b, n, mx, sxx, r2: syy ? 1 - sse / syy : 0, s: Math.sqrt(sse / (n - 2)) };
  },

  // Mann-Kendall trend test (with ties) and Sen's slope; null when too short or too long
  mannKendall(y) {
    const v = y.filter(x => x != null && Number.isFinite(x));
    const n = v.length;
    if (n < 4 || n > 3000) return null;
    let S = 0;
    const slopes = [];
    for (let i = 0; i < n - 1; i++) {
      for (let j = i + 1; j < n; j++) {
        S += Math.sign(v[j] - v[i]);
        if (n <= 1500) slopes.push((v[j] - v[i]) / (j - i));
      }
    }
    const ties = new Map();
    v.forEach(x => ties.set(x, (ties.get(x) || 0) + 1));
    let tieTerm = 0;
    ties.forEach(t => { if (t > 1) tieTerm += t * (t - 1) * (2 * t + 5); });
    const variance = (n * (n - 1) * (2 * n + 5) - tieTerm) / 18;
    const z = variance > 0 ? (S - Math.sign(S)) / Math.sqrt(variance) : 0;
    return { S, z, p: 2 * (1 - TsMath.phi(Math.abs(z))), sen: slopes.length ? TsMath.median(slopes) : null };
  },

  ranks(v) {
    const idx = v.map((x, i) => [x, i]).sort((a, b) => a[0] - b[0]);
    const r = new Array(v.length);
    for (let i = 0; i < idx.length;) {
      let j = i;
      while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
      for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2 + 1;
      i = j + 1;
    }
    return r;
  },
  pearson(a, b) {
    const n = a.length;
    if (n < 3) return null;
    const ma = TsMath.mean(a), mb = TsMath.mean(b);
    let sab = 0, saa = 0, sbb = 0;
    for (let i = 0; i < n; i++) { sab += (a[i] - ma) * (b[i] - mb); saa += (a[i] - ma) ** 2; sbb += (b[i] - mb) ** 2; }
    return saa && sbb ? sab / Math.sqrt(saa * sbb) : null;
  },
};

// ---------------- Forecast methods ----------------
//
// Each fit(y, h, m) takes the history (no nulls), the horizon and the season
// length, and returns {mean: [h], sd: [h]} (sd = forecast standard error) or null.

const TS_GRID = {
  alpha: [0.05, 0.1, 0.2, 0.3, 0.5, 0.7, 0.9],
  beta: [0.01, 0.05, 0.1, 0.2, 0.3],
  gamma: [0.05, 0.1, 0.2, 0.3],
  phi: [0.8, 0.9, 0.98, 1],
};

const TsForecast = {
  linear(y, h) {
    const f = TsMath.ols(y);
    if (!f) return null;
    const n = y.length, mean = [], sd = [];
    for (let k = 1; k <= h; k++) {
      const x = n - 1 + k;
      mean.push(f.a + f.b * x);
      sd.push(f.s * Math.sqrt(1 + 1 / f.n + (x - f.mx) ** 2 / f.sxx));
    }
    return { mean, sd };
  },

  // Holt's linear method with a damped trend (ETS(A,Ad,N)), parameters by least squares on a grid
  holt(y, h) {
    const n = y.length;
    if (n < 4) return null;
    const run = (alpha, beta, phi) => {
      let l = y[0], b = y[1] - y[0], sse = 0;
      for (let t = 1; t < n; t++) {
        const f = l + phi * b, e = y[t] - f;
        sse += e * e;
        l = f + alpha * e;
        b = phi * b + alpha * beta * e;
      }
      return { l, b, sse };
    };
    let best = null;
    TS_GRID.alpha.forEach(alpha => TS_GRID.beta.forEach(beta => TS_GRID.phi.forEach(phi => {
      const r = run(alpha, beta, phi);
      if (!best || r.sse < best.sse) best = { ...r, alpha, beta, phi };
    })));
    const sigma2 = best.sse / Math.max(1, n - 4);
    const mean = [], sd = [];
    let damp = 0, acc = 0;
    for (let k = 1; k <= h; k++) {
      damp += best.phi ** k;
      mean.push(best.l + damp * best.b);
      sd.push(Math.sqrt(sigma2 * (1 + acc)));
      acc += (best.alpha * (1 + best.beta * damp)) ** 2;
    }
    return { mean, sd, params: `α=${best.alpha} β=${best.beta} φ=${best.phi}` };
  },

  // Holt-Winters additive seasonality (ETS(A,A,A)), parameters on a grid
  holtWinters(y, h, m) {
    const n = y.length;
    if (!m || n < 2 * m + 2) return null;
    // start: the trend between the first two seasons, the seasonal indices from
    // both seasons detrended, the level at the end of the first season
    const m1 = TsMath.mean(y.slice(0, m)), m2 = TsMath.mean(y.slice(m, 2 * m));
    const b0 = (m2 - m1) / m;
    const s0 = Array.from({ length: m }, (_, i) => ((y[i] - (m1 + b0 * (i - (m - 1) / 2))) + (y[i + m] - (m2 + b0 * (i - (m - 1) / 2)))) / 2);
    const run = (alpha, beta, gamma) => {
      let l = m1 + b0 * (m - 1) / 2, b = b0, sse = 0;
      const s = s0.slice();
      for (let t = m; t < n; t++) {
        const si = s[t % m], f = l + b + si, e = y[t] - f;
        sse += e * e;
        const lPrev = l;
        l = lPrev + b + alpha * e;
        b = b + alpha * beta * e;
        s[t % m] = si + gamma * e;
      }
      return { l, b, s, sse };
    };
    let best = null;
    TS_GRID.alpha.forEach(alpha => TS_GRID.beta.forEach(beta => TS_GRID.gamma.forEach(gamma => {
      const r = run(alpha, beta, gamma);
      if (!best || r.sse < best.sse) best = { ...r, alpha, beta, gamma };
    })));
    const sigma2 = best.sse / Math.max(1, n - m - 3);
    const mean = [], sd = [];
    let acc = 0;
    for (let k = 1; k <= h; k++) {
      mean.push(best.l + k * best.b + best.s[(n + k - 1) % m]);
      sd.push(Math.sqrt(sigma2 * (1 + acc)));
      acc += (best.alpha * (1 + k * best.beta) + (k % m === 0 ? best.gamma : 0)) ** 2;
    }
    return { mean, sd, params: `α=${best.alpha} β=${best.beta} γ=${best.gamma}` };
  },

  // the same period of the last season
  seasonalNaive(y, h, m) {
    const n = y.length;
    if (!m || n < m + 2) return null;
    const res = [];
    for (let t = m; t < n; t++) res.push(y[t] - y[t - m]);
    const s = Math.sqrt(TsMath.sum(res.map(e => e * e)) / res.length);
    const mean = [], sd = [];
    for (let k = 1; k <= h; k++) {
      mean.push(y[n - m + ((k - 1) % m)]);
      sd.push(s * Math.sqrt(Math.floor((k - 1) / m) + 1));
    }
    return { mean, sd };
  },

  // the historical mean (no trend): a fair baseline for sporadic disaster losses
  mean(y, h) {
    const n = y.length;
    if (n < 2) return null;
    const mu = TsMath.mean(y), s = TsMath.sd(y);
    return { mean: Array(h).fill(mu), sd: Array(h).fill(s * Math.sqrt(1 + 1 / n)) };
  },
};

// ---------------- More forecasting models ----------------

// the last value carried forward (random walk)
TsForecast.naive = function (y, h) {
  const n = y.length;
  if (n < 3) return null;
  const res = [];
  for (let t = 1; t < n; t++) res.push(y[t] - y[t - 1]);
  const s = Math.sqrt(TsMath.sum(res.map(e => e * e)) / res.length);
  return { mean: Array(h).fill(y[n - 1]), sd: Array.from({ length: h }, (_, k) => s * Math.sqrt(k + 1)) };
};

// random walk with drift: the last value plus the average change per period
TsForecast.drift = function (y, h) {
  const n = y.length;
  if (n < 4) return null;
  const d = (y[n - 1] - y[0]) / (n - 1);
  const res = [];
  for (let t = 1; t < n; t++) res.push(y[t] - y[t - 1] - d);
  const s = Math.sqrt(TsMath.sum(res.map(e => e * e)) / Math.max(1, res.length - 1));
  const mean = [], sd = [];
  for (let k = 1; k <= h; k++) { mean.push(y[n - 1] + k * d); sd.push(s * Math.sqrt(k * (1 + k / (n - 1)))); }
  return { mean, sd };
};

// simple exponential smoothing (ETS(A,N,N)): a level, no trend, no season
TsForecast.ses = function (y, h) {
  const n = y.length;
  if (n < 4) return null;
  let best = null;
  TS_GRID.alpha.forEach(alpha => {
    let l = y[0], sse = 0;
    for (let t = 1; t < n; t++) { const e = y[t] - l; sse += e * e; l += alpha * e; }
    if (!best || sse < best.sse) best = { l, sse, alpha };
  });
  const sigma2 = best.sse / Math.max(1, n - 2);
  return {
    mean: Array(h).fill(best.l),
    sd: Array.from({ length: h }, (_, k) => Math.sqrt(sigma2 * (1 + k * best.alpha ** 2))),
    params: `α=${best.alpha}`,
  };
};

// The models of the Forecast step, simplest first.
const TS_METHODS = {
  mean: { fit: TsForecast.mean, seasonal: false },
  naive: { fit: TsForecast.naive, seasonal: false },
  drift: { fit: TsForecast.drift, seasonal: false },
  seasonal_naive: { fit: TsForecast.seasonalNaive, seasonal: true },
  linear: { fit: TsForecast.linear, seasonal: false },
  ses: { fit: TsForecast.ses, seasonal: false },
  holt: { fit: TsForecast.holt, seasonal: false },
  holt_winters: { fit: TsForecast.holtWinters, seasonal: true },
};

// ---------------- Analysis patterns ----------------
//
// The five patterns of a time series, each read from one additive decomposition
// y = trend + seasonal + cycle + noise:
//   trend       - the least-squares line (Mann-Kendall and Sen's slope test it)
//   seasonality - the median of the detrended values at each position of the season
//                 (calendar month), when the periods are months and two seasons exist
//   cyclical    - a centred moving average of what is left: swings longer than a
//                 season, with no fixed calendar; its main period from a periodogram
//   noise       - the remainder (Ljung-Box tests whether it is white noise)
//   stationary  - whether mean and variance hold over time (ADF and KPSS tests)

const TsPatterns = {
  variance(v) {
    if (v.length < 2) return 0;
    const m = TsMath.mean(v);
    return TsMath.sum(v.map(x => (x - m) ** 2)) / (v.length - 1);
  },

  // autocorrelation at lag k
  acf(x, k) {
    const n = x.length;
    if (k >= n) return null;
    const m = TsMath.mean(x);
    let num = 0, den = 0;
    for (let t = 0; t < n; t++) { den += (x[t] - m) ** 2; if (t >= k) num += (x[t] - m) * (x[t - k] - m); }
    return den ? num / den : null;
  },

  // centred moving average of an odd window, shrinking at both ends
  smooth(x, w) {
    const half = Math.floor(w / 2);
    return x.map((_, i) => TsMath.mean(x.slice(Math.max(0, i - half), Math.min(x.length, i + half + 1))));
  },

  // regularized lower incomplete gamma P(a, x) (series / continued fraction) for the chi-square CDF
  gammaP(a, x) {
    if (x <= 0) return 0;
    const lg = (z) => {
      const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
      let y = z, tmp = z + 5.5, ser = 1.000000000190015;
      tmp -= (z + 0.5) * Math.log(tmp);
      c.forEach(cj => { ser += cj / ++y; });
      return -tmp + Math.log(2.5066282746310005 * ser / z);
    };
    if (x < a + 1) {
      let ap = a, sum = 1 / a, del = sum;
      for (let i = 0; i < 300; i++) { ap += 1; del *= x / ap; sum += del; if (Math.abs(del) < Math.abs(sum) * 1e-12) break; }
      return sum * Math.exp(-x + a * Math.log(x) - lg(a));
    }
    let b = x + 1 - a, c = 1e300, d = 1 / b, h = d;
    for (let i = 1; i < 300; i++) {
      const an = -i * (i - a);
      b += 2;
      d = an * d + b; if (Math.abs(d) < 1e-300) d = 1e-300;
      c = b + an / c; if (Math.abs(c) < 1e-300) c = 1e-300;
      d = 1 / d;
      const del = d * c;
      h *= del;
      if (Math.abs(del - 1) < 1e-12) break;
    }
    return 1 - Math.exp(-x + a * Math.log(x) - lg(a)) * h;
  },
  chi2p: (q, df) => 1 - TsPatterns.gammaP(df / 2, q / 2),

  /**
   * y: values (no nulls); pos: the position of each value in the season (0..m-1) or
   * null; m: the season length or null.
   * -> {trend, seasonal, cycle, noise (arrays), fit (OLS), hasSeason, window, share}
   */
  decompose(y, pos, m) {
    const n = y.length;
    const fit = TsMath.ols(y);
    if (!fit) return null;
    const trend = y.map((_, i) => fit.a + fit.b * i);
    const d = y.map((v, i) => v - trend[i]);
    const hasSeason = !!(m && pos && n >= 2 * m);
    let seasonal = Array(n).fill(0), index = null;
    if (hasSeason) {
      const groups = Array.from({ length: m }, () => []);
      d.forEach((v, i) => groups[pos[i]].push(v));
      // the median of each position: one extreme month does not make a season
      const means = groups.map(g => (g.length ? TsMath.median(g) : 0));
      const centre = TsMath.mean(means);
      index = means.map(x => x - centre);
      seasonal = pos.map(p => index[p]);
    }
    const rest = d.map((v, i) => v - seasonal[i]);
    // the cycle's window: one season when there is one, else about a sixth of the series
    let w = hasSeason ? m : Math.max(3, Math.min(11, Math.round(n / 6)));
    if (w % 2 === 0) w += 1;
    // a running median first, so one extreme value does not bend the cycle around it
    // (its neighbours would then look like anomalies too)
    const half = (i) => rest.slice(Math.max(0, i - 2), Math.min(n, i + 3));
    const cycle = n >= 2 * w ? TsPatterns.smooth(rest.map((_, i) => TsMath.median(half(i))), w) : Array(n).fill(0);
    const noise = rest.map((v, i) => v - cycle[i]);
    const vars = { trend: TsPatterns.variance(trend), seasonal: TsPatterns.variance(seasonal), cycle: TsPatterns.variance(cycle), noise: TsPatterns.variance(noise) };
    const tot = vars.trend + vars.seasonal + vars.cycle + vars.noise;
    const share = Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, tot ? (100 * v) / tot : 0]));
    return { trend, seasonal, cycle, noise, fit, hasSeason, index, window: w, share, vars };
  },

  // the main period of x (detrended) among those lasting [minP, n / 2] periods; Fisher's g tests it
  dominantPeriod(x, minP) {
    const n = x.length;
    if (n < 8 || n > 4000) return null;
    const mu = TsMath.mean(x);
    const cands = [];
    let total = 0;
    for (let j = 1; j <= Math.floor(n / 2); j++) {
      let re = 0, im = 0;
      const wv = (2 * Math.PI * j) / n;
      for (let t = 0; t < n; t++) { re += (x[t] - mu) * Math.cos(wv * t); im -= (x[t] - mu) * Math.sin(wv * t); }
      const power = (re * re + im * im) / n;
      total += power;
      const period = n / j;
      if (j >= 2 && period >= minP) cands.push({ period, power });
    }
    if (!cands.length || !total) return null;
    const best = cands.reduce((a, b) => (b.power > a.power ? b : a));
    const sum = TsMath.sum(cands.map(c => c.power));
    const g = sum ? best.power / sum : 0, q = cands.length;
    return { period: best.period, share: (100 * best.power) / total, p: Math.min(1, q * (1 - g) ** (q - 1)), candidates: q };
  },

  // Ljung-Box: is x white noise (no autocorrelation up to lag h)?
  ljungBox(x) {
    const n = x.length, h = Math.min(10, Math.floor(n / 5));
    if (h < 1) return null;
    let q = 0;
    for (let k = 1; k <= h; k++) { const r = TsPatterns.acf(x, k) || 0; q += (r * r) / (n - k); }
    q *= n * (n + 2);
    return { q, lags: h, p: TsPatterns.chi2p(q, h) };
  },

  // least squares of y on the columns of X: coefficients and their standard errors
  regress(X, y) {
    const k = X[0].length, n = X.length;
    const A = Array.from({ length: k }, () => Array(2 * k).fill(0)), b = Array(k).fill(0);
    for (let r = 0; r < n; r++) for (let i = 0; i < k; i++) { b[i] += X[r][i] * y[r]; for (let j = 0; j < k; j++) A[i][j] += X[r][i] * X[r][j]; }
    for (let i = 0; i < k; i++) A[i][k + i] = 1;
    for (let i = 0; i < k; i++) {  // Gauss-Jordan with partial pivoting
      let piv = i;
      for (let r = i + 1; r < k; r++) if (Math.abs(A[r][i]) > Math.abs(A[piv][i])) piv = r;
      if (Math.abs(A[piv][i]) < 1e-12) return null;
      [A[i], A[piv]] = [A[piv], A[i]];
      const dv = A[i][i];
      for (let j = 0; j < 2 * k; j++) A[i][j] /= dv;
      for (let r = 0; r < k; r++) if (r !== i) { const f = A[r][i]; if (f) for (let j = 0; j < 2 * k; j++) A[r][j] -= f * A[i][j]; }
    }
    const inv = A.map(row => row.slice(k));
    const coef = inv.map(row => TsMath.sum(row.map((v, j) => v * b[j])));
    let sse = 0;
    for (let r = 0; r < n; r++) sse += (y[r] - TsMath.sum(X[r].map((v, j) => v * coef[j]))) ** 2;
    const s2 = sse / Math.max(1, n - k);
    return { coef, se: inv.map((row, i) => Math.sqrt(Math.max(0, s2 * row[i]))) };
  },

  // Augmented Dickey-Fuller with a constant (H0: a unit root, not stationary); MacKinnon critical values
  adf(y) {
    const n = y.length;
    if (n < 12) return null;
    const dy = y.slice(1).map((v, i) => v - y[i]);
    const p = Math.max(0, Math.min(Math.floor(Math.cbrt(n - 1)), Math.floor((n - 8) / 3)));
    const X = [], z = [];
    for (let t = p; t < dy.length; t++) {
      const row = [1, y[t]];
      for (let i = 1; i <= p; i++) row.push(dy[t - i]);
      X.push(row);
      z.push(dy[t]);
    }
    const fit = TsPatterns.regress(X, z);
    if (!fit || !fit.se[1]) return null;
    const T = X.length;
    const crit = { 1: -3.4336 - 5.999 / T - 29.25 / T ** 2, 5: -2.8621 - 2.738 / T - 8.36 / T ** 2, 10: -2.5671 - 1.438 / T - 4.48 / T ** 2 };
    const stat = fit.coef[1] / fit.se[1];
    return { stat, lags: p, crit, stationary: stat < crit[5] };
  },

  // KPSS around a level (H0: stationary); Newey-West long-run variance
  kpss(y) {
    const n = y.length;
    if (n < 12) return null;
    const mu = TsMath.mean(y), e = y.map(v => v - mu);
    let s = 0, eta = 0;
    e.forEach(v => { s += v; eta += s * s; });
    const l = Math.floor(4 * (n / 100) ** 0.25);
    let lrv = TsMath.sum(e.map(v => v * v)) / n;
    for (let k = 1; k <= l; k++) {
      let g = 0;
      for (let t = k; t < n; t++) g += e[t] * e[t - k];
      lrv += 2 * (1 - k / (l + 1)) * (g / n);
    }
    if (!(lrv > 0)) return null;
    const stat = eta / (n * n * lrv);
    return { stat, lags: l, crit: { 10: 0.347, 5: 0.463, 1: 0.739 }, stationary: stat < 0.463 };
  },

  // ADF and KPSS together: "yes", "no", or "unclear" when they disagree
  stationarity(y) {
    const adf = TsPatterns.adf(y), kpss = TsPatterns.kpss(y);
    if (!adf || !kpss) return null;
    return { adf, kpss, verdict: adf.stationary && kpss.stationary ? "yes" : !adf.stationary && !kpss.stationary ? "no" : "unclear" };
  },

  // the values beyond 3 robust deviations of the noise (median, MAD x 1.4826)
  outliers(noise) {
    const med = TsMath.median(noise);
    const spread = TsMath.median(noise.map(x => Math.abs(x - med))) * 1.4826 || TsMath.sd(noise) || 0;
    return noise.map(x => !!spread && Math.abs(x - med) > 3 * spread);
  },
};

// ---------------- With a reference variable ----------------
//
// x: the analysed series, r: the reference, both over the same periods (null where
// either has no value). Lags count periods: at lag k the series is set against the
// reference k periods EARLIER (k > 0: the reference leads; k < 0: the series leads).

const TsRelation = {
  // the periods both have; `diff`: the change from the previous period of each
  pairs(x, r, diff) {
    const a = [], b = [], n = Math.min(x.length, r.length);
    const ok = (v) => v != null && Number.isFinite(v);
    for (let i = diff ? 1 : 0; i < n; i++) {
      if (!ok(x[i]) || !ok(r[i])) continue;
      if (diff) { if (ok(x[i - 1]) && ok(r[i - 1])) { a.push(x[i] - x[i - 1]); b.push(r[i] - r[i - 1]); } }
      else { a.push(x[i]); b.push(r[i]); }
    }
    return [a, b];
  },

  corr(a, b) {
    const n = a.length;
    if (n < 4) return null;
    const pearson = TsMath.pearson(a, b), spearman = TsMath.pearson(TsMath.ranks(a), TsMath.ranks(b));
    return { n, pearson, spearman, p: TsMath.corrP(pearson, n), ps: TsMath.corrP(spearman, n) };
  },

  // cross-correlation at lags -L..L (the two series as given, gaps skipped pair by pair)
  ccf(x, r, L) {
    const out = [];
    for (let k = -L; k <= L; k++) {
      const a = [], b = [];
      for (let i = 0; i < x.length; i++) {
        const j = i - k;
        if (j < 0 || j >= r.length) continue;
        if (x[i] != null && r[j] != null && Number.isFinite(x[i]) && Number.isFinite(r[j])) { a.push(x[i]); b.push(r[j]); }
      }
      out.push({ lag: k, n: a.length, r: a.length >= 4 ? TsMath.pearson(a, b) : null });
    }
    return out;
  },

  // x = a + b r: slope with its p, R2, Durbin-Watson of the residuals, the elasticity (log-log)
  regression(a, b) {
    const n = a.length;
    if (n < 4) return null;
    const mx = TsMath.mean(b), my = TsMath.mean(a);
    let sxx = 0, sxy = 0, syy = 0;
    for (let i = 0; i < n; i++) { sxx += (b[i] - mx) ** 2; sxy += (b[i] - mx) * (a[i] - my); syy += (a[i] - my) ** 2; }
    if (!(sxx > 0)) return null;
    const slope = sxy / sxx, icpt = my - slope * mx;
    const res = a.map((v, i) => v - icpt - slope * b[i]);
    const sse = TsMath.sum(res.map(e => e * e));
    const se = Math.sqrt(sse / (n - 2) / sxx);
    let dwNum = 0;
    for (let i = 1; i < n; i++) dwNum += (res[i] - res[i - 1]) ** 2;
    const out = { n, slope, icpt, se, r2: syy > 0 ? 1 - sse / syy : 0, p: se > 0 ? TsMath.tP(slope / se, n - 2) : null, dw: sse > 0 ? dwNum / sse : null };
    if (a.every(v => v > 0) && b.every(v => v > 0)) {
      const la = a.map(Math.log), lb = b.map(Math.log), mlb = TsMath.mean(lb), mla = TsMath.mean(la);
      let s1 = 0, s2 = 0;
      for (let i = 0; i < n; i++) { s1 += (lb[i] - mlb) * (la[i] - mla); s2 += (lb[i] - mlb) ** 2; }
      out.elasticity = s2 > 0 ? s1 / s2 : null;
    }
    return out;
  },

  // Granger: do p past values of `cause` improve the prediction of `effect` from its own past?
  // (both without gaps) -> {F, p, lags, n} or null
  granger(effect, cause, p) {
    const n = effect.length, rows = n - p;
    if (rows < 3 * p + 4) return null;
    const y = [], Xr = [], Xu = [];
    for (let t0 = p; t0 < n; t0++) {
      const own = [1], other = [];
      for (let k = 1; k <= p; k++) { own.push(effect[t0 - k]); other.push(cause[t0 - k]); }
      y.push(effect[t0]); Xr.push(own); Xu.push(own.concat(other));
    }
    const sse = (X) => {
      const f = TsPatterns.regress(X, y);
      return f ? TsMath.sum(y.map((v, i) => (v - TsMath.sum(X[i].map((c, j) => c * f.coef[j]))) ** 2)) : null;
    };
    const s0 = sse(Xr), s1 = sse(Xu), df2 = rows - 2 * p - 1;
    if (s0 == null || s1 == null || !(s1 > 0) || df2 < 1) return null;
    const F = Math.max(0, ((s0 - s1) / p) / (s1 / df2));
    return { F, p: TsMath.fP(F, p, df2), lags: p, n: rows };
  },

  // Everything the Reference step reports. basis: "level" | "diff"; maxLag 0 = automatic.
  analyse(x, r, basis, maxLag, lagged) {
    const [la, lb] = TsRelation.pairs(x, r, false), [da, db] = TsRelation.pairs(x, r, true);
    const out = { level: TsRelation.corr(la, lb), diff: TsRelation.corr(da, db), regression: TsRelation.regression(la, lb), basis };
    if (!out.level) return null;
    if (!out[basis]) out.basis = "level";
    if (!lagged) return out;
    // the longest stretch both have without gaps, for the lagged statistics
    let best = [0, 0], start = -1;
    const ok = (i) => x[i] != null && r[i] != null && Number.isFinite(x[i]) && Number.isFinite(r[i]);
    for (let i = 0; i <= x.length; i++) {
      if (i < x.length && ok(i)) { if (start < 0) start = i; }
      else if (start >= 0) { if (i - start > best[1] - best[0]) best = [start, i]; start = -1; }
    }
    let xs = x.slice(best[0], best[1]), rs = r.slice(best[0], best[1]);
    if (out.basis === "diff") { xs = xs.slice(1).map((v, i) => v - xs[i]); rs = rs.slice(1).map((v, i) => v - rs[i]); }
    const n = xs.length;
    if (n < 8) return out;
    const L = Math.max(1, Math.min(Number(maxLag) > 0 ? Number(maxLag) : 12, Math.floor(n / 4)));
    out.ccf = TsRelation.ccf(xs, rs, L);
    out.stretch = n;
    // each lag has its own number of pairs: z = |r| x sqrt(pairs). The strongest of the
    // 2L + 1 lags tried must pass the bound for that many tries (Bonferroni), not 1.96
    out.ccf.forEach(c => { c.z = c.r == null ? null : Math.abs(c.r) * Math.sqrt(c.n); });
    const usable = out.ccf.filter(c => c.r != null);
    out.best = usable.length ? usable.reduce((a, c) => (c.z > a.z ? c : a)) : null;
    let lo = 1.96, hi = 8;
    for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (2 * (1 - TsMath.phi(mid)) > 0.05 / out.ccf.length) lo = mid; else hi = mid; }
    out.zBound = hi;
    out.lead = !!out.best && out.best.z > out.zBound;
    const gp = Math.max(1, Math.min(4, Math.floor(n / 12)));
    out.granger = { refToSeries: TsRelation.granger(xs, rs, gp), seriesToRef: TsRelation.granger(rs, xs, gp) };
    return out;
  },
};

// ---------------- Transforms ----------------

const TsTransforms = {
  none: (v) => v,
  cumulative(v) { let acc = 0; return v.map(x => (x == null ? null : (acc += x))); },
  moving_average(v, w) {
    return v.map((_, i) => {
      if (i < w - 1) return null;
      const win = TsMath.valid(v.slice(i - w + 1, i + 1));
      return win.length ? TsMath.mean(win) : null;
    });
  },
  difference: (v) => v.map((x, i) => (i && x != null && v[i - 1] != null ? x - v[i - 1] : null)),
  pct_change: (v) => v.map((x, i) => (i && x != null && v[i - 1] ? (100 * (x - v[i - 1])) / Math.abs(v[i - 1]) : null)),
  share(v) { const tot = TsMath.sum(TsMath.valid(v)); return v.map(x => (x == null || !tot ? null : (100 * x) / tot)); },
  index(v) { const mu = TsMath.mean(TsMath.valid(v)); return v.map(x => (x == null || !mu ? null : (100 * x) / mu)); },
  zscore(v) {
    const ok = TsMath.valid(v), mu = TsMath.mean(ok), s = TsMath.sd(ok);
    return v.map(x => (x == null || !s ? null : (x - mu) / s));
  },
};
// transforms whose values can be negative (forecasts are not clipped at 0)
const TS_SIGNED = new Set(["difference", "pct_change", "zscore"]);

const TS_REGROUP_FN = {
  sum: (v) => TsMath.sum(v),
  mean: (v) => TsMath.mean(v),
  max: (v) => Math.max(...v),
  min: (v) => Math.min(...v),
  count: (v) => v.filter(x => x).length,
};

// ---------------- The analysis ----------------
//
// Four steps, one tab each in the window (4. Reference: see TsRelation):
//   1. View     - how the series is shown (periods, grouping, transform, chart type, span)
//   2. Patterns - one analysis pattern at a time: trend, seasonality, cyclical, noise, stationarity
//   3. Forecast - a forecasting model (or the one with the best backtest), horizon and interval

const TS_DEFAULTS = {
  // view
  gaps: "blank", regroup: "", regroupFn: "sum", combine: false,
  transform: "none", window: 3, log: false, chartType: "line", span: 0,
  // patterns
  pattern: "", trendType: "linear",
  // forecast
  method: "", horizon: 5, level: 95,
  // reference
  refRate: false, refPer: 1, refFit: false, refBasis: "level", refLag: 0,
};
const TS_PATTERNS = ["trend", "seasonality", "cyclical", "noise", "stationarity"];
const TS_MAX_POINTS = 20000;     // completing the series stops beyond this
const TS_MAX_FORECAST_SERIES = 6;

const TsAnalysis = {
  opts: { ...TS_DEFAULTS },
  tab: "view",
  last: null, // the last view: {labels, kind, series, stats, pattern, backtest, ...} for the window and the CSV

  active() {
    return Object.keys(TS_DEFAULTS).some(k => k !== "gaps" && this.opts[k] !== TS_DEFAULTS[k]);
  },

  // The chart's bucket kind: the Temporality, else the Damages default (month).
  kind() {
    return (typeof state !== "undefined" && state.temporalBucket) || "month";
  },

  // A series' history for the models: from its first value on, gaps as 0.
  history(values) {
    const first = values.findIndex(x => x != null && Number.isFinite(x));
    return { first, y: first < 0 ? [] : values.slice(first).map(x => (x == null || !Number.isFinite(x) ? 0 : x)) };
  },

  /**
   * view: {buckets, series: [{label, values}], kind} -> the chart's view:
   * {labels, kind, series: [{label, values}], extra: [overlay datasets],
   *  history (labels count before forecasts), note, log, chartType}
   */
  apply(view) {
    const o = this.opts;
    let { buckets, series, kind } = view;
    const reference = view.reference || null;
    const notes = [];
    const isPeriod = TS_PERIOD_KINDS.includes(kind);

    // 1. a complete series: every period of the query's dates (From .. To, else the first and last
    // with data), a period without data blank (a gap in the line) or, by choice, 0
    const zero = o.gaps === "zero";
    if (isPeriod && buckets.length) {
      const range = typeof state !== "undefined" ? [state.dateFrom, state.dateTo] : [];
      const at = (iso) => (iso && /^\d{4}-\d{2}-\d{2}/.test(iso) ? TsLabels.of(new Date(`${iso.slice(0, 10)}T00:00:00Z`), kind) : null);
      const span = (lo, hi) => {
        const out = [];
        for (let b = lo; b && b <= hi && out.length <= TS_MAX_POINTS; b = TsLabels.next(b, kind)) out.push(b);
        return out.length <= TS_MAX_POINTS ? out : null;
      };
      const first = buckets[0], last = buckets[buckets.length - 1], from = at(range[0]), to = at(range[1]);
      const full = span(from && from < first ? from : first, to && to > last ? to : last) || span(first, last);
      if (full) {
        const pos = new Map(buckets.map((b, i) => [b, i]));
        series = series.map(s => ({ ...s, values: full.map(b => (pos.has(b) ? s.values[pos.get(b)] : null)) }));
        buckets = full;
      }
      // periods with no value in any series (left out by the query, or sent empty)
      const empty = buckets.filter((_, i) => series.every(s => s.values[i] == null)).length;
      if (empty && !zero) notes.push(t("tsa_gaps_note").replace("{n}", empty.toLocaleString()).replace("{total}", buckets.length.toLocaleString()));
    }
    if (zero) series = series.map(s => ({ ...s, values: s.values.map(v => (v == null ? 0 : v)) }));

    // 2. regroup into a coarser period kind
    if (isPeriod && o.regroup && (TS_REGROUP_TO[kind] || []).includes(o.regroup)) {
      const to = o.regroup, fn = TS_REGROUP_FN[o.regroupFn] || TS_REGROUP_FN.sum;
      const target = buckets.map(b => TsLabels.of(TsLabels.start(b, kind), to));
      const labels = [...new Set(target)];
      series = series.map(s => {
        const groups = new Map(labels.map(l => [l, []]));
        s.values.forEach((v, i) => { if (v != null) groups.get(target[i]).push(v); });
        return { ...s, values: labels.map(l => (groups.get(l).length ? fn(groups.get(l)) : null)) };
      });
      // edge groups the query covers only in part (e.g. a decade still running)
      const count = (l) => target.filter(x => x === l).length;
      const full = (l) => {
        let n = 0;
        for (let b = TsLabels.of(TsLabels.start(l, to), kind); TsLabels.of(TsLabels.start(b, kind), to) === l && n < 4000; b = TsLabels.next(b, kind)) n++;
        return n;
      };
      const partial = [...new Set([labels[0], labels[labels.length - 1]])].filter(l => count(l) < full(l));
      buckets = labels;
      kind = to;
      notes.push(`${t("tsa_regrouped")} ${t(`tsa_kind_${to}`)} (${t(`tsa_fn_${o.regroupFn}`)})`);
      if (partial.length) notes.push(t("tsa_partial").replace("{labels}", partial.join(", ")));
    }

    // 3. one total instead of one line per item
    let total = buckets.map((_, i) => {
      const vals = TsMath.valid(series.map(s => s.values[i]));
      return vals.length ? TsMath.sum(vals) : null;
    });
    if (o.combine && series.length > 1) {
      series = [{ label: t("tsa_total"), values: total }];
      notes.push(t("tsa_combined"));
    }

    // 3b. the reference over the same periods (the first one, when several are drawn);
    // "per reference": every series divided by it (a rate), which all that follows reads
    const refSeries = reference && reference.series && reference.series.length ? reference.series[0] : null;
    let ref = refSeries ? refSeries.valuesFor(buckets, kind) : null;
    if (ref && !ref.some(v => v != null && Number.isFinite(v))) ref = null;
    const per = Number(o.refPer) > 0 ? Number(o.refPer) : 1;
    const rated = !!(ref && o.refRate);
    if (rated) {
      const rate = (v) => v.map((x, i) => (x == null || ref[i] == null || !(ref[i] > 0) ? null : (per * x) / ref[i]));
      series = series.map(s => ({ ...s, values: rate(s.values) }));
      total = rate(total);
      notes.push(`${t("tsa_ref_per").replace("{per}", per.toLocaleString())} ${refSeries.label}`);
    }

    // 4. transform, then the span shown (the last N periods); patterns and models read what is shown
    const tf = TsTransforms[o.transform] || TsTransforms.none;
    const w = Math.max(2, Math.min(60, Number(o.window) || 3));
    series = series.map(s => ({ ...s, values: tf(s.values, w) }));
    let analysed = series.length === 1 ? series[0].values : tf(total, w);
    if (o.transform !== "none") notes.push(t(`tsa_tf_${o.transform}`) + (o.transform === "moving_average" ? ` (${w})` : ""));
    const span = Number(o.span) || 0;
    if (isPeriod && span > 0 && buckets.length > span) {
      const cut = buckets.length - span;
      buckets = buckets.slice(cut);
      series = series.map(s => ({ ...s, values: s.values.slice(cut) }));
      analysed = analysed.slice(cut);
      if (ref) ref = ref.slice(cut);
      notes.push(t("tsa_span_note").replace("{n}", span));
    }

    // 5. the pattern's overlay and the forecast, per drawn series
    const extra = [];
    const labels = buckets.slice();
    const H = buckets.length;
    const m = TS_SEASON[kind] || null;
    // position in the season: the calendar month, or the pentad of the year
    const pos = m ? buckets.map(b => (kind === "year_pentad" ? pentadOfDate(TsLabels.start(b, kind)) - 1 : TsLabels.start(b, kind).getUTCMonth())) : null;
    const h = Math.max(1, Math.min(120, Number(o.horizon) || 5));
    const pattern = isPeriod && TS_PATTERNS.includes(o.pattern) ? o.pattern : "";

    // the model: the chosen one, or the best of the backtest ("auto")
    const backtest = isPeriod ? this.backtest(analysed, m, h) : null;
    let methodKey = o.method;
    if (methodKey === "auto") methodKey = backtest && backtest.best ? backtest.best : "mean";
    const method = TS_METHODS[methodKey];
    const canForecast = isPeriod && !!method && !(method.seasonal && !m);
    if (method && !canForecast) notes.push(t(isPeriod ? "tsa_no_season" : "tsa_no_forecast_seasonal"));
    if (canForecast) for (let k = 1; k <= h; k++) labels.push(TsLabels.next(buckets[H - 1], kind, k));

    const z = TsMath.Z[o.level] || 1.96;
    const signed = TS_SIGNED.has(o.transform);
    const clip = signed ? (x) => x : (x) => Math.max(0, x);
    let forecastParams = "";
    series.forEach((s, si) => {
      const hist = s.values.slice(0, H);
      s.values = hist.concat(Array(labels.length - H).fill(null));
      if (si >= TS_MAX_FORECAST_SERIES) return;
      const { first, y } = this.history(hist);
      // a component as a line over the history (empty before the first value and in the forecast)
      const line = (arr, limit = clip) => labels.map((_, i) => (i >= first && i < H && arr[i - first] != null ? limit(arr[i - first]) : null));
      const add = (kindName, name, data) => { if (data.some(x => x != null)) extra.push({ kind: kindName, of: si, label: `${s.label} - ${name}`, data }); };
      const dec = pattern && y.length >= 4 ? TsPatterns.decompose(y, pos ? pos.slice(first) : null, m) : null;
      if (dec) {
        if (pattern === "trend") {
          add("trend", t(o.trendType === "smooth" ? "tsa_trend_smooth" : "tsa_trend"), line(o.trendType === "smooth" ? dec.trend.map((v, i) => v + dec.cycle[i]) : dec.trend));
        } else if (pattern === "seasonality" && dec.hasSeason) {
          add("seasonal", t("tsa_o_seasonal"), line(dec.trend.map((v, i) => v + dec.seasonal[i])));
        } else if (pattern === "cyclical") {
          add("cycle", t("tsa_o_cycle"), line(dec.trend.map((v, i) => v + dec.cycle[i])));
        } else if (pattern === "noise") {
          const out = TsPatterns.outliers(dec.noise);
          add("anomaly", t("tsa_anomalies"), line(y.map((v, i) => (out[i] ? v : null)), (x) => x));
        } else if (pattern === "stationarity") {
          let rw = Math.max(3, Math.round(y.length / 5));
          if (rw % 2 === 0) rw += 1;
          const half = Math.floor(rw / 2);
          const win = (i) => y.slice(Math.max(0, i - half), Math.min(y.length, i + half + 1));
          const rm = y.map((_, i) => TsMath.mean(win(i))), rs = y.map((_, i) => TsMath.sd(win(i)) || 0);
          add("band_lo", t("tsa_o_rollsd"), line(rm.map((v, i) => v - rs[i])));
          add("band_hi", t("tsa_o_rollsd"), line(rm.map((v, i) => v + rs[i])));
          add("rollmean", t("tsa_o_rollmean"), line(rm));
        }
      }
      if (canForecast) {
        const fc = y.length ? method.fit(y, h, m) : null;
        if (!fc) { notes.push(t("tsa_too_short")); return; }
        if (fc.params) forecastParams = fc.params;
        const at = (arr) => labels.map((_, i) => (i === H - 1 ? hist[i] : i >= H ? clip(arr[i - H]) : null));
        extra.push({ kind: "lower", of: si, label: `${s.label} - ${o.level}%`, data: at(fc.mean.map((v, k) => v - z * fc.sd[k])) });
        extra.push({ kind: "upper", of: si, label: `${s.label} - ${o.level}%`, data: at(fc.mean.map((v, k) => v + z * fc.sd[k])) });
        extra.push({ kind: "forecast", of: si, label: `${s.label} - ${t("tsa_forecast")}`, data: at(fc.mean) });
      }
    });
    // the reference's reading of the analysed series: what a straight-line relation explains
    const relation = ref ? TsRelation.analyse(analysed, ref, o.refBasis === "diff" ? "diff" : "level", o.refLag, isPeriod) : null;
    if (relation && relation.regression && o.refFit) {
      const g = relation.regression, one = series.length === 1;
      const data = labels.map((_, i) => (i < H && ref[i] != null && Number.isFinite(ref[i]) ? clip(g.icpt + g.slope * ref[i]) : null));
      extra.push({ kind: "reffit", of: 0, label: `${one ? series[0].label : t("tsa_total")} - ${t("tsa_ref_fit_line")}`, data });
      notes.push(t("tsa_ref_fit_line"));
    }
    if (pattern) notes.push(t(`tsa_p_${pattern}`));
    if (canForecast) notes.push(`${t(`tsa_m_${methodKey}`)} ${forecastParams} · ${h} ${t("tsa_periods")} · ${o.level}%`.replace(/\s+/g, " "));

    this.last = {
      labels, history: H, kind, series, extra, analysed, isPeriod, canForecast, m, backtest, methodKey,
      ref, refLabel: refSeries ? refSeries.label : "", refCount: reference && reference.series ? reference.series.length : 0, rated, relation,
      stats: this.stats(buckets, analysed),
      pattern: isPeriod ? this.patternResult(pattern, buckets, analysed, pos, m) : null,
    };
    return { labels, kind, series, extra, history: H, note: notes.join(" · "), log: o.log, chartType: o.chartType };
  },

  // Summary of the analysed series (the single drawn series, else the total).
  stats(labels, y) {
    const pts = labels.map((l, i) => [l, y[i]]).filter(([, v]) => v != null && Number.isFinite(v));
    const v = pts.map(p => p[1]);
    if (!v.length) return null;
    const out = { n: v.length, total: TsMath.sum(v), mean: TsMath.mean(v), median: TsMath.median(v), sd: TsMath.sd(v) };
    out.cv = out.sd != null && out.mean ? (100 * out.sd) / Math.abs(out.mean) : null;
    out.zeros = (100 * v.filter(x => x === 0).length) / v.length;
    const imax = v.indexOf(Math.max(...v)), imin = v.indexOf(Math.min(...v));
    out.max = [pts[imax][0], v[imax]];
    out.min = [pts[imin][0], v[imin]];
    // the largest periods with their empirical return period (Weibull: (n + 1) / rank)
    out.top = pts.slice().sort((a, b) => b[1] - a[1]).slice(0, 5).map(([l, x], i) => [l, x, (v.length + 1) / (i + 1)]);
    return out;
  },

  // Every model fitted without the last periods and compared with them.
  backtest(analysed, m, h) {
    const { y } = this.history(analysed);
    const hb = Math.min(h, Math.floor(y.length / 4));
    if (hb < 1 || y.length - hb < 4) return null;
    const train = y.slice(0, y.length - hb), test = y.slice(y.length - hb);
    const rows = [];
    Object.entries(TS_METHODS).forEach(([key, meth]) => {
      if (meth.seasonal && !m) return;
      const fc = meth.fit(train, hb, m);
      if (!fc) return;
      const err = test.map((x, i) => x - fc.mean[i]);
      rows.push({ method: key, rmse: Math.sqrt(TsMath.mean(err.map(e => e * e))), mae: TsMath.mean(err.map(Math.abs)) });
    });
    if (!rows.length) return null;
    return { n: hb, rows, best: rows.reduce((a, b) => (b.rmse < a.rmse ? b : a)).method };
  },

  // What the chosen pattern finds in the analysed series (always with the decomposition's shares).
  patternResult(pattern, labels, analysed, pos, m) {
    const { first, y } = this.history(analysed);
    if (y.length < 4) return { type: pattern, short: true };
    const lab = labels.slice(first);
    const dec = TsPatterns.decompose(y, pos ? pos.slice(first) : null, m);
    if (!dec) return { type: pattern, short: true };
    const out = { type: pattern, n: y.length, share: dec.share, hasSeason: dec.hasSeason, m };
    if (pattern === "trend") {
      out.fit = dec.fit;
      out.mk = TsMath.mannKendall(y);
      const a = dec.trend[0], b = dec.trend[y.length - 1];
      out.from = a; out.to = b;
      out.change = a ? (100 * (b - a)) / Math.abs(a) : null;
    } else if (pattern === "seasonality" && dec.hasSeason) {
      const rem = dec.cycle.map((v, i) => v + dec.noise[i]);
      const vr = TsPatterns.variance(rem), vs = TsPatterns.variance(dec.seasonal.map((v, i) => v + rem[i]));
      out.strength = vs ? Math.max(0, 1 - vr / vs) : 0;
      out.acf = TsPatterns.acf(y.map((v, i) => v - dec.trend[i]), m);
      out.index = dec.index;
      out.peak = dec.index.indexOf(Math.max(...dec.index));
      out.trough = dec.index.indexOf(Math.min(...dec.index));
      out.mean = TsMath.mean(y);
    } else if (pattern === "cyclical") {
      const rest = dec.cycle.map((v, i) => v + dec.noise[i]);
      out.window = dec.window;
      out.dominant = TsPatterns.dominantPeriod(rest, dec.hasSeason ? 1.5 * m : 3);
      out.amplitude = (Math.max(...dec.cycle) - Math.min(...dec.cycle)) / 2;
      // turning points of the cycle: where it changes direction
      const turns = [];
      for (let i = 1; i < y.length - 1; i++) {
        const up = dec.cycle[i] > dec.cycle[i - 1] && dec.cycle[i] >= dec.cycle[i + 1];
        const down = dec.cycle[i] < dec.cycle[i - 1] && dec.cycle[i] <= dec.cycle[i + 1];
        if (up || down) turns.push([lab[i], up ? "peak" : "trough", dec.cycle[i]]);
      }
      out.turns = turns.sort((a, b) => Math.abs(b[2]) - Math.abs(a[2])).slice(0, 6).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    } else if (pattern === "noise") {
      out.sd = TsMath.sd(dec.noise);
      out.r1 = TsPatterns.acf(dec.noise, 1);
      out.lb = TsPatterns.ljungBox(dec.noise);
      const flags = TsPatterns.outliers(dec.noise);
      out.outliers = lab.map((l, i) => [l, y[i], dec.noise[i]]).filter((_, i) => flags[i]).sort((a, b) => Math.abs(b[2]) - Math.abs(a[2])).slice(0, 8);
      out.outlierCount = flags.filter(Boolean).length;
    } else if (pattern === "stationarity") {
      out.level = TsPatterns.stationarity(y);
      out.diff = TsPatterns.stationarity(y.slice(1).map((v, i) => v - y[i]));
      const half = Math.floor(y.length / 2), a = y.slice(0, half), b = y.slice(half);
      out.halves = { mean: [TsMath.mean(a), TsMath.mean(b)], sd: [TsMath.sd(a), TsMath.sd(b)] };
    }
    return out;
  },

  // The reference's correlation with the analysed series over the shared periods.
  correlation(refValues) {
    if (!this.last || !refValues) return null;
    const a = [], b = [];
    for (let i = 0; i < this.last.history; i++) {
      const x = this.last.analysed[i], r = refValues[i];
      if (x != null && r != null && Number.isFinite(x) && Number.isFinite(r)) { a.push(x); b.push(r); }
    }
    if (a.length < 3) return null;
    return { n: a.length, pearson: TsMath.pearson(a, b), spearman: TsMath.pearson(TsMath.ranks(a), TsMath.ranks(b)) };
  },

  // ---------------- Window ----------------

  init() {
    const panel = document.getElementById("tsaPanel");
    const btn = document.getElementById("tsaOpenBtn");
    if (!panel || !btn) return;
    btn.addEventListener("click", () => (panel.hidden ? this.open() : this.close()));
    document.getElementById("tsaCloseBtn").addEventListener("click", () => this.close());
    document.getElementById("tsaResetBtn").addEventListener("click", () => {
      this.opts = { ...TS_DEFAULTS };
      this.syncControls();
      this.rerender();
    });
    document.getElementById("tsaCsvBtn").addEventListener("click", () => this.exportCsv());
    panel.querySelectorAll("[data-tab]").forEach(b => b.addEventListener("click", () => this.showTab(b.dataset.tab)));
    // every control maps onto one option (data-opt), checkboxes by `checked`
    panel.querySelectorAll("[data-opt]").forEach(el => el.addEventListener("change", () => {
      const key = el.dataset.opt;
      this.opts[key] = el.type === "checkbox" ? el.checked : (typeof TS_DEFAULTS[key] === "number" ? Number(el.value) : el.value);
      this.syncControls();
      this.rerender();
    }));
    // one pattern at a time; pressing the chosen one again turns it off
    panel.querySelectorAll("[data-pattern]").forEach(b => b.addEventListener("click", () => {
      this.opts.pattern = this.opts.pattern === b.dataset.pattern ? "" : b.dataset.pattern;
      this.syncControls();
      this.rerender();
    }));
    // the query's Temporality, mirrored: changing it here queries again
    document.getElementById("tsaTemporality").addEventListener("change", (e) => {
      const main = document.getElementById("temporalBucketSelect");
      main.value = e.target.value;
      main.dispatchEvent(new Event("change", { bubbles: true }));
    });
    this.dragging(panel, document.getElementById("tsaHead"));
    // after the language switch itself (its own listener may run after this one)
    document.getElementById("languageSelect")?.addEventListener("change", () => setTimeout(() => { if (!panel.hidden) this.renderResults(); }, 0));
  },

  showTab(tab) {
    this.tab = tab;
    const panel = document.getElementById("tsaPanel");
    panel.querySelectorAll("[data-tab]").forEach(b => {
      const on = b.dataset.tab === tab;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    panel.querySelectorAll("[data-tab-body]").forEach(s => { s.hidden = s.dataset.tabBody !== tab; });
    this.keepInView();
  },

  open(tab) {
    const panel = document.getElementById("tsaPanel");
    panel.hidden = false;
    if (!panel.style.left) {
      // beside the chart (left of it, over the map), so the chart stays in sight
      const card = document.getElementById("chartTimeseries").closest(".chart-card").getBoundingClientRect();
      const left = card.left - panel.offsetWidth - 10 >= 8 ? card.left - panel.offsetWidth - 10 : window.innerWidth - panel.offsetWidth - 8;
      panel.style.left = `${Math.max(8, left)}px`;
      panel.style.top = `${Math.max(8, Math.min(window.innerHeight - panel.offsetHeight - 8, card.bottom - panel.offsetHeight))}px`;
    }
    this.syncControls();
    this.renderResults();
    this.showTab(tab || this.tab);
  },
  // the window's whole height inside the viewport (its results vary in length)
  keepInView() {
    const panel = document.getElementById("tsaPanel");
    if (panel.hidden) return;
    const r = panel.getBoundingClientRect();
    if (r.bottom > window.innerHeight - 8) panel.style.top = `${Math.max(8, window.innerHeight - 8 - r.height)}px`;
  },
  close() { document.getElementById("tsaPanel").hidden = true; },

  dragging(panel, handle) {
    handle.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button")) return;
      const r = panel.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
      handle.setPointerCapture(e.pointerId);
      const move = (ev) => {
        panel.style.left = `${Math.max(0, Math.min(window.innerWidth - 60, ev.clientX - dx))}px`;
        panel.style.top = `${Math.max(0, Math.min(window.innerHeight - 30, ev.clientY - dy))}px`;
      };
      const up = () => { handle.removeEventListener("pointermove", move); handle.removeEventListener("pointerup", up); };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", up);
    });
  },

  // Controls from the options and the current kind (what applies is enabled).
  syncControls() {
    const panel = document.getElementById("tsaPanel");
    if (!panel) return;
    panel.querySelectorAll("[data-opt]").forEach(el => {
      const v = this.opts[el.dataset.opt];
      if (el.type === "checkbox") el.checked = !!v; else el.value = String(v);
    });
    const main = document.getElementById("temporalBucketSelect"), mirror = document.getElementById("tsaTemporality");
    if (mirror.options.length !== main.options.length) mirror.innerHTML = main.innerHTML;
    mirror.value = main.value;
    const kind = this.kind(), isPeriod = TS_PERIOD_KINDS.includes(kind);
    // regroup: only coarser period kinds
    const reg = document.getElementById("tsaRegroup");
    [...reg.options].forEach(op => { op.disabled = !!op.value && !(TS_REGROUP_TO[kind] || []).includes(op.value); });
    if (this.opts.regroup && !(TS_REGROUP_TO[kind] || []).includes(this.opts.regroup)) { this.opts.regroup = ""; reg.value = ""; }
    document.getElementById("tsaRegroupFn").disabled = !this.opts.regroup;
    document.getElementById("tsaWindow").disabled = this.opts.transform !== "moving_average";
    ["tsaGaps", "tsaSpan"].forEach(id => { document.getElementById(id).disabled = !isPeriod; });
    // patterns and models: along time only; the seasonal ones need a season (months)
    const effKind = this.opts.regroup || kind, m = TS_SEASON[effKind];
    panel.querySelectorAll("[data-pattern]").forEach(b => {
      b.disabled = !isPeriod;
      b.classList.toggle("active", isPeriod && this.opts.pattern === b.dataset.pattern);
      b.setAttribute("aria-pressed", this.opts.pattern === b.dataset.pattern ? "true" : "false");
    });
    document.getElementById("tsaTrendTypeRow").hidden = this.opts.pattern !== "trend";
    const meth = document.getElementById("tsaMethod");
    meth.disabled = !isPeriod;
    [...meth.options].forEach(op => { op.disabled = !!TS_METHODS[op.value] && TS_METHODS[op.value].seasonal && !m; });
    ["tsaHorizon", "tsaLevel"].forEach(id => { document.getElementById(id).disabled = !isPeriod || !this.opts.method; });
    const note = isPeriod ? "" : t("tsa_no_forecast_seasonal");
    panel.querySelectorAll(".tsa-kind-note").forEach(el => { el.textContent = note; });
    // the tabs show which steps are in use
    const used = { view: ["regroup", "combine", "transform", "log", "chartType", "span"].some(k => this.opts[k] !== TS_DEFAULTS[k]), patterns: !!this.opts.pattern, forecast: !!this.opts.method, reference: !!(this.opts.refRate || this.opts.refFit) };
    document.getElementById("tsaRefPer").disabled = !this.opts.refRate;
    document.getElementById("tsaRefLag").disabled = !isPeriod;
    panel.querySelectorAll("[data-tab]").forEach(b => b.classList.toggle("used", !!used[b.dataset.tab]));
    document.getElementById("tsaOpenBtn").classList.toggle("active", this.active());
  },

  rerender() {
    if (typeof charts !== "undefined") charts.rerenderTimeseries();
  },

  // Called by the chart after each draw of the Time Series.
  afterRender(refValues) {
    this.refValues = refValues || null;
    document.getElementById("tsaOpenBtn")?.classList.toggle("active", this.active());
    if (!document.getElementById("tsaPanel")?.hidden) { this.syncControls(); this.renderResults(); this.keepInView(); }
  },

  // ---------------- Results ----------------

  _f: (x, d = 2) => (x == null || !Number.isFinite(x) ? "-" : Number(x).toLocaleString(undefined, { maximumFractionDigits: d })),
  // three significant digits, very small numbers in scientific notation
  _g: (x) => (x == null || !Number.isFinite(x) ? "-" : x !== 0 && Math.abs(x) < 1e-4 ? Number(x).toExponential(2) : Number(x).toLocaleString(undefined, { maximumSignificantDigits: 3 })),
  _esc: (x) => String(x).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])),
  _row(k, v, title = "") {
    return `<tr${title ? ` title="${this._esc(title)}"` : ""}><th>${this._esc(t(k))}</th><td>${v}</td></tr>`;
  },
  _p: (p) => (p == null ? "-" : p < 0.001 ? "< 0.001" : p.toFixed(3)),
  _verdict(cls, text) { return `<p class="tsa-verdict tsa-verdict--${cls}">${this._esc(text)}</p>`; },

  renderResults() {
    this.renderSummary();
    this.renderPattern();
    this.renderForecast();
    this.renderReference();
  },
  // kept under its old name for callers that only know the statistics
  renderStats() { this.renderResults(); },

  renderSummary() {
    const box = document.getElementById("tsaStats");
    if (!box) return;
    const s = this.last && this.last.stats;
    if (!s) { box.textContent = t("tsa_no_data"); return; }
    const f = this._f, esc = this._esc;
    const rows = [
      this._row("tsa_s_n", f(s.n, 0)), this._row("tsa_s_total", f(s.total)), this._row("tsa_s_mean", f(s.mean)),
      this._row("tsa_s_median", f(s.median)), this._row("tsa_s_sd", f(s.sd)), this._row("tsa_s_cv", `${f(s.cv, 1)}%`),
      this._row("tsa_s_zeros", `${f(s.zeros, 1)}%`),
      this._row("tsa_s_max", `${f(s.max[1])} <span class="tsa-dim">(${esc(s.max[0])})</span>`),
      this._row("tsa_s_min", `${f(s.min[1])} <span class="tsa-dim">(${esc(s.min[0])})</span>`),
    ];
    const corr = this.correlation(this.refValues);
    if (corr) rows.push(this._row("tsa_s_corr", `r ${f(corr.pearson, 3)} · ρ ${f(corr.spearman, 3)} <span class="tsa-dim">n ${corr.n}</span>`, t("tsa_s_corr_t")));
    let html = `<table class="tsa-table">${rows.join("")}</table>`;
    if (s.top.length) {
      html += `<div class="tsa-sub" title="${esc(t("tsa_top_t"))}">${esc(t("tsa_top"))}</div><table class="tsa-table">`
        + `<tr><th>${esc(t("tsa_period"))}</th><td class="tsa-h">${esc(t("tsa_value"))}</td><td class="tsa-h">${esc(t("tsa_return"))}</td></tr>`
        + s.top.map(([l, x, rp]) => `<tr><th>${esc(l)}</th><td>${f(x)}</td><td>${f(rp, 1)}</td></tr>`).join("") + "</table>";
    }
    box.innerHTML = html;
  },

  renderPattern() {
    const box = document.getElementById("tsaPatternOut");
    if (!box) return;
    const p = this.last && this.last.pattern;
    if (!this.last || !this.last.stats) { box.textContent = t("tsa_no_data"); return; }
    if (!p) { box.textContent = ""; return; }
    if (p.short) { box.textContent = t("tsa_p_short"); return; }
    const f = this._f, esc = this._esc;
    // what the series is made of: always shown, the chosen pattern highlighted
    const part = { trend: "trend", seasonality: "seasonal", cyclical: "cycle", noise: "noise" };
    let html = `<div class="tsa-sub" title="${esc(t("tsa_p_share_t"))}">${esc(t("tsa_p_share"))}</div><div class="tsa-shares">`
      + Object.entries(part).map(([key, comp]) => `<div class="tsa-share${p.type === key ? " on" : ""}"><span>${esc(t(`tsa_p_${key}`))}</span>`
        + `<i style="width:${Math.max(0, Math.min(100, p.share[comp])).toFixed(1)}%"></i><b>${f(p.share[comp], 0)}%</b></div>`).join("") + "</div>";
    if (!p.type) { box.innerHTML = html + `<p class="tsa-note">${esc(t("tsa_p_pick"))}</p>`; return; }
    html += `<div class="tsa-sub">${esc(t(`tsa_p_${p.type}`))}</div>`;
    const rows = [];
    if (p.type === "trend") {
      const sig = p.mk && p.mk.p < 0.05;
      html += this._verdict(sig ? "yes" : "no", sig ? t(p.mk.z > 0 ? "tsa_v_trend_up" : "tsa_v_trend_down") : t("tsa_v_trend_none"));
      rows.push(this._row("tsa_s_slope", `${f(p.fit.b)} <span class="tsa-dim">R² ${f(p.fit.r2, 3)}</span>`, t("tsa_s_slope_t")));
      if (p.mk) {
        rows.push(this._row("tsa_s_mk", `Z ${f(p.mk.z)} · p ${this._p(p.mk.p)}`, t("tsa_s_mk_t")));
        if (p.mk.sen != null) rows.push(this._row("tsa_s_sen", f(p.mk.sen), t("tsa_s_sen_t")));
      }
      rows.push(this._row("tsa_r_fitted", `${f(p.from)} → ${f(p.to)}${p.change == null ? "" : ` <span class="tsa-dim">(${p.change > 0 ? "+" : ""}${f(p.change, 0)}%)</span>`}`, t("tsa_r_fitted_t")));
    } else if (p.type === "seasonality") {
      if (!p.hasSeason) { box.innerHTML = html + this._verdict("na", t(p.m ? "tsa_v_season_short" : "tsa_v_season_need")); return; }
      const cls = p.strength >= 0.64 ? "yes" : p.strength >= 0.4 ? "mid" : "no";
      html += this._verdict(cls, t(`tsa_v_season_${cls}`));
      // the season's positions: calendar months, or the 72 pentads of the year (six a month)
      const lang = typeof currentLang !== "undefined" ? currentLang : undefined;
      const monthName = (i) => new Intl.DateTimeFormat(lang, { month: "short", timeZone: "UTC" }).format(new Date(Date.UTC(2001, i, 1)));
      const pentads = p.m === 72;
      const names = Array.from({ length: p.m }, (_, i) => {
        if (!pentads) return monthName(i);
        const d0 = (i % 6) * 5 + 1;
        return `P${String(i + 1).padStart(2, "0")} (${d0}-${i % 6 === 5 ? t("tsa_month_end") : d0 + 4} ${monthName(Math.floor(i / 6))})`;
      });
      const tick = (i) => (!pentads ? monthName(i).slice(0, 1).toUpperCase() : i % 6 === 0 ? monthName(i / 6).slice(0, 1).toUpperCase() : "");
      const unit = pentads ? "_pentad" : "";
      rows.push(this._row("tsa_r_strength", f(p.strength, 2), t("tsa_r_strength_t")));
      rows.push(this._row(`tsa_r_acf_season${unit}`, f(p.acf, 2), t("tsa_r_acf_season_t")));
      rows.push(this._row(`tsa_r_peak${unit}`, `${esc(names[p.peak])} <span class="tsa-dim">+${f(p.index[p.peak])}</span>`));
      rows.push(this._row(`tsa_r_trough${unit}`, `${esc(names[p.trough])} <span class="tsa-dim">${f(p.index[p.trough])}</span>`));
      const span = Math.max(...p.index.map(Math.abs)) || 1;
      html += `<table class="tsa-table">${rows.join("")}</table><div class="tsa-sub" title="${esc(t("tsa_r_index_t"))}">${esc(t("tsa_r_index"))}</div><div class="tsa-season${pentads ? " tsa-season-dense" : ""}">`
        + p.index.map((v, i) => `<div title="${esc(names[i])}: ${f(v)}"><i class="${v >= 0 ? "up" : "down"}" style="height:${(46 * Math.abs(v) / span).toFixed(1)}%"></i><span>${esc(tick(i))}</span></div>`).join("") + "</div>";
      box.innerHTML = html;
      return;
    } else if (p.type === "cyclical") {
      const d = p.dominant, sig = d && d.p < 0.05;
      html += this._verdict(!d ? "na" : sig ? "yes" : "no", !d ? t("tsa_v_cycle_short") : sig ? t("tsa_v_cycle_yes").replace("{n}", f(d.period, 1)) : t("tsa_v_cycle_no"));
      if (d) {
        rows.push(this._row("tsa_r_cycle_period", `${f(d.period, 1)} ${esc(t("tsa_periods"))}`, t("tsa_r_cycle_period_t")));
        rows.push(this._row("tsa_r_cycle_power", `${f(d.share, 0)}% <span class="tsa-dim">p ${this._p(d.p)}</span>`, t("tsa_r_cycle_power_t")));
      }
      rows.push(this._row("tsa_r_cycle_amp", f(p.amplitude), t("tsa_r_cycle_amp_t")));
      rows.push(this._row("tsa_r_cycle_window", `${p.window} ${esc(t("tsa_periods"))}`));
      html += `<table class="tsa-table">${rows.join("")}</table>`;
      if (p.turns.length) {
        html += `<div class="tsa-sub">${esc(t("tsa_r_turns"))}</div><table class="tsa-table">`
          + p.turns.map(([l, kind, v]) => `<tr><th>${esc(l)}</th><td>${esc(t(`tsa_r_${kind}_word`))}</td><td class="tsa-dim">${v > 0 ? "+" : ""}${f(v)}</td></tr>`).join("") + "</table>";
      }
      box.innerHTML = html;
      return;
    } else if (p.type === "noise") {
      const white = p.lb && p.lb.p >= 0.05;
      html += this._verdict(!p.lb ? "na" : white ? "yes" : "no", !p.lb ? t("tsa_p_short") : t(white ? "tsa_v_noise_white" : "tsa_v_noise_structure"));
      rows.push(this._row("tsa_r_noise_sd", f(p.sd), t("tsa_r_noise_sd_t")));
      rows.push(this._row("tsa_r_noise_share", `${f(p.share.noise, 0)}%`));
      rows.push(this._row("tsa_r_noise_r1", f(p.r1, 2), t("tsa_r_noise_r1_t")));
      if (p.lb) rows.push(this._row("tsa_r_noise_lb", `Q ${f(p.lb.q)} <span class="tsa-dim">${p.lb.lags} lags · p ${this._p(p.lb.p)}</span>`, t("tsa_r_noise_lb_t")));
      rows.push(this._row("tsa_r_noise_out", f(p.outlierCount, 0), t("tsa_r_noise_out_t")));
      html += `<table class="tsa-table">${rows.join("")}</table>`;
      if (p.outliers.length) {
        html += `<div class="tsa-sub">${esc(t("tsa_anomalies"))}</div><table class="tsa-table">`
          + `<tr><th>${esc(t("tsa_period"))}</th><td class="tsa-h">${esc(t("tsa_value"))}</td><td class="tsa-h">${esc(t("tsa_r_residual"))}</td></tr>`
          + p.outliers.map(([l, v, r]) => `<tr><th>${esc(l)}</th><td>${f(v)}</td><td class="tsa-dim">${r > 0 ? "+" : ""}${f(r)}</td></tr>`).join("") + "</table>";
      }
      box.innerHTML = html;
      return;
    } else if (p.type === "stationarity") {
      const lv = p.level;
      if (!lv) { box.innerHTML = html + this._verdict("na", t("tsa_v_stat_short")); return; }
      const cls = { yes: "yes", no: "no", unclear: "mid" }[lv.verdict];
      let text = t(`tsa_v_stat_${lv.verdict}`);
      if (lv.verdict !== "yes" && p.diff && p.diff.verdict === "yes") text += " " + t("tsa_v_stat_diff");
      html += this._verdict(cls, text);
      const test = (key, r, titleKey) => this._row(key, `${f(r.stat, 3)} <span class="tsa-dim">5%: ${f(r.crit[5], 3)} · ${esc(t(r.stationary ? "tsa_r_stationary" : "tsa_r_not_stationary"))}</span>`, t(titleKey));
      rows.push(test("tsa_r_adf", lv.adf, "tsa_r_adf_t"), test("tsa_r_kpss", lv.kpss, "tsa_r_kpss_t"));
      if (p.diff) rows.push(test("tsa_r_adf_diff", p.diff.adf, "tsa_r_adf_diff_t"));
      rows.push(this._row("tsa_r_half_mean", `${f(p.halves.mean[0])} → ${f(p.halves.mean[1])}`, t("tsa_r_half_t")));
      rows.push(this._row("tsa_r_half_sd", `${f(p.halves.sd[0])} → ${f(p.halves.sd[1])}`, t("tsa_r_half_t")));
    }
    box.innerHTML = html + `<table class="tsa-table">${rows.join("")}</table>`;
  },

  renderForecast() {
    const box = document.getElementById("tsaForecastOut");
    if (!box) return;
    const L = this.last;
    if (!L || !L.stats) { box.textContent = t("tsa_no_data"); return; }
    const f = this._f, esc = this._esc;
    let html = "";
    if (this.opts.method === "auto" && L.canForecast) html += `<p class="tsa-note">${esc(t("tsa_auto_chose"))} <b>${esc(t(`tsa_m_${L.methodKey}`))}</b></p>`;
    const fc = (L.extra || []).filter(e => e.kind === "forecast");
    if (fc.length === 1) {
      const lo = L.extra.find(e => e.kind === "lower" && e.of === fc[0].of), hi = L.extra.find(e => e.kind === "upper" && e.of === fc[0].of);
      const H = L.history;
      html += `<div class="tsa-sub">${esc(t("tsa_forecast"))}</div><table class="tsa-table">`
        + `<tr><th>${esc(t("tsa_period"))}</th><td class="tsa-h">${esc(t("tsa_value"))}</td><td class="tsa-h">${this.opts.level}%</td></tr>`
        + L.labels.slice(H).map((l, i) => `<tr><th>${esc(l)}</th><td>${f(fc[0].data[H + i])}</td><td class="tsa-dim">${f(lo.data[H + i])} – ${f(hi.data[H + i])}</td></tr>`).join("")
        + "</table>";
    } else if (fc.length > 1) {
      html += `<p class="tsa-note">${esc(t("tsa_fc_many"))}</p>`;
    }
    const bt = L.backtest;
    if (bt) {
      html += `<div class="tsa-sub" title="${esc(t("tsa_backtest_t"))}">${esc(t("tsa_backtest").replace("{n}", bt.n))}</div><table class="tsa-table">`
        + `<tr><th></th><td class="tsa-h">RMSE</td><td class="tsa-h">MAE</td></tr>`
        + bt.rows.slice().sort((a, b) => a.rmse - b.rmse).map(b => `<tr class="${b.method === bt.best ? "tsa-best" : ""}${b.method === L.methodKey ? " tsa-used" : ""}"><th>${esc(t(`tsa_m_${b.method}`))}</th><td>${f(b.rmse)}</td><td>${f(b.mae)}</td></tr>`).join("") + "</table>";
    }
    box.innerHTML = html;
  },

  // The Reference step: how the analysed series and the reference move together.
  renderReference() {
    const box = document.getElementById("tsaRefOut");
    if (!box) return;
    const L = this.last, f = this._f, esc = this._esc;
    const has = typeof currentReference === "function" && !!currentReference();
    const controls = document.getElementById("tsaRefControls");
    if (controls) controls.disabled = !(L && L.ref);
    if (!L || !L.stats) { box.textContent = t("tsa_no_data"); return; }
    if (!L.ref) { box.innerHTML = this._verdict("na", t(has ? "tsa_ref_no_values" : "tsa_ref_none")); return; }
    const R = L.relation;
    let html = `<p class="tsa-note">${esc(t("tsa_ref_with"))} <b>${esc(L.refLabel)}</b>${L.refCount > 1 ? ` · ${esc(t("tsa_ref_first").replace("{n}", L.refCount))}` : ""}${L.rated ? ` · ${esc(t("tsa_ref_rated"))}` : ""}</p>`;
    if (!R) { box.innerHTML = html + this._verdict("na", t("tsa_ref_short")); return; }
    // related when the straight-line or the rank correlation says so (loss series are skewed)
    const related = (x) => !!x && ((x.p != null && x.p < 0.05) || (x.ps != null && x.ps < 0.05));
    const c = R[R.basis] || R.level, sig = related(c);
    const sign = c.p != null && c.p < 0.05 ? c.pearson : c.spearman;
    let text = sig ? t(sign > 0 ? "tsa_v_ref_pos" : "tsa_v_ref_neg") : t("tsa_v_ref_none");
    if (R.basis === "level" && sig && !related(R.diff)) text += " " + t("tsa_v_ref_spurious");
    html += this._verdict(sig ? "yes" : "no", text);
    const crow = (key, x, title) => (x ? this._row(key, `r ${f(x.pearson, 3)} <span class="tsa-dim">p ${this._p(x.p)}</span> · ρ ${f(x.spearman, 3)} <span class="tsa-dim">p ${this._p(x.ps)} · n ${x.n}</span>`, t(title)) : "");
    html += `<table class="tsa-table">${crow("tsa_ref_c_level", R.level, "tsa_ref_c_level_t")}${crow("tsa_ref_c_diff", R.diff, "tsa_ref_c_diff_t")}</table>`;
    if (R.ccf) {
      const b = R.best, lead = R.lead, edge = R.ccf[0].lag;
      html += `<div class="tsa-sub" title="${esc(t("tsa_ref_ccf_t"))}">${esc(t("tsa_ref_ccf"))} (${esc(t(`tsa_ref_b_${R.basis}`))})</div><div class="tsa-season tsa-ccf">`
        + R.ccf.map(x => `<div title="${x.lag > 0 ? "+" : ""}${x.lag}: ${f(x.r, 3)}"><i class="${(x.r || 0) >= 0 ? "up" : "down"}${(x.z || 0) > 1.96 ? " sig" : ""}" style="height:${(46 * Math.min(1, Math.abs(x.r || 0))).toFixed(1)}%"></i><span>${x.lag === 0 || x.lag === edge || x.lag === -edge ? x.lag : ""}</span></div>`).join("") + "</div>";
      html += this._verdict(lead ? "yes" : "na", !lead ? t("tsa_v_lag_none")
        : t(b.lag > 0 ? "tsa_v_lag_ref" : b.lag < 0 ? "tsa_v_lag_series" : "tsa_v_lag_same").replace("{n}", Math.abs(b.lag)).replace("{r}", f(b.r, 2)));
    }
    const g = R.regression;
    if (g) {
      html += `<div class="tsa-sub" title="${esc(t("tsa_ref_reg_t"))}">${esc(t("tsa_ref_reg"))}</div><table class="tsa-table">`
        + this._row("tsa_ref_slope", `${this._g(g.slope)} <span class="tsa-dim">p ${this._p(g.p)}</span>`, t("tsa_ref_slope_t"))
        + this._row("tsa_ref_r2", `${f(100 * g.r2, 0)}%`, t("tsa_ref_r2_t"))
        + (g.elasticity != null ? this._row("tsa_ref_elast", f(g.elasticity, 2), t("tsa_ref_elast_t")) : "")
        + (g.dw != null && L.isPeriod ? this._row("tsa_ref_dw", `${f(g.dw, 2)} <span class="tsa-dim">${esc(t(g.dw < 1.5 || g.dw > 2.5 ? "tsa_ref_dw_bad" : "tsa_ref_dw_ok"))}</span>`, t("tsa_ref_dw_t")) : "")
        + "</table>";
    }
    if (R.granger && (R.granger.refToSeries || R.granger.seriesToRef)) {
      const gr = (key, x) => (x ? this._row(key, `F ${f(x.F, 2)} <span class="tsa-dim">p ${this._p(x.p)} · ${x.lags} ${esc(t("tsa_periods"))}</span>${x.p != null && x.p < 0.05 ? " ✓" : ""}`, t("tsa_ref_granger_t")) : "");
      html += `<div class="tsa-sub" title="${esc(t("tsa_ref_granger_t"))}">${esc(t("tsa_ref_granger"))}</div><table class="tsa-table">`
        + gr("tsa_ref_g_ref", R.granger.refToSeries) + gr("tsa_ref_g_series", R.granger.seriesToRef) + "</table>";
    }
    box.innerHTML = html;
  },

  // What the chart shows (series, reference, pattern lines, forecasts) as a CSV file.
  exportCsv() {
    const chart = typeof charts !== "undefined" && charts.charts.chartTimeseries;
    if (!chart) return;
    const ds = chart.data.datasets;
    const q = (x) => `"${String(x).replace(/"/g, '""')}"`;
    const lines = [[t("tsa_period"), ...ds.map(d => d.label)].map(q).join(",")];
    chart.data.labels.forEach((l, i) => lines.push([q(l), ...ds.map(d => (d.data[i] == null ? "" : d.data[i]))].join(",")));
    const blob = new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `time_series_${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  },
};

document.addEventListener("DOMContentLoaded", () => TsAnalysis.init());
