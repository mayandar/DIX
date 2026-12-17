# Copyright UNDRR 2026. Delta importation middleware. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Geography of a region, written to schema geo (DIX_4 ETL
# setGeoCountry / setGeography / downloadDIMaps / exportGeo). The country
# unit and the DesInventar admin levels are added with their names as the
# source has them (a level that already has units is left as it is unless
# forced, as DIX_4 did); geometries are read from the region's DesInventar
# shapefiles (<maps_dir>/<REG>.zip, pyshp, no GDAL) and stored in WGS84:
# the .prj projection is converted with pyproj, and a shapefile without
# one is accepted only when its coordinates are longitude/latitude; --source-crs
# overrides a wrong .prj (AGO: a WGS84 .prj on UTM 33S coordinates).
# Datacard place codes resolve to geo_ids; the DTS geography files (CSV +
# one RFC 7946 GeoJSON FeatureCollection per unit) are written from schema geo, and zipped for DELTA,
# without the units that have no boundary (DELTA rejects them; their records point to the
# nearest ancestor DELTA has) and without a level-1 unit that copies the country (same code: DesInventar's level 0
# is the country for ATG, DMA, GRD, LCA, URY, VCT), whose national_id DELTA rejects.

import csv
import io
import itertools
import json
import logging
import math
import re
import unicodedata
import zipfile
from pathlib import Path

from dix_etl import dix
from dix_etl.config import settings

WGS84 = "EPSG:4326"

log = logging.getLogger("dix_etl")


def strip_accents(text: str) -> str:
    return re.sub(r"[̀-ͯ]", "", unicodedata.normalize("NFD", str(text)))


def level_units(region_id: str, level: int) -> list[dict]:
    return dix.level_units(region_id, level)


def shared_database(region_id: str, di_geo: dict) -> bool:
    """True when the DesInventar database holds several countries (Pacific: level 0 lists ISO3 codes, the
    region's among them): the region takes only its own cards and none of the other countries as units."""
    return region_id in ((di_geo.get("0") or {}).get("items") or {})


class Places:
    """Datacard codes -> geo_ids (DIX_4 getGeo: level 3 by geo_cod2, else level 2 by geo_cod1, level 1 by geo_cod0, else the country).
    An extra source (etl.sources) starts at its base level and its code map names existing DIX units."""

    def __init__(self, region_id: str, source: dict | None = None):
        self.base = (source or {}).get("base_level") or 1
        self.by_level: dict[int, dict[str, str]] = {}
        for level in range(self.base + 3):
            codes: dict[str, str] = {}
            for u in sorted(level_units(region_id, level), key=lambda u: u["geo_id"]):
                codes.setdefault(str(u["code"]), u["geo_id"])
            self.by_level[level] = codes
        self.country = next(iter(self.by_level[0].values()), None)
        # source code -> geo_id of the DIX unit it was mapped to (at any level)
        self.alias = {}
        for src, dix_code in ((source or {}).get("code_map") or {}).items():
            geo = next((c[str(dix_code)] for c in self.by_level.values() if str(dix_code) in c), None)
            if geo:
                self.alias[str(src)] = geo

    def find(self, cod0, cod1, cod2) -> str | None:
        for offset, code in ((2, cod2), (1, cod1), (0, cod0)):
            if code is None or code == "":
                continue
            code = str(code)
            if code in self.alias:
                return self.alias[code]
            if code in self.by_level.get(self.base + offset, {}):
                return self.by_level[self.base + offset][code]
        return self.country


