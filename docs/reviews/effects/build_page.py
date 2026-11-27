# Copyright OSSO Foundation 2026. Designed by Mario Yandar
# Description: Builds effects_review.html (the effects review page) from
# effects_proposals.csv and the measured headline inflation (inflation.csv).
import csv
import html
from pathlib import Path

H = Path(__file__).parent
rows = list(csv.DictReader(open(H / "effects_proposals.csv", encoding="utf-8")))
infl = list(csv.DictReader(open(H / "inflation.csv", encoding="utf-8")))
TITLES = {"A": "Animals counted as human deaths", "B": "Not a count of people",
          "C": "Wrong human-effect type", "D": "Copies of standard fields (Spain)", "E": "Region assets that are people"}
WHAT = {"A": "Moved to region livestock assets; the value becomes heads lost (destroyed).",
        "B": "Kept for reference as otherhuman (assets: unlinked); never in totals.",
        "C": "Type corrected; the Human Effect tree and DELTA uploads use it.",
        "D": "Kept out of totals; the deaths asset is unlinked.",
        "E": "Become region human effects."}
num = 0
sections = []
for g in "ABCDE":
    grp = [r for r in rows if r["group"] == g]
    trs = []
    for r in grp:
        num += 1
        data = "no data" if r["records"] in ("0", "") else f"{int(r['records']):,} rec · {float(r['value_sum']):,.0f}"
        trs.append(f"<tr><td class=n>{num}</td><td><code>{html.escape(r['id'])}</code><div class=lbl>{html.escape(r['label'][:80])}</div></td>"
                   f"<td>{html.escape(r['current'])}</td><td><b>{html.escape(r['proposed'])}</b><div class=lbl>{html.escape(r['reason'])}</div></td>"
                   f"<td class=num>{data}</td></tr>")
    first, last = num - len(grp) + 1, num
    sections.append(f"<section><h2><span class=g>{g}</span> {TITLES[g]} <small>items {first}–{last} · {len(grp)}</small></h2>"
                    f"<p class=what>{WHAT[g]}</p><div class=tw><table><thead><tr><th>#</th><th>Effect</th><th>Now</th><th>Proposed</th><th class=num>Data</th></tr></thead>"
                    f"<tbody>{''.join(trs)}</tbody></table></div></section>")
inf_rows = "".join(
    f"<tr><td>{r['reg_id']}</td><td>{r['t']}</td><td class=num>{int(float(r['glob'])):,}</td><td class=num>{int(float(r['ext'])):,}</td>"
    f"<td class=num><b>{(float(r['ext'])/float(r['glob'])*100 if float(r['glob']) else 0):,.0f}%</b></td></tr>"
    for r in sorted(infl, key=lambda r: -float(r["ext"]))[:25] if r["t"] != "otherhuman")
page = f"""<!DOCTYPE html><html lang=en><head><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>DIX Effects Review</title><style>
:root{{--bg:#f7f7f5;--card:#fff;--text:#1d1d1b;--muted:#6b6b66;--border:#e3e2dd;--accent:#0f5d8c;--warn:#a1420f;--code:#f0efea}}
@media (prefers-color-scheme:dark){{:root:not([data-theme=light]){{--bg:#161615;--card:#1f1f1d;--text:#ecebe6;--muted:#a3a29b;--border:#34332f;--accent:#6fb3e0;--warn:#f0a070;--code:#2a2a27}}}}
:root[data-theme=dark]{{--bg:#161615;--card:#1f1f1d;--text:#ecebe6;--muted:#a3a29b;--border:#34332f;--accent:#6fb3e0;--warn:#f0a070;--code:#2a2a27}}
body{{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}}
main{{max-width:1100px;margin:0 auto;padding:24px 16px 64px}} h1{{font-size:24px;margin:0 0 4px}} .sub{{color:var(--muted);margin:0 0 20px}}
.cards{{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin-bottom:20px}}
.card{{background:var(--card);border:1px solid var(--border);border-radius:8px;padding:12px}} .card b{{display:block;font-size:22px}} .card span{{color:var(--muted);font-size:12px}}
section{{background:var(--card);border:1px solid var(--border);border-radius:8px;padding:14px 16px;margin-bottom:16px}}
h2{{font-size:16px;margin:0 0 4px}} h2 small{{color:var(--muted);font-weight:400;font-size:12px;margin-left:6px}}
.g{{display:inline-block;min-width:22px;text-align:center;border-radius:4px;background:var(--accent);color:var(--card);margin-right:6px}}
.what{{color:var(--muted);margin:0 0 10px}} .rule{{border-left:4px solid var(--warn)}}
.tw{{overflow-x:auto}} table{{border-collapse:collapse;width:100%;font-size:13px}} th,td{{text-align:left;padding:5px 8px;border-bottom:1px solid var(--border);vertical-align:top}}
th{{font-size:12px;color:var(--muted);font-weight:600}} .num{{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}} td.n{{color:var(--muted)}}
code{{background:var(--code);padding:0 4px;border-radius:3px;font-size:12px}} .lbl{{color:var(--muted);font-size:12px}}
</style></head><body><main>
<h1>DIX effects review</h1><p class=sub>Region-defined effects of all imported countries (DesInventar extra fields), 2 November 2026. Proposals for approval; nothing is applied yet.</p>
<div class=cards><div class=card><b>89</b><span>countries with records</span></div><div class=card><b>52</b><span>standard human effects (fine)</span></div>
<div class=card><b>552</b><span>region human effects, 40 countries</span></div><div class=card><b>4,188</b><span>region assets (scanned for people)</span></div>
<div class=card><b>{len(rows)}</b><span>corrections proposed (items 1–{len(rows)})</span></div></div>
<section class=rule><h2><span class=g>S</span> Rule: region effects out of the headline totals</h2>
<p>Today <code>dmg.record_impacts</code> adds every region effect to its type. Breakdowns (dead men, women, children...) are counted on top of the national total and wrong types inflate it. Proposed: only the standard effects make the headline totals; region effects stay available one by one in the Human Effect filter. Largest inflation today:</p>
<div class=tw><table><thead><tr><th>Region</th><th>Effect</th><th class=num>Standard fields</th><th class=num>Added by region fields</th><th class=num>Inflation</th></tr></thead><tbody>{inf_rows}</tbody></table></div></section>
{''.join(sections)}
</main></body></html>"""
(H / "effects_review.html").write_text(page, encoding="utf-8")
print("ok", len(page))
