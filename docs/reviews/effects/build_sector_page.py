# Copyright OSSO Foundation 2026. Designed by Mario Yandar
# Description: Builds sectors_review.html and sector_corrections_for_approval.md
# from sector_proposals.csv (assets-to-sectors review, 2026-11-02).
import csv
import html
from collections import Counter, defaultdict
from pathlib import Path

H = Path(__file__).parent
rows = sorted(csv.DictReader(open(H / "sector_proposals.csv", encoding="utf-8")), key=lambda r: ("GKS".index(r["group"]), r["proposed"], r["id"]))
SECT = {"01": "Productive", "0101": "Agriculture", "0102": "Industry", "02": "Social", "0201": "Health",
        "0202": "Education", "0203": "Housing", "0204": "Culture", "03": "Infrastructures", "0301": "Transportation",
        "0302": "Energy and Electricity", "0303": "Information and Communication", "0304": "Water",
        "0305": "Sanitation", "030503": "Urban solid waste", "04": "Cross-cutting", "0403": "Governance",
        "0405": "Disaster Risk Management"}
KIND = {"metadata": "Record metadata", "money": "Amounts of money", "indicator": "Indicators", "people": "People",
        "relief": "Relief items", "response": "Response resources"}
for i, r in enumerate(rows, 1):
    r["n"] = i
name = lambda s: f"{SECT.get(s, s)} ({s})" if s in SECT else s
rng = {g: (min(r["n"] for r in rows if r["group"] == g), max(r["n"] for r in rows if r["group"] == g)) for g in "GKS"}

# Markdown list
md = ["# Assets to sectors - corrections for approval (2026-11-02)", "",
      "Rule A: region fields that are not physical assets (group K) stop counting in the asset totals",
      "(dmg.record_impacts and the assets analysis without asset_ids); they stay selectable one by one.", ""]
titles = {"G": "Standard assets: sector, measure, parent", "K": "Region fields that are not assets",
          "S": "Region assets: sector (all are Cross-cutting today)"}
for g in "GKS":
    md += [f"## {g}. {titles[g]} (items {rng[g][0]}-{rng[g][1]})", ""]
    for r in (x for x in rows if x["group"] == g):
        data = "" if r["records"] in ("0", "") else f" - {r['records']} records"
        md.append(f"{r['n']}. `{r['id']}` \"{r['label'][:60]}\" {r['field']}: {r['current']} -> **{r['proposed']}** ({r['reason']}){data}")
    md.append("")
(H / "sector_corrections_for_approval.md").write_text("\n".join(md), encoding="utf-8")

def table(items):
    trs = "".join(
        f"<tr><td class=n>{r['n']}</td><td><code>{html.escape(r['id'])}</code><div class=lbl>{html.escape(r['label'][:80])}</div></td>"
        f"<td>{html.escape(name(r['current']) if r['field'] == 'sector' else r['current'])}</td>"
        f"<td><b>{html.escape(name(r['proposed']) if r['field'] in ('sector',) else KIND.get(r['proposed'], r['proposed']))}</b>"
        f"<div class=lbl>{html.escape(r['field'])} · {html.escape(r['reason'])}</div></td>"
        f"<td class=num>{'—' if r['records'] in ('0', '') else format(int(r['records']), ',')}</td></tr>"
        for r in items)
    return ("<div class=tw><table><thead><tr><th>#</th><th>Field</th><th>Now</th><th>Proposed</th><th class=num>Records</th></tr></thead>"
            f"<tbody>{trs}</tbody></table></div>")

secs = []
g = [r for r in rows if r["group"] == "G"]
secs.append(f"<section><h2><span class=g>G</span> Standard assets <small>items {rng['G'][0]}–{rng['G'][1]} · {len(g)}</small></h2>"
            "<p class=what>DELTA catalogue items sit on the Infrastructures parent; roads are under Productive; livestock is measured in hectares.</p>"
            + table(g) + "</section>")
k = [r for r in rows if r["group"] == "K"]
kc = Counter(r["proposed"] for r in k)
parts = "".join(f"<details><summary>{KIND[kk]} — {kc[kk]}</summary>{table([r for r in k if r['proposed'] == kk])}</details>" for kk in KIND if kc[kk])
secs.append(f"<section class=rule><h2><span class=g>K</span> Not physical assets + rule A <small>items {rng['K'][0]}–{rng['K'][1]} · {len(k)}</small></h2>"
            "<p>These region fields are ids, UTM coordinates, years, money, rates, people, relief items. Today they are summed into the asset "
            "<b>total</b>: all assets add up to 1.25×10<sup>20</sup> units, of which 1.25×10<sup>20</sup> come from these fields (Indonesia's "
            "<code>kib</code> id alone). Rule A keeps them out of the asset totals; they stay selectable one by one.</p>" + parts + "</section>")
s = [r for r in rows if r["group"] == "S"]
by = defaultdict(list)
for r in s:
    by[r["proposed"]].append(r)
parts = "".join(f"<details><summary>{html.escape(name(sec))} — {len(v)} ({sum(1 for r in v if r['records'] not in ('0',''))} with data)</summary>{table(v)}</details>"
                for sec, v in sorted(by.items(), key=lambda x: -len(x[1])))
secs.append(f"<section><h2><span class=g>S</span> Region assets to sectors <small>items {rng['S'][0]}–{rng['S'][1]} · {len(s)}</small></h2>"
            "<p class=what>All region assets are Cross-cutting today (DIX_ETL's default). Proposed sector from multilingual keywords and each "
            "country's variable codes (SRB, TUR, KHM, VNM, BTN, MNG, LKA, numbered DELTA codes).</p>" + parts + "</section>")
cards = (f"<div class=cards><div class=card><b>459</b><span>standard assets</span></div><div class=card><b>4,212</b><span>region assets, 88 countries</span></div>"
         f"<div class=card><b>{len(rows):,}</b><span>proposals (items 1–{len(rows):,})</span></div>"
         f"<div class=card><b>{sum(1 for r in rows if r['records'] not in ('0','')):,}</b><span>of them on fields with data</span></div></div>")
css = (H / "effects_review.html").read_text(encoding="utf-8").split("<style>")[1].split("</style>")[0]
css += "details{margin:6px 0}summary{cursor:pointer;font-weight:600;padding:4px 0}"
page = (f"<!DOCTYPE html><html lang=en><head><meta charset=utf-8><meta name=viewport content=\"width=device-width,initial-scale=1\">"
        f"<title>DIX Assets Sectors Review</title><style>{css}</style></head><body><main><h1>DIX assets to sectors review</h1>"
        "<p class=sub>Standard and region-defined assets of all imported countries, 2 November 2026. Proposals for approval; nothing is applied yet.</p>"
        + cards + "".join(secs) + "</main></body></html>")
(H / "sectors_review.html").write_text(page, encoding="utf-8")
print(rng, len(page))
