/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: Spatial analysis of the query's geography (the map's units and
 * their values), in the browser, without querying again. A floating window in
 * three steps: Proximity (straight-line and network distances from one unit),
 * Weights (contiguity, nearest neighbours, distance band, inverse distance)
 * and Correlation (Moran's I, Geary's C, Getis-Ord G; local Moran clusters and
 * Gi* hot spots). While the window is open the result is drawn on the map
 * and / or in the By Geography graph; closing it puts both back.
 * With a reference variable on the map (refvar.js) the three steps can read,
 * instead of the target: the reference, the target per reference (a rate) or
 * the target net of the reference (regression residual); and the Correlation
 * step adds the relation between the two (correlation, regression, Moran's I
 * of its residuals) and the bivariate Moran's I with its local clusters (a
 * unit's variable against its neighbours' other variable).
 * No road network is stored: "network" distances run over the network of
 * neighbouring units (centroid to centroid, crossing shared borders).
 */

// Geometries arrive simplified (0.0005 degrees, api.js geometries()), each unit on
// its own, so a shared border is two lines up to twice that apart: borders closer
// than SP_TOL are in contact. A contact longer than SP_ROOK is a shared border
// (rook); shorter, the units only meet at a corner (queen only).
const SP_TOL = 0.0012;
const SP_ROOK = 4 * SP_TOL;
const SP_PERMS = 999;

const SP_DEFAULTS = {
  onMap: true, onChart: true,
  measure: "euclid",           // euclid | network | steps
  wtype: "queen", k: 5, band: 0, power: 1, rowstd: true, wchart: "hist",
  transform: "none", local: "moran", alpha: 0.05,
  // with a reference variable: what is analysed (value | ref | rate | resid), the rate's
  // multiplier, and the bivariate statistics (the variable against the neighbours' other one)
  svar: "value", per: 1, bivar: false,
};

// "No data" (none) is white, as on the main map (map.js NO_DATA_COLOR), and no other class is near white
const SP_COLORS = {
  HH: "#d7191c", LL: "#2c7bb6", HL: "#f4a6a0", LH: "#a6cfe3", ns: "#d9d9d9", none: "#ffffff",
  hot: ["#fcae91", "#fb6a4a", "#cb181d"], cold: ["#bdd7e7", "#6baed6", "#2171b5"],
  nbr: ["#b3382c", "#d9f0d3", "#bae4b3", "#74c476", "#238b45"], sel: "#ff9800",
};

const SpMath = {
  haversine(a, b) {
    const r = Math.PI / 180, dLat = (b[1] - a[1]) * r, dLon = (b[0] - a[0]) * r;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin(dLon / 2) ** 2;
    return 2 * 6371.0088 * Math.asin(Math.min(1, Math.sqrt(h)));
  },
  // standard normal distribution function, and the two-sided p of a z
  pnorm(z) {
    const k = 1 / (1 + 0.2316419 * Math.abs(z)), d = 0.3989422804 * Math.exp(-z * z / 2);
    const p = d * k * (0.31938153 + k * (-0.356563782 + k * (1.781477937 + k * (-1.821255978 + k * 1.330274429))));
    return z > 0 ? 1 - p : p;
  },
  p2: (z) => 2 * (1 - SpMath.pnorm(Math.abs(z))),
  // seeded generator (mulberry32): the permutation tests give the same answer each time
  rng(seed) {
    let a = seed >>> 0;
    return () => { a = (a + 0x6D2B79F5) >>> 0; let x = a; x = Math.imul(x ^ (x >>> 15), x | 1); x ^= x + Math.imul(x ^ (x >>> 7), x | 61); return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
  },
  mean: (v) => v.reduce((s, x) => s + x, 0) / v.length,
  median(v) { const s = [...v].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; },
  ranks(v) {
    const idx = v.map((x, i) => i).sort((a, b) => v[a] - v[b]), r = new Array(v.length);
    for (let i = 0; i < idx.length;) {
      let j = i; while (j + 1 < idx.length && v[idx[j + 1]] === v[idx[i]]) j++;
      for (let k = i; k <= j; k++) r[idx[k]] = (i + j) / 2 + 1;
      i = j + 1;
    }
    return r;
  },
  pearson(a, b) {
    const ma = SpMath.mean(a), mb = SpMath.mean(b); let sab = 0, saa = 0, sbb = 0;
    for (let i = 0; i < a.length; i++) { sab += (a[i] - ma) * (b[i] - mb); saa += (a[i] - ma) ** 2; sbb += (b[i] - mb) ** 2; }
    return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : null;
  },
  spearman: (a, b) => SpMath.pearson(SpMath.ranks(a), SpMath.ranks(b)),
  // p of a correlation r over n pairs (t statistic, normal approximation)
  corrP(r, n) { return r == null || n < 4 || Math.abs(r) >= 1 ? null : SpMath.p2(r * Math.sqrt((n - 2) / (1 - r * r))); },
};

// ---------------- Geometry: units, centroids, contacts between borders ----------------

const SpGeo = {
  // The map's features as units of ONE admin level (the most common guuid length: a
  // leaf-level map also carries records filed at a higher level, whose polygon covers
  // its children). Coordinates in degrees; rings also flattened on a local plane.
  // need: "" (every unit with a value), "ref" (only those with a reference value too)
  // or "pos" (a reference above 0, for rates). -> {units, dropped, noref}
  units(features, need = "") {
    const raw = [];
    features.forEach(f => {
      const v = Number(f.get("__value")), id = f.get("geo_id"), g = f.getGeometry();
      if (!id || f.get("__value") == null || !Number.isFinite(v) || !g) return;
      const ll = g.clone().transform("EPSG:3857", "EPSG:4326"), type = ll.getType();
      const polys = type === "Polygon" ? [ll.getCoordinates()] : type === "MultiPolygon" ? ll.getCoordinates() : [];
      let c = type === "Point" ? ll.getCoordinates().slice(0, 2) : SpGeo.centroid(polys);
      if (!c) { const e = ll.getExtent(); c = [(e[0] + e[2]) / 2, (e[1] + e[3]) / 2]; }
      if (!Number.isFinite(c[0]) || !Number.isFinite(c[1])) return;
      const rv = f.get("__ref"), r = rv == null || !Number.isFinite(Number(rv)) ? null : Number(rv);
      raw.push({ id, name: f.get("geo_name") || id, v, v0: v, r, c, polys });
    });
    const count = {};
    raw.forEach(u => { count[u.id.length] = (count[u.id.length] || 0) + 1; });
    const level = Number(Object.keys(count).sort((a, b) => count[b] - count[a])[0]);
    const atLevel = raw.filter(u => u.id.length === level);
    const units = atLevel.filter(u => (need === "pos" ? u.r > 0 : need === "ref" ? u.r != null : true));
    const noref = atLevel.length - units.length;
    const kx = Math.cos((units.length ? SpMath.mean(units.map(u => u.c[1])) : 0) * Math.PI / 180);
    units.forEach((u, i) => {
      u.i = i;
      u.rings = [];
      u.bb = [Infinity, Infinity, -Infinity, -Infinity];
      u.polys.forEach(p => p.forEach(ring => {
        const a = new Float64Array(ring.length * 2);
        ring.forEach((pt, k) => {
          const x = pt[0] * kx, y = pt[1];
          a[2 * k] = x; a[2 * k + 1] = y;
          if (x < u.bb[0]) u.bb[0] = x; if (y < u.bb[1]) u.bb[1] = y; if (x > u.bb[2]) u.bb[2] = x; if (y > u.bb[3]) u.bb[3] = y;
        });
        u.rings.push(a);
      }));
      delete u.polys;
    });
    return { units, dropped: raw.length - atLevel.length, noref };
  },

  // area-weighted centroid of the outer rings
  centroid(polys) {
    let A = 0, cx = 0, cy = 0;
    polys.forEach(p => {
      const r = p[0]; if (!r || r.length < 4) return;
      let a = 0, x = 0, y = 0;
      for (let k = 0; k < r.length - 1; k++) {
        const cr = r[k][0] * r[k + 1][1] - r[k + 1][0] * r[k][1];
        a += cr; x += (r[k][0] + r[k + 1][0]) * cr; y += (r[k][1] + r[k + 1][1]) * cr;
      }
      if (!a) return;
      const w = Math.abs(a / 2);
      A += w; cx += w * x / (3 * a); cy += w * y / (3 * a);
    });
    return A > 0 ? [cx / A, cy / A] : null;
  },

  // Pairs of units whose borders are in contact: Map "i,j" (i < j) -> length of the contact.
  contiguity(units) {
    const tol = SP_TOL, out = new Map();
    const order = units.filter(u => u.rings.length).sort((a, b) => a.bb[0] - b.bb[0]);
    for (let a = 0; a < order.length; a++) {
      const A = order[a];
      for (let b = a + 1; b < order.length; b++) {
        const B = order[b];
        if (B.bb[0] > A.bb[2] + tol) break;
        if (B.bb[1] > A.bb[3] + tol || B.bb[3] < A.bb[1] - tol) continue;
        const e = SpGeo.contact(A, B, tol);
        if (e != null) out.set(A.i < B.i ? `${A.i},${B.i}` : `${B.i},${A.i}`, e);
      }
    }
    return out;
  },

  contact(A, B, tol) {
    const box = [Math.max(A.bb[0], B.bb[0]) - tol, Math.max(A.bb[1], B.bb[1]) - tol, Math.min(A.bb[2], B.bb[2]) + tol, Math.min(A.bb[3], B.bb[3]) + tol];
    const close = [];
    SpGeo.near(A, B, box, tol, close);
    SpGeo.near(B, A, box, tol, close);
    if (!close.length) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let k = 0; k < close.length; k += 2) {
      if (close[k] < x0) x0 = close[k]; if (close[k] > x1) x1 = close[k];
      if (close[k + 1] < y0) y0 = close[k + 1]; if (close[k + 1] > y1) y1 = close[k + 1];
    }
    return Math.hypot(x1 - x0, y1 - y0);
  },

  // vertices of P within tol of S's border (both cut to the box the two units share)
  near(P, S, box, tol, out) {
    const segs = [];
    for (const r of S.rings) {
      for (let k = 0; k + 3 < r.length; k += 2) {
        const x1 = r[k], y1 = r[k + 1], x2 = r[k + 2], y2 = r[k + 3];
        if ((x1 < box[0] && x2 < box[0]) || (x1 > box[2] && x2 > box[2]) || (y1 < box[1] && y2 < box[1]) || (y1 > box[3] && y2 > box[3])) continue;
        segs.push(x1, y1, x2, y2);
      }
    }
    if (!segs.length) return;
    const t2 = tol * tol;
    for (const r of P.rings) {
      for (let k = 0; k + 1 < r.length; k += 2) {
        const x = r[k], y = r[k + 1];
        if (x < box[0] || x > box[2] || y < box[1] || y > box[3]) continue;
        for (let s = 0; s < segs.length; s += 4) {
          const ax = segs[s], ay = segs[s + 1], dx = segs[s + 2] - ax, dy = segs[s + 3] - ay, l2 = dx * dx + dy * dy;
          let q = l2 ? ((x - ax) * dx + (y - ay) * dy) / l2 : 0;
          q = q < 0 ? 0 : q > 1 ? 1 : q;
          const ex = x - ax - q * dx, ey = y - ay - q * dy;
          if (ex * ex + ey * ey <= t2) { out.push(x, y); break; }
        }
      }
    }
  },
};

