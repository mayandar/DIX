# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Builds the two self-contained Colombia pages in Spanish (human
# effects, economic damages) from the shared stylesheet, the Spanish chart
# code, the page sources and the data extracted from DIX (data/*.json).

import argparse
import json
from pathlib import Path

HERE = Path(__file__).parent
PAGES = {"human.src.html": "colombia_efectos_humanos.html", "economic.src.html": "colombia_danos_economicos.html"}


def main() -> None:
    p = argparse.ArgumentParser(description="Build the Colombia infographic pages (Spanish)")
    p.add_argument("--human-url", default="#", help="published URL of the human-effects page")
    p.add_argument("--econ-url", default="#", help="published URL of the economic-damages page")
    a = p.parse_args()
    data = lambda name: json.dumps(json.loads((HERE / "data" / name).read_text(encoding="utf-8")), separators=(",", ":"),
                                   ensure_ascii=False)
    parts = {"/*CSS*/": (HERE.parent / "common.css").read_text(encoding="utf-8"),
             "/*COMMON*/": (HERE / "common.js").read_text(encoding="utf-8"),
             "__GEO__": data("col_adm1.json"), "__HUMAN__": data("human.json"), "__ECON__": data("econ.json"),
             "__SERIES__": data("series.json"), "__HUMAN_URL__": a.human_url, "__ECON_URL__": a.econ_url}
    for src, out in PAGES.items():
        html = (HERE / src).read_text(encoding="utf-8")
        for key, value in parts.items():
            html = html.replace(key, value)
        (HERE.parent.parent / out).write_text(html, encoding="utf-8")
        print(out, len(html))


if __name__ == "__main__":
    main()
