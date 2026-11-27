# Copyright OSSO Foundation 2026. Designed by Mario Yandar
# Description: Applies the approved assets-to-sectors corrections
# (sector_proposals.csv, "confirm all" 2026-11-02) to dmg.assets in one
# transaction: field sector -> sector_id, measure, parent -> parent_id,
# kind (migration 011). Backup: db/backups/2026-11-02_assets_all.csv.
import csv
import sys
from collections import Counter
from pathlib import Path

from dix_common import db
from dix_dmg.config import settings

COLUMN = {"sector": "sector_id", "measure": "measure", "parent": "parent_id", "kind": "kind"}


def main(dry_run: bool) -> None:
    rows = list(csv.DictReader(open(Path(__file__).parent / "sector_proposals.csv", encoding="utf-8")))
    db.init_pool(settings.conninfo, 1, 2, "dix-sectors-review")
    done = Counter()
    try:
        with db.transaction() as cur:
            for r in rows:
                if r["id"] == "dis20" and r["field"] == "measure":
                    continue  # chick peas are a crop (moved to C2C): hectares is right - proposal error
                col = COLUMN[r["field"]]
                cur.execute(f"UPDATE dmg.assets SET {col} = %s WHERE id = %s", (r["proposed"], r["id"]))
                if cur.rowcount != 1:
                    raise SystemExit(f"{r['id']}: no such asset")
                done[r["field"]] += 1
            print(dict(done))
            if dry_run:
                raise _Rollback()
    except _Rollback:
        print("dry run: rolled back")
    finally:
        db.close_pool()


class _Rollback(Exception):
    pass


if __name__ == "__main__":
    main("--dry-run" in sys.argv)
