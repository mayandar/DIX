# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: External example program - a damage and loss assessment (DALA,
# ECLAC / World Bank, with FAO's damage and loss method for agriculture) of a
# DIX region, using only the dix MCP servers: physical effects from Damages
# (hectares of crops, livestock, houses, schools, health centres,
# infrastructure) valued with Reference datasets (FAOSTAT value per hectare
# and per head, World Bank GDP) and set against the economy. No Claude call:
# a deterministic companion to dix_claude_demo.

import argparse
import asyncio
import contextlib
import json
import sys
from collections import defaultdict
from pathlib import Path

import dix_claude_demo as demo

# Physical effects read from Damages (DIX asset ids). Children such as Maize under Crops repeat
# their parent's quantities, so only the parents are read.
CROPS, LIVESTOCK = "C2C", "C2L"
BUILT = {  # asset -> (sector, label, unit replacement cost US$ default)
    "C4": ("Housing", "houses", 394.0),
    "C5B": ("Education", "education centres", 19417.0),
    "C5A": ("Health", "health centres", 6850.0),
    "C5C": ("Infrastructure", "infrastructure units", 36480.0),
}
REFS = ["fao_crop_value_per_ha", "fao_livestock_value_per_head", "fao_livestock_output_per_head",
        "fao_agri_production_value", "wb_gdp_usd"]
SCENARIOS = {"low": (0.3, 0.15), "central": (0.5, 0.3), "high": (0.7, 0.5)}  # (damaged, affected-only) shares


async def call(sessions, tools, name: str, args: dict, many: bool = False):
    """One MCP tool call. The result is one JSON text block; `many` returns the list it holds
    (a list cut for length arrives as {"items": [...], "truncated": {...}})."""
    result = await sessions[tools[name][0]].call_tool(name, args)
    text = "".join(getattr(c, "text", "") for c in result.content)
    if result.is_error:
        raise SystemExit(f"{name}: {text}")
    parsed = json.loads(text)
    if many and isinstance(parsed, dict) and "truncated" in parsed:
        raise SystemExit(f"{name}: result cut for length ({parsed['truncated']}); narrow the call")
    return parsed


async def asset_table(sessions, tools, reg_id, asset_id, metric, hazard_level, first, last) -> dict:
    """{(hazard, year): quantity} for one asset and metric (total, destroyed, damaged)."""
    out, offset = {}, 0
    while True:
        page = await call(sessions, tools, "analyze", {
            "target": "assets", "reg_id": reg_id, "asset_ids": [asset_id], "metric": metric,
            "hazard_level": hazard_level, "temporal_bucket": "year", "limit": 500, "offset": offset,
            "date_from": f"{first}-01-01", "date_to": f"{last}-12-31"})
        for row in page["rows"]:
            hazard, year = row["parts"]
            out[(hazard, int(year))] = float(row["value"] or 0)
        offset += len(page["rows"])
        if not page["rows"] or offset >= page["total_count"]:
            return out


async def series(sessions, tools, ref_id: str, reg_id: str) -> dict[int, float]:
    rows = await call(sessions, tools, "get_reference_values",
                      {"ref_id": ref_id, "reg_id": reg_id, "level": 0, "limit": 500}, many=True)
    return {int(r["year_ini"]): float(r["value"]) for r in rows if r.get("value") is not None}


def at(values: dict[int, float], year: int):
    """Value for the year, else the closest earlier year, else the closest later one (and that year)."""
    if year in values:
        return values[year], year
    earlier = [y for y in values if y < year]
    later = [y for y in values if y > year]
    used = max(earlier) if earlier else (min(later) if later else None)
    return (values[used], used) if used is not None else (None, None)


def assess(q: dict, refs: dict, unit_costs: dict, damaged_share, affected_share, recovery_years) -> dict:
    """(hazard, year) -> sector -> {"damage": US$, "loss": US$} plus the quantities used."""
    out = defaultdict(lambda: defaultdict(lambda: {"damage": 0.0, "loss": 0.0}))
    keys = set().union(*(set(v) for v in q.values()))
    for key in keys:
        _, year = key
        crops_dst, crops_dmg = q["crops_destroyed"].get(key, 0), q["crops_damaged"].get(key, 0)
        crops_affected = max(q["crops_total"].get(key, 0) - crops_dst - crops_dmg, 0)
        per_ha, _ = at(refs["fao_crop_value_per_ha"], year)
        if per_ha:  # standing crops lost: a production loss (flow) in DALA
            ha = crops_dst + damaged_share * crops_dmg + affected_share * crops_affected
            out[key]["Agriculture - crops"]["loss"] += ha * per_ha
        dead = q["livestock_destroyed"].get(key, 0)
        per_head, _ = at(refs["fao_livestock_value_per_head"], year)
        output, _ = at(refs["fao_livestock_output_per_head"], year)
        if per_head:  # animals that died: a damage to the herd (stock)
            out[key]["Agriculture - livestock"]["damage"] += dead * per_head
        if output:  # milk, meat and offspring the dead animals no longer produce until replaced
            out[key]["Agriculture - livestock"]["loss"] += dead * output * recovery_years
        for asset, (sector, _, cost) in BUILT.items():
            cost = unit_costs.get(asset, cost)
            destroyed, damaged = q[f"{asset}_destroyed"].get(key, 0), q[f"{asset}_damaged"].get(key, 0)
            out[key][sector]["damage"] += (destroyed + damaged_share * damaged) * cost
    return out