def import_source_geography(region: dict, source: dict, di_geo: dict, only_missing: bool = False,
                            source_crs: str | None = None) -> dict:
    """An extra DesInventar database of the region (a state, a city): its levels go from the source's base
    level down, added to the region's existing units. Codes in its map are existing DIX units - not created
    again, their children hang from them; geometries come from <maps_dir>/<REG>_<source>.zip and are set
    only on the units this source adds."""
    reg, base = region["region_id"], source["base_level"]
    code_map = {str(k): str(v) for k, v in (source.get("code_map") or {}).items()}
    out = {"source": source["di_country"], "base_level": base, "levels": {}, "mapped": len(code_map)}
    shapefiles = []
    for index in sorted(di_geo, key=int):
        val = di_geo[index]
        level = base + int(index)
        items = val.get("items") or {}
        if not items:
            continue
        units = [{"code": str(code), "name": u["name"],
                  "label": strip_accents(u.get("label") or u["name"]).upper(),
                  "parent_code": code_map.get(str(u.get("parent") or ""), u.get("parent") or None)}
                 for code, u in items.items() if isinstance(u.get("name"), str) and str(code) not in code_map]
        if not units:
            out["levels"][level] = {"mapped_only": len(items)}
            continue
        if level == 1:  # under the country: no parent code
            for u in units:
                u["parent_code"] = None
        res = dix.put_level_units(reg, level, units)
        out["levels"][level] = {"created": len(res["created"]), "updated": res["updated"],
                                "missing_parent": len(res["missing_parent"]),
                                "mapped": len(items) - len(units)}
        if res["missing_parent"]:
            log.warning("GEO: [%s] %s level %s units without their parent (e.g. %s)", reg, len(res["missing_parent"]),
                        level, res["missing_parent"][:5])
        if isinstance(val.get("filename"), str) and val.get("col_code"):
            shapefiles.append({"level": level, "file": val["filename"].replace("\\", "/").split("/")[-1],
                               "colcode": val["col_code"], "skip": set(code_map)})
    out["geometries"] = import_shapes(reg, shapefiles, only_missing, source_crs,
                                      archive_name=f"{reg}_{source['di_country']}.zip")
    return out


def import_geography(region: dict, di_geo: dict, force: bool = False, only_missing: bool = False,
                     source_crs: str | None = None) -> dict:
    """Country unit, then each DesInventar level (index 0 -> admin level 1) with its units; then geometries
    (with only_missing, only for units that have none: existing boundaries are kept)."""
    reg = region["region_id"]
    dix.put_region(reg, name=region.get("name") or reg, sources="DI.net")
    out = {"levels": {}, "geometries": {}}
    if not level_units(reg, 0):
        name = region.get("name") or reg
        dix.put_level_units(reg, 0, [{"code": reg, "name": name, "label": strip_accents(name).upper(), "gid": reg}],
                            label="Country")
    if shared_database(reg, di_geo):
        log.info("GEO: [%s] DesInventar database shared by several countries - only the country unit", reg)
        return {"levels": {}, "geometries": {}, "shared_database": True}
    shapefiles = []
    for index in sorted(di_geo, key=int):
        val = di_geo[index]
        level = int(index) + 1
        items = val.get("items") or {}
        if not items:
            continue
        have = len(level_units(reg, level))
        if have and not force:
            log.info("GEO: level %s already has %s units - left as it is (use --force to add/update)", level, have)
            out["levels"][level] = {"existing": have}
        else:
            units = [{"code": str(code), "name": u["name"],
                      "label": strip_accents(u.get("label") or u["name"]).upper(),
                      "parent_code": u.get("parent") or None}
                     for code, u in items.items() if isinstance(u.get("name"), str)]
            res = dix.put_level_units(reg, level, units)
            out["levels"][level] = {"created": len(res["created"]), "updated": res["updated"],
                                    "missing_parent": len(res["missing_parent"])}
        if isinstance(val.get("filename"), str) and val.get("col_code"):
            shapefiles.append({"level": level, "file": val["filename"].replace("\\", "/").split("/")[-1],
                               "colcode": val["col_code"]})
    out["geometries"] = import_shapes(reg, shapefiles, only_missing, source_crs)
    return out


def _lonlat(x: float, y: float) -> bool:
    return math.isfinite(x) and math.isfinite(y) and -180.0 <= x <= 180.0 and -90.0 <= y <= 90.0


