# Copyright OSSO Foundation 2026. Designed by Mario Yandar
# Description: Applies the approved effects corrections (effects_proposals.csv,
# "confirm all" 2026-11-02) to the Damages schema in one transaction, as the
# Damages role. Backups: db/backups/2026-11-02_effects_*.csv.
#   type      human effect type change
#   notcount  human: type otherhuman + note; asset: region link removed (data kept)
#   asset     human -> region asset (livestock: heads destroyed, or value; bridges)
#   human     region asset -> human effect (values move from damages.total)
#   duplicate human: note only (rule S keeps it out of totals); asset: link removed
import csv
import sys
from pathlib import Path

from dix_common import db
from dix_dmg.config import settings

NOTE_NOT_COUNT = " [not a count of people: out of totals]"
NOTE_COPY = " [copy of a standard field: out of totals]"


def main(dry_run: bool) -> None:
    rows = list(csv.DictReader(open(Path(__file__).parent / "effects_proposals.csv", encoding="utf-8")))
    db.init_pool(settings.conninfo, 1, 2, "dix-effects-review")
    done = {}
    with db.transaction() as cur:
        for r in rows:
            eid, action, new = r["id"], r["action"], r["proposed"]
            is_human = r["current"] != "asset"
            if action == "type":
                cur.execute("UPDATE dmg.humaneff SET type = %s WHERE id = %s", (new, eid))
            elif action in ("notcount", "duplicate") and is_human:
                note = NOTE_NOT_COUNT if action == "notcount" else NOTE_COPY
                cur.execute("""UPDATE dmg.humaneff SET type = 'otherhuman',
                               description = CASE WHEN position(%s in coalesce(description,'')) > 0 THEN description
                                                  ELSE coalesce(description,'') || %s END WHERE id = %s""",
                            (note.strip(), note, eid))
                if action == "duplicate":  # a copy keeps its type: only the note
                    cur.execute("UPDATE dmg.humaneff SET type = %s WHERE id = %s", (r["current"], eid))
            elif action in ("notcount", "duplicate"):
                cur.execute("DELETE FROM dmg.regeffects WHERE asset_id = %s", (eid,))
            elif action == "asset":
                he = _one(cur, "SELECT * FROM dmg.humaneff WHERE id = %s", eid)
                value = "_v_" in eid  # MMR '... (Value Ks)': an amount of money
                bridges = "bridges" in eid
                if _one(cur, "SELECT 1 AS x FROM dmg.assets WHERE id = %s", eid):
                    raise SystemExit(f"asset {eid} exists already")
                cur.execute("""INSERT INTO dmg.assets (id, name, description, sector_id, measure, codeqt_tot, codeqt_dst, codeqt_eco)
                               VALUES (%s, %s, %s, %s, %s, NULL, %s, %s)""",
                            (eid, he["name"], he["description"], "0301" if bridges else "0101",
                             "units" if bridges else "heads", None if value else he["codeqt"], he["codeqt"] if value else None))
                col = "economic" if value else "destroyed"
                cur.execute(f"""INSERT INTO dmg.damages (record_id, asset_id, {col})
                                SELECT record_id, %s, value FROM dmg.human WHERE humaneff_id = %s AND value IS NOT NULL""", (eid, eid))
                cur.execute("DELETE FROM dmg.human WHERE humaneff_id = %s", (eid,))
                cur.execute("UPDATE dmg.regeffects SET humaneff_id = NULL, asset_id = %s WHERE humaneff_id = %s", (eid, eid))
                cur.execute("DELETE FROM dmg.humaneff WHERE id = %s", (eid,))
            elif action == "human":
                a = _one(cur, "SELECT * FROM dmg.assets WHERE id = %s", eid)
                htype = "otherhuman" if new.startswith("otherhuman") else new
                cur.execute("INSERT INTO dmg.humaneff (id, name, description, type, codeqt) VALUES (%s, %s, %s, %s, %s)",
                            (eid, a["name"], a["description"], htype, a["codeqt_tot"]))
                cur.execute("""INSERT INTO dmg.human (record_id, humaneff_id, value, withaffect)
                               SELECT record_id, %s, round(total)::int, true FROM dmg.damages
                               WHERE asset_id = %s AND total > 0""", (eid, eid))
                cur.execute("DELETE FROM dmg.damages WHERE asset_id = %s", (eid,))
                cur.execute("UPDATE dmg.regeffects SET asset_id = NULL, humaneff_id = %s WHERE asset_id = %s", (eid, eid))
                cur.execute("DELETE FROM dmg.assets WHERE id = %s", (eid,))
            else:
                raise SystemExit(f"unknown action {action} for {eid}")
            done[action] = done.get(action, 0) + 1
        print(done)
        if dry_run:
            raise _Rollback()


class _Rollback(Exception):
    pass


def _one(cur, sql, *params):
    cur.execute(sql, params)
    return cur.fetchone()


if __name__ == "__main__":
    try:
        main("--dry-run" in sys.argv)
    except _Rollback:
        print("dry run: rolled back")
    finally:
        db.close_pool()
