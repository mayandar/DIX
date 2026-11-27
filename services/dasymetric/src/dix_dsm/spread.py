# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Dasymetric distribution, shared by the REST API and the MCP
# tools. Values known per admin unit (any level, mixed levels allowed) are
# spread over a layer's H3 hexagons through queries.distribute_round; a unit
# with no hexagon of its own (no geometry at that level, smaller than a land
# cover pixel) falls back to its nearest ancestor that has some, and is
# reported. "spread" sums counts (people, deaths, losses: the hexagon values
# add up to the input); "assign" gives each hexagon the weight-averaged value
# of the units under it (rates, indices). Hexagons come back as GeoJSON.
# distribute_auto picks the layer of a preset by the area to cover: the
# finest H3 resolution (up to max_res) whose hexagons under the places stay
# within the cap, so a country gets coarse cells and a few municipalities fine ones.

import math
from collections import defaultdict

import h3

from dix_dsm import lulc
from dix_dsm import queries as q

MODES = ("spread", "assign")
GUUID_STEP = 5  # characters per admin level


class DistributeError(ValueError):
    """A request that cannot be answered as asked."""


def hex_geometry(cell: str) -> dict:
    ring = [[round(lng, 5), round(lat, 5)] for lat, lng in h3.cell_to_boundary(cell)]
    return {"type": "Polygon", "coordinates": [ring + ring[:1]]}


def _clean_values(values) -> dict[str, float]:
    """{geo_id: value} from a dict or [{geo_id, value}] rows; null / NaN values are left out, repeats summed."""
    rows = values.items() if isinstance(values, dict) else ((r.get("geo_id"), r.get("value")) for r in values or [])
    out: dict[str, float] = defaultdict(float)
    for g, v in rows:
        if not g or v is None:
            continue
        try:
            f = float(v)
        except (TypeError, ValueError):
            continue
        if math.isfinite(f):
            out[str(g)] += f
    return dict(out)


def layer_or_raise(layer_id: str) -> dict:
    layer = q.get_layer(layer_id)
    if not layer:
        raise LookupError(f"dasymetric layer {layer_id} not found")
    return layer