def to_wgs84(prj_wkt: str | None, bbox) -> tuple[object | None, str]:
    """
    (pyproj Transformer to WGS84 or None when none is needed, projection name).
    Without a .prj the coordinates must already be longitude/latitude; a .prj
    pyproj cannot read is refused (ValueError) rather than guessed.
    """
    if not prj_wkt or not prj_wkt.strip():
        if bbox is not None and len(bbox) >= 4 and not (_lonlat(bbox[0], bbox[1]) and _lonlat(bbox[2], bbox[3])):
            raise ValueError(f"no .prj and the coordinates are not longitude/latitude (bbox {list(bbox)})")
        return None, "WGS84 (no .prj, longitude/latitude coordinates)"
    from pyproj import CRS, Transformer
    from pyproj.exceptions import CRSError

    try:
        crs = CRS.from_user_input(prj_wkt)
    except CRSError as e:
        raise ValueError(f"unreadable .prj projection ({e})") from e
    if crs.equals(CRS.from_user_input(WGS84), ignore_axis_order=True):
        return None, crs.name
    return Transformer.from_crs(crs, WGS84, always_xy=True), crs.name


def project(geom: dict, transform) -> dict:
    """A GeoJSON geometry with its coordinates converted (x, y only; Z and M dropped)."""
    def conv(c):
        if c and isinstance(c[0], (int, float)):  # a point
            return list(transform.transform(c[0], c[1])) if transform else [c[0], c[1]]
        if c and c[0] and isinstance(c[0][0], (int, float)):  # a line or ring: converted at once
            xs, ys = [p[0] for p in c], [p[1] for p in c]
            if transform is not None:
                xs, ys = transform.transform(xs, ys)
            return [[x, y] for x, y in zip(xs, ys)]
        return [conv(p) for p in c]

    if geom.get("type") == "GeometryCollection":
        return {"type": "GeometryCollection", "geometries": [project(g, transform) for g in geom["geometries"]]}
    return {"type": geom["type"], "coordinates": conv(geom["coordinates"])}


def in_wgs84(geom: dict) -> bool:
    def ok(c):
        if c and isinstance(c[0], (int, float)):
            return _lonlat(c[0], c[1])
        return all(ok(p) for p in c)

    if geom.get("type") == "GeometryCollection":
        return all(in_wgs84(g) for g in geom["geometries"])
    return ok(geom["coordinates"])


