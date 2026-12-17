# Copyright UNDRR 2026. Delta importation middleware. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Effects of a region (DIX_4 ETL setEffects). Each variable of
# the DesInventar effects list is matched exactly against the base effects
# (codes "=var" or "=a||=b"): an asset, a human effect or a sector; a
# variable no base effect has becomes a region-defined human effect or
# asset ("<REG>=<var>"), classified by keywords in its (English) name. The
# region's links are then replaced in schema dmg; links that still have data
# are kept there. Also the disaggregation of region-defined human effects
# used by the DELTA upload.

import logging
import re

from dix_etl import dix, sectors
from dix_etl.translate import Translator

log = logging.getLogger("dix_etl")

# Variables that are record fields, not effects
RECORD_FIELDS = {"eff_lossesusd", "eff_losseslcu", "eff_others", "eff_withothers"}
CROSS_CUTTING_SECTOR = "04"


def codes(value: str | None) -> list[str]:
    """'=a || =b' -> ['a', 'b'] (DIX code lists)."""
    return [c.strip().lstrip("=") for c in (value or "").replace(" ", "").split("||") if c.strip()]


# Animals are assets (livestock), whatever happened to them, and so are bridges (YEM's bridge
# variables carry an "adults affected" description) - effects review 2026-11-02.
ANIMALS = (r"\b(livestock|animals?|cattle|cows?|camels?|horses?|goats?|sheep|pigs?|poultry|chickens?|ducks?|"
           r"buffalo\w*|rabbits?|wildlife|pets?)\b|bridges")
# Not a count of people: rates, yes/no flags, money, ages, places, dates, authors, sites,
# relief items. Kept as "otherhuman", never in headline totals (effects review 2026-11-02).
NOT_A_COUNT = (r"per 100\b|per 100[.,]?000|\bexistem|\bthere (are|is)\b|\bpayment|\bvalue\b|\bage of\b|"
               r"\b(from|to) area\b|\bdate\b|\bauthor\b|relocation (camps?|sites?)|\bbucket|toothbrush|\bcepillo|benefi(tt?ed|ciar)")
# Marks an effect a review set out of the totals ("not a count", a copy): a re-import keeps it.
REVIEW_NOTE = "out of totals]"


def human_type(text: str) -> str | None:
    """Human effect type of a country-defined effect from its text, or None (it is an asset)."""
    people = (r"\b(persons?|people|famil\w*|child\w*|kids?|men|women|man|woman|males?|females?|victims?|immigrants?|"
              r"elder\w*|adults?|households?|refugees?|students?|alunos)\b")
    families = r"\b(famil\w*|households?)\b"
    events = [("deaths", r"\b(dead|deaths?|died|die|killed|drown\w*)\b|[oó]bito"),  # MOZ obitosmulheres
              ("injured", r"\b(inju\w*|wounded|sick|ill|burn\w*|diseas\w*|desease\w*|asphyx\w*|medical)\b"),
              ("missing", r"\b(missing|missed|lost|disappear\w*)\b"),
              ("displaced", r"\b(evacuat\w*|relocat\w*|displaced|immigrants?|homeless|refugees?|transferr?\w*|sheltered|housed)\b")]
    things = r"\b(crops?|houses?|dwellings?|buildings?|roads?|bridges?|hospitals?|schools?|ha)\b"
    if re.search(ANIMALS, text) and not re.search(families, text):
        return None
    etype = next((t for t, rx in events if re.search(rx, text)), None)
    if re.search(people, text):
        # families/households are not persons: keep them out of the DELTA person tables
        if not etype and re.search(r"\b(affec\w*|victims?|suffer\w*)\b", text) and not re.search(families, text):
            etype = "directaffected"
        etype = etype or "otherhuman"
    elif not etype or re.search(things, text):
        return None
    return "otherhuman" if re.search(NOT_A_COUNT, text) else etype