def money(value: float) -> str:
    for scale, suffix in ((1e9, " bn"), (1e6, " M"), (1e3, " k")):
        if abs(value) >= scale:
            return f"{value / scale:,.1f}{suffix}"
    return f"{value:,.0f}"


def report(reg_id, first, last, q, refs, results, args) -> str:
    central = results["central"]
    by_year = defaultdict(lambda: {"damage": 0.0, "loss": 0.0})
    by_sector = defaultdict(lambda: {"damage": 0.0, "loss": 0.0})
    by_hazard = defaultdict(lambda: {"damage": 0.0, "loss": 0.0})
    for (hazard, year), sectors in central.items():
        for sector, v in sectors.items():
            for kind in ("damage", "loss"):
                by_year[year][kind] += v[kind]
                by_sector[sector][kind] += v[kind]
                by_hazard[hazard][kind] += v[kind]
    total = lambda d: d["damage"] + d["loss"]
    grand = sum(total(v) for v in by_sector.values())
    lines = [f"# Damage and loss assessment (DALA) - {reg_id}, {first}-{last}", "",
             ("Physical effects from DIX Damages, valued with DIX Reference datasets (FAOSTAT, World Bank), all "
             "through the DIX MCP servers. US$ at prices of each year (current US$)."), "",
             "## Totals by sector (central scenario)", "",
             "| Sector | Damage (assets) | Loss (flows) | Total | Share |", "|---|---:|---:|---:|---:|"]
    for sector, v in sorted(by_sector.items(), key=lambda kv: -total(kv[1])):
        lines.append(f"| {sector} | {money(v['damage'])} | {money(v['loss'])} | {money(total(v))} | "
                     f"{100 * total(v) / grand:.0f}% |" if grand else "")
    d, l = sum(v["damage"] for v in by_sector.values()), sum(v["loss"] for v in by_sector.values())
    lines += [f"| **All** | **{money(d)}** | **{money(l)}** | **{money(grand)}** | 100% |", "",
              ("Scenarios (share of yield lost on damaged / affected-only hectares, also applied to damaged "
              "buildings):"), ""]
    for name, (dmg, aff) in SCENARIOS.items():
        t = sum(total(v) for s in results[name].values() for v in s.values())
        lines.append(f"- {name}: damaged {dmg:.0%}, affected-only {aff:.0%} -> US$ {money(t)}")
    lines += ["", "## By hazard (central)", "", "| Hazard | Damage | Loss | Total |", "|---|---:|---:|---:|"]
    for hazard, v in sorted(by_hazard.items(), key=lambda kv: -total(kv[1]))[:12]:
        if total(v) > 0:
            lines.append(f"| {hazard} | {money(v['damage'])} | {money(v['loss'])} | {money(total(v))} |")
    lines += ["", "## By year, against the economy (central)", "",
              ("| Year | Damage | Loss | Total | % of GDP | % of agricultural production | Crop ha lost-equiv. "
              "| Livestock dead |"), "|---|---:|---:|---:|---:|---:|---:|---:|"]
    for year in sorted(by_year):
        v = by_year[year]
        gdp, _ = at(refs["wb_gdp_usd"], year)
        agri, _ = at(refs["fao_agri_production_value"], year)
        ha = sum(q["crops_destroyed"].get((h, year), 0) + SCENARIOS["central"][0] * q["crops_damaged"].get((h, year), 0)
                 + SCENARIOS["central"][1] * max(q["crops_total"].get((h, year), 0) - q["crops_destroyed"].get((h, year), 0)
                                                 - q["crops_damaged"].get((h, year), 0), 0)
                 for h in {h for h, y in q["crops_total"] if y == year} | {h for h, y in q["crops_destroyed"] if y == year})
        dead = sum(n for (h, y), n in q["livestock_destroyed"].items() if y == year)
        if total(v) <= 0:
            continue
        lines.append(f"| {year} | {money(v['damage'])} | {money(v['loss'])} | {money(total(v))} | "
                     f"{100 * total(v) / gdp:.2f}% | {100 * total(v) / agri:.1f}% | {ha:,.0f} | {dead:,.0f} |"
                     if gdp and agri else f"| {year} | {money(v['damage'])} | {money(v['loss'])} | "
                                          f"{money(total(v))} | - | - | {ha:,.0f} | {dead:,.0f} |")
    lines += ["", "## Method and assumptions", "",
              ("- **Crops** (DALA loss): hectares destroyed x 100% + damaged x share + affected-only (records giving "
              "only an affected area: total - destroyed - damaged) x share, times `fao_crop_value_per_ha` of the "
              "year (FAOSTAT gross production value of all primary crops / area harvested). Crop-specific children "
              "(maize, wheat...) repeat the Crops totals and are not added."),
              ("- **Livestock**: dead animals x `fao_livestock_value_per_head` (meat value per slaughtered animal, "
              f"herd-weighted over cattle, sheep, goats, camels) as damage; dead animals x "
              f"`fao_livestock_output_per_head` x {args.recovery_years} year(s) as loss of production."),
              "- **Housing, education, health, infrastructure** (damage): destroyed units x unit cost + damaged x "
              "share x unit cost. Unit costs (US$): " + ", ".join(
                  f"{label} {args.unit_costs.get(a, cost):,.0f}" for a, (_, label, cost) in BUILT.items())
              + " - defaults are medians of the values declared by Ethiopia's records per unit, whose currency is "
                "not consistent (birr in some, US$ in others): provisional, override with --unit-cost.",
              ("- Not covered: losses outside agriculture (business interruption, higher costs), infrastructure "
              "other than the four asset groups, stored produce, land, fisheries and forestry."),
              "- Prices: the year's value, or the closest earlier year with data (closest later year when none).",
              "", "## Data used", ""]
    for ref_id, values in refs.items():
        years = sorted(values)
        lines.append(f"- `{ref_id}`: {len(years)} years" + (f" ({years[0]}-{years[-1]})" if years else ""))
    lines.append(f"- Damages `analyze` assets {CROPS}, {LIVESTOCK}, {', '.join(BUILT)} by hazard level "
                 f"{args.hazard_level} and year (metrics total, destroyed, damaged)")
    return "\n".join(lines) + "\n"