// ---------------- Weights and the statistics that read them ----------------

const SpStats = {
  // Neighbour lists nb[i] = [{j, w}] for one kind of spatial weights.
  // o: {wtype, k, band (km, 0 = automatic), power, rowstd}; ctx: {units, contig, dist(i, j)}.
  weights(o, ctx) {
    const n = ctx.units.length, nb = Array.from({ length: n }, () => []);
    let band = null;
    if (o.wtype === "queen" || o.wtype === "rook") {
      ctx.contig.forEach((len, key) => {
        if (o.wtype === "rook" && len < SP_ROOK) return;
        const [i, j] = key.split(",").map(Number);
        nb[i].push({ j, w: 1 }); nb[j].push({ j: i, w: 1 });
      });
    } else if (o.wtype === "knn") {
      const k = Math.max(1, Math.min(n - 1, Math.round(o.k) || 5));
      for (let i = 0; i < n; i++) {
        const others = [];
        for (let j = 0; j < n; j++) if (j !== i) others.push(j);
        others.sort((a, b) => ctx.dist(i, a) - ctx.dist(i, b));
        others.slice(0, k).forEach(j => nb[i].push({ j, w: 1 }));
      }
    } else {
      // distance band; automatic = the shortest band that leaves no unit without a neighbour
      band = Number(o.band) > 0 ? Number(o.band) : SpStats.autoBand(ctx);
      const p = Math.max(0.1, Number(o.power) || 1);
      for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
        if (i === j) continue;
        const d = ctx.dist(i, j);
        if (d <= band) nb[i].push({ j, w: o.wtype === "idw" ? 1 / Math.max(d, 0.001) ** p : 1 });
      }
    }
    const raw = nb.map(l => l.map(e => ({ ...e })));
    if (o.rowstd) nb.forEach(l => { const s = l.reduce((a, e) => a + e.w, 0); if (s > 0) l.forEach(e => { e.w /= s; }); });
    return { nb, raw, band, type: o.wtype, rowstd: !!o.rowstd };
  },

  autoBand(ctx) {
    const n = ctx.units.length; let band = 0;
    for (let i = 0; i < n; i++) {
      let m = Infinity;
      for (let j = 0; j < n; j++) if (j !== i) { const d = ctx.dist(i, j); if (d < m) m = d; }
      if (Number.isFinite(m) && m > band) band = m;
    }
    return band * 1.0001;
  },

  // What the weights look like: links, neighbours per unit, islands, connected groups.
  describe(W) {
    const n = W.nb.length, counts = W.nb.map(l => l.length);
    const links = counts.reduce((a, b) => a + b, 0);
    const has = new Set();
    W.nb.forEach((l, i) => l.forEach(e => has.add(`${i},${e.j}`)));
    let asym = 0;
    has.forEach(k => { const [i, j] = k.split(","); if (!has.has(`${j},${i}`)) asym++; });
    // connected groups, links read both ways
    const und = Array.from({ length: n }, () => []);
    W.nb.forEach((l, i) => l.forEach(e => { und[i].push(e.j); und[e.j].push(i); }));
    const comp = new Int32Array(n).fill(-1); let groups = 0;
    for (let s = 0; s < n; s++) {
      if (comp[s] >= 0) continue;
      const stack = [s]; comp[s] = groups;
      while (stack.length) { const i = stack.pop(); for (const j of und[i]) if (comp[j] < 0) { comp[j] = groups; stack.push(j); } }
      groups++;
    }
    return {
      n, links, counts, asym, groups, comp,
      density: n > 1 ? links / (n * (n - 1)) : 0,
      mean: n ? links / n : 0, min: Math.min(...counts), max: Math.max(...counts), median: SpMath.median(counts),
      islands: counts.map((c, i) => (c === 0 ? i : -1)).filter(i => i >= 0),
    };
  },

  // spatial lag: the weighted sum (mean, with row-standardised weights) of the neighbours' values
  lag: (x, nb) => nb.map(l => l.reduce((s, e) => s + e.w * x[e.j], 0)),

  _cross(z, nb) { let s = 0; for (let i = 0; i < nb.length; i++) { const l = nb[i]; let a = 0; for (let k = 0; k < l.length; k++) a += l[k].w * z[l[k].j]; s += z[i] * a; } return s; },
  _sqdiff(x, nb) { let s = 0; for (let i = 0; i < nb.length; i++) { const l = nb[i]; for (let k = 0; k < l.length; k++) s += l[k].w * (x[i] - x[l[k].j]) ** 2; } return s; },

  // Global statistics with a permutation test (the values shuffled over the units).
  global(x, W, perms = SP_PERMS) {
    const n = x.length, nb = W.nb, mean = SpMath.mean(x), z = x.map(v => v - mean);
    const m2 = z.reduce((s, v) => s + v * v, 0);
    let S0 = 0, links = 0;
    nb.forEach(l => l.forEach(e => { S0 += e.w; links++; }));
    if (n < 3 || !(m2 > 0) || !(S0 > 0)) return null;
    const sumX = x.reduce((s, v) => s + v, 0), sumX2 = x.reduce((s, v) => s + v * v, 0);
    const positive = x.every(v => v >= 0) && sumX * sumX - sumX2 > 0;
    const stat = (zz, xx) => ({
      I: (n / S0) * SpStats._cross(zz, nb) / m2,
      C: ((n - 1) / (2 * S0)) * SpStats._sqdiff(xx, nb) / m2,
      G: positive ? SpStats._cross(xx, nb) / (sumX * sumX - sumX2) : null,
    });
    const obs = stat(z, x);
    // Moran's I under randomisation (Cliff & Ord)
    const wm = new Map();
    nb.forEach((l, i) => l.forEach(e => wm.set(i * n + e.j, e.w)));
    let S1 = 0;
    wm.forEach((w, key) => { const i = Math.floor(key / n), j = key % n, back = wm.get(j * n + i); S1 += back == null ? 2 * w * w : (w + back) ** 2; });
    S1 /= 2;
    const rowS = nb.map(l => l.reduce((s, e) => s + e.w, 0)), colS = new Float64Array(n);
    nb.forEach(l => l.forEach(e => { colS[e.j] += e.w; }));
    let S2 = 0; for (let i = 0; i < n; i++) S2 += (rowS[i] + colS[i]) ** 2;
    const b2 = n * z.reduce((s, v) => s + v ** 4, 0) / (m2 * m2), EI = -1 / (n - 1);
    const varI = n > 3 ? (n * ((n * n - 3 * n + 3) * S1 - n * S2 + 3 * S0 * S0) - b2 * ((n * n - n) * S1 - 2 * n * S2 + 6 * S0 * S0)) / ((n - 1) * (n - 2) * (n - 3) * S0 * S0) - EI * EI : NaN;
    // permutations: fewer when the weights are dense
    const P = links > 400000 ? 99 : links > 60000 ? 199 : perms, rnd = SpMath.rng(20261112);
    const idx = x.map((v, i) => i), sim = { I: [], C: [], G: [] };
    for (let p = 0; p < P; p++) {
      for (let i = n - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)), tmp = idx[i]; idx[i] = idx[j]; idx[j] = tmp; }
      const xx = idx.map(i => x[i]), zz = idx.map(i => z[i]), s = stat(zz, xx);
      sim.I.push(s.I); sim.C.push(s.C); if (positive) sim.G.push(s.G);
    }
    const test = (o, s, expected) => {
      if (o == null || !s.length) return null;
      const m = SpMath.mean(s), sd = Math.sqrt(s.reduce((a, v) => a + (v - m) ** 2, 0) / Math.max(1, s.length - 1));
      const ge = s.filter(v => v >= o).length, extreme = Math.min(ge, s.length - ge);
      return { value: o, expected, z: sd > 0 ? (o - m) / sd : null, p: Math.min(1, 2 * (extreme + 1) / (s.length + 1)) };
    };
    return {
      n, perms: P, S0,
      moran: { ...test(obs.I, sim.I, EI), zr: varI > 0 ? (obs.I - EI) / Math.sqrt(varI) : null, pr: varI > 0 ? SpMath.p2((obs.I - EI) / Math.sqrt(varI)) : null },
      geary: test(obs.C, sim.C, 1),
      getis: positive ? test(obs.G, sim.G, S0 / (n * (n - 1))) : null,
    };
  },

  // Local Moran (LISA): I_i, its quadrant and a conditional permutation p for each unit.
  localMoran(x, W, perms = SP_PERMS) {
    const n = x.length, nb = W.nb, mean = SpMath.mean(x), z = x.map(v => v - mean);
    const m2 = z.reduce((s, v) => s + v * v, 0) / n;
    if (!(m2 > 0)) return null;
    const links = nb.reduce((s, l) => s + l.length, 0), P = links > 400000 ? 99 : links > 60000 ? 199 : perms;
    const rnd = SpMath.rng(11122026), pool = z.map((v, i) => i);
    return nb.map((l, i) => {
      if (!l.length) return { I: null, q: "none", p: null };
      const lag = l.reduce((s, e) => s + e.w * z[e.j], 0), I = z[i] * lag / m2;
      // the unit keeps its value; its neighbours' values are drawn from all the others
      pool[i] = pool[n - 1]; pool[n - 1] = i;
      let ge = 0;
      for (let p = 0; p < P; p++) {
        let s = 0;
        for (let k = 0; k < l.length; k++) {
          const r = k + Math.floor(rnd() * (n - 1 - k)), tmp = pool[k]; pool[k] = pool[r]; pool[r] = tmp;
          s += l[k].w * z[pool[k]];
        }
        if (z[i] * s / m2 >= I) ge++;
      }
      for (let k = 0; k < n; k++) pool[k] = k;
      const q = z[i] >= 0 ? (lag >= 0 ? "HH" : "HL") : (lag >= 0 ? "LH" : "LL");
      return { I, q, lag, p: (Math.min(ge, P - ge) + 1) / (P + 1) };
    });
  },

  // Bivariate Moran's I: each unit's x against its neighbours' y (both standardised),
  // tested by shuffling x over the units while y stays where it is.
  bivariate(x, y, W, perms = SP_PERMS) {
    const n = x.length, nb = W.nb, std = (v) => {
      const m = SpMath.mean(v), sd = Math.sqrt(v.reduce((s, a) => s + (a - m) ** 2, 0) / n);
      return sd > 0 ? v.map(a => (a - m) / sd) : null;
    };
    const zx = std(x), zy = std(y);
    let S0 = 0, links = 0;
    nb.forEach(l => l.forEach(e => { S0 += e.w; links++; }));
    if (n < 3 || !zx || !zy || !(S0 > 0)) return null;
    const lag = SpStats.lag(zy, nb);
    const stat = (z) => { let s = 0; for (let i = 0; i < n; i++) s += z[i] * lag[i]; return s / S0; };
    const obs = stat(zx), P = links > 400000 ? 99 : links > 60000 ? 199 : perms, rnd = SpMath.rng(20261113);
    const z = zx.slice(), sim = [];
    for (let p = 0; p < P; p++) {
      for (let i = n - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)), tmp = z[i]; z[i] = z[j]; z[j] = tmp; }
      sim.push(stat(z));
    }
    const m = SpMath.mean(sim), sd = Math.sqrt(sim.reduce((a, v) => a + (v - m) ** 2, 0) / Math.max(1, P - 1));
    const ge = sim.filter(v => v >= obs).length;
    return { value: obs, expected: m, z: sd > 0 ? (obs - m) / sd : null, p: Math.min(1, 2 * (Math.min(ge, P - ge) + 1) / (P + 1)), perms: P, zx, zy, lag };
  },

  // Local bivariate Moran: x of the unit times its neighbours' y; quadrants read
  // "the unit's x - the neighbours' y" (HH: high x among high y). Conditional permutations.
  localBivariate(x, y, W, perms = SP_PERMS) {
    const g = SpStats.bivariate(x, y, W, 1);
    if (!g) return null;
    const n = x.length, nb = W.nb, zx = g.zx, zy = g.zy;
    const links = nb.reduce((s, l) => s + l.length, 0), P = links > 400000 ? 99 : links > 60000 ? 199 : perms;
    const rnd = SpMath.rng(13112026), pool = zx.map((v, i) => i);
    return nb.map((l, i) => {
      if (!l.length) return { I: null, q: "none", p: null };
      const lag = l.reduce((s, e) => s + e.w * zy[e.j], 0), I = zx[i] * lag;
      pool[i] = pool[n - 1]; pool[n - 1] = i;
      let ge = 0;
      for (let p = 0; p < P; p++) {
        let s = 0;
        for (let k = 0; k < l.length; k++) {
          const r = k + Math.floor(rnd() * (n - 1 - k)), tmp = pool[k]; pool[k] = pool[r]; pool[r] = tmp;
          s += l[k].w * zy[pool[k]];
        }
        if (zx[i] * s >= I) ge++;
      }
      for (let k = 0; k < n; k++) pool[k] = k;
      const q = zx[i] >= 0 ? (lag >= 0 ? "HH" : "HL") : (lag >= 0 ? "LH" : "LL");
      return { I, q, lag, p: (Math.min(ge, P - ge) + 1) / (P + 1) };
    });
  },

  // y = a + b x over the pairs given: slope, R2, residuals
  ols(y, x) {
    const n = y.length;
    if (n < 3) return null;
    const mx = SpMath.mean(x), my = SpMath.mean(y);
    let sxx = 0, sxy = 0, syy = 0;
    for (let i = 0; i < n; i++) { sxx += (x[i] - mx) ** 2; sxy += (x[i] - mx) * (y[i] - my); syy += (y[i] - my) ** 2; }
    if (!(sxx > 0)) return null;
    const b = sxy / sxx, a = my - b * mx, res = y.map((v, i) => v - a - b * x[i]);
    const sse = res.reduce((s, e) => s + e * e, 0);
    return { a, b, n, r2: syy > 0 ? 1 - sse / syy : 0, res };
  },

  // Getis-Ord Gi*: z of each unit's neighbourhood (itself included) against the whole.
  gistar(x, W) {
    const n = x.length, mean = SpMath.mean(x), S = Math.sqrt(x.reduce((s, v) => s + v * v, 0) / n - mean * mean);
    if (!(S > 0)) return null;
    return W.raw.map((l, i) => {
      if (!l.length) return { z: null, p: null };
      const self = Math.max(...l.map(e => e.w));
      let sw = self, sw2 = self * self, swx = self * x[i];
      l.forEach(e => { sw += e.w; sw2 += e.w * e.w; swx += e.w * x[e.j]; });
      const den = S * Math.sqrt(Math.max(0, (n * sw2 - sw * sw) / (n - 1)));
      const zz = den > 0 ? (swx - mean * sw) / den : null;
      return { z: zz, p: zz == null ? null : SpMath.p2(zz) };
    });
  },

  // Shortest paths from one unit over undirected links adj[i] = [{j, len}]: km and steps.
  paths(adj, from) {
    const n = adj.length, km = new Float64Array(n).fill(Infinity), steps = new Int32Array(n).fill(-1), prev = new Int32Array(n).fill(-1), done = new Uint8Array(n);
    km[from] = 0;
    for (;;) {
      let i = -1, best = Infinity;
      for (let k = 0; k < n; k++) if (!done[k] && km[k] < best) { best = km[k]; i = k; }
      if (i < 0) break;
      done[i] = 1;
      for (const e of adj[i]) if (km[i] + e.len < km[e.j]) { km[e.j] = km[i] + e.len; prev[e.j] = i; }
    }
    const queue = [from]; steps[from] = 0;
    for (let h = 0; h < queue.length; h++) for (const e of adj[queue[h]]) if (steps[e.j] < 0) { steps[e.j] = steps[queue[h]] + 1; queue.push(e.j); }
    return { km, steps, prev };
  },
};