def human_dims(text: str) -> list | None:
    """[sex, age, disability, globalPovertyLine, nationalPovertyLine] of a region-defined human effect; None for families."""
    if re.search(r"\b(famil\w*|households?)\b", text):
        return None
    male = re.search(r"\b(males?|men|man|boys?)\b", text)
    female = re.search(r"\b(femai?les?|women|woman|girls?)\b", text)
    ages = [a for a, rx in (("0-14", r"\b(child\w*|kids?|boys?|girls?)\b"), ("15-64", r"\badults?\b"),
                            ("65+", r"\b(elder\w*|old)\b")) if re.search(rx, text)]
    sex = "m" if male and not female else "f" if female and not male else None
    age = ages[0] if len(ages) == 1 else None
    disability = "others" if re.search(r"\bdisabl\w*\b", text) else None
    poverty = "below" if re.search(r"\bpoor\b", text) else None
    return [sex, age, disability, None, poverty]


def classify(index: str, val: dict, catalog: dict, region: dict, translator: Translator) -> dict | None:
    """
    What one DesInventar variable is for the region: {"link": {...}} for a
    base effect, or a region-defined effect to create ({"asset"|"human": body}).
    None for record fields.
    """
    base = lambda rows: [r for r in rows if "=" not in r["id"]]
    for a in base(catalog["assets"]):
        if any(index in codes(a[c]) for c in ("codeqt_tot", "codeqt_dst", "codeqt_dmg", "codeqt_eco")):
            return {"link": {"asset_id": a["id"], "extid": a.get("extid")}}
    for h in base(catalog["human_effects"]):
        if index in codes(h["codeqt"]) or index in codes(h["codeql"]):
            return {"link": {"humaneff_id": h["id"]}}
    for s in catalog["sectors"]:
        if index in codes(s["codeql"]):
            return {"link": {"sector_id": s["id"]}}
    if index in RECORD_FIELDS:
        return None
    reg = region["region_id"]
    effid = f"{reg}={index}"
    name = val.get("name") or ""
    desc = val.get("description") or ""
    description = f"{name}: {desc}" if name and desc and name != desc else (name or desc)
    if not description:
        english = ""
    elif (region.get("lang") or "en") != "en":
        english = translator.to_english(description.lower()).lower()
        if english == description.lower() and not translator.enabled:
            # no translation: an effect classified before (with one) keeps its kind
            if any(h["id"] == effid for h in catalog["human_effects"]):
                return {"link": {"humaneff_id": effid}}
            if any(a["id"] == effid for a in catalog["assets"]):
                return {"link": {"asset_id": effid}}
    else:
        english = description.lower()
    # DI variable names are usually English words (ext_victims_female): useful when there is no translation
    etype = human_type(f"{english} {index.replace('_', ' ')}")
    if etype:
        # keep the English text: the DELTA upload reads the disaggregation (sex, age...) from it
        hdesc = description if english == description.lower() else f"{description} | en: {english}"
        return {"id": effid, "human": {"name": name or description, "description": hdesc, "type": etype,
                                       "codeqt": f"={index}"}}
    if not description:
        description = f"{reg}: {index}"
    measure = val.get("fieldtype") or "units"
    # what the field is and its sector, from the original and the English text (assets review 2026-11-02)
    text = f"{description} {english}"
    kind, _ = sectors.asset_kind(name, text, index)
    sector = sectors.asset_sector(name, text, index)[0] if kind == "asset" else CROSS_CUTTING_SECTOR
    return {"id": effid, "asset": {"name": name or description, "description": description, "measure": measure,
                                   "codeqt_tot": f"={index}", "sector_id": sector, "kind": kind}}


def _with_region_links(region_id: str, links: list[dict]) -> list[dict]:
    """links plus the region's current ones: an extra source adds its effects, it never drops another's."""
    keys = ("humaneff_id", "sector_id", "asset_id")
    current = [{k: lk[k] for k in keys if lk.get(k)} for lk in dix.effects_catalog(region_id)["links"]]
    return current + links