async def run(args) -> str:
    async with contextlib.AsyncExitStack() as stack, demo.connect(stack) as sessions:
        tools = await demo.mcp_tools(sessions)
        q = {}
        wanted = [("crops", CROPS, m) for m in ("total", "destroyed", "damaged")] + \
                 [("livestock", LIVESTOCK, "destroyed")] + \
                 [(a, a, m) for a in BUILT for m in ("destroyed", "damaged")]
        for name, asset, metric in wanted:
            q[f"{name}_{metric}"] = await asset_table(sessions, tools, args.region, asset, metric,
                                                      args.hazard_level, args.first, args.last)
            print(f"  analyze assets {asset} {metric}: {len(q[f'{name}_{metric}'])} hazard-years", file=sys.stderr)
        refs = {}
        for ref_id in REFS:
            refs[ref_id] = await series(sessions, tools, ref_id, args.region)
            print(f"  reference {ref_id}: {len(refs[ref_id])} years", file=sys.stderr)
    results = {name: assess(q, refs, args.unit_costs, dmg, aff, args.recovery_years)
               for name, (dmg, aff) in SCENARIOS.items()}
    return report(args.region, args.first, args.last, q, refs, results, args)


def main(argv=None) -> None:
    demo.load_env(demo.HERE / ".env")
    p = argparse.ArgumentParser(prog="dix-dala", description="Damage and loss assessment of a DIX region via MCP")
    p.add_argument("region", help="DIX region (ISO3), e.g. ETH")
    p.add_argument("--from", dest="first", type=int, default=1993)
    p.add_argument("--to", dest="last", type=int, default=2025)
    p.add_argument("--hazard-level", type=int, default=3, help="HIPs level for the hazard breakdown (1-3)")
    p.add_argument("--recovery-years", type=float, default=1.0, help="years of lost livestock output")
    p.add_argument("--unit-cost", action="append", default=[], metavar="ASSET=US$",
                   help=f"replacement cost per unit, e.g. C4=1200 ({', '.join(BUILT)})")
    p.add_argument("--out", help="save the report (Markdown)")
    args = p.parse_args(argv)
    args.unit_costs = {k: float(v) for k, v in (u.split("=", 1) for u in args.unit_cost)}
    try:
        text = asyncio.run(run(args))
    except BaseExceptionGroup as group:
        raise demo.first_error(group) from None
    if args.out:
        Path(args.out).write_text(text, encoding="utf-8")
        print(f"Saved to {args.out}", file=sys.stderr)
    print(text)


if __name__ == "__main__":
    main()
