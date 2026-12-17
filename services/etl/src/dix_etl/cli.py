# Copyright UNDRR 2026. Delta importation middleware. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: DIX_ETL command line (DIX_4 ETL main.py flags):
#   dix-etl -c COL --register [--di-country col]                     add a region (checked in DesInventar)
#   dix-etl -c COL --setup URL=https://delta.example/api/,KEY=abc   DELTA endpoint of a region
#   dix-etl -c COL -d geography | effects | hazards | datacards     DesInventar -> DIX (datacards: once)
#   dix-etl -c COL -d reclassify [--dry-run]                      re-match records after HIPs rules change
#   dix-etl -c COL -u geofiles | setup | disrecords | resendDR | deleteDR | syncDR   DIX -> DTS/DELTA
#   dix-etl -c COL -u geofiles [--dry-run]   geography files, zipped and sent to DELTA division/upload
# Without -c every registered region runs. A region must be registered
# before anything runs on it; two runs never work on the same region at
# once (advisory lock). Each command is recorded in etl.runs. DIX is read
# and written in its database (DB_* / DATABASE_URL): no DIX service has to
# be running.

import argparse
import json
import logging
import re
import sys

from dix_common import db

from dix_etl import NAME, __version__, delta, dix, effects, geography, hazards, peers, records, store
from dix_etl.config import settings
from dix_etl.report import render, summary
from dix_etl.translate import Translator

log = logging.getLogger("dix_etl")

DOWNLOADS = ("geography", "effects", "hazards", "datacards", "reclassify")
UPLOADS = ("geofiles", "setup", "disrecords", "resendDR", "deleteDR", "syncDR")
REGION_ID = re.compile(r"^[A-Z]{3}$")


def parse_setup(text: str) -> dict:
    fields = {}
    for pair in text.split(","):
        if "=" in pair:
            k, v = pair.split("=", 1)
            fields[k.strip().upper()] = v.strip()
    return fields


def register(region_id: str, di_country: str | None) -> None:
    """Adds a region after checking DesInventar has it (a mistyped id never creates a region)."""
    country = (di_country or region_id).lower()
    geo = peers.di_get(f"geographylist?country={country}").get("geo")
    if not geo:
        raise SystemExit(f"DesInventar has no geography for '{country}' - region {region_id} not registered "
                         "(use --di-country when the DesInventar code differs)")
    dix.put_region(region_id, sources="DI.net")
    store.set_region(region_id, di_country=di_country.lower() if di_country else None)
    log.info("[%s] registered (DesInventar '%s', %s admin levels)", region_id, country, len(geo))


