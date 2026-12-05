/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: The dashboard's working space, query | map | graphs: a movable
 * separator between the map and the graphs (drag, arrow keys, double click to
 * reset; the share is remembered), and a focus button on each graph that gives
 * it the whole graphs column, where its own tools have room (the Time Series
 * and By Geography open their analysis windows). Reports mode moves both panels elsewhere and is
 * left alone: the separator and the focus only act in the dashboard layout.
 * Small screens (style.css, max-width 900px) stack the top bar, map and graphs in one column and
 * turn the query panel into a drawer, opened by the top bar's button and closed by the backdrop,
 * Escape or a wider window.
 */

const PaneLayout = {
  STORAGE_KEY: "dixChartsShare",   // the graphs' share of the results width (map + graphs)
  DEFAULT_SHARE: 0.4,
  MIN_MAP: 240,                    // px left to the map
  MIN_CHARTS: 260,                 // px left to the graphs

  init() {
    this.layout = document.getElementById("dashboardLayout");
    this.splitter = document.getElementById("paneSplitter");
    this.chartsPanel = document.getElementById("chartsPanel");
    if (!this.layout || !this.splitter || !this.chartsPanel) return;
    let share = this.DEFAULT_SHARE;
    try { share = Number(localStorage.getItem(this.STORAGE_KEY)) || share; } catch (e) { /* default stands */ }
    this.setShare(share, false);
    this.bindSplitter();
    this.bindFocus();
    this.bindDrawer();
    window.addEventListener("resize", () => this.setShare(this.share, false));
  },

  // ---------------- Small screens: the query panel as a drawer ----------------

  SMALL: "(max-width: 900px)",

  bindDrawer() {
    const btn = document.getElementById("filtersToggleBtn");
    const backdrop = document.getElementById("filtersBackdrop");
    if (!btn) return;
    btn.addEventListener("click", () => this.drawer(!document.body.classList.contains("filters-open")));
    if (backdrop) backdrop.addEventListener("click", () => this.drawer(false));
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && document.body.classList.contains("filters-open")) this.drawer(false);
    });
    const mq = window.matchMedia(this.SMALL);
    const changed = () => { if (!mq.matches) this.drawer(false); this.resized(); };
    if (mq.addEventListener) mq.addEventListener("change", changed); else mq.addListener(changed);
  },

  drawer(open) {
    open = !!open && window.matchMedia(this.SMALL).matches;
    document.body.classList.toggle("filters-open", open);
    const btn = document.getElementById("filtersToggleBtn");
    const backdrop = document.getElementById("filtersBackdrop");
    if (btn) btn.setAttribute("aria-expanded", String(open));
    if (backdrop) backdrop.hidden = !open;
  },

  // The width map and graphs share: the layout's, less the query panel.
  resultsWidth() {
    const filters = document.getElementById("filtersPanel");
    return this.layout.clientWidth - (filters ? filters.offsetWidth : 0);
  },

  setShare(share, save = true) {
    const width = this.resultsWidth();
    if (width <= 0) { this.share = share; return; }  // hidden (Reports mode): applied on return
    const max = Math.max(this.MIN_CHARTS, width - this.MIN_MAP);
    const px = Math.max(this.MIN_CHARTS, Math.min(max, Math.round(share * width)));
    this.share = px / width;
    this.layout.style.setProperty("--charts-w", `${px}px`);
    this.splitter.setAttribute("aria-valuenow", String(Math.round(100 * this.share)));
    if (save) { try { localStorage.setItem(this.STORAGE_KEY, this.share.toFixed(4)); } catch (e) { /* not kept */ } }
    this.resized();
  },

  // Map and graphs take their new boxes (Chart.js follows its container; OpenLayers is told).
  resized() {
    cancelAnimationFrame(this._raf);
    this._raf = requestAnimationFrame(() => {
      if (typeof map !== "undefined" && map.map && map.map.updateSize) map.map.updateSize();
      if (typeof charts !== "undefined") charts.resizeAll();
    });
  },

  bindSplitter() {
    const sp = this.splitter;
    sp.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      sp.setPointerCapture(e.pointerId);
      sp.classList.add("dragging");
      document.body.classList.add("pane-resizing");
      const move = (ev) => {
        const box = this.layout.getBoundingClientRect();
        this.setShare((box.right - ev.clientX) / this.resultsWidth(), false);
      };
      const up = () => {
        sp.removeEventListener("pointermove", move);
        sp.removeEventListener("pointerup", up);
        sp.removeEventListener("pointercancel", up);
        sp.classList.remove("dragging");
        document.body.classList.remove("pane-resizing");
        this.setShare(this.share);
      };
      sp.addEventListener("pointermove", move);
      sp.addEventListener("pointerup", up);
      sp.addEventListener("pointercancel", up);
    });
    sp.addEventListener("dblclick", () => this.setShare(this.DEFAULT_SHARE));
    sp.addEventListener("keydown", (e) => {
      const step = 24 / Math.max(1, this.resultsWidth());
      if (e.key === "ArrowLeft") this.setShare(this.share + step);        // the separator moves left: more graphs
      else if (e.key === "ArrowRight") this.setShare(this.share - step);
      else if (e.key === "Home") this.setShare(1);
      else if (e.key === "End") this.setShare(0);
      else if (e.key === "Enter") this.setShare(this.DEFAULT_SHARE);
      else return;
      e.preventDefault();
    });
  },

  // ---------------- Focus: one graph over the whole graphs column ----------------

  bindFocus() {
    this.chartsPanel.querySelectorAll(".chart-card[data-focus]").forEach(card => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "card-focus-btn";
      btn.setAttribute("data-i18n-title", "focus_card");
      btn.title = typeof t === "function" ? t("focus_card") : "Focus";
      btn.setAttribute("aria-pressed", "false");
      btn.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      btn.addEventListener("click", () => this.focus(card.classList.contains("focused") ? null : card));
      card.appendChild(btn);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.chartsPanel.classList.contains("focus-mode") && !(e.target.closest && e.target.closest("input, select, textarea, dialog"))) this.focus(null);
    });
  },

  focus(card) {
    this.chartsPanel.querySelectorAll(".chart-card.focused").forEach(c => {
      c.classList.remove("focused");
      c.querySelector(".card-focus-btn")?.setAttribute("aria-pressed", "false");
    });
    this.chartsPanel.classList.toggle("focus-mode", !!card);
    if (card) {
      card.classList.add("focused");
      card.querySelector(".card-focus-btn")?.setAttribute("aria-pressed", "true");
      this.chartsPanel.scrollTop = 0;
    }
    this.resized();
    // the Time Series' own tools: its analysis window, beside the graph
    if (card && card.dataset.focus === "timeseries" && typeof TsAnalysis !== "undefined") {
      requestAnimationFrame(() => { if (card.classList.contains("focused")) TsAnalysis.open(); });
    }
    // By Hazard's: the multi-hazard analysis window
    if (card && card.dataset.focus === "hazard" && typeof MhAnalysis !== "undefined") {
      requestAnimationFrame(() => { if (card.classList.contains("focused")) MhAnalysis.open(); });
    }
    // By Geography's: the spatial analysis window
    if (card && card.dataset.focus === "geography" && typeof SpAnalysis !== "undefined") {
      requestAnimationFrame(() => { if (card.classList.contains("focused")) SpAnalysis.open(); });
    }
  },
};

document.addEventListener("DOMContentLoaded", () => PaneLayout.init());
