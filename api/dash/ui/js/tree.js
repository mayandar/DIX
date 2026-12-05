/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: TreeControl: reusable checkbox tree widget used for the
 * hierarchical filters.
 */

/**
 * Renders a checkbox tree into `container` from a nested node structure:
 * [{id, label, parent_id, extra, children: [...] }, ...]
 *
 * onChange(selectedIds: string[]) fires whenever the checked set changes.
 * Checking a parent auto-checks all descendants; a parent shows
 * indeterminate state if only some descendants are checked.
 *
 * options:
 *   independent - every node is checked on its own (no cascade to descendants, no
 *                 indeterminate parents): the human effects, where a headline and its
 *                 disaggregations count the same people.
 *   conflicts(node) - ids to uncheck when `node` is checked.
 * A node with extra.group has no checkbox (a heading); extra.collapsed starts it folded.
 * setAvailable(fn) greys out the nodes fn(node) says have no results (still clickable
 * when checked, so a selection can always be taken back).
 */
class TreeControl {
  constructor(container, nodes, onChange, options = {}) {
    this.container = container;
    this.nodes = nodes;
    this.onChange = onChange;
    this.options = options;
    this.checked = new Set();
    this.checkboxes = new Map(); // id -> input element
    this.rows = new Map(); // id -> {row, node}
    this.available = null;
    this.render();
  }

  getSelectedIds() {
    return Array.from(this.checked);
  }

  clear() {
    this.checked.clear();
    this.checkboxes.forEach(cb => { cb.checked = false; cb.indeterminate = false; });
    this.onChange(this.getSelectedIds());
  }

  /**
   * Replaces the displayed node set (e.g. after a search) without
   * losing the current checked selection - ids that no longer appear
   * stay selected (and still count toward the filter) but simply
   * aren't visible until they reappear (search cleared/changed again).
   */
  updateNodes(nodes) {
    this.nodes = nodes;
    this.render();
    this.checkboxes.forEach((cb, id) => {
      cb.checked = this.checked.has(id);
      cb.indeterminate = false;
    });
    this.updateAncestors();
  }

  render() {
    this.container.innerHTML = "";
    this.checkboxes = new Map();
    this.rows = new Map();
    const root = document.createElement("ul");
    this.nodes.forEach(n => root.appendChild(this.renderNode(n)));
    this.container.appendChild(root);
    this.applyAvailable();
  }

  /** fn(node) -> false for a node with no results with the rest of the query; null: all available. */
  setAvailable(fn) {
    this.available = fn;
    this.applyAvailable();
  }

  applyAvailable() {
    const title = typeof t === "function" ? t("option_empty") : "No results with the rest of the query";
    this.rows.forEach(({ row, node }, id) => {
      const empty = !!this.available && !this.available(node);
      row.classList.toggle("tree-node--empty", empty);
      row.title = empty ? title : "";
      const cb = this.checkboxes.get(id);
      if (cb) cb.disabled = empty && !cb.checked && !cb.indeterminate;
    });
  }