def import_shapes(region_id: str, shapefiles: list[dict], only_missing: bool = False,
                  source_crs: str | None = None, archive_name: str | None = None) -> dict:
    """Geometries from <maps_dir>/<REG>.zip (DesInventar maps), matched to units by the level's code column;
    with only_missing, units that already have a geometry are left as they are; source_crs (e.g. EPSG:32733)
    replaces the shapefiles' .prj when that one is wrong."""
    archive = Path(settings.etl_maps_dir) / (archive_name or f"{region_id}.zip")
    if archive_name and not archive.is_file() and "_" in archive_name:
        # an extra source's maps may also be DesInventar's own export, DI_export_<source>.zip
        alt = archive.with_name(f"DI_export_{archive_name.split('_', 1)[1]}")
        archive = alt if alt.is_file() else archive
    if not shapefiles:
        return {"skipped": "no shapefiles in the geography list"}
    if not archive.is_file():
        log.info("No DesInventar maps at %s - geometries not imported", archive)
        return {"skipped": f"{archive} not found"}
    import shapefile  # pyshp

    out = {}
    with zipfile.ZipFile(archive) as z:
        names = {Path(n).name.lower(): n for n in z.namelist()}
        for spec in shapefiles:
            stem = Path(spec["file"]).stem.lower()
            parts = {ext: names.get(f"{stem}.{ext}") for ext in ("shp", "shx", "dbf")}
            if not parts["shp"] or not parts["dbf"]:
                out[spec["level"]] = {"skipped": f"{spec['file']} not in {archive.name}"}
                continue
            # DesInventar .dbf files are often Latin-1 ("CAÑAR"): the .cpg names the encoding when there is
            # one; otherwise undecodable bytes are replaced - only the (ASCII) code column is used here.
            cpg = names.get(f"{stem}.cpg")
            encoding = z.read(cpg).decode("ascii", "ignore").strip() if cpg else "utf-8"
            reader = shapefile.Reader(shp=io.BytesIO(z.read(parts["shp"])), dbf=io.BytesIO(z.read(parts["dbf"])),
                                      shx=io.BytesIO(z.read(parts["shx"])) if parts["shx"] else None,
                                      encoding=encoding or "utf-8", encodingErrors="replace")
            prj = names.get(f"{stem}.prj")
            try:
                wkt = source_crs or (z.read(prj).decode("latin-1") if prj else None)
                transform, crs_name = to_wgs84(wkt, reader.bbox)
            except ValueError as e:
                out[spec["level"]] = {"skipped": f"{spec['file']}: {e}"}
                log.warning("GEO: level %s not imported - %s", spec["level"], e)
                continue
            fields = [f[0] for f in reader.fields[1:]]
            if spec["colcode"] not in fields:
                out[spec["level"]] = {"skipped": f"column {spec['colcode']} not in {spec['file']}"}
                continue
            geometries, unreadable = {}, 0
            for i in range(len(reader)):  # one by one: a corrupt record is skipped, not the whole level
                try:
                    sr = reader.shapeRecord(i)
                    code = sr.record[fields.index(spec["colcode"])]
                    if code not in (None, "") and sr.shape.shapeType != 0:
                        geometries[str(code).strip()] = project(sr.shape.__geo_interface__, transform)
                except Exception as e:  # noqa: BLE001 - pyshp raises KeyError/struct errors on broken records
                    unreadable += 1
                    log.warning("GEO: level %s shape %s unreadable (%s: %s)", spec["level"], i, type(e).__name__, e)
            for c in spec.get("skip") or ():  # an extra source's mapped units keep their own outline
                geometries.pop(c, None)
            bad = [c for c, g in geometries.items() if not in_wgs84(g)]
            if bad:
                out[spec["level"]] = {"skipped": f"{len(bad)} geometries outside longitude/latitude after "
                                                 f"converting from {crs_name} (e.g. {bad[0]})"}
                continue
            kept = 0
            if only_missing:
                units = level_units(region_id, spec["level"])
                missing = {str(u["code"]) for u in units if not u.get("has_geometry")}
                kept = len({str(u["code"]) for u in units if u.get("has_geometry")} & set(geometries))
                geometries = {c: g for c, g in geometries.items() if c in missing}
            done, unknown = 0, []
            items = list(geometries.items())
            for i in range(0, len(items), 200):  # batches keep each transaction reasonable
                res = dix.put_level_geometries(region_id, spec["level"], dict(items[i:i + 200]))
                done += res["updated"]
                unknown += res["unknown_codes"]
            out[spec["level"]] = {"updated": done, "unknown_codes": len(unknown), "projection": crs_name}
            if unreadable:
                out[spec["level"]]["unreadable_shapes"] = unreadable
            if only_missing:
                out[spec["level"]]["kept_existing"] = kept
    return out


def _signed_area(ring: list) -> float:
    return sum(x1 * y2 - x2 * y1 for (x1, y1, *_), (x2, y2, *_) in itertools.pairwise(ring)) / 2


def rfc7946(geom: dict) -> dict:
    """A geometry with RFC 7946 ring order: exterior rings counterclockwise, holes clockwise."""
    def polygon(rings):
        return [r if (_signed_area(r) >= 0) == (i == 0) else r[::-1] for i, r in enumerate(rings)]

    if geom["type"] == "Polygon":
        return {"type": "Polygon", "coordinates": polygon(geom["coordinates"])}
    if geom["type"] == "MultiPolygon":
        return {"type": "MultiPolygon", "coordinates": [polygon(p) for p in geom["coordinates"]]}
    if geom["type"] == "GeometryCollection":
        return {"type": "GeometryCollection", "geometries": [rfc7946(g) for g in geom["geometries"]]}
    return geom


def unit_geojson(uid: str, unit: dict, geom: dict | None) -> dict:
    """One unit as an RFC 7946 FeatureCollection (empty when the unit has no geometry)."""
    features = [] if geom is None else [{
        "type": "Feature", "id": uid, "geometry": rfc7946(geom),
        "properties": {"id": uid, "national_id": str(unit["code"]).strip(), "name": unit["name"]}}]
    return {"type": "FeatureCollection", "features": features}


