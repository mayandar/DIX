# Copyright OSSO Foundation 2026. Designed by Mario Yandar
# Description: Effects review (2026-11-02): the proposed correction of every
# region-defined effect that needs one, written to effects_proposals.csv.
# Actions: type (human effect type change), asset (livestock: human -> region
# asset, deaths as destroyed heads), human (region asset -> human effect),
# notcount (not a count of people: kept, type otherhuman, never in totals),
# duplicate (copy of a standard field: kept out of totals / asset unlinked).
import csv
import re
from pathlib import Path

HERE = Path(__file__).parent
human = {r["id"]: r for r in csv.DictReader(open(HERE / "human_ext.csv", encoding="utf-8"))}
assets = {r["id"]: r for r in csv.DictReader(open(HERE / "assets_ext.csv", encoding="utf-8"))}

out = []
def add(eid, action, new, reason, group):
    src = human.get(eid) or assets.get(eid)
    assert src, eid
    cur = src.get("type") or "asset"
    if action == "type" and cur == new:
        return
    d = src["description"] or ""
    en = d.split("| en:")[-1].strip() if "| en:" in d else d
    out.append({"group": group, "id": eid, "region": eid.split("=")[0], "label": en[:90], "current": cur,
                "action": action, "proposed": new, "records": src["recs"], "value_sum": src["total"], "reason": reason})

# A. Animals counted as human deaths -> region assets (livestock, heads)
for eid in [k for k in human if re.search(r"=(ext_(camel|cow|goat|horse|pet|sheep)_dead|ext_de_(v_)?(buffalo|chicken|cow|duck|goat|pig)|ext_no_of_poultry_died|ext_(goats|pigs|poultry|rabbits|sheep|wildlife)_deaths)$", k)]:
    add(eid, "asset", "livestock asset (heads lost)", "animals, not people", "A")

# B. Not a count of people
for eid, why in {
    "AGO=ext_a_1": "rate per 100,000", "AGO=ext_a_2": "rate per 100,000", "AGO=ext_a_3": "rate per 100,000",
    "ZMB=ext_a_1": "rate per 100,000", "ZMB=ext_a_2": "rate per 100,000", "ZMB=ext_a_3": "rate per 100,000",
    "MNG=ext_age_of_dead": "age of the dead (years), summed as deaths",
    "LKA=ext_rel_injur": "relief payment (money) for injury, summed as injured",
    "NAM=ext_evacuation_from": "place name", "NAM=ext_evacuation_to": "place name",
    "NAM=ext_no_of_relocation_camps": "count of camps", "NAM=ext_no_of_relocation_sites": "count of sites",
    "PRY=ext_eef006": "a date", "URY=ext_eef024": "the record's author",
    "COL=ext_eef027": "relief item (toothbrushes)", "COL=ext_eef028": "relief item value",
    "RWA=ext_womenbucket_provided": "relief item", "SWZ=ext_no_households_benefitted": "assistance beneficiaries",
}.items():
    add(eid, "notcount", "otherhuman, out of totals", why, "B")
for eid in [k for k in human if re.search(r"=ext_existem", k)]:
    add(eid, "notcount", "otherhuman, out of totals", "yes/no flag ('there are ...'), value 1", "B")
for eid in [k for k in assets if re.search(r"^TZA=ext_a_[123]$|=ext_existem", k)]:
    add(eid, "notcount", "unlink (not an asset)", "rate per 100,000 or yes/no flag", "B")

