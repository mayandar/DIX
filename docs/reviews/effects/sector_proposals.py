# Copyright OSSO Foundation 2026. Designed by Mario Yandar
# Description: Assets-to-sectors review (2026-11-02): proposals for the standard
# assets (sector, measure, parent) and for the region assets (kind: what the
# field really is; sector for the real assets), written to sector_proposals.csv.
import csv
import re
import sys
from pathlib import Path

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))
from sectors import asset_kind, asset_sector

out = []


def add(group, aid, label, field, current, proposed, reason, recs):
    out.append({"group": group, "id": aid, "label": label[:90], "field": field, "current": current,
                "proposed": proposed, "reason": reason, "records": recs})


# G. Standard assets: sector (by DELTA code range), measure and parent
SECTOR_OF = [(352, 399, "0301", "transport"), (400, 403, "0303", "information and communication"),
             (404, 409, "0403", "government buildings"), (410, 410, "0405", "fire station"),
             (411, 427, "0405", "protective and green infrastructure"), (437, 452, "0302", "energy and electricity"),
             (453, 462, "0304", "water"), (463, 473, "0305", "sewerage"), (474, 484, "030503", "solid waste")]
std = list(csv.DictReader(open(HERE / "assets_standard.csv", encoding="utf-8")))
for a in std:
    m = re.fullmatch(r"dis(\d+)", a["id"])
    if m:
        n = int(m.group(1))
        for lo, hi, sec, why in SECTOR_OF:
            if lo <= n <= hi and a["sector_id"] != sec:
                add("G", a["id"], a["name"], "sector", a["sector_id"], sec, why, a["recs"])
    if a["id"] == "C5C_road" and a["sector_id"] != "0301":
        add("G", a["id"], a["name"], "sector", a["sector_id"], "0301", "roads are transport (was Productive)", a["recs"])
    if a["id"] == "C5C" and a["sector_id"] != "03":
        add("G", a["id"], a["name"], "sector", a["sector_id"], "03", "generic infrastructure, not only transport", a["recs"])
    if a["parent_id"] == "C2L" and a["measure"] == "hectares":
        add("G", a["id"], a["name"], "measure", "hectares", "units", "animals are counted, not measured in hectares", a["recs"])
    if a["id"] == "dis20" and a["parent_id"] == "C2L":
        add("G", a["id"], a["name"], "parent", "C2L", "C2C", "chick peas are a crop, not livestock", a["recs"])

# K and S. Region assets: what the field is, then the sector of the real assets
reg = list(csv.DictReader(open(HERE / "assets_region.csv", encoding="utf-8")))
WHY = {"metadata": "record metadata (ids, coordinates, dates, types, places)", "money": "an amount of money",
       "indicator": "an indicator (rate, ratio, rainfall, wind)", "people": "people (human effect stored as an asset)",
       "relief": "relief items distributed", "response": "response resources deployed"}
for a in reg:
    var = a["id"].split("=", 1)[1]
    label = a["name"] or a["description"] or var
    kind, kw = asset_kind(a["name"], a["description"], var)
    if kind != "asset":
        add("K", a["id"], label, "kind", "asset", kind, f"{WHY[kind]} ('{kw}')", a["recs"])
        continue
    sec, kw = asset_sector(a["name"], a["description"], var)
    if sec != a["sector_id"]:
        add("S", a["id"], label, "sector", a["sector_id"], sec, f"'{kw}'", a["recs"])

with open(HERE / "sector_proposals.csv", "w", newline="", encoding="utf-8") as f:
    w = csv.DictWriter(f, fieldnames=list(out[0].keys())); w.writeheader(); w.writerows(out)
from collections import Counter

print(len(out), Counter(o["group"] for o in out), Counter(o["group"] for o in out if o["records"] not in ("0", "")))