def distribute(layer_id: str, values, mode: str = "spread", geometry: bool = True, zeros: bool = False,
               max_cells: int | None = None) -> dict:
    """Spreads {geo_id: value} (or [{geo_id, value}]) over a layer's hexagons; a GeoJSON FeatureCollection
    with the hexagons (properties h3, value, area_ha, units) and a summary of how each unit was spread."""
    if mode not in MODES:
        raise DistributeError(f"mode must be one of {', '.join(MODES)}")
    layer = layer_or_raise(layer_id)
    vals = _clean_values(values)
    if not vals:
        raise DistributeError("no values: give [{geo_id, value}] with numbers")
    acc: dict[str, dict] = {}
    method: dict[str, dict] = {}
    remaining = {g: g for g in vals}  # original geo_id -> id queried this round (itself, then ancestors)
    fallback: dict[str, str] = {}
    unmatched: list[str] = []
    while remaining:
        groups: dict[str, list[str]] = defaultdict(list)
        for orig, qid in remaining.items():
            groups[qid].append(orig)
        qvals = {qid: (sum(vals[o] for o in os) if mode == "spread" else sum(vals[o] for o in os) / len(os))
                 for qid, os in groups.items()}
        cells, units = q.distribute_round(layer["grid_id"], layer["weights"], qvals)
        for c in cells:
            a = acc.setdefault(c["h3"], {"spread": 0.0, "vw": 0.0, "ww": 0.0, "area_ha": 0.0, "weight": 0.0,
                                         "units": set()})
            for k in ("spread", "vw", "ww", "area_ha", "weight"):
                a[k] += c[k] or 0.0
            a["units"].update(o for u in c["units"] for o in groups[u])
        matched = {u["geo_id"] for u in units}
        for u in units:
            for o in groups[u["geo_id"]]:
                method[o] = {"geo_id": o, "method": "dasymetric" if u["weighted"] else "area", "cells": u["cells"],
                             "area_ha": round(u["area_ha"] or 0, 1)}
                if u["geo_id"] != o:
                    method[o]["spread_over"] = u["geo_id"]
                    fallback[o] = u["geo_id"]
        nxt = {}
        for qid, os in groups.items():
            if qid in matched:
                continue
            for o in os:
                if len(qid) > GUUID_STEP:
                    nxt[o] = qid[:-GUUID_STEP]
                else:
                    unmatched.append(o)
        remaining = nxt
    feats = []
    for cell, a in acc.items():
        value = a["spread"] if mode == "spread" else (a["vw"] / a["ww"] if a["ww"] > 0 else None)
        # hexagons with nothing (no weighted land under a unit with a value) are left out unless asked
        if not zeros and (value is None or (mode == "spread" and value == 0)):
            continue
        f = {"type": "Feature", "id": cell,
             "properties": {"h3": cell, "value": value, "area_ha": round(a["area_ha"], 1),
                            "units": sorted(a["units"])}}
        if geometry:
            f["geometry"] = hex_geometry(cell)
        feats.append(f)
    limit = max_cells
    if limit and len(feats) > limit:
        raise DistributeError(f"{len(feats):,} hexagons; at most {limit:,} per answer - choose a coarser layer "
                              f"(lower H3 resolution) or fewer places")
    feats.sort(key=lambda f: -(f["properties"]["value"] or 0))
    total_in = sum(v for g, v in vals.items() if g not in unmatched)
    notes = []
    if fallback:
        notes.append(f"{len(fallback)} places have no hexagon of their own and were spread over an ancestor")
    if unmatched:
        notes.append(f"{len(unmatched)} places are not in this layer's grid (other region, or no land cover)")
    area_units = [m["geo_id"] for m in method.values() if m["method"] == "area"]
    if area_units:
        notes.append(f"{len(area_units)} places have no land weighted by this layer: spread by area")
    return {
        "type": "FeatureCollection",
        "layer_id": layer_id, "name": layer["name"], "h3_res": layer["h3_res"], "mode": mode,
        "weights": layer["weights"], "cells": len(feats),
        "total_in": total_in,
        "total_out": sum(f["properties"]["value"] or 0 for f in feats) if mode == "spread" else None,
        "units": sorted(method.values(), key=lambda m: m["geo_id"]),
        "unmatched": sorted(unmatched),
        "notes": notes,
        "features": feats,
    }


def _class_dict(class_ha) -> dict[str, float]:
    return {lulc.CLASSES[i]: round(float(v), 1) for i, v in enumerate(class_ha or []) if v}


def layer_map(layer_id: str, geo_id: str | None = None, geometry: bool = True, max_cells: int | None = None) -> dict:
    """The layer itself as hexagons: weight (weighted hectares), its share of the region (or of geo_id), hectares
    and hectares per class."""
    layer = layer_or_raise(layer_id)
    by_cell: dict[str, dict] = {}
    for p in q.layer_pieces(layer["grid_id"], layer["weights"], geo_id):
        a = by_cell.setdefault(p["h3"], {"weight": 0.0, "area_ha": 0.0, "class_ha": [0.0] * len(lulc.CLASSES),
                                         "units": []})
        a["weight"] += p["weight"] or 0
        a["area_ha"] += p["area_ha"] or 0
        a["units"].append(p["geo_id"])
        for i, v in enumerate(p["class_ha"] or []):
            a["class_ha"][i] += v or 0
    if max_cells and len(by_cell) > max_cells:
        raise DistributeError(f"{len(by_cell):,} hexagons; at most {max_cells:,} per answer - pass geo_id")
    total = sum(a["weight"] for a in by_cell.values()) or 1.0
    feats = []
    for cell, a in sorted(by_cell.items(), key=lambda kv: -kv[1]["weight"]):
        f = {"type": "Feature", "id": cell,
             "properties": {"h3": cell, "value": round(a["weight"], 2), "share": a["weight"] / total,
                            "area_ha": round(a["area_ha"], 1), "class_ha": _class_dict(a["class_ha"]),
                            "units": sorted(a["units"])}}
        if geometry:
            f["geometry"] = hex_geometry(cell)
        feats.append(f)
    return {"type": "FeatureCollection", "layer_id": layer_id, "name": layer["name"], "h3_res": layer["h3_res"],
            "geo_id": geo_id, "weights": layer["weights"], "cells": len(feats), "features": feats}


