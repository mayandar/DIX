/* Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
 * Description: TreeControl: reusable checkbox tree widget used for the
 * hierarchical filters.
 */

/**
 * Renders a checkbox tree into `container` from a nested node structure:
 * [{id, label, parent_id, children: [...] }, ...]
 *
 * onChange(selectedIds: string[]) fires whenever the checked set changes.
 * Checking a parent auto-checks all descendants; a parent shows
 * indeterminate state if only some descendants are checked.
 */
class TreeControl {
  constructor(container, nodes, onChange) {
    this.container = container;
    this.nodes = nodes;
    this.onChange = onChange;
    this.checked = new Set();
    this.checkboxes = new Map(); // id -> input element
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
    const root = document.createElement("ul");
    this.nodes.forEach(n => root.appendChild(this.renderNode(n)));
    this.container.appendChild(root);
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

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "tree-checkbox";
    checkbox.dataset.id = node.id;
    this.checkboxes.set(node.id, checkbox);
    row.appendChild(checkbox);

    const label = document.createElement("span");
    label.className = "tree-label";
    label.textContent = node.label;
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

      toggle.addEventListener("click", () => {
        childrenWrap.classList.toggle("collapsed");
        toggle.textContent = childrenWrap.classList.contains("collapsed") ? "▸" : "▾";
      });
    }

    checkbox.addEventListener("change", () => {
      this.setCheckedRecursive(node, checkbox.checked);
      this.updateAncestors(node);
      this.onChange(this.getSelectedIds());
    });

    label.addEventListener("click", () => {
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
    cb.checked = isChecked;
    cb.indeterminate = false;
    if (isChecked) this.checked.add(node.id); else this.checked.delete(node.id);
    (node.children || []).forEach(c => this.setCheckedRecursive(c, isChecked));
  }

  updateAncestors(node) {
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