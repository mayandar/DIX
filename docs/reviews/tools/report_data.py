import collections
import csv
import json
import re
import sys

sys.stdout.reconfigure(encoding="utf-8")
SP, OUT = sys.argv[1], sys.argv[2]
H = {r["id"]: r for r in csv.DictReader(open(SP + "/hips.csv", encoding="utf-8"))}
REG = {r["region_id"]: r["name"] for r in csv.DictReader(open(SP + "/regions.csv", encoding="utf-8"))}
name = lambda h: (H[h]["name"] if h in H else h).replace("&amp;", "&").replace("\u200b", "")
def chain(h):
    out = []
    while h in H: out.insert(0, h); h = H[h]["parent_id"]
    return out
path = lambda h: " / ".join(name(x) for x in chain(h)) if h in H else h
# rules per region and HIP
rules = collections.defaultdict(list)   # (region, hip) -> rule tokens
glob = collections.defaultdict(list)
for h in H.values():
    for t in (h["join_rules"] or "").split("|"):
        t = t.strip()
        if not t: continue
        m = re.match(r"^([A-Z]{3})=(.*)$", t)
        if m: rules[(m.group(1), h["id"])].append(t)
        else: glob[h["id"]].append(t)
g = json.load(open(SP + "/graded.json", encoding="utf-8"))
ISSUE = {"wrong", "fallback", "vague", "sibling", "unknown-event-misfiled", "non-hazard-misfiled"}
def cause_of(o):
    a = o["grp_id"]
    if o["verdict"] == "fallback": return "no rule matched (Societal fallback)"
    if o["verdict"] == "unknown-event-misfiled" and o["ev"].strip().upper() == "OTHER" and not o["ca"].strip():
        return "blank cause matched a cause rule"
    if o["verdict"] == "vague" and o["basis"] == "cause": return "cause names the hazard, not used"
    if rules.get((o["reg_id"], a)): return "learned region rule"
    if glob.get(a): return "global rule"
    return "other"
tot = sum(o["n"] for o in g)
verd = collections.Counter(); 
for o in g: verd[o["verdict"]] += o["n"]
regions = collections.defaultdict(collections.Counter)
for o in g: regions[o["reg_id"]][o["verdict"]] += o["n"]
issues = collections.defaultdict(lambda: {"n": 0, "regions": collections.Counter(), "causes": collections.Counter(), "rules": set()})
for o in g:
    if o["verdict"] not in ISSUE: continue
    k = (o["ev"].strip(), o["grp_id"], o["expected"], o["verdict"])
    i = issues[k]; i["n"] += o["n"]; i["regions"][o["reg_id"]] += o["n"]; i["causes"][cause_of(o)] += o["n"]
    if o["ca"].strip(): i.setdefault("cause_text", collections.Counter())[o["ca"].strip()] += o["n"]
    for t in rules.get((o["reg_id"], o["grp_id"]), []): i["rules"].add(t)
issue_rows = []
for (ev, a, e, v), i in sorted(issues.items(), key=lambda kv: -kv[1]["n"]):
    ct = i.get("cause_text", collections.Counter())
    issue_rows.append({"event": ev or "(blank)", "assigned": path(a), "expected": path(e) if e in H else e, "verdict": v, "records": i["n"],
                       "regions": [r for r, _ in i["regions"].most_common()], "root": i["causes"].most_common(1)[0][0],
                       "causes": [c for c, _ in ct.most_common(3)], "rules": sorted(i["rules"])[:12]})
roots = collections.Counter()
for r in issue_rows: roots[r["root"]] += r["records"]
# proposed corrections: region + event -> expected HIP, as an exact event-name rule
fix = collections.defaultdict(lambda: {"n": 0})
for o in g:
    if o["verdict"] in ("wrong", "fallback", "sibling", "unknown-event-misfiled") and o["expected"] in H and o["basis"] != "cause":
        k = (o["reg_id"], o["ev"].strip(), o["expected"]); fix[k]["n"] += o["n"]; fix[k]["from"] = path(o["grp_id"])
fixes = [{"region": r, "event": ev, "rule": f"{r}={ev}", "hip_id": e, "hip": path(e), "from": f["from"], "records": f["n"]}
         for (r, ev, e), f in sorted(fix.items(), key=lambda kv: -kv[1]["n"])]
# learned region rules that point at a HIP judged wrong for an event of that region
bad_rules = collections.Counter()
for o in g:  # records of the rule's own region only
    if o["verdict"] in ("wrong", "sibling") and o["expected"] in H and cause_of(o) == "learned region rule":
        for t in rules[(o["reg_id"], o["grp_id"])]: bad_rules[(t, path(o["grp_id"]), path(o["expected"]))] += o["n"]
reg_rows = []
for reg, c in regions.items():
    n = sum(c.values())
    reg_rows.append({"region": reg, "name": REG.get(reg, reg), "records": n, **{k: c.get(k, 0) for k in ("ok", "fallback", "wrong", "vague", "sibling", "non-hazard", "unknown-event", "unknown-event-misfiled", "non-hazard-misfiled")}})
reg_rows.sort(key=lambda r: -(r["fallback"] + r["wrong"]) / r["records"])
data = {"total": tot, "verdicts": dict(verd), "roots": dict(roots), "regions": reg_rows, "issues": issue_rows,
        "fixes": fixes, "bad_rules": [{"rule": t, "assigned": a, "expected": e, "records": n} for (t, a, e), n in bad_rules.most_common()],
        "rules_total": sum(len(v) for v in rules.values()) + sum(len(v) for v in glob.values()), "events": len({o["ev"].strip().lower() for o in g})}
json.dump(data, open(OUT + "/review_data.json", "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
with open(OUT + "/hips_review_combinations.csv", "w", encoding="utf-8", newline="") as f:
    w = csv.writer(f); w.writerow(["region", "event", "cause", "records", "assigned_hip", "assigned_path", "expected_hip", "expected_path", "basis", "verdict"])
    for o in sorted(g, key=lambda o: (o["reg_id"], -o["n"])):
        w.writerow([o["reg_id"], o["ev"], o["ca"], o["n"], o["grp_id"], path(o["grp_id"]), o["expected"] or "", path(o["expected"]) if o["expected"] in H else (o["expected"] or ""), o["basis"], o["verdict"]])
with open(OUT + "/hips_review_proposed_rules.csv", "w", encoding="utf-8", newline="") as f:
    w = csv.writer(f); w.writerow(["region", "event", "proposed_rule", "hip_id", "hip_path", "currently", "records"])
    for x in fixes: w.writerow([x["region"], x["event"], x["rule"], x["hip_id"], x["hip"], x["from"], x["records"]])
print("issues", len(issue_rows), "fixes", len(fixes), "bad learned rules", len(bad_rules))
print("roots", roots.most_common())
print("worst regions", [(r["region"], r["records"], round(100*(r["fallback"]+r["wrong"])/r["records"])) for r in reg_rows[:15]])
print("bad rules top", bad_rules.most_common(25))