def cell_detail(layer_id: str, cell: str) -> dict:
    """One hexagon of a layer: its admin unit pieces with hectares per class and weight."""
    layer = layer_or_raise(layer_id)
    if not h3.is_valid_cell(cell):
        raise DistributeError(f"{cell} is not an H3 cell")
    lut = [layer["weights"].get(c, 0.0) for c in lulc.CLASSES]
    pieces = []
    for p in q.cell_pieces(layer["grid_id"], cell):
        cls = p["class_ha"] or []
        pieces.append({"geo_id": p["geo_id"], "geo_name": p["geo_name"], "area_ha": round(p["area_ha"], 1),
                       "weight": round(sum(w * (v or 0) for w, v in zip(lut, cls, strict=False)), 2),
                       "class_ha": _class_dict(cls)})
    lat, lng = h3.cell_to_latlng(cell)
    return {"layer_id": layer_id, "h3": cell, "h3_res": h3.get_resolution(cell),
            "center": [round(lng, 5), round(lat, 5)], "cell_area_ha": round(h3.cell_area(cell, "km^2") * 100, 1),
            "pieces": pieces, "geometry": hex_geometry(cell)}


def choose_layer(reg_id: str, preset: str, geo_ids: list[str], max_res: int | None = None,
                 min_res: int | None = None, max_cells: int | None = None) -> dict:
    """The layer of a preset in a region for these places: the finest resolution within [min_res, max_res]
    whose hexagons under the places (their area) number at most max_cells; else the coarsest. Returns
    {layer, cells (estimated), tried: [{h3_res, cells}]}."""
    layers = [lay for lay in q.list_layers(reg_id) if lay["preset"] == preset
              and (max_res is None or lay["h3_res"] <= max_res) and (min_res is None or lay["h3_res"] >= min_res)]
    if not layers:
        raise LookupError(f"no '{preset}' dasymetric layer in {reg_id}"
                          + (f" between H3 {min_res} and {max_res}" if max_res is not None or min_res is not None else ""))
    layers.sort(key=lambda lay: -lay["h3_res"])
    ids = sorted({g for g in geo_ids if g})
    tried = []
    for lay in layers:
        n = q.count_cells(lay["grid_id"], ids)
        tried.append({"h3_res": lay["h3_res"], "cells": n})
        if not max_cells or n <= max_cells:
            return {"layer": lay, "cells": n, "tried": tried}
    return {"layer": layers[-1], "cells": tried[-1]["cells"], "tried": tried}


def distribute_auto(reg_id: str, preset: str, values, mode: str = "spread", max_res: int | None = None,
                    min_res: int | None = None, geometry: bool = True, zeros: bool = False,
                    max_cells: int | None = None) -> dict:
    """distribute() over the preset's layer chosen by choose_layer() for the places with values."""
    vals = _clean_values(values)
    if not vals:
        raise DistributeError("no values: give [{geo_id, value}] with numbers")
    pick = choose_layer(reg_id, preset, list(vals), max_res, min_res, max_cells)
    out = distribute(pick["layer"]["layer_id"], vals, mode, geometry, zeros, max_cells)
    out["auto"] = {"preset": preset, "h3_res": pick["layer"]["h3_res"], "max_res": max_res, "tried": pick["tried"]}
    return out
