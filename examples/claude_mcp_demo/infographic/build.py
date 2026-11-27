# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Builds the two self-contained Ethiopia pages (human effects,
# economic damages) from the shared stylesheet and chart code, the page
# sources and the data extracted from DIX (data/*.json).

import argparse
import json
from pathlib import Path

HERE = Path(__file__).parent
PAGES = {"human.src.html": "ethiopia_human_effects.html", "economic.src.html": "ethiopia_economic_damages.html"}


def main() -> None:
    p = argparse.ArgumentParser(description="Build the Ethiopia infographic pages")
    p.add_argument("--human-url", default="#", help="published URL of the human-effects page")
    p.add_argument("--econ-url", default="#", help="published URL of the economic-damages page")
    a = p.parse_args()
    data = lambda name: json.dumps(json.loads((HERE / "data" / name).read_text(encoding="utf-8")), separators=(",", ":"))
    parts = {"/*CSS*/": (HERE / "common.css").read_text(encoding="utf-8"),
             "/*COMMON*/": (HERE / "common.js").read_text(encoding="utf-8"),
             "__GEO__": data("eth_adm1.json"), "__HUMAN__": data("human.json"), "__ECON__": data("econ.json"),
             "__SERIES__": data("series.json"), "__HUMAN_URL__": a.human_url, "__ECON_URL__": a.econ_url}
    for src, out in PAGES.items():
        html = (HERE / src).read_text(encoding="utf-8")
        for key, value in parts.items():
            html = html.replace(key, value)
        (HERE.parent / out).write_text(html, encoding="utf-8")
        print(out, len(html))


if __name__ == "__main__":
    main()