def sync_effects(region: dict, di_effects: dict, translator: Translator) -> dict:
    """Creates the region-defined effects and replaces the region's effect links (schema dmg); for an
    extra source (region["source"]) the links are added to the region's."""
    if not di_effects:
        # an empty list means the download failed: don't drop the region's effects
        return {"variables": 0, "skipped": "empty effects list"}
    catalog = dix.effects_catalog()
    humans = {h["id"]: h for h in catalog["human_effects"]}
    assets = {a["id"]: a for a in catalog["assets"]}
    links, created = [], {"asset": 0, "human": 0}
    for index, val in di_effects.items():
        out = classify(index, val, catalog, region, translator)
        if out is None:
            continue
        if "link" in out:
            links.append(out["link"])
            continue
        effid = out["id"]
        if "human" in out:
            _drop_unused("asset", effid)
            existing = humans.get(effid)
            # an existing effect keeps its type unless it was only "otherhuman" (as DIX_4);
            # one a review set out of the totals keeps that too
            if not existing or (existing["type"] == "otherhuman" and REVIEW_NOTE not in (existing.get("description") or "")):
                body = out["human"] if not existing else {**out["human"], "name": existing["name"] or out["human"]["name"]}
                dix.put_human_effect(effid, body)
                created["human"] += 0 if existing else 1
            links.append({"humaneff_id": effid})
        else:
            _drop_unused("human", effid)
            if effid not in assets:  # an existing asset is left as it is (as DIX_4)
                dix.put_asset(effid, out["asset"])
                created["asset"] += 1
            links.append({"asset_id": effid})
    # one link per effect
    if region.get("source"):
        links = _with_region_links(region["region_id"], links)
    unique = {(lk.get("humaneff_id"), lk.get("sector_id"), lk.get("asset_id")): lk for lk in links}
    result = dix.set_region_links(region["region_id"], list(unique.values()))
    return {"variables": len(di_effects), "links": len(unique), "created": created,
            "links_added": result["added"], "links_removed": result["removed"],
            "kept_with_data": len(result["kept_with_data"])}


def sync_base_effects(region: dict, card: dict) -> dict:
    """For a DesInventar database whose effects list comes back empty (no extra variables): links the
    standard eff_* fields of one of its cards to the base effects they hold; nothing region-defined is
    created and a region that already has links is left as it is (the empty list may be a failed download)."""
    fields = [k for k in card if k.startswith("eff_")]
    if not fields:
        return {"variables": 0, "skipped": "empty effects list and no datacard"}
    catalog = dix.effects_catalog(region["region_id"])
    if catalog["links"] and not region.get("source"):
        return {"variables": 0, "skipped": "empty effects list; the region's links are kept"}
    plain = {**region, "lang": "en"}  # base fields only: no translation is ever asked
    links = [out["link"] for k in fields if (out := classify(k, {}, catalog, plain, None)) and "link" in out]
    if region.get("source"):
        links = _with_region_links(region["region_id"], links)
    unique = {(lk.get("humaneff_id"), lk.get("sector_id"), lk.get("asset_id")): lk for lk in links}
    result = dix.set_region_links(region["region_id"], list(unique.values()))
    log.info("[%s] effects list empty: %s standard fields of the cards linked to %s base effects",
             region["region_id"], len(fields), len(unique))
    return {"variables": len(fields), "source": "datacard fields", "links": len(unique),
            "links_added": result["added"], "links_removed": result["removed"]}


def _drop_unused(kind: str, effid: str) -> None:
    """Removes an effect created before with the other kind (asset <-> human), if nothing uses it."""
    if dix.delete_effect(kind, effid):
        log.info("Removed misclassified %s %s", kind, effid)


def region_links(region_id: str) -> dict:
    """The region's effect links resolved to source variables: {humans: {id: (qt, ql)}, assets: {...}, sectors: {...}}."""
    catalog = dix.effects_catalog(region_id)
    humans = {h["id"]: h for h in catalog["human_effects"]}
    assets = {a["id"]: a for a in catalog["assets"]}
    sectors = {s["id"]: s for s in catalog["sectors"]}
    out = {"humans": {}, "assets": {}, "sectors": {}, "catalog": catalog}
    for lk in catalog["links"]:
        if lk["humaneff_id"] in humans:
            h = humans[lk["humaneff_id"]]
            out["humans"][h["id"]] = {"qt": codes(h["codeqt"]), "ql": codes(h["codeql"])}
        elif lk["asset_id"] in assets:
            a = assets[lk["asset_id"]]
            out["assets"][a["id"]] = {k: codes(a[f"codeqt_{k}"]) for k in ("tot", "dst", "dmg", "eco")}
        elif lk["sector_id"] in sectors:
            out["sectors"][lk["sector_id"]] = codes(sectors[lk["sector_id"]]["codeql"])
    return out
