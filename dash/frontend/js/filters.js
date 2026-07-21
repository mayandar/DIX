/**
 * Filters module: manages Sector tree, HIPs tree, Geography tree,
 * Asset multi-select (dynamically populated from selected sectors),
 * and date range. Notifies app.js on any change via callback.
 */
const FiltersModule = (() => {
  let sectorTree, hipsTree, geoTree;
  let onFilterChange = () => {};

  const state = {
    sector_id: [],
    asset_id: [],
    hips_id: [],
    geo_id: [],
    date_from: null,
    date_to: null
  };

  async function init(changeCallback) {
    onFilterChange = changeCallback;

    sectorTree = new CheckboxTree("sector-tree-container", {
      onChange: async (selectedIds) => {
        state.sector_id = selectedIds;
        await refreshAssetOptions(selectedIds);
        emitChange();
      }
    });

    hipsTree = new CheckboxTree("hips-tree-container", {
      onChange: (selectedIds) => {
        state.hips_id = selectedIds;
        emitChange();
      }
    });

    geoTree = new CheckboxTree("geo-tree-container", {
      onChange: (selectedIds) => {
        state.geo_id = selectedIds;
        emitChange();
      }
    });

    const [sectors, hips, geo] = await Promise.all([
      Api.getSectorTree(),
      Api.getHipsTree(),
      Api.getGeoTree()
    ]);

    sectorTree.render(sectors);
    hipsTree.render(hips);
    geoTree.render(geo);

    document.getElementById("date-from").addEventListener("change", (e) => {
      state.date_from = e.target.value || null;
      emitChange();
    });
    document.getElementById("date-to").addEventListener("change", (e) => {
      state.date_to = e.target.value || null;
      emitChange();
    });

    document.getElementById("clear-filters-btn").addEventListener("click", clearAll);
  }

  async function refreshAssetOptions(sectorIds) {
    const assetSelect = document.getElementById("asset-select");
    assetSelect.innerHTML = "";

    if (!sectorIds || sectorIds.length === 0) {
      assetSelect.disabled = true;
      state.asset_id = [];
      return;
    }

    const assets = await Api.getSectorAssets(sectorIds);
    assetSelect.disabled = false;

    assets.forEach(a => {
      const opt = document.createElement("option");
      opt.value = a.id;
      opt.textContent = a.name;
      assetSelect.appendChild(opt);
    });

    assetSelect.onchange = () => {
      state.asset_id = Array.from(assetSelect.selectedOptions).map(o => o.value);
      emitChange();
    };

    // Default: select all assets under chosen sector(s)
    Array.from(assetSelect.options).forEach(o => o.selected = true);
    state.asset_id = assets.map(a => a.id);
  }

  function clearAll() {
    sectorTree.clear();
    hipsTree.clear();
    geoTree.clear();
    document.getElementById("date-from").value = "";
    document.getElementById("date-to").value = "";
    document.getElementById("asset-select").innerHTML = "";
    document.getElementById("asset-select").disabled = true;

    state.sector_id = [];
    state.asset_id = [];
    state.hips_id = [];
    state.geo_id = [];
    state.date_from = null;
    state.date_to = null;

    emitChange();
  }

  function emitChange() {
    onFilterChange(getState());
  }

  function getState() {
    return { ...state };
  }

  return { init, getState };
})();