  renderNode(node) {
    const li = document.createElement("li");

    const row = document.createElement("div");
    row.className = "tree-node";

    const hasChildren = node.children && node.children.length > 0;
    const toggle = document.createElement("span");
    toggle.className = "tree-toggle" + (hasChildren ? "" : " leaf");
    toggle.textContent = hasChildren ? "▾" : "•";
    row.appendChild(toggle);

    const isGroup = !!(node.extra && node.extra.group);
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "tree-checkbox";
    checkbox.dataset.id = node.id;
    if (!isGroup) {
      this.checkboxes.set(node.id, checkbox);
      row.appendChild(checkbox);
    } else {
      row.classList.add("tree-node--group");
    }
    this.rows.set(node.id, { row, node });

    const label = document.createElement("span");
    label.className = "tree-label";
    label.textContent = node.label;
    if (node.extra && node.extra.full && node.extra.full !== node.label) label.title = node.extra.full;
    row.appendChild(label);

    li.appendChild(row);

    let childrenWrap = null;
    if (hasChildren) {
      childrenWrap = document.createElement("div");
      childrenWrap.className = "tree-children";
      const ul = document.createElement("ul");
      node.children.forEach(c => ul.appendChild(this.renderNode(c)));
      childrenWrap.appendChild(ul);
      li.appendChild(childrenWrap);

      const fold = () => {
        childrenWrap.classList.toggle("collapsed");
        toggle.textContent = childrenWrap.classList.contains("collapsed") ? "▸" : "▾";
      };
      if (node.extra && node.extra.collapsed && !this.hasCheckedBelow(node)) fold();
      toggle.addEventListener("click", fold);
      if (isGroup) label.addEventListener("click", fold);
    }
    if (isGroup) return li;

    checkbox.addEventListener("change", () => {
      if (this.options.independent) {
        if (checkbox.checked) this.checked.add(node.id); else this.checked.delete(node.id);
      } else {
        this.setCheckedRecursive(node, checkbox.checked);
      }
      if (checkbox.checked && this.options.conflicts) {
        this.options.conflicts(node).forEach(id => {
          this.checked.delete(id);
          const cb = this.checkboxes.get(id);
          if (cb) cb.checked = false;
        });
      }
      this.updateAncestors(node);
      this.applyAvailable();
      this.onChange(this.getSelectedIds());
    });

    label.addEventListener("click", () => {
      if (checkbox.disabled) return;
      checkbox.checked = !checkbox.checked;
      checkbox.dispatchEvent(new Event("change"));
    });

    return li;
  }

  /**
   * Checks or unchecks units by id from outside the tree (the map's selection,
   * geopick.js), with their descendants, as a click on each would; a unit taken out
   * also takes out its ancestors (no longer wholly checked). fullNodes: the whole
   * tree, so units hidden by a search are found too. Fires onChange once.
   */
  setChecked(ids, isChecked, fullNodes = this.nodes) {
    const index = new Map();
    const walk = (n) => { index.set(n.id, n); (n.children || []).forEach(walk); };
    fullNodes.forEach(walk);
    const mark = (n) => {
      if (isChecked) this.checked.add(n.id); else this.checked.delete(n.id);
      const cb = this.checkboxes.get(n.id);
      if (cb) { cb.checked = isChecked; cb.indeterminate = false; }
      (n.children || []).forEach(mark);
    };
    ids.forEach(id => {
      const node = index.get(id);
      if (node) mark(node); else if (isChecked) this.checked.add(id); else this.checked.delete(id);
      if (!isChecked) for (let p = node && index.get(node.parent_id); p; p = index.get(p.parent_id)) this.checked.delete(p.id);
    });
    this.updateAncestors();
    this.onChange(this.getSelectedIds());
  }

  setCheckedRecursive(node, isChecked) {
    const cb = this.checkboxes.get(node.id);
    if (cb) { cb.checked = isChecked; cb.indeterminate = false; }
    if (isChecked) this.checked.add(node.id); else this.checked.delete(node.id);
    (node.children || []).forEach(c => this.setCheckedRecursive(c, isChecked));
  }

  hasCheckedBelow(node) {
    return (node.children || []).some(c => this.checked.has(c.id) || this.hasCheckedBelow(c));
  }

  updateAncestors(node) {
    if (this.options.independent) return; // nodes stand alone
    // Recompute parent states by walking the whole tree (simple + correct)
    const computeState = (n) => {
      if (!n.children || n.children.length === 0) {
        return this.checked.has(n.id) ? "checked" : "unchecked";
      }
      const childStates = n.children.map(computeState);
      const allChecked = childStates.every(s => s === "checked");
      const anyChecked = childStates.some(s => s === "checked" || s === "indeterminate");
      const cb = this.checkboxes.get(n.id);

      if (allChecked && this.checked.has(n.id)) {
        cb.checked = true; cb.indeterminate = false;
        return "checked";
      } else if (anyChecked) {
        cb.checked = false; cb.indeterminate = true;
        return "indeterminate";
      } else {
        cb.checked = false; cb.indeterminate = false;
        this.checked.delete(n.id);
        return "unchecked";
      }
    };
    this.nodes.forEach(computeState);
  }
}