def unit_geometries(geo_ids: list[str]) -> dict[str, dict]:
    """geo_id -> geometry of the units that have one (no limit on the number of units)."""
    return dix.unit_geometries(geo_ids)


def export_geofiles(region: dict, path: Path | None = None) -> Path:
    """DTS geography files: <REG>.csv (id, parent, geodata, national_id, [iso3166], names) and geojson/<id>.geojson."""
    reg, lang = region["region_id"], region.get("lang") or "en"
    path = Path(path or Path(settings.etl_reports_dir) / "dts" / reg)
    (path / "geojson").mkdir(parents=True, exist_ok=True)
    for old in (path / "geojson").glob("*.geojson"):
        old.unlink()  # files of an earlier export would otherwise go into the zip
    units, code_of, country_copy = [], {}, {}
    for level in range(7):
        rows = level_units(reg, level)
        if not rows and level > 0:
            break
        if level == 1:  # DesInventar's level 0 is the country itself (ATG, DMA, GRD, LCA, URY, VCT): a level-1 copy
            country = {str(u["code"]).strip(): u["geo_id"] for u, _ in units}  # of it repeats its national_id, which
            country_copy = {u["geo_id"]: country[str(u["code"]).strip()]   # DELTA rejects: left out, its children
                            for u in rows if str(u["code"]).strip() in country}  # hang from the country
            rows = [u for u in rows if u["geo_id"] not in country_copy]
        geoms = unit_geometries([u["geo_id"] for u in rows])
        for u in sorted(rows, key=lambda u: str(u["code"])):
            code_of[u["geo_id"]] = u["code"]
            if u.get("parent_id") in country_copy:
                u = {**u, "parent_id": country_copy[u["parent_id"]]}
            units.append((u, geoms.get(u["geo_id"])))
    english = lang == "en"
    # file-safe ids: no whitespace, control or Windows-reserved characters (IDN has a code "kebayoran\n\n")
    # unique ids: a code repeated at a deeper level (IDN repeats each province at level 2 without a
    # geometry) gets a _L<level> suffix, so its file no longer overwrites the province's geometry
    uid_of, used = {}, set()
    for u, _ in units:
        c = str(u["code"])
        uid = re.sub(r"[^\w]+", "", c) if english else re.sub(r'[\s<>:"/\\|?*\x00-\x1f]+', "", c)
        if uid in used:
            uid = f"{uid}_L{u['level']}"
        used.add(uid)
        uid_of[u["geo_id"]] = uid
    out_rows, has_iso, left_out = [], False, set()
    for u, geom in units:
        if geom is None or u.get("parent_id") in left_out:
            left_out.add(u["geo_id"])  # DELTA rejects a division without geodata, then its children (no parent)
            continue
        uid = uid_of[u["geo_id"]]
        row = [uid, uid_of.get(u["parent_id"]), f"{uid}.geojson", str(u["code"]).strip(), u.get("iso_code")]
        row += [u["name"]] if english else [u.get("label"), u["name"]]
        has_iso = has_iso or u.get("iso_code") is not None
        out_rows.append(row)
        (path / "geojson" / f"{uid}.geojson").write_text(
            json.dumps(unit_geojson(uid, u, geom), ensure_ascii=False, indent=2), encoding="utf-8")
    header = ["id", "parent", "geodata", "national_id", "iso3166"] + (["en"] if english else ["en", lang])
    if not has_iso:
        header.pop(4)
        out_rows = [r[:4] + r[5:] for r in out_rows]
    with open(path / f"{reg}.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(header)
        w.writerows(out_rows)
    return path


def zip_geofiles(path: Path) -> Path:
    """<folder>.zip next to the folder export_geofiles wrote: <REG>.csv and geojson/<id>.geojson, as laid out there."""
    path = Path(path)
    out = path.with_suffix(".zip")
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for f in sorted(path.rglob("*")):
            if f.is_file():
                z.write(f, f.relative_to(path).as_posix())
    return out