# C. Wrong human effect type
T = {}
for k in human:
    v = k.split("=", 1)[1]
    if re.match(r"KHM=ext_num_victdeath_", k): T[k] = ("deaths", "Khmer 'ស្លាប់' = dead")
    elif re.match(r"KHM=ext_num_(victevct|evacuated)_", k): T[k] = ("displaced", "evacuated")
    elif re.match(r"KHM=ext_num_(aff|vict)_", k): T[k] = ("directaffected", "affected / victims")
    elif re.match(r"KHM=ext_num_(drown|people_drown)", k): T[k] = ("deaths", "drowned people")
    elif re.match(r"KHM=ext_num_(diarrhea|food_poison|haemorhagic|malaria|redeye|respiration|snakebit|typiod)", k): T[k] = ("injured", "ill or injured (Sendai: injured or ill)")
    elif re.match(r"MMR=ext_mi_", k): T[k] = ("missing", "'missed' = missing")
    elif re.match(r"MNG=ext_\w*disappearance", k): T[k] = ("missing", "disappeared")
    elif re.match(r"MNG=ext_\w*(burnt|deseased)", k): T[k] = ("injured", "burnt / ill (Sendai: injured or ill)")
    elif re.match(r"MOZ=ext_(obitos|existemobito|existemopbito)", k) and not k.startswith("MOZ=ext_existem"): T[k] = ("deaths", "'óbitos' = deaths (translated as 'habits')")
    elif re.match(r"MOZ=ext_criancasferidas", k): T[k] = ("injured", "injured children")
    elif re.match(r"MOZ=ext_(numero\w*|familias)transferid", k): T[k] = ("displaced", "transferred = relocated")
    elif re.match(r"YEM=ext_killed", k): T[k] = ("deaths", "killed")
    elif re.match(r"YEM=ext_missing", k): T[k] = ("missing", "missing")
    elif re.match(r"YEM=ext_(men|women|children|elder)victims", k): T[k] = ("directaffected", "victims")
    elif re.match(r"LAO=ext_affected_children", k): T[k] = ("directaffected", "Lao text says affected")
    elif re.match(r"(SWZ|ZMB)=ext_men_injured", k): T[k] = ("injured", "variable is men_injured (description copied from killed)")
    elif k == "KEN=ext_number_of_children_killed": T[k] = ("deaths", "children killed")
    elif re.match(r"IDN=ext_\w*_lost$", k): T[k] = ("missing", "Indonesian 'hilang' (lost) = missing")
    elif re.match(r"IDN=ext_\w*(suffer|suffers|suffered)$", k): T[k] = ("directaffected", "'menderita' (suffer) = affected")
    elif re.match(r"IDN=ext_\w*refugees$", k): T[k] = ("displaced", "refugees / displaced")
    elif k == "IDN=ext_pregnant_women_die": T[k] = ("deaths", "died")
    elif k == "MDG=ext_s_nb_pers_ax": T[k] = ("injured", "asphyxiated by smoke")
    elif re.match(r"(GIN|LBR|SLE)=ext_number_of_people_needed_medica", k): T[k] = ("injured", "needed medical care (Sendai: injured or ill)")
    elif k == "LKA=ext_pe_camp": T[k] = ("displaced", "people in camps")
    elif k in ("ECU=ext_eef002", "ECU=ext_eef004"): T[k] = ("displaced", "sheltered / in host families")
    elif k == "COL=ext_eef094": T[k] = ("indirectaffected", "affected by service rationing")
    elif k in ("YEM=ext_damagedbridges", "YEM=ext_destroyedbridges"): T[k] = ("asset", "bridges (description is wrong)")
for k, (new, why) in T.items():
    if new == "asset":
        add(k, "asset", "infrastructure asset (bridges)", why, "C")
    else:
        add(k, "type", new, why, "C")

# D. Copies of standard fields
add("ESP=ext_no_evacuados", "duplicate", "out of totals", "same value as 'evacuated' in 600 of 600 records", "D")
add("ESP=ext_no_heridos", "duplicate", "out of totals", "same value as 'injured' in 66 of 66 records", "D")
add("ESP=ext_no_fallecidos", "duplicate", "unlink asset", "deaths stored as an asset; same as 'deaths' in 410 of 410", "D")

# E. Region assets that are people
add("ECU=ext_eef025", "human", "otherhuman (families)", "families affected ('Flia. Damnificados')", "E")
for k in ("MOZ=ext_numeroalunosafectados", "MOZ=ext_numeroalunosafectadosed"):
    add(k, "human", "indirectaffected", "students whose school was destroyed/damaged", "E")

with open(HERE / "effects_proposals.csv", "w", newline="", encoding="utf-8") as f:
    w = csv.DictWriter(f, fieldnames=list(out[0].keys())); w.writeheader(); w.writerows(out)
from collections import Counter

print(len(out), Counter(o["group"] for o in out))