def run_command(region: dict, command: str, args) -> dict:
    reg = region["region_id"]
    country = (region.get("di_country") or reg).lower()
    if command == "geography":
        return geography.import_geography(region, peers.di_get(f"geographylist?country={country}").get("geo") or {},
                                          force=args.force, only_missing=args.only_missing,
                                          source_crs=args.source_crs)
    if command == "effects":
        di_effects = peers.di_get(f"effectslist?country={country}").get("effects") or {}
        if not di_effects:
            # DesInventar answers nothing for a database without extra variables (an empty dictionary):
            # its cards' standard eff_* fields are linked to the base effects instead
            card = next(iter((peers.di_get(f"datacards?country={country}&page=0").get("datacards") or {}).values()), None)
            return effects.sync_base_effects(region, card or {})
        return effects.sync_effects(region, di_effects, Translator(region.get("lang")))
    if command == "hazards":
        return hazards.learn_rules(region, peers.di_get(f"hazardslist?country={country}").get("hazards") or {},
                                   Translator(region.get("lang")))
    if command == "reclassify":
        return hazards.reclassify(region, peers.di_get(f"hazardslist?country={country}").get("hazards") or {},
                                  dry_run=args.dry_run)
    if command == "datacards":
        completed = store.completed_import(reg)
        if not completed:
            # the codes of the cards must have their HIPs rules before the cards are matched
            hazards.learn_rules(region, peers.di_get(f"hazardslist?country={country}").get("hazards") or {},
                                Translator(region.get("lang")))
        return records.import_datacards(region, max_pages=args.max_pages, completed=completed, force=args.force)
    if command == "geofiles":
        path = geography.export_geofiles(region)
        zipped = geography.zip_geofiles(path)
        out = {"path": str(path), "zip": str(zipped)}
        if args.dry_run or not region.get("delta_url"):
            out["uploaded"] = False  # files only: --dry-run, or no DELTA URL (--setup URL=...)
            return out
        return {**out, "uploaded": True, **delta.upload_geofiles(region, zipped)}
    if command == "setup":
        return delta.setup(region)
    if command == "disrecords":
        out = delta.upload_records(region, run_id=args.run_id, limit=args.limit)
        rep = out["report"]
        log.info("[%s] upload: %s/%s succeeded, %s failed, %s with a safe date, %s skipped. Report: %s", reg,
                 rep["succeeded"], rep["total"], rep["failed"], rep["safe_date"], len(rep["skipped"]), out["path"])
        return out
    if command == "resendDR":
        return delta.resend_records(region)
    if command == "deleteDR":
        return delta.delete_records(region)
    if command == "syncDR":
        return delta.sync_records(region)
    raise ValueError(f"unknown command {command}")


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="dix-etl",
                                     description=f"{NAME} {__version__}: DesInventar -> DIX (once), DIX -> DTS/DELTA")
    parser.add_argument("--version", action="version", version=f"{NAME} {__version__}")
    parser.add_argument("-c", "--country", help="Region id (ISO3); default: every registered region")
    parser.add_argument("-d", "--download", choices=DOWNLOADS, help="DesInventar -> DIX")
    parser.add_argument("-u", "--upload", choices=UPLOADS, help="DIX -> DTS/DELTA (geofiles: DTS geography files, zipped and uploaded)")
    parser.add_argument("--register", action="store_true", help="Add the region (-c) after checking DesInventar has it")
    parser.add_argument("--di-country", help="--register: DesInventar country code when it differs from the region id")
    parser.add_argument("--setup", help="Region's DTS/DELTA API: URL=myurl,KEY=mykey (either may be left out)")
    parser.add_argument("--max-pages", type=int, help="datacards: stop after N pages (testing; the import stays unfinished)")
    parser.add_argument("--force", action="store_true", help="geography: also add/update levels that already have units; datacards: also write again the cards already in DIX (overwrites their records from DesInventar)")
    parser.add_argument("--only-missing", action="store_true", help="geography: add boundaries only to units without one")
    parser.add_argument("--source-crs", help="geography: projection of the shapefiles (e.g. EPSG:32733) when their .prj is wrong")
    parser.add_argument("--limit", type=int, help="disrecords: upload at most N records")
    parser.add_argument("--dry-run", action="store_true", help="reclassify: report the moves, change nothing; geofiles: write the zip, do not upload")
    args = parser.parse_args(argv)
    logging.basicConfig(format="[%(levelname)s] %(message)s", level=logging.INFO)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    if not (args.download or args.upload or args.setup or args.register):
        parser.error("give -d, -u, --register or --setup")
    if args.country:
        args.country = args.country.strip().upper()
        if not REGION_ID.match(args.country):
            parser.error(f"-c {args.country}: a region id is an ISO3 code (3 letters)")
    if (args.setup or args.register) and not args.country:
        parser.error("--register and --setup need -c")

    # datacards are written by ETL_WORKERS threads; the region lock keeps one more connection
    db.init_pool(settings.conninfo, 1, settings.etl_workers + 2, "dix_etl")
    failed = False
    try:
        if args.register:
            register(args.country, args.di_country)
        if args.country and not store.regions(args.country):
            log.error("[%s] is not a registered region - add it with: dix-etl -c %s --register", args.country,
                      args.country)
            return 2
        if args.setup:
            fields = parse_setup(args.setup)
            if not fields.get("URL") and not fields.get("KEY"):
                parser.error("--setup needs URL=... and/or KEY=...")
            store.set_region(args.country, fields.get("URL"), fields.get("KEY"))
            log.info("[%s] DELTA %s updated", args.country, " and ".join(k for k in ("URL", "KEY") if fields.get(k)))
        regions = store.regions(args.country)
        for command in [c for c in (args.download, args.upload) if c]:
            for region in regions:
                reg = region["region_id"]
                try:
                    with store.region_lock(reg):
                        failed |= not _run(region, command, args)
                except store.RegionBusy as e:
                    failed = True
                    log.error("[%s] %s not run: %s", reg, command, e)
            if command == "reclassify" and not args.dry_run:
                dix.refresh_views()  # once, after every region moved
    finally:
        db.close_pool()
    return 1 if failed else 0


def _run(region: dict, command: str, args) -> bool:
    reg = region["region_id"]
    args.run_id = store.start_run(reg, command)
    log.info("[%s] %s started (%s %s)", reg, command, NAME, __version__)
    try:
        out = run_command(region, command, args)
        rep = out.pop("report", None) if isinstance(out, dict) else None
        report_text = None
        if rep:
            report_text = render(rep)
            out["summary"] = summary(rep)
        store.finish_run(args.run_id, "done", json.loads(json.dumps(out, default=str)), report_text)
        log.info("[%s] %s done: %s", reg, command, json.dumps(out, default=str)[:800])
        return True
    except Exception as e:  # noqa: BLE001 - recorded on the run, then the next region
        store.finish_run(args.run_id, "failed", {}, error=f"{type(e).__name__}: {e}")
        log.error("[%s] %s failed: %s", reg, command, e)
        return False


if __name__ == "__main__":
    sys.exit(main())
