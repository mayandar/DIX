# Approved corrections (items 1-353) -> rule changes: region code rules moved to the approved HIP,
# event-name rules where the event has no code, cause rules for diseases and generic events.
import collections
import csv
import json
import sys

sys.stdout.reconfigure(encoding="utf-8")
SP = sys.argv[1]
H = {r["id"]: r for r in csv.DictReader(open(SP + "/hips.csv", encoding="utf-8"))}
tokens = {h: [t.strip() for t in (r["join_rules"] or "").split("|") if t.strip()] for h, r in H.items()}
di = json.load(open(SP + "/di_hazards.json", encoding="utf-8"))
g = json.load(open(SP + "/graded.json", encoding="utf-8"))
APPROVED = ("wrong", "fallback", "sibling", "vague")
adds, removes = set(), set()   # (hip, token)
expected = {}                  # (region, event, cause) -> hip, for checking the dry run
no_code = collections.Counter(); by_code = 0
cause_rules = collections.defaultdict(set)  # (event, hip) -> causes
for o in g:
    if o["verdict"] not in APPROVED or o["expected"] not in H: continue
    ev = o["ev"].strip(); exp = o["expected"]; reg = o["reg_id"]
    expected[(reg, o["ev"], o["ca"])] = exp
    if o["basis"] == "cause":
        cause_rules[(ev.replace("'", ""), exp)].add(o["ca"].replace("'", "").strip()); continue
    codes = [c for c, n in di[reg].items() if n.strip() == ev]
    toks = [f"{reg}={c.upper().strip()}" for c in codes] or [f"{reg}={ev.replace(chr(39), '')}"]
    if not codes: no_code[(reg, ev)] += o["n"]
    else: by_code += o["n"]
    for t in toks:
        adds.add((exp, t))
        for h, ts in tokens.items():
            if h != exp and t in ts: removes.add((h, t))
for (ev, hip), causes in cause_rules.items():
    adds.add((hip, f"?{ev}>{','.join(sorted(causes))}"))
adds = {(h, t) for h, t in adds if t not in tokens[h]}
bad = [t for _, t in adds if "|" in t]
plan = {"add": sorted(adds), "remove": sorted(removes), "expected": [[*k, v] for k, v in expected.items()]}
json.dump(plan, open(SP + "/rule_plan.json", "w", encoding="utf-8"), ensure_ascii=False)
print("rules to add", len(adds), "(cause rules", sum(1 for _, t in adds if t.startswith("?")), ") to remove", len(removes), "| tokens with '|':", bad)
print("records via code rules", by_code, "via event-name rules", sum(no_code.values()), "in", len(no_code), "region-events")
print("sample removes", sorted(removes)[:12])
print("event-name rules", list(no_code.items())[:15])