// ---------------- The window, the map and the graph ----------------

const SpAnalysis = {
  opts: { ...SP_DEFAULTS },
  tab: "proximity",
  sel: null,         // geo_id picked on the map or in the list (the origin, in Proximity)
  data: null,        // {units, dropped, contig, byId}
  res: null,         // the current tab's result

  _f: (x, d = 2) => (x == null || !Number.isFinite(x) ? "-" : Number(x).toLocaleString(undefined, { maximumFractionDigits: d })),
  // three significant digits, very small numbers in scientific notation
  _g: (x) => (x == null || !Number.isFinite(x) ? "-" : x !== 0 && Math.abs(x) < 1e-4 ? Number(x).toExponential(2) : Number(x).toLocaleString(undefined, { maximumSignificantDigits: 3 })),
  _p: (p) => (p == null ? "-" : p < 0.001 ? "< 0.001" : p.toFixed(3)),
  _esc: (x) => String(x).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])),
  _v(x) {
    if (this._svar() === "value") return typeof formatMetricValue === "function" ? formatMetricValue(x) : String(x);
    return x == null || !Number.isFinite(x) ? "-" : Math.abs(x) >= 1000 ? Number(x).toLocaleString(undefined, { maximumFractionDigits: 0 }) : Number(x).toLocaleString(undefined, { maximumSignificantDigits: 4 });
  },
  // The reference variable on the map (refvar.js, map.js), if any
  hasRef: () => typeof map !== "undefined" && !!map.reference,
  _refLabel: () => (typeof map !== "undefined" && map.reference ? map.reference.label : ""),
  _svar() { return this.hasRef() ? this.opts.svar : "value"; },
  _bivar() { return this.hasRef() && !!this.opts.bivar; },
  _local() { return this.res && this.res.biv ? "moran" : this.opts.local; },
  // what the three steps analyse, in words
  _varLabel(metricLabel) {
    const m = metricLabel || (typeof map !== "undefined" ? map.metricLabel : "") || "", ref = this._refLabel(), per = Number(this.opts.per) > 0 ? Number(this.opts.per) : 1;
    switch (this._svar()) {
      case "ref": return ref;
      case "rate": return `${m} ${t("spa_per").replace("{per}", per.toLocaleString())} ${ref}`;
      case "resid": return `${m} ${t("spa_net_of")} ${ref}`;
      default: return m;
    }
  },
  panel: () => document.getElementById("spaPanel"),
  isOpen() { const p = this.panel(); return !!p && !p.hidden; },

  init() {
    const panel = this.panel();
    if (!panel) return;
    ["spaOpenBtn", "spaMapBtn"].forEach(id => document.getElementById(id)?.addEventListener("click", () => (panel.hidden ? this.open() : this.close())));
    document.getElementById("spaCloseBtn").addEventListener("click", () => this.close());
    document.getElementById("spaResetBtn").addEventListener("click", () => { this.opts = { ...SP_DEFAULTS }; this.sel = null; this.run(); });
    document.getElementById("spaCsvBtn").addEventListener("click", () => this.exportCsv());
    panel.querySelectorAll("[data-tab]").forEach(b => b.addEventListener("click", () => this.showTab(b.dataset.tab)));
    panel.querySelectorAll("[data-opt]").forEach(el => el.addEventListener("change", () => {
      const key = el.dataset.opt;
      this.opts[key] = el.type === "checkbox" ? el.checked : (typeof SP_DEFAULTS[key] === "number" ? Number(el.value) || 0 : el.value);
      this.run();
    }));
    document.getElementById("spaOrigin").addEventListener("change", (e) => { this.sel = e.target.value || null; this.run(); });
    if (typeof TsAnalysis !== "undefined") TsAnalysis.dragging(panel, document.getElementById("spaHead"));
    document.getElementById("languageSelect")?.addEventListener("change", () => setTimeout(() => { if (this.isOpen()) this.run(); }, 0));
  },

  open(tab) {
    const panel = this.panel();
    panel.hidden = false;
    if (!panel.style.left) {
      // over the query panel: the map and the graphs, where the result is drawn, stay in sight
      const q = document.getElementById("filtersPanel"), r = q ? q.getBoundingClientRect() : { left: 0, top: 60 };
      panel.style.left = `${Math.max(8, r.left + 8)}px`;
      panel.style.top = `${Math.max(8, r.top + 8)}px`;
    }
    this._bindMap();
    this.showTab(tab || this.tab);
  },

  close() {
    this.panel().hidden = true;
    this.res = null;
    this._paint();
  },

  showTab(tab) {
    this.tab = tab;
    const panel = this.panel();
    panel.querySelectorAll("[data-tab]").forEach(b => { const on = b.dataset.tab === tab; b.classList.toggle("active", on); b.setAttribute("aria-selected", on ? "true" : "false"); });
    panel.querySelectorAll("[data-tab-body]").forEach(s => { s.hidden = s.dataset.tabBody !== tab; });
    this.run();
  },

  // The map drew new data (map.js render()): the units are read again when next needed.
  dataChanged() {
    this.data = null;
    if (!this.isOpen()) return;
    this.res = this._compute();
    this._sync();
    this._overlay();
    this._render();
    if (typeof charts !== "undefined") charts.rerenderGeography();
  },

  // u.v of every unit: the variable chosen (the target, the reference, the rate, the residual)
  _setVariable(d) {
    const svar = this._svar(), per = Number(this.opts.per) > 0 ? Number(this.opts.per) : 1;
    d.fit = svar === "resid" ? SpStats.ols(d.units.map(u => u.v0), d.units.map(u => u.r)) : null;
    d.units.forEach((u, i) => {
      u.v = svar === "ref" ? u.r : svar === "rate" ? (per * u.v0) / u.r : svar === "resid" && d.fit ? d.fit.res[i] : u.v0;
    });
    d.flat = svar === "resid" && !d.fit;
    d.vkey = `${svar}|${per}`;
  },

  _load() {
    const svar = this._svar(), need = svar === "rate" ? "pos" : svar !== "value" || this._bivar() ? "ref" : "";
    if (this.data && this.data.need === need) {
      if (this.data.vkey !== `${svar}|${Number(this.opts.per) > 0 ? Number(this.opts.per) : 1}`) this._setVariable(this.data);
      return this.data;
    }
    const feats = typeof map !== "undefined" ? map.vectorSource.getFeatures() : [];
    const { units, dropped, noref } = SpGeo.units(feats, need);
    const n = units.length, cache = n <= 3000 ? new Float32Array(n * n).fill(-1) : null;
    const dist = (i, j) => {
      if (!cache) return SpMath.haversine(units[i].c, units[j].c);
      const k = i < j ? i * n + j : j * n + i;
      if (cache[k] < 0) cache[k] = SpMath.haversine(units[i].c, units[j].c);
      return cache[k];
    };
    this.data = { units, dropped, noref, need, dist, contig: SpGeo.contiguity(units), byId: new Map(units.map(u => [u.id, u.i])), points: units.filter(u => !u.rings.length).length };
    this._setVariable(this.data);
    return this.data;
  },

  run() {
    if (!this.isOpen()) return;
    this.res = this._compute();
    this._sync();
    this._paint();
    this._render();
  },

  _compute() {
    const d = this._load();
    if (d.units.length < 3) return { tab: this.tab, error: t("spa_too_few") };
    if (this.sel && !d.byId.has(this.sel)) this.sel = null;
    const W = SpStats.weights(this.opts, d);
    const res = { tab: this.tab, W, desc: SpStats.describe(W) };
    if (this.tab === "proximity") Object.assign(res, this._proximity(d));
    if (this.tab === "correlation") Object.assign(res, this._correlation(d, W));
    return res;
  },

  // ---------------- Proximity ----------------

  _proximity(d) {
    const units = d.units, n = units.length;
    let o = this.sel ? d.byId.get(this.sel) : -1;
    if (o < 0 || o == null) o = units.reduce((b, u) => (u.v > units[b].v ? u.i : b), 0);   // default: the largest value
    const euclid = units.map(u => d.dist(o, u.i));
    const adj = Array.from({ length: n }, () => []);
    d.contig.forEach((len, key) => { const [i, j] = key.split(",").map(Number), km = d.dist(i, j); adj[i].push({ j, len: km }); adj[j].push({ j: i, len: km }); });
    const paths = SpStats.paths(adj, o);
    const m = this.opts.measure;
    const dv = units.map(u => (m === "euclid" ? euclid[u.i] : m === "network" ? paths.km[u.i] : (paths.steps[u.i] < 0 ? Infinity : paths.steps[u.i])));
    const reach = units.filter(u => u.i !== o && Number.isFinite(dv[u.i])).sort((a, b) => dv[a.i] - dv[b.i]);
    const dists = reach.map(u => dv[u.i]), vals = reach.map(u => u.v);
    const total = units.reduce((s, u) => s + u.v, 0), sumV = vals.reduce((s, v) => s + v, 0);
    const rho = reach.length >= 4 ? SpMath.spearman(dists, vals) : null;
    // five bands of distance, equal in width (steps: one band per step, the last open)
    const maxD = dists.length ? dists[dists.length - 1] : 0, bands = [];
    const edges = m === "steps" ? [1, 2, 3, 4, Infinity].filter((e, i) => i === 0 || e === Infinity || e <= maxD) : [1, 2, 3, 4, 5].map(k => k * (maxD / 5 || 1));
    let cum = units[o].v;
    edges.forEach((e, k) => {
      const lo = k ? edges[k - 1] : 0, last = k === edges.length - 1;
      const inb = reach.filter(u => dv[u.i] > lo && (last || dv[u.i] <= e));
      const sum = inb.reduce((s, u) => s + u.v, 0);
      cum += sum;
      bands.push({ lo, hi: last && m === "steps" ? null : e, n: inb.length, sum, cum });
    });
    const detour = reach.filter(u => Number.isFinite(paths.km[u.i]) && euclid[u.i] > 0).map(u => paths.km[u.i] / euclid[u.i]);
    return {
      origin: o, dv, euclid, paths, reach, bands, total, rho, rhoP: SpMath.corrP(rho, reach.length),
      unreachable: units.filter(u => !Number.isFinite(dv[u.i])).map(u => u.i),
      meanD: dists.length ? SpMath.mean(dists) : null, medianD: dists.length ? SpMath.median(dists) : null, maxD,
      weightedD: sumV > 0 ? reach.reduce((s, u) => s + u.v * dv[u.i], 0) / sumV : null,
      detour: detour.length ? SpMath.mean(detour) : null,
      edges,
    };
  },

  // ---------------- Correlation ----------------

  _correlation(d, W) {
    const log = this.opts.transform === "log" && d.units.every(u => u.v >= 0);
    const x = d.units.map(u => (log ? Math.log1p(u.v) : u.v));
    const mean = SpMath.mean(x), sd = Math.sqrt(x.reduce((s, v) => s + (v - mean) ** 2, 0) / x.length);
    const zs = x.map(v => (sd > 0 ? (v - mean) / sd : 0));
    // the scatterplot's lag is always the neighbours' mean
    const lagZ = W.nb.map(l => { const s = l.reduce((a, e) => a + e.w, 0); return s > 0 ? l.reduce((a, e) => a + e.w * zs[e.j], 0) / s : null; });
    const out = { x, zs, lagZ, log, global: SpStats.global(x, W), lisa: SpStats.localMoran(x, W), gi: SpStats.gistar(x, W) };
    if (!this.hasRef()) return out;
    // the relation between target and reference where both exist, and what is left of
    // the target's spatial pattern once the reference is taken out (Moran's I of the residuals)
    const both = d.units.filter(u => u.r != null);
    if (both.length >= 4) {
      const a = both.map(u => u.v0), b = both.map(u => u.r), pear = SpMath.pearson(a, b), spear = SpMath.spearman(a, b);
      const fit = SpStats.ols(a, b);
      out.rel = { n: both.length, pearson: pear, p: SpMath.corrP(pear, both.length), spearman: spear, ps: SpMath.corrP(spear, both.length), fit };
      if (fit && both.length === d.units.length) {
        const g = SpStats.global(fit.res, W, 199);
        out.rel.resid = g ? g.moran : null;
      }
    }
    // bivariate: the variable against the neighbours' other variable (the reference;
    // the target when the variable is the reference itself)
    if (this._bivar() && d.need) {
      const other = this._svar() === "ref" ? d.units.map(u => u.v0) : d.units.map(u => u.r);
      const y = log && other.every(v => v >= 0) ? other.map(v => Math.log1p(v)) : other;
      const biv = SpStats.bivariate(x, y, W);
      if (biv) {
        out.biv = biv;
        out.lisa = SpStats.localBivariate(x, y, W);
        out.zs = biv.zx;
        out.lagZ = W.nb.map((l, i) => { const s = l.reduce((acc, e) => acc + e.w, 0); return s > 0 ? biv.lag[i] / s : null; });
        out.otherLabel = this._svar() === "ref" ? (typeof map !== "undefined" ? map.metricLabel : "") : this._refLabel();
      }
    }
    return out;
  },

  // class of a unit in the local map: {key, color}
  _localClass(i) {
    const r = this.res, a = Number(this.opts.alpha) || 0.05;
    if (this._local() === "gistar") {
      const g = r.gi && r.gi[i];
      if (!g || g.z == null) return { key: "none", color: SP_COLORS.none };
      const lvl = g.p <= 0.01 ? 2 : g.p <= 0.05 ? 1 : g.p <= 0.1 ? 0 : -1;
      if (lvl < 0) return { key: "ns", color: SP_COLORS.ns };
      return g.z > 0 ? { key: `hot${lvl}`, color: SP_COLORS.hot[lvl] } : { key: `cold${lvl}`, color: SP_COLORS.cold[lvl] };
    }
    const l = r.lisa && r.lisa[i];
    if (!l || l.I == null) return { key: "none", color: SP_COLORS.none };
    return l.p <= a ? { key: l.q, color: SP_COLORS[l.q] } : { key: "ns", color: SP_COLORS.ns };
  },

  // ---------------- Map ----------------

  _bindMap() {
    if (this._layer || typeof map === "undefined") return;
    this._src = new ol.source.Vector();
    this._layer = new ol.layer.Vector({
      source: this._src, zIndex: 5,
      style: (f) => (f.get("kind") === "origin"
        ? new ol.style.Style({ image: new ol.style.Circle({ radius: 6, fill: new ol.style.Fill({ color: SP_COLORS.sel }), stroke: new ol.style.Stroke({ color: "#fff", width: 2 }) }) })
        : new ol.style.Style({ stroke: new ol.style.Stroke({ color: f.get("kind") === "path" ? SP_COLORS.sel : f.get("kind") === "sel" ? "#222222cc" : "#33333366", width: f.get("kind") === "path" ? 3 : f.get("kind") === "sel" ? 1.8 : 0.8 }) })),
    });
    this._layer.set("spatialOverlay", true);
    map.map.addLayer(this._layer);
    // a click on a unit picks it: the origin (Proximity), or the unit whose neighbours / local result are listed
    map.map.on("singleclick", (evt) => {
      if (!this.isOpen()) return;
      const f = map.map.forEachFeatureAtPixel(evt.pixel, x => x, { layerFilter: l => l === map.vectorLayer });
      const id = f && f.get("geo_id");
      if (!id || !this.data || !this.data.byId.has(id)) return;
      this.sel = this.sel === id && this.tab !== "proximity" ? null : id;
      this.run();
    });
  },

  // What the map shows while the window is open (map.js reads map.analysis).
  _paint() {
    if (typeof map === "undefined") return;
    this._overlay();
    map.vectorLayer.changed();
    map.renderLegend(map.metricLabel);
    if (typeof charts !== "undefined") charts.rerenderGeography();
  },

  _overlay() {
    const r = this.res, on = this.isOpen() && r && !r.error && this.opts.onMap;
    map.analysis = on ? { fill: (f) => this._fill(f), legend: () => this._legend(), tip: (f) => this._tip(f) } : null;
    if (!this._src) return;
    this._src.clear();
    if (!on) return;
    const u = this.data.units, pt = (i) => ol.proj.fromLonLat(u[i].c), feats = [];
    const line = (i, j, kind) => feats.push(new ol.Feature({ geometry: new ol.geom.LineString([pt(i), pt(j)]), kind }));
    const selI = this.sel ? this.data.byId.get(this.sel) : null;
    if (r.tab === "proximity") {
      feats.push(new ol.Feature({ geometry: new ol.geom.Point(pt(r.origin)), kind: "origin" }));
      // the routes to the five nearest units (network measures)
      if (this.opts.measure !== "euclid") r.reach.slice(0, 5).forEach(t0 => { for (let i = t0.i; r.paths.prev[i] >= 0; i = r.paths.prev[i]) line(i, r.paths.prev[i], "path"); });
    } else {
      const links = r.desc.links;
      // every link in the Weights step; elsewhere only the picked unit's
      if (r.tab === "weights" && links <= 20000) r.W.nb.forEach((l, i) => l.forEach(e => { if (i < e.j || !r.W.nb[e.j].some(b => b.j === i)) line(i, e.j, "link"); }));
      if (selI != null) { r.W.nb[selI].forEach(e => line(selI, e.j, "sel")); feats.push(new ol.Feature({ geometry: new ol.geom.Point(pt(selI)), kind: "origin" })); }
    }
    this._src.addFeatures(feats);
  },

  _distClass(dv) {
    const e = this.res.edges;
    if (!Number.isFinite(dv)) return -1;
    for (let k = 0; k < e.length; k++) if (dv <= e[k]) return k;
    return e.length - 1;
  },
  _distColors() {
    const n = this.res.edges.length;
    const ramp = typeof generateColorRamp === "function" ? generateColorRamp(map.baseColor, n) : ["#edf8e9", "#bae4b3", "#74c476", "#31a354", "#006d2c"];
    return [...ramp].reverse();   // the nearest, the darkest
  },
  _nbrClass: (c) => (c === 0 ? 0 : c <= 2 ? 1 : c <= 4 ? 2 : c <= 6 ? 3 : 4),

  _fill(feature) {
    const r = this.res, i = this.data ? this.data.byId.get(feature.get("geo_id")) : null;
    if (i == null) return { color: "#f4f4f4" };
    const selI = this.sel ? this.data.byId.get(this.sel) : null;
    if (r.tab === "proximity") {
      if (i === r.origin) return { color: SP_COLORS.sel, strokeColor: "#222", strokeWidth: 2 };
      const c = this._distClass(r.dv[i]);
      return { color: c < 0 ? SP_COLORS.none : this._distColors()[c] };
    }
    const hi = selI != null && (i === selI || r.W.nb[selI].some(e => e.j === i)) ? { strokeColor: "#222", strokeWidth: i === selI ? 3 : 1.8 } : {};
    if (r.tab === "weights") return { color: SP_COLORS.nbr[this._nbrClass(r.desc.counts[i])], ...hi };
    return { color: this._localClass(i).color, ...hi };
  },

  _tip(feature) {
    const r = this.res, i = this.data ? this.data.byId.get(feature.get("geo_id")) : null;
    if (i == null) return "";
    if (r.tab === "proximity") return `${t("spa_distance")}: ${this._dist(r.dv[i])}`;
    if (r.tab === "weights") return `${t("spa_neighbours")}: ${r.desc.counts[i]}`;
    if (this._local() === "gistar") { const g = r.gi && r.gi[i]; return g && g.z != null ? `Gi* z = ${this._f(g.z)} (p ${this._p(g.p)})` : ""; }
    const l = r.lisa && r.lisa[i];
    return l && l.I != null ? `${t("spa_local_i")} = ${this._f(l.I)} (p ${this._p(l.p)}) · ${t("spa_q_" + this._localClass(i).key)}` : "";
  },

  _dist(d) {
    if (!Number.isFinite(d)) return t("spa_unreachable");
    return this.opts.measure === "steps" ? `${d} ${t("spa_steps_unit")}` : `${this._f(d, d < 10 ? 1 : 0)} km`;
  },

  _legend() {
    const r = this.res, row = (color, text) => `<div class="legend-row"><span class="legend-swatch" style="background:${color}"></span><span>${this._esc(text)}</span></div>`;
    let html = "";
    if (r.tab === "proximity") {
      const cols = this._distColors(), steps = this.opts.measure === "steps";
      html = `<div class="legend-title">${this._esc(t("spa_m_" + this.opts.measure))}<br>${this._esc(this.data.units[r.origin].name)}</div>` + row(SP_COLORS.sel, t("spa_origin"));
      r.edges.forEach((e, k) => {
        const lo = k ? r.edges[k - 1] : 0;
        html += row(cols[k], steps ? (e === Infinity ? `${lo + 1}+` : String(e)) + ` ${t("spa_steps_unit")}` : `${this._f(lo, 0)} - ${this._f(e, 0)} km`);
      });
      if (r.unreachable.length) html += row(SP_COLORS.none, `${t("spa_unreachable")} (${r.unreachable.length})`);
    } else if (r.tab === "weights") {
      html = `<div class="legend-title">${this._esc(t("spa_neighbours"))}<br>${this._esc(t("spa_w_" + this.opts.wtype))}</div>`;
      ["0", "1 - 2", "3 - 4", "5 - 6", "7+"].forEach((txt, k) => { html += row(SP_COLORS.nbr[k], k === 0 ? `0 (${t("spa_islands")})` : txt); });
    } else if (this._local() === "gistar") {
      html = `<div class="legend-title">${this._esc(t("spa_l_gistar"))}</div>`;
      [["hot", 2, "99%"], ["hot", 1, "95%"], ["hot", 0, "90%"]].forEach(([k, l, c]) => { html += row(SP_COLORS[k][l], `${t("spa_hot")} ${c}`); });
      html += row(SP_COLORS.ns, t("spa_q_ns"));
      [["cold", 0, "90%"], ["cold", 1, "95%"], ["cold", 2, "99%"]].forEach(([k, l, c]) => { html += row(SP_COLORS[k][l], `${t("spa_cold")} ${c}`); });
    } else {
      html = r.biv
        ? `<div class="legend-title">${this._esc(t("spa_l_bimoran"))}<br>${this._esc(this._varLabel())}<br>${this._esc(t("spa_vs_neighbours"))} ${this._esc(r.otherLabel)}</div>`
        : `<div class="legend-title">${this._esc(t("spa_l_moran"))}</div>`;
      ["HH", "LL", "HL", "LH", "ns"].forEach(q => { html += row(SP_COLORS[q], t("spa_q_" + q)); });
    }
    // which variable the map reads, when it is not the target
    if (this._svar() !== "value" && !(r.tab === "correlation" && r.biv)) html += `<div class="legend-row"><span>${this._esc(this._varLabel())}</span></div>`;
    return html;
  },

  // ---------------- By Geography graph ----------------

  // Draws the analysis into the By Geography canvas; false leaves the usual chart (charts.js).
  drawChart(panel, metricLabel) {
    const r = this.res;
    if (!this.isOpen() || !r || r.error || !this.opts.onChart || !this.data) return false;
    const u = this.data.units, icon = [{ id: "spaIcon", afterRender: (chart) => panel._placeTitleIcon(chart, "spaOpenBtn") }];
    metricLabel = this._varLabel(metricLabel);
    const common = { responsive: true, maintainAspectRatio: false };
    const ticks = { autoSkip: false, maxRotation: 60, minRotation: 0, font: { size: 9 } };
    if (r.tab === "proximity") {
      const near = r.reach.slice(0, 14), cols = this._distColors(), km = this.opts.measure !== "steps";
      panel._makeOrUpdate("chartBySector", {
        type: "bar",
        data: {
          labels: [u[r.origin].name, ...near.map(x => x.name)],
          datasets: [
            { label: metricLabel, data: [u[r.origin].v, ...near.map(x => x.v)], backgroundColor: [SP_COLORS.sel, ...near.map(x => cols[this._distClass(r.dv[x.i])])], yAxisID: "y" },
            { type: "line", label: `${t("spa_distance")} (${km ? "km" : t("spa_steps_unit")})`, data: [0, ...near.map(x => r.dv[x.i])], yAxisID: "y1", order: -1, borderColor: "#444", backgroundColor: "#444", borderWidth: 1.5, pointRadius: 2, tension: 0 },
          ],
        },
        options: { ...common,
          plugins: { legend: { display: true, position: "bottom", labels: { boxWidth: 10, font: { size: 10 } } }, title: { display: true, text: `${t("spa_ch_nearest")} ${u[r.origin].name} - ${metricLabel}` } },
          scales: { x: { ticks }, y: { beginAtZero: true }, y1: { position: "right", beginAtZero: true, grid: { drawOnChartArea: false }, ticks: { font: { size: 9 } } } } },
        plugins: icon,
      });
      return true;
    }
    if (r.tab === "weights") {
      if (this.opts.wchart === "lag") {
        // value and neighbours' mean, the largest values first
        const lag = r.W.nb.map(l => { const s = l.reduce((a, e) => a + e.w, 0); return s > 0 ? l.reduce((a, e) => a + e.w * u[e.j].v, 0) / s : null; });
        const top = [...u].sort((a, b) => b.v - a.v).slice(0, 12);
        panel._makeOrUpdate("chartBySector", {
          type: "bar",
          data: { labels: top.map(x => x.name), datasets: [
            { label: metricLabel, data: top.map(x => x.v), backgroundColor: "#4363d8" },
            { type: "line", label: t("spa_lag"), data: top.map(x => lag[x.i]), showLine: false, pointRadius: 5, pointStyle: "rectRot", borderColor: SP_COLORS.sel, backgroundColor: SP_COLORS.sel, order: -1 },
          ] },
          options: { ...common, plugins: { legend: { display: true, position: "bottom", labels: { boxWidth: 10, font: { size: 10 } } }, title: { display: true, text: `${t("spa_ch_lag")} - ${metricLabel}` } }, scales: { x: { ticks }, y: { beginAtZero: true } } },
          plugins: icon,
        });
        return true;
      }
      const max = Math.min(r.desc.max, 30), hist = new Array(max + 1).fill(0);
      r.desc.counts.forEach(c => { hist[Math.min(c, max)]++; });
      panel._makeOrUpdate("chartBySector", {
        type: "bar",
        data: { labels: hist.map((h, k) => (k === max && r.desc.max > max ? `${k}+` : String(k))), datasets: [{ label: t("spa_units"), data: hist, backgroundColor: hist.map((h, k) => SP_COLORS.nbr[this._nbrClass(k)]), borderColor: "#888", borderWidth: 0.5 }] },
        options: { ...common, plugins: { legend: { display: false }, title: { display: true, text: `${t("spa_ch_hist")} - ${t("spa_w_" + this.opts.wtype)}` } },
          scales: { x: { title: { display: true, text: t("spa_neighbours"), font: { size: 10 } } }, y: { beginAtZero: true, ticks: { precision: 0 }, title: { display: true, text: t("spa_units"), font: { size: 10 } } } } },
        plugins: icon,
      });
      return true;
    }
    // Moran scatterplot: each unit's value against its neighbours' mean, both standardised
    const pts = [], colors = [];
    u.forEach(x => { if (r.lagZ[x.i] != null) { pts.push({ x: r.zs[x.i], y: r.lagZ[x.i], name: x.name }); const l = r.lisa && r.lisa[x.i]; colors.push(l && l.I != null && l.p <= (Number(this.opts.alpha) || 0.05) ? SP_COLORS[l.q] : "#9a9a9a"); } });
    const xs = pts.map(p => p.x), ys = pts.map(p => p.y), mx = xs.length ? SpMath.mean(xs) : 0, my = ys.length ? SpMath.mean(ys) : 0;
    const sxx = xs.reduce((s, v) => s + (v - mx) ** 2, 0), slope = sxx > 0 ? xs.reduce((s, v, k) => s + (v - mx) * (ys[k] - my), 0) / sxx : 0;
    const x0 = Math.min(...xs, 0), x1 = Math.max(...xs, 0), I = r.biv ? r.biv.value : r.global && r.global.moran ? r.global.moran.value : null;
    panel._makeOrUpdate("chartBySector", {
      type: "scatter",
      data: { datasets: [
        { label: t("spa_units"), data: pts, pointBackgroundColor: colors, pointBorderColor: colors, pointRadius: pts.length > 400 ? 2 : 3.5 },
        { type: "line", label: "fit", data: [{ x: x0, y: my + slope * (x0 - mx) }, { x: x1, y: my + slope * (x1 - mx) }], borderColor: "#444", borderDash: [5, 4], borderWidth: 1.5, pointRadius: 0 },
      ] },
      options: { ...common,
        plugins: {
          legend: { display: false },
          title: { display: true, text: `${t(r.biv ? "spa_ch_biscatter" : "spa_ch_scatter")} - ${metricLabel}${I != null ? ` (I = ${this._f(I, 3)})` : ""}` },
          tooltip: { filter: (item) => item.datasetIndex === 0, callbacks: { label: (c) => `${c.raw.name}: ${this._f(c.raw.x)} / ${this._f(c.raw.y)}` } },
        },
        scales: {
          x: { title: { display: true, text: t("spa_ax_value"), font: { size: 10 } }, grid: { color: (c) => (c.tick && c.tick.value === 0 ? "#888" : "rgba(128,128,128,0.15)") } },
          y: { title: { display: true, text: r.biv ? `${t("spa_ax_lag_other")} ${r.otherLabel}`.slice(0, 60) : t("spa_ax_lag"), font: { size: 10 } }, grid: { color: (c) => (c.tick && c.tick.value === 0 ? "#888" : "rgba(128,128,128,0.15)") } },
        } },
      plugins: icon,
    });
    return true;
  },

  // ---------------- Window contents ----------------

  _sync() {
    const panel = this.panel(), o = this.opts;
    panel.querySelectorAll("[data-opt]").forEach(el => { const v = o[el.dataset.opt]; if (el.type === "checkbox") el.checked = !!v; else el.value = String(v); });
    const band = o.wtype === "band" || o.wtype === "idw";
    document.getElementById("spaK").disabled = o.wtype !== "knn";
    document.getElementById("spaBand").disabled = !band;
    document.getElementById("spaPower").disabled = o.wtype !== "idw";
    const bandEl = document.getElementById("spaBand");
    if (!(Number(o.band) > 0)) { bandEl.value = ""; bandEl.placeholder = this.res && this.res.W && this.res.W.band ? this._f(this.res.W.band, 0) : t("spa_auto"); }
    // the origin's list follows the units
    const sel = document.getElementById("spaOrigin"), units = this.data ? this.data.units : [];
    const key = units.length + ":" + (units[0] ? units[0].id : "") + ":" + currentLang;
    if (sel.dataset.key !== key) {
      sel.dataset.key = key;
      sel.innerHTML = `<option value="">${this._esc(t("spa_origin_auto"))}</option>` + [...units].sort((a, b) => a.name.localeCompare(b.name)).map(u => `<option value="${this._esc(u.id)}">${this._esc(u.name)}</option>`).join("");
    }
    sel.value = this.sel || "";
    // the reference's controls: only with a reference on the map
    const has = this.hasRef(), row = document.getElementById("spaVarRow");
    if (row) {
      row.hidden = !has;
      document.getElementById("spaBivarRow").hidden = !has;
      document.getElementById("spaPer").disabled = o.svar !== "rate";
      panel.querySelector('[data-opt="local"]').disabled = has && !!o.bivar;
      document.getElementById("spaVarRef").textContent = has ? `${t("spa_ref_is")} ${this._refLabel()}` : "";
    }
    const used = { proximity: this.tab === "proximity", weights: this.tab === "weights", correlation: this.tab === "correlation" };
    panel.querySelectorAll("[data-tab]").forEach(b => b.classList.toggle("used", !!used[b.dataset.tab]));
    ["spaOpenBtn", "spaMapBtn"].forEach(id => document.getElementById(id)?.classList.toggle("active", this.isOpen()));
  },

  _row(k, v, title = "") { return `<tr${title ? ` title="${this._esc(title)}"` : ""}><th>${this._esc(k)}</th><td>${v}</td></tr>`; },
  _verdict(kind, text) { return `<div class="tsa-verdict tsa-verdict--${kind}">${this._esc(text)}</div>`; },

  _render() {
    const r = this.res, out = { proximity: document.getElementById("spaProxOut"), weights: document.getElementById("spaWeightsOut"), correlation: document.getElementById("spaCorrOut") };
    Object.values(out).forEach(el => { el.innerHTML = ""; });
    const d = this.data, note = document.getElementById("spaNote");
    note.textContent = d ? `${d.units.length} ${t("spa_units_used")}` + (d.dropped ? ` · ${d.dropped} ${t("spa_dropped")}` : "")
      + (d.points ? ` · ${t("spa_points").replace("{n}", d.points)}` : "")
      + (d.flat ? ` · ${t("spa_ref_flat")}` : "")
      + (d.noref ? ` · ${t(d.need === "pos" ? "spa_noref_pos" : "spa_noref").replace("{n}", d.noref)}` : "") : "";
    if (!r) return;
    if (r.error) { out[r.tab].innerHTML = this._verdict("na", r.error); return; }
    out[r.tab].innerHTML = r.tab === "proximity" ? this._proxHtml() : r.tab === "weights" ? this._weightsHtml() : this._corrHtml();
    const p = this.panel().getBoundingClientRect();
    if (p.bottom > window.innerHeight - 8) this.panel().style.top = `${Math.max(8, window.innerHeight - 8 - p.height)}px`;
  },

  _proxHtml() {
    const r = this.res, u = this.data.units, o = u[r.origin], steps = this.opts.measure === "steps";
    let html = "";
    if (r.rho == null) html += this._verdict("na", t("spa_v_prox_na"));
    else if (r.rhoP != null && r.rhoP <= 0.05) html += this._verdict("yes", t(r.rho < 0 ? "spa_v_decay" : "spa_v_growth"));
    else html += this._verdict("no", t("spa_v_prox_none"));
    html += `<table class="tsa-table">`
      + this._row(t("spa_origin"), `${this._esc(o.name)} (${this._v(o.v)})`)
      + this._row(t("spa_reached"), `${r.reach.length} / ${u.length - 1}`)
      + this._row(t("spa_mean_d"), this._dist(steps ? Math.round(r.meanD * 10) / 10 : r.meanD))
      + this._row(t("spa_weighted_d"), this._dist(steps && r.weightedD != null ? Math.round(r.weightedD * 10) / 10 : r.weightedD), t("spa_weighted_d_t"))
      + this._row(t("spa_max_d"), this._dist(r.maxD))
      + this._row(t("spa_rho"), `${this._f(r.rho, 3)} (p ${this._p(r.rhoP)})`, t("spa_rho_t"))
      + (r.detour != null ? this._row(t("spa_detour"), this._f(r.detour, 2), t("spa_detour_t")) : "")
      + `</table>`;
    if (r.unreachable.length) html += `<div class="tsa-note">${this._esc(t("spa_unreach_note"))}: ${this._esc(r.unreachable.slice(0, 8).map(i => u[i].name).join(", "))}${r.unreachable.length > 8 ? "…" : ""}</div>`;
    // a rate, a reference or a residual does not add up over a band: its mean instead
    const mean = this._svar() !== "value";
    html += `<table class="tsa-table"><tr><th>${this._esc(t("spa_band_h"))}</th><td>${this._esc(t("spa_units"))}</td><td>${this._esc(t(mean ? "spa_mean_value" : "spa_value"))}</td>${mean ? "" : `<td>${this._esc(t("spa_cum"))}</td>`}</tr>`;
    r.bands.forEach(b => {
      const lab = steps ? (b.hi == null ? `${b.lo + 1}+` : String(b.hi)) : `${this._f(b.lo, 0)} - ${this._f(b.hi, 0)}`;
      html += mean
        ? `<tr><th>${lab}</th><td>${b.n}</td><td>${b.n ? this._v(b.sum / b.n) : "-"}</td></tr>`
        : `<tr><th>${lab}</th><td>${b.n}</td><td>${this._v(b.sum)}</td><td>${r.total > 0 ? this._f(100 * b.cum / r.total, 1) + "%" : "-"}</td></tr>`;
    });
    html += `</table><table class="tsa-table"><tr><th>${this._esc(t("spa_nearest"))}</th><td>${this._esc(t("spa_distance"))}</td><td>${this._esc(t("spa_value"))}</td></tr>`;
    r.reach.slice(0, 10).forEach(x => { html += `<tr><th>${this._esc(x.name)}</th><td>${this._dist(r.dv[x.i])}</td><td>${this._v(x.v)}</td></tr>`; });
    return html + `</table>`;
  },

  _weightsHtml() {
    const r = this.res, d = r.desc, u = this.data.units;
    let html = "";
    if (!d.links) html += this._verdict("na", t("spa_v_w_none"));
    else if (d.islands.length || d.groups > 1) html += this._verdict("mid", t("spa_v_w_split").replace("{g}", d.groups).replace("{i}", d.islands.length));
    else html += this._verdict("yes", t("spa_v_w_ok"));
    html += `<table class="tsa-table">`
      + this._row(t("spa_units"), d.n)
      + this._row(t("spa_links"), `${this._f(d.links, 0)} (${this._f(100 * d.density, 1)}%)`, t("spa_links_t"))
      + this._row(t("spa_nb_mean"), `${this._f(d.mean, 1)} (${d.min} - ${d.max}; ${t("spa_median")} ${this._f(d.median, 1)})`)
      + this._row(t("spa_groups"), d.groups, t("spa_groups_t"))
      + this._row(t("spa_symmetric"), d.asym ? `${t("spa_no")} (${d.asym})` : t("spa_yes"))
      + (r.W.band ? this._row(t("spa_band_used"), `${this._f(r.W.band, 1)} km`) : "")
      + `</table>`;
    if (d.islands.length) html += `<div class="tsa-note">${this._esc(t("spa_islands"))} (${d.islands.length}): ${this._esc(d.islands.slice(0, 10).map(i => u[i].name).join(", "))}${d.islands.length > 10 ? "…" : ""}</div>`;
    const selI = this.sel ? this.data.byId.get(this.sel) : null;
    if (selI == null) return html + `<div class="tsa-note">${this._esc(t("spa_click_unit"))}</div>`;
    html += `<table class="tsa-table"><tr><th>${this._esc(u[selI].name)}: ${r.W.nb[selI].length} ${this._esc(t("spa_neighbours").toLowerCase())}</th><td>km</td><td>w</td><td>${this._esc(t("spa_value"))}</td></tr>`;
    [...r.W.nb[selI]].sort((a, b) => b.w - a.w).slice(0, 15).forEach(e => { html += `<tr><th>${this._esc(u[e.j].name)}</th><td>${this._f(this.data.dist(selI, e.j), 0)}</td><td>${this._f(e.w, 3)}</td><td>${this._v(u[e.j].v)}</td></tr>`; });
    return html + `</table>`;
  },

  _corrHtml() {
    const r = this.res, g = r.global, u = this.data.units, a = Number(this.opts.alpha) || 0.05;
    if (!g) return this._verdict("na", t("spa_v_corr_na"));
    const m = g.moran, B = r.biv;
    let html = this._svar() !== "value" ? `<div class="tsa-note">${this._esc(t("spa_analysing"))} <b>${this._esc(this._varLabel())}</b></div>` : "";
    if (B) html += this._verdict(B.p > a ? "no" : "yes", t(B.p > a ? "spa_v_bi_none" : B.value > B.expected ? "spa_v_bi_pos" : "spa_v_bi_neg").replace("{other}", r.otherLabel));
    else if (m.p > a) html += this._verdict("no", t("spa_v_random"));
    else html += this._verdict("yes", t(m.value > m.expected ? "spa_v_clustered" : "spa_v_dispersed"));
    const stat = (name, s, title) => (s ? `<tr title="${this._esc(title)}"><th>${name}</th><td>${this._f(s.value, 4)}</td><td>${this._f(s.expected, 4)}</td><td>${this._f(s.z, 2)}</td><td>${this._p(s.p)}</td></tr>` : `<tr title="${this._esc(title)}"><th>${name}</th><td colspan="4">${this._esc(t("spa_na_positive"))}</td></tr>`);
    html += `<table class="tsa-table"><tr><th></th><td>${this._esc(t("spa_h_value"))}</td><td>${this._esc(t("spa_h_expected"))}</td><td>z</td><td>p</td></tr>`
      + (B ? stat(this._esc(t("spa_bimoran")), B, t("spa_bimoran_t")) : "")
      + stat("Moran I", m, t("spa_moran_t")) + stat("Geary C", g.geary, t("spa_geary_t")) + stat("Getis-Ord G", g.getis, t("spa_getis_t")) + `</table>`
      + `<div class="tsa-note">${this._esc(t("spa_perm_note").replace("{p}", g.perms))}${m.zr != null ? ` · Moran z (${this._esc(t("spa_analytic"))}) ${this._f(m.zr, 2)}, p ${this._p(m.pr)}` : ""} · ${this._esc(t("spa_w_" + this.opts.wtype))}${r.log ? " · log(1 + x)" : ""}</div>`;
    if (r.desc.islands.length) html += `<div class="tsa-note">${this._esc(t("spa_islands_note").replace("{i}", r.desc.islands.length))}</div>`;
    // target and reference, unit by unit, and the target's pattern net of the reference
    const L = r.rel;
    if (L) {
      // related when either the straight-line or the rank correlation says so (the values are skewed)
      const sig = (L.p != null && L.p <= a) || (L.ps != null && L.ps <= a);
      html += `<table class="tsa-table"><tr><th colspan="2">${this._esc(t("spa_rel_title"))} ${this._esc(this._refLabel())}</th></tr>`
        + this._row(t("spa_rel_corr"), `r ${this._f(L.pearson, 3)} (p ${this._p(L.p)}) · ρ ${this._f(L.spearman, 3)} (p ${this._p(L.ps)}) · n ${L.n}`, t("spa_rel_corr_t"))
        + (L.fit ? this._row(t("spa_rel_slope"), `${this._g(L.fit.b)} · R² ${this._f(100 * L.fit.r2, 0)}%`, t("spa_rel_slope_t")) : "")
        + (L.resid ? this._row(t("spa_rel_resid"), `I ${this._f(L.resid.value, 3)} (p ${this._p(L.resid.p)})`, t("spa_rel_resid_t")) : "")
        + `</table>`;
      if (L.resid) html += `<div class="tsa-note">${this._esc(t(!sig ? "spa_rel_v_unrelated" : L.resid.p <= a ? "spa_rel_v_left" : "spa_rel_v_explained"))}</div>`;
    }
    // the local map's classes
    const count = {}, names = {};
    u.forEach(x => { const k = this._localClass(x.i).key; count[k] = (count[k] || 0) + 1; (names[k] = names[k] || []).push(x); });
    const keys = this._local() === "gistar" ? ["hot2", "hot1", "hot0", "cold2", "cold1", "cold0", "ns", "none"] : ["HH", "LL", "HL", "LH", "ns", "none"];
    html += `<table class="tsa-table"><tr><th>${this._esc(t(B ? "spa_l_bimoran" : "spa_l_" + this._local()))}</th><td>${this._esc(t("spa_units"))}</td></tr>`;
    keys.forEach(k => {
      if (!count[k]) return;
      const top = k === "ns" || k === "none" ? "" : names[k].sort((x, y) => y.v - x.v).slice(0, 6).map(x => x.name).join(", ") + (names[k].length > 6 ? "…" : "");
      html += `<tr><th>${this._esc(t("spa_q_" + k))}${top ? `<div class="tsa-note">${this._esc(top)}</div>` : ""}</th><td>${count[k]}</td></tr>`;
    });
    html += `</table>`;
    const selI = this.sel ? this.data.byId.get(this.sel) : null;
    if (selI != null) {
      const l = r.lisa && r.lisa[selI], gi = r.gi && r.gi[selI];
      html += `<table class="tsa-table"><tr><th colspan="2">${this._esc(u[selI].name)}</th></tr>`
        + this._row(t("spa_value"), this._v(u[selI].v))
        + (this.hasRef() ? this._row(this._refLabel(), u[selI].r == null ? "-" : this._f(u[selI].r, 2)) : "")
        + this._row(t("spa_local_i"), l && l.I != null ? `${this._f(l.I, 3)} (p ${this._p(l.p)})` : "-")
        + this._row("Gi* z", gi && gi.z != null ? `${this._f(gi.z, 2)} (p ${this._p(gi.p)})` : "-")
        + this._row(t("spa_class"), this._esc(t("spa_q_" + this._localClass(selI).key))) + `</table>`;
    } else html += `<div class="tsa-note">${this._esc(t("spa_click_unit"))}</div>`;
    return html;
  },

  // The current step as a CSV: distances, the weights' links, or the local statistics.
  exportCsv() {
    const r = this.res;
    if (!r || r.error) return;
    const u = this.data.units, q = (s) => `"${String(s).replace(/"/g, '""')}"`, num = (x) => (x == null || !Number.isFinite(x) ? "" : x);
    let rows;
    if (r.tab === "proximity") {
      rows = [["geo_id", "name", "value", "target", "reference", "straight_km", "network_km", "network_steps"]];
      u.forEach(x => rows.push([q(x.id), q(x.name), x.v, x.v0, num(x.r), num(r.euclid[x.i]), num(r.paths.km[x.i]), r.paths.steps[x.i] < 0 ? "" : r.paths.steps[x.i]]));
    } else if (r.tab === "weights") {
      rows = [["geo_id", "name", "neighbour_id", "neighbour_name", "weight", "km"]];
      r.W.nb.forEach((l, i) => l.forEach(e => rows.push([q(u[i].id), q(u[i].name), q(u[e.j].id), q(u[e.j].name), e.w, this.data.dist(i, e.j)])));
    } else {
      rows = [["geo_id", "name", "value", "target", "reference", "z", "neighbours_mean_z", "local_moran_i", "local_moran_p", "quadrant", "gi_star_z", "gi_star_p", "class"]];
      u.forEach(x => { const l = (r.lisa && r.lisa[x.i]) || {}, g = (r.gi && r.gi[x.i]) || {}; rows.push([q(x.id), q(x.name), x.v, x.v0, num(x.r), num(r.zs[x.i]), num(r.lagZ[x.i]), num(l.I), num(l.p), l.q || "", num(g.z), num(g.p), this._localClass(x.i).key]); });
    }
    const blob = new Blob(["﻿" + rows.map(x => x.join(",")).join("\r\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = `spatial_${r.tab}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  },
};

document.addEventListener("DOMContentLoaded", () => SpAnalysis.init());
