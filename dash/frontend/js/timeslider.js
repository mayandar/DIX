class TimeSlider {
  constructor(sliderId, labelId, minId, maxId, playBtnId, onChange) {
    this.slider = document.getElementById(sliderId);
    this.label = document.getElementById(labelId);
    this.minLabel = document.getElementById(minId);
    this.maxLabel = document.getElementById(maxId);
    this.playBtn = document.getElementById(playBtnId);
    this.onChange = onChange;

    this.buckets = []; // array of {label, date_from, date_to}
    this.playing = false;
    this.timer = null;

    this.slider.addEventListener("input", () => this._emit());
    this.playBtn.addEventListener("click", () => this.togglePlay());
  }

  /**
   * granularity: 'day' | 'month' | 'year'
   * minDate, maxDate: 'YYYY-MM-DD'
   */
  setRange(minDate, maxDate, granularity) {
    this.buckets = this._buildBuckets(minDate, maxDate, granularity);
    // Play always animates the thematic map one year at a time, regardless
    // of the display granularity used for manual dragging.
    this.yearBuckets = this._buildBuckets(minDate, maxDate, "year");
    this.slider.min = 0;
    this.slider.max = Math.max(0, this.buckets.length - 1);
    this.slider.value = this.slider.max; // default: latest bucket selected... but we want "All" by default
    this.minLabel.textContent = minDate || "";
    this.maxLabel.textContent = maxDate || "";
    this.setToAll();
  }

  setToAll() {
    this.label.textContent = "All dates";
    this.currentRange = null;
  }

  /** Active bucket {label, from, to} or null when showing "All dates". */
  getCurrentRange() {
    return this.currentRange || null;
  }

  _buildBuckets(minDate, maxDate, granularity) {
    if (!minDate || !maxDate) return [];
    const buckets = [];
    let cur = new Date(minDate);
    const end = new Date(maxDate);

    while (cur <= end) {
      let from, to, label;
      if (granularity === "year") {
        const y = cur.getFullYear();
        from = `${y}-01-01`;
        to = `${y}-12-31`;
        label = `${y}`;
        cur.setFullYear(y + 1);
      } else if (granularity === "month") {
        const y = cur.getFullYear(), m = cur.getMonth();
        from = `${y}-${String(m + 1).padStart(2, "0")}-01`;
        const lastDay = new Date(y, m + 1, 0).getDate();
        to = `${y}-${String(m + 1).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;
        label = `${y}-${String(m + 1).padStart(2, "0")}`;
        cur.setMonth(m + 1);
      } else {
        const iso = cur.toISOString().slice(0, 10);
        from = iso; to = iso; label = iso;
        cur.setDate(cur.getDate() + 1);
      }
      buckets.push({ label, from, to });
    }
    return buckets;
  }

  _emit() {
    const idx = parseInt(this.slider.value, 10);
    const bucket = this.buckets[idx];
    if (!bucket) { this.setToAll(); this.onChange(null, null); return; }
    this.label.textContent = bucket.label;
    this.currentRange = bucket;
    this.onChange(bucket.from, bucket.to);
  }

  togglePlay() {
    if (this.playing) {
      clearInterval(this.timer);
      this.playing = false;
      this.playBtn.textContent = "▶";
      return;
    }
    if (!this.yearBuckets || this.yearBuckets.length === 0) return;

    this.playing = true;
    this.playBtn.textContent = "⏸";

    // Resume from the year currently shown, otherwise start at the first year.
    let startIdx = 0;
    if (this.currentRange && this.currentRange.from) {
      const y = this.currentRange.from.slice(0, 4);
      const found = this.yearBuckets.findIndex(yb => yb.label === y);
      if (found >= 0) startIdx = found;
    }
    this.playYearIdx = startIdx;
    this._emitYear(this.playYearIdx);

    this.timer = setInterval(() => {
      this.playYearIdx =
        this.playYearIdx + 1 >= this.yearBuckets.length ? 0 : this.playYearIdx + 1;
      this._emitYear(this.playYearIdx);
    }, 1200);
  }

  /** Advance the map to a whole year and reflect it on the slider thumb. */
  _emitYear(idx) {
    const yb = this.yearBuckets[idx];
    if (!yb) return;
    this.currentRange = yb;             // full-year window: YYYY-01-01 .. YYYY-12-31
    this.label.textContent = yb.label;  // "YYYY"
    // Move the thumb to the first display bucket of this year (exact when
    // granularity is 'year'; start-of-year for month/day granularity).
    const bi = this.buckets.findIndex(b => b.from >= yb.from);
    if (bi >= 0) this.slider.value = bi;
    this.onChange(yb.from, yb.to);
  }

  stop() {
    clearInterval(this.timer);
    this.playing = false;
    this.playBtn.textContent = "▶";
  }
}