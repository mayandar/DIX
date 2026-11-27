# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Unit tests that need no database - token scopes, JWTs,
# API key format, guuid helpers, the sandboxed formula evaluator, the CQL2
# filter parser, the Damages analysis helpers, the Reference CSV import, ACAPS, UN WPP, World Bank and FAOSTAT reshaping, WorldPop sums,
# the Reports authoring helpers (periods, validation, number check, search chunks).

import datetime
from pathlib import Path

import pytest
from dix_common.auth import Principal, issue_jwt, split_api_key, verify_jwt
from dix_common.cql import CQLError, cql_to_sql
from dix_common.sql import admin_level, ancestor_ids
from dix_dmg import export as dmg_export
from dix_dmg.analysis import fill_gaps, parse_geo_level
from dix_dmg.rud import read_xlsx
from dix_ref import acaps, chirps, codps, fao, unpop, wb360, worldpop
from dix_ref import csv_import as ci
from dix_rpt import agent, exports, models, periods, search
from dix_rpt.formula_eval import FormulaError, evaluate_formula


def test_scopes():
    p = Principal("x", frozenset({"geo:write", "dmg:*"}))
    assert p.allows("geo:read") and p.allows("geo:write")
    assert p.allows("dmg:read") and p.allows("dmg:write")
    assert not p.allows("ref:read")
    assert Principal("y", frozenset({"*"})).allows("rpt:write")


def test_jwt_roundtrip():
    secret = "s" * 40
    token = issue_jwt(secret, "mario", ["geo:read", "ref:read"], days=1)
    p = verify_jwt(token, secret)
    assert p.subject == "mario" and p.allows("ref:read") and not p.allows("dmg:read")


def test_api_key_format():
    assert split_api_key("dix_ab12cd34_secret-part") == ("ab12cd34", "secret-part")
    with pytest.raises(ValueError):
        split_api_key("nope")


def test_guuid_helpers():
    assert ancestor_ids("000460000100001") == ["00046", "0004600001"]
    assert admin_level("0004600001") == 1
    assert ancestor_ids("00046") == []


def test_formula_sandbox():
    formula = {
        "inputs": {"x": "@($ARG('x'))"},
        "lookups": {"pop": "@($REF('population', 'g', 2020))"},
        "finalCalculations": {"rate": "@(inputs.x * 100000 / lookups.pop)"},
    }
    out = evaluate_formula(formula, dummy_args={"x": 5}, dummy_refs={"population": 1000000})
    assert out["finalCalculations"]["rate"] == 0.5
    with pytest.raises(FormulaError):
        evaluate_formula({"finalCalculations": {"bad": "@(__import__('os'))"}})


def test_cql_filter():
    fields = {"total": "d.total", "sector_id": "s.id", "name": "a.name"}
    sql, params = cql_to_sql("total >= 10 AND (sector_id IN ('02', '0203') OR NOT name LIKE 'Ho%')", fields)
    assert sql == "((d.total >= %s) AND (((s.id IN (%s, %s)) OR (NOT (a.name LIKE %s)))))"
    assert params == [10, "02", "0203", "Ho%"]
    assert cql_to_sql("total BETWEEN 1 AND 2.5", fields) == ("(d.total BETWEEN %s AND %s)", [1, 2.5])
    for bad in ("password = 'x'", "total > 1; DROP TABLE x", "total >", "(total > 1"):
        with pytest.raises(CQLError):
            cql_to_sql(bad, fields)


def test_csv_import():
    columns, rows = ci.parse_csv_text("﻿cod;nombre;año;valor\r\n05001;Medellín;2020;1.234,5\r\n\r\n05;Antioquia;2020;..\r")
    assert columns == ["cod", "nombre", "año", "valor"] and len(rows) == 2
    assert ci.suggest_mapping(columns) == {"layout": "long", "geo_column": "cod", "parent_column": None,
                                          "year_column": "año", "value_column": "valor"}
    assert ci.suggest_mapping(["departamento", "municipio", "anio", "poblacion"])["parent_column"] == "departamento"
    assert ci.suggest_mapping(["Country Name", "Country Code", "2019", "2020"])["geo_column"] == "Country Code"
    assert [ci.parse_number(x) for x in ["1,234.5", "1.234,5", "1234,5", "12 345", "1,234,567", "45%", ".."]] == \
        [1234.5, 1234.5, 1234.5, 12345, 1234567, 45, None]
    assert [ci.parse_year(x) for x in ["2020", "2020.0", "2018-2020", "2020-06-30", "x", "2020.5"]] == \
        [(2020, None), (2020, None), (2018, 2020), (2020, None), (None, None), (None, None)]

    units = [
        {"geo_id": "00046", "level": 0, "code": "COL", "name": "Colombia"},
        {"geo_id": "0004600001", "level": 1, "code": "05", "iso_code": "CO-ANT", "name": "Antioquia"},
        {"geo_id": "0004600002", "level": 1, "code": "15", "name": "Boyacá"},
        {"geo_id": "000460000100001", "level": 2, "code": "05001", "name": "Medellín"},
        {"geo_id": "000460000100002", "level": 2, "code": "05002", "name": "Buenavista"},
        {"geo_id": "000460000200001", "level": 2, "code": "15109", "name": "Buenavista"},
    ]
    m = ci.GeoMatcher(units)
    assert m.match("5001")[0]["geo_id"] == "000460000100001"            # leading zero lost in a spreadsheet
    assert m.match("MEDELLIN")[0]["match_rank"] == 1                    # case and accents ignored
    assert m.match("co-ant")[0]["geo_id"] == "0004600001"
    rows = [{"p": "Antioquia", "v": "Buenavista"}, {"p": "Boyaca", "v": "Buenavista"}, {"p": "", "v": "Nowhere"}]
    plain = ci.resolve(rows, "v", m)
    assert [r["status"] for r in plain] == ["ambiguous", "unmatched"]
    by_parent = ci.resolve(rows, "v", m, parent_column="p")
    assert [(r["status"], r["matches"][0]["geo_id"] if r["matches"] else None) for r in by_parent] == \
        [("matched", "000460000100002"), ("matched", "000460000200001"), ("unmatched", None)]

    wide = [{"place": "05", "2019": "10", "2020": ""}, {"place": "05", "2019": "11", "2020": "x"}, {"place": "99", "2019": "1"}]
    items, issues, skipped = ci.build_items(wide, ci.Mapping("place", year_columns=["2019", "2020"]), {"05": "0004600001"})
    assert items == [{"geo_id": "0004600001", "year_ini": 2019, "year_end": None, "months": None, "value": 10.0}]
    assert skipped == 3 and [i["reason"][:9] for i in issues] == ["Duplicate", "Invalid v", "No geogra"]
    with pytest.raises(ValueError):
        ci.check_mapping(["a", "b"], ci.Mapping("a", year_column="b", value_column="b"))


def test_acaps_reshaping():
    assert acaps.month_labels((2026, 11), datetime.date(2027, 2, 3)) ==         [(2026, 11, "Nov2026"), (2026, 12, "Dec2026"), (2027, 1, "Jan2027"), (2027, 2, "Feb2027")]
    crisis = lambda cid, iso3, level, isi: {"crisis_id": cid, "iso3": iso3, "country_level": level,
                                            "INFORM Severity Index": isi}
    oct_rows = [crisis("COL001", ["COL"], "No", 8.4), crisis("COL004", ["COL"], "Yes", 8.5),
                crisis("VEN001", ["VEN"], "No", 4.0), crisis("VEN002", ["VEN"], "No", 6.1),
                crisis("REG001", ["COL", "VEN"], "Yes", 9.9)]
    assert {k: v["crisis_id"] for k, v in acaps.country_crisis(oct_rows).items()} == {"COL": "COL004", "VEN": "VEN002"}
    scores = acaps.monthly_scores([(2026, 9, [crisis("COL004", ["COL"], "Yes", 8.0)]), (2026, 10, oct_rows)],
                                  ["INFORM Severity Index"])["INFORM Severity Index"]
    year = acaps.latest_per_year(scores)[("COL", 2026)]
    assert year["value"] == 8.5 and year["months"] == "10"
    assert year["categories"] == {"monthly": {"2026-09": 8.0, "2026-10": 8.5}, "crisis_id": "COL004"}

    values, undated = acaps.indicator_values([
        {"id": 1, "iso3": "COL", "indicator": "CPI ", "value": 36, "date": "2019-01-01", "year": None},
        {"id": 2, "iso3": "COL", "indicator": "CPI", "value": 37, "date": "2019-07-01", "year": None},
        {"id": 3, "iso3": "COL", "indicator": "Gini", "value": 54.4, "date": "2019-01-01", "year": "2006-2018"},
        {"id": 4, "iso3": "COL", "indicator": "CPI", "value": 1, "date": None, "year": None}])
    assert undated == 1 and values["CPI"][("COL", 2019)]["value"] == 37
    assert values["Gini"][("COL", 2006)]["year_end"] == 2018

    events = acaps.event_counts([
        {"event_id": "1", "iso3": ["COL"], "country_wide": False, "adm1_name": ["Arauca", "Vichada"],
         "indicator": ["I4 - Restriction of movement"], "event_date": None, "source_date": "2023-06-05"},
        {"event_id": "2", "iso3": ["COL"], "country_wide": True, "adm1_name": None,
         "indicator": ["I9 - Environmental constraints"], "event_date": "2023-02-01", "source_date": None},
        {"event_id": "3", "iso3": ["COL"], "country_wide": False, "adm1_name": ["Arauca"], "indicator": [],
         "event_date": None, "source_date": None}])
    assert {k: v["value"] for k, v in events.items()} ==         {("COL", None, 2023): 2, ("COL", "Arauca", 2023): 1, ("COL", "Vichada", 2023): 1}
    assert events[("COL", None, 2023)]["categories"]["by_indicator"] ==         {"I4 - Restriction of movement": 1, "I9 - Environmental constraints": 1}

    risks = acaps.risk_items([{"risk_id": "R1", "iso3": ["COL"], "date_entered": "2021-10-26", "risk_level": "Medium"},
                              {"risk_id": "R2", "iso3": ["COL"], "date_entered": "2021-03-01", "risk_level": "High"}])
    assert risks[("COL", 2021)]["value"] == 2 and risks[("COL", 2021)]["categories"]["highest_level"] == 3
    assert acaps.slug("Land Area (sq. km)") == "land_area_sq_km"
    assert acaps.year_of("2205-01-01", "2023-06-05") == 2023
    names = {"tillaberi": "n1", "tahoua": "n2", "centre": "b1", "centre est": "b2", "centre nord": "b3"}
    assert acaps.close_match("Tillabéry", names) == "n1" and acaps.close_match("Centre-Ouest", names) is None
    assert acaps.close_match("Antsiranana", {"atsinanana": "m1"}) is None


def test_analysis_helpers():
    assert parse_geo_level("2") == 2 and parse_geo_level("COL_country") == 0 and parse_geo_level("LAO_lev3") == 3
    assert parse_geo_level(None) is None
    with pytest.raises(ValueError):
        parse_geo_level("COL_haz")
    rows = [{"bucket": datetime.date(2020, 1, 1), "asset_id": "a", "asset": "A", "value": 1},
            {"bucket": datetime.date(2020, 3, 1), "asset_id": "a", "asset": "A", "value": 3}]
    filled = fill_gaps(rows, "month", "2020-01-15", "2020-04-02", "asset_id")
    assert [r["bucket"].month for r in filled] == [1, 2, 3, 4]
    assert filled[1] == {"bucket": datetime.date(2020, 2, 1), "asset_id": "a", "asset": "A", "value": None}
    assert fill_gaps(rows, "decade", "2020-01-01", "2020-12-31", "asset_id") == rows


def test_report_periods_and_models():
    assert periods.next_label("2024", "yearly") == "2025" and periods.next_label("2024-12", "monthly") == "2025-01"
    assert periods.date_range("2024-02", "monthly") == ("2024-02-01", "2024-02-29")
    assert periods.is_period("2024-13", "monthly") is False and periods.is_period("2024", "yearly")
    nested = {"date_from": "2005-01-01", "filter": {"conditions": [{"field": "date_to", "value": 2005}]}}
    moved = periods.set_dates(nested, "2006-01-01", "2006-12-31")
    assert moved["date_from"] == "2006-01-01" and moved["filter"]["conditions"][0]["value"] == "2006-12-31"
    assert nested["date_from"] == "2005-01-01"  # the source is not changed

    assert models.resolve_target({"mode": "sector"}) == "assets" and models.resolve_target({"target": "dsi"}) == "dsi"
    models.QueryDefinition(mode="human", geo_level="COL_lev1")
    for bad in ({}, {"target": "x"}, {"target": "human", "date_from": "2020"}):
        with pytest.raises(ValueError):
            models.QueryDefinition(**bad)
    with pytest.raises(ValueError):
        models.ResultStyle(kind="scenario_map")
    with pytest.raises(ValueError):
        models.ScenarioDetailIn(ref_id="a", fnc_id="b", links={"result": {"kind": "map"}})
    # a scenario: a query, a function, the references for its $REF lookups; only a table
    d = models.ScenarioDetailIn(fnc_id="f", links={"qry_id": "q", "refs": {"population": "worldpop_population"}})
    assert d.links.result.kind == "table"
    with pytest.raises(ValueError):
        models.ScenarioDetailIn(fnc_id="f", links={"qry_id": "q", "result": {"kind": "map"}})


def test_scenario_formula_slots_and_ranking():
    from dix_rpt import scenarios
    formula = {"inputs": {"d": "@($ARG('deaths'))", "g": "@($ARG('geoid'))"},
               "lookups": {"p": "@($REF('population', inputs.g, $ARG('year')))", "q": "@($REF(\"population\"))"}}
    assert scenarios.formula_slots(formula) == (["population"], ["deaths", "geoid", "year"])
    match = lambda ref_id, name: scenarios._match("population", {"ref_id": ref_id, "name": name})
    assert match("worldpop_population", "Population by admin unit") == (1, 1)
    assert match("worldpop_population_0_14", "Children 0-14") == (1, 3)  # a subset ranks after the total
    assert match("wb_gdp_usd", "GDP")[0] == 0
    assert scenarios._match("dwelling_prices", {"ref_id": "x", "name": "Dwelling price per m2"})[0] == 2
    with pytest.raises(ValueError):
        models.ReportOptions(sections=[{"key": "a"}, {"key": "a"}])


def test_draft_number_check():
    facts = {"total": 2533424, "rows": [["Antioquia", 1234.0], ["x", "37"]], "rate": 0.125}
    text = ("About 2.5 million people (2,533,424) were affected in 2020, 1,234 in Antioquia and 37 elsewhere; "
            "2.6 million were not, and 41 houses fell. Uno de cada 3 sin dato.")
    assert agent.unverified_numbers(text, facts) == ["2.6 million", "41"]
    assert agent.unverified_numbers("41 houses", facts, also="count the 41 houses") == []
    assert [n["value"] for n in agent.numbers_in_text("USD 3,4 millones y 1 200 000")] == [3400000.0, 1200000.0]


def test_search_chunks_and_flatten():
    text = "\n\n".join(["a" * 500, "b" * 500, "c" * 3000])
    parts = search.chunks(text, size=1200, overlap=100)
    assert parts[0] == "a" * 500 + "\n\n" + "b" * 500 and all(len(p) <= 1200 for p in parts)
    assert "".join(parts[1:]).count("c") > 3000  # overlap repeats a little
    cols, rows = exports.flatten("map", [{"geo_name": "A", "asset": "House", "value": 1},
                                         {"geo_name": "B", "asset": "School", "value": 5}])
    assert cols == ["Place", "Item", "Value"] and rows[0] == ["B", "School", 5]
    assert exports.flatten("table", {"columns": ["Hazard"], "rows": [{"parts": ["Flood"], "value": 3}]}) == \
        (["Hazard", "Value"], [["Flood", 3]])


def test_etl_rules():
    from dix_etl import delta, effects, hazards, records

    assert effects.codes("=a || =b") == ["a", "b"] and effects.codes(None) == []
    assert effects.human_type("number of dead persons") == "deaths"
    assert effects.human_type("families affected") == "otherhuman"
    assert effects.human_type("victims") == "directaffected" and effects.human_type("houses destroyed") is None
    # effects review 2026-11-02: animals and bridges are assets; not-a-count fields stay otherhuman
    assert effects.human_type("sheep dead ext sheep dead") is None and effects.human_type("death pigs (value ks)") is None
    assert effects.human_type("adults affected ext damagedbridges") is None
    assert effects.human_type("no of livestock families affected") == "otherhuman"
    assert effects.human_type("a-1 deaths and missing per 100,000") == "otherhuman"
    assert effects.human_type("there are injured children: confirmation") == "otherhuman"
    assert effects.human_type("payment for relief injury and disability") == "otherhuman"
    assert effects.human_type("# women's habits ext obitosmulheres") == "deaths"
    assert effects.human_type("missed of the adults (female)") == "missing"
    assert effects.human_type("adult l lost") == "missing" and effects.human_type("adult p suffer") == "directaffected"
    assert effects.human_type("men burnt") == "injured" and effects.human_type("# transferred children") == "displaced"
    # rule S: region-defined effects never reach the headline totals
    import re as _re

    from dix_dmg.analysis import HEADLINE_EXCLUDE_RE
    assert _re.search(HEADLINE_EXCLUDE_RE, "MNG=ext_sheep_dead") and _re.search(HEADLINE_EXCLUDE_RE, "a2a_female")
    assert not _re.search(HEADLINE_EXCLUDE_RE, "a2a_tot")
    # assets review 2026-11-02: what a region field is, and its sector
    from dix_etl import sectors
    assert sectors.asset_kind("UTM X30", "UTM X30", "ext_utm_x30")[0] == "metadata"
    assert sectors.asset_kind("Importe Episodio Consorcio", "", "ext_importe_episodio_consorcio")[0] == "money"
    assert sectors.asset_kind("Kit Aseo (Cant): ", "", "ext_eef079")[0] == "relief"
    assert sectors.asset_kind("Cattle (Deaths)", "", "ext_cattle_deaths")[0] == "asset"  # animals, not people
    assert sectors.asset_kind("Vacas perdidas (#): ", "", "ext_vacas_perdidas")[0] == "asset"
    assert sectors.asset_sector("Bolnice", "", "ext_fbolnice_")[0] == "0201"
    assert sectors.asset_sector("Putevi", "", "ext_fputevi_")[0] == "0301"
    assert sectors.asset_sector("Puentes afectados", "", "ext_eef007")[0] == "0301"
    assert sectors.asset_sector("Acueductos Afectados", "", "ext_eef007")[0] == "0304"
    assert sectors.asset_sector("Fuentes de informacion", "", "ext_x")[0] != "0405"
    assert sectors.asset_sector("Diện tích lúa (ha)", "", "ext_nn01")[0] == "0101"
    assert sectors.asset_sector("broken worship", "", "ext_worship")[0] == "0204"
    # human effects review 2026-11-02 (migration 012): totals >= breakdowns (H2), no b3/b4/b5 overlap (H1)
    from dix_dmg import analysis
    sql = analysis.HEADLINE_HUMAN_SQL
    assert "{src}" in sql and "direct_excess" in sql and "'indaffected'" in sql
    assert sql.count("GREATEST(COALESCE((v.j->>'a2a_tot')") == 1 and "'a2a_male'" in sql and "'a2a_elder'" in sql
    facts, params = analysis._human_facts(analysis.Filters(humaneff_ids=["a2a_tot", "b4_tot"]), "usd")
    assert "UNION ALL" in facts and params[-1] == ["a2a_tot"]
    sql012 = Path(__file__).parents[1].joinpath(
        "packages/dix_common/src/dix_common/migrations/012_headline_overlaps.sql").read_text(encoding="utf-8")
    assert "direct_excess" in sql012 and "NOT LIKE '%=%'" in sql012
    assert effects.human_dims("injured women elder") == ["f", "65+", None, None, None]
    assert effects.human_dims("affected households") is None

    # HIPs: an exact global rule beats DIX_4's substring hit on another region's rule
    h = hazards.Hips.__new__(hazards.Hips)
    h.rows = [{"id": "hail", "join_rules": "=HAILSTORM|KGZ=RAIN WITH HAIL", "level": 3, "parent_id": None},
              {"id": "rain", "join_rules": "=RAINS|=RAIN STORM", "level": 3, "parent_id": None},
              {"id": "fire", "join_rules": "=FIRE|GHA=DOMESTIC FIRE", "level": 3, "parent_id": None}]
    h.by_id = {r["id"]: r for r in h.rows}
    assert h.match("COL", "rain", "Lluvias", "Otra causa") == "rain"
    assert h.match("COL", "FIRE", "Incendio", None) == "fire"
    assert h.match("COL", "VOLCANO", "Volcan", None) is None
    assert hazards.like("x=RAINS|y", "%=RAIN%") and not hazards.like("a_b", "a%c")
    assert not hazards.like("aXb", hazards.lit("a_b")) and hazards.like("a_b", hazards.lit("a_b"))
    # an empty label and event match nothing (DIX_4's "%=%" took the first HIP with any rule)
    assert h.match("COL", "", "", None) is None
    # only global and own-region rules: KGZ's rule is not COL's
    assert h.match("COL", "RAIN WITH HAIL", "", None) is None and h.match("KGZ", "RAIN WITH HAIL", "", None) == "hail"
    assert h.has_rule("GHA", "DOMESTIC FIRE") and not h.has_rule("COL", "DOMESTIC FIRE") and not h.has_rule("COL", "FIR")

    # learning rules: scored on name, keywords, then description - not the first row that matches
    rows = [{"id": "so", "level": 1, "code": "SO", "join_rules": None, "name": "Societal", "keywords": "", "description": "Hazards caused by people"},
            {"id": "fl", "level": 2, "code": "FL", "name": "Flood", "keywords": "inundation", "description": "Water overflow"},
            {"id": "ff", "level": 3, "code": "FF", "name": "Flash Flood", "keywords": "", "description": "A sudden flood"},
            {"id": "ls", "level": 3, "code": "LS", "name": "Landslide", "keywords": "",
             "description": "Mass movement of soil and rock down a slope after heavy rain"}]
    assert hazards.best_hip(rows, "flash flood")["id"] == "ff"
    assert hazards.best_hip(rows, "flood")["id"] == "fl"  # the exact name, not the longer one containing it
    assert hazards.best_hip(rows, "inundation")["id"] == "fl"
    # a description hit is no longer enough to write a rule ("CHOLERA" became Classical Swine Fever)
    assert hazards.best_hip(rows, "rock movement") is None
    assert hazards.best_hip(rows, "rock movement", min_score=30)["id"] == "ls"  # all words in the description
    assert hazards.best_hip(rows, "volcano") is None and hazards.best_hip(rows, "of") is None
    h.rows, h.by_id = h.rows + rows[:1], {r["id"]: r for r in h.rows + rows[:1]}
    assert h.societal == "so"

    # 2026-11-02 review: own-region rules beat global ones; a blank cause matches no cause rule;
    # a cause rule refines an event matched at a more general HIP of the same type
    g = hazards.Hips.__new__(hazards.Hips)
    g.rows = [{"id": "bio", "level": 1, "parent_id": None, "join_rules": None},
              {"id": "env", "level": 1, "parent_id": None, "join_rules": "?OTHER>Deforestation,Contamination"},
              {"id": "met", "level": 1, "parent_id": None, "join_rules": "?OTHER>Rain,Drought"},
              {"id": "inf", "level": 2, "parent_id": "bio", "join_rules": "=EPIDEMIC"},
              {"id": "ins", "level": 2, "parent_id": "bio", "join_rules": None},
              {"id": "inv", "level": 3, "parent_id": "ins", "join_rules": "=PLAGUE"},
              {"id": "pest", "level": 3, "parent_id": "ins", "join_rules": "LKA=PLAGUE"},
              {"id": "shig", "level": 3, "parent_id": "inf", "join_rules": "?EPIDEMIC>Dysentery"},
              {"id": "drought", "level": 3, "parent_id": "met", "join_rules": "?OTHER>Drought"},
              {"id": "fire", "level": 3, "parent_id": "env", "join_rules": "?EPIDEMIC>Bushfire"}]
    g.by_id = {r["id"]: r for r in g.rows}
    assert g.match("LKA", "PLAGUE", "PLAGUE", "") == "pest" and g.match("KEN", "PLAGUE", "PLAGUE", "") == "inv"
    assert g.match("ETH", "OTHER", "OTHER", "") is None and g.match("ETH", "OTHER", "OTHER", None) is None
    assert g.match("ETH", "OTHER", "OTHER", "Contamination") == "env"
    assert g.match("ETH", "OTHER", "OTHER", "Drought") == "drought"  # the most specific cause rule
    assert g.match("LKA", "EPIDEMIC", "EPIDEMIC", "Dysentery") == "shig"
    assert g.match("LKA", "EPIDEMIC", "EPIDEMIC", "Measles") == "inf"
    assert g.match("LKA", "EPIDEMIC", "EPIDEMIC", "Bushfire") == "inf"  # another type never overrides the event
    info = hazards.grp_info("Inundación, río", "Lluvias", None, "FLOOD")
    assert info == "event:Inundación, río,cause:Lluvias,magnitude=,label=FLOOD"
    assert hazards.GRP_INFO.match(info).groups() == ("Inundación, río", "Lluvias", "", "FLOOD")
    assert hazards.GRP_INFO.match("event:Sismo,cause:,magnitude=5.1").groups() == ("Sismo", "", "5.1", None)

    class Places:
        def find(self, *codes):
            return "00001000050"

    card = {"rec_serial": "2020-01", "eff_year": 2020, "eff_month": 2, "eff_day": 30, "hzd_label": "RAIN",
            "hzd_event": "Lluvias", "hzd_cause": None, "hzd_eventmagnitude": None, "hzd_eventduration": 3.0,
            "rec_sources": "news", "eff_lossesusd": 10.5, "eff_losseslcu": 0, "eff_others": None, "eff_withothers": False,
            "rec_user": "u", "rec_date": "2020-03-01", "rec_comments": "c", "geo_cod0": "05", "geo_cod1": None,
            "geo_cod2": None, "geo_place": "Bello", "eff_deaths": 2, "eff_injured": 0, "eff_withmissing": True,
            "eff_missing": 0, "ext_houses_dstr": 4, "eff_withagricultural_sec": 1}
    links = {"humans": {"a2a_tot": {"qt": ["eff_deaths"], "ql": []}, "b2_tot": {"qt": ["eff_injured"], "ql": []},
                        "a3a_tot": {"qt": ["eff_missing"], "ql": ["eff_withmissing"]}},
             "assets": {"house": {"tot": [], "dst": ["ext_houses_dstr"], "dmg": [], "eco": []}},
             "sectors": {"0101": ["eff_withagricultural_sec"]}}
    body = records.record_body("r1", card, "COL", links, h, Places())
    assert body["card_version"] == records.card_version(card) and body["status"] == "published"
    assert sorted((x["humaneff_id"], x["value"]) for x in body["human"]) == [("a2a_tot", 2), ("a3a_tot", 0)]
    assert body["damages"] == [{"asset_id": "house", "total": None, "destroyed": 4, "damaged": None, "economic": None}]
    assert body["disruptions"] == [{"sector_id": "0101", "disruptnum": 1}]
    assert body["groupsrecord"][0]["grp_id"] == "rain" and body["georecord"][0]["location"] == "place: Bello"
    assert body["groupsrecord"][0]["grp_info"] == "event:Lluvias,cause:,magnitude=,label=RAIN"
    # names and texts as the source has them; no HIPs rule -> the Societal type, still published
    other = records.record_body("r2", {**card, "hzd_label": "", "hzd_event": "", "geo_place": "Côte d'Or",
                                       "eff_deaths": 2.5, "hzd_eventduration": 1.4}, "COL", links, h, Places())
    assert other["groupsrecord"][0]["grp_id"] == "so" and other["status"] == "published"
    assert other["georecord"][0]["location"] == "place: Côte d'Or" and other["duration"] == 1
    assert ("a2a_tot", 3) in [(x["humaneff_id"], x["value"]) for x in other["human"]]  # 2.5 rounds to 3
    assert [records.to_int(v) for v in (2.5, 2.4, 0.5, -1.5, None)] == [3, 2, 1, -2, None]

    # DELTA dates: the valid part is kept, the record stays published, the original goes to legacyData
    assert delta.start_date(2020, 2, 30) == ("2020-02", "2020-02-30")
    assert delta.start_date(2020, 19, 4) == ("2020", "2020-19-04")
    assert delta.start_date(2020, 13, None) == ("2020", "2020-13")  # DIX_4 sent "2020-13"
    assert delta.start_date(2020, 0, 0) == ("2020", None) and delta.start_date(2020, 5, None) == ("2020-05", None)
    assert delta.start_date(2020, 2, 29) == ("2020-02-29", None) and delta.start_date(2021, 2, 29)[0] == "2021-02"
    tables = delta.human_tables([{"humaneff_id": "a2a_female", "type": "deaths", "value": 3, "name": None},
                                 {"humaneff_id": "COL=ext_victims_male", "type": "directaffected", "value": 5, "name": "x"},
                                 {"humaneff_id": "fam", "type": "otherhuman", "value": 9}], {})
    assert tables["Deaths"][1] == ["f", None, None, None, None, 3]
    assert tables["Affected"][1][0] == "m" and tables["Affected"][1][5] == 5 and "otherhuman" not in tables


def test_etl_geography_and_cli():
    import pytest
    from dix_etl import __version__, cli, geography
    from pyproj import CRS

    # shapefile projections: converted to WGS84; without a .prj only longitude/latitude is accepted
    utm18 = CRS.from_epsg(32618).to_wkt()
    transform, name = geography.to_wgs84(utm18, None)
    square = {"type": "Polygon", "coordinates": [[[500000, 500000, 9], [510000, 500000, 9], [510000, 510000, 9],
                                                  [500000, 500000, 9]]]}
    lonlat = geography.project(square, transform)
    x, y = lonlat["coordinates"][0][0]
    assert "UTM zone 18N" in name and abs(x + 75) < 1e-6 and 4.5 < y < 4.6 and geography.in_wgs84(lonlat)
    assert geography.to_wgs84(CRS.from_epsg(4326).to_wkt(), None)[0] is None
    assert geography.to_wgs84(None, [-75.0, 4.0, -74.0, 5.0])[0] is None
    with pytest.raises(ValueError):
        geography.to_wgs84(None, [500000, 500000, 510000, 510000])  # metres with no .prj
    with pytest.raises(ValueError):
        geography.to_wgs84("not a projection", None)
    assert not geography.in_wgs84(square)

    # DTS GeoJSON: always a valid FeatureCollection; exterior rings counterclockwise, holes clockwise (RFC 7946)
    assert geography.unit_geojson("05", {"code": "05", "name": "Antioquia"}, None) == {"type": "FeatureCollection",
                                                                                      "features": []}
    cw = [[0, 0], [0, 1], [1, 1], [1, 0], [0, 0]]
    fc = geography.unit_geojson("05", {"code": "05", "name": "Antioquia"}, {"type": "Polygon", "coordinates": [cw, cw]})
    ext, hole = fc["features"][0]["geometry"]["coordinates"]
    assert geography._signed_area(ext) > 0 and geography._signed_area(hole) < 0
    assert fc["features"][0]["properties"] == {"id": "05", "national_id": "05", "name": "Antioquia"}

    # the CLI refuses a malformed region id before touching anything
    with pytest.raises(SystemExit):
        cli.main(["-c", "C0", "-d", "effects"])
    with pytest.raises(SystemExit) as e:
        cli.main(["--version"])
    assert e.value.code == 0 and __version__ == "5.0.0"


def test_unpop_reshaping():
    rows = [{"ISO3_code": "ETH", "Time": "2024", "Variant": "Medium", "TPopulation1July": "132059.767",
             "PopDensity": "132.0598", "LEx": "67.6028", "NetMigrations": "30.069", "TFR": ""},
            {"ISO3_code": "", "Time": "2024", "Variant": "Medium", "TPopulation1July": "1"},  # an aggregate
            {"ISO3_code": "ETH", "Time": "2051", "Variant": "Medium", "TPopulation1July": "1"}]
    values = unpop.indicator_values(unpop.country_rows(rows, 1950, 2050))
    assert values["unpop_population"] == {("ETH", 2024): 132059767.0}
    assert values["unpop_pop_density"] == {("ETH", 2024): 132.0598}
    assert values["unpop_net_migration"] == {("ETH", 2024): 30069.0}
    assert "unpop_tfr" not in values
    assert unpop.age_start("0-4") == 0 and unpop.age_start("100+") == 100
    age = lambda group, total: {"ISO3_code": "ETH", "Time": "2024", "Variant": "Medium", "AgeGrp": group,
                                "PopTotal": total}
    ages = unpop.age_values(unpop.country_rows(
        [age("0-4", "20"), age("5-9", "10"), age("10-14", "10"), age("15-19", "30"), age("60-64", "50"),
         age("65-69", "6"), age("80-84", "3"), age("100+", "1")], 1950, 2050))
    key = ("ETH", 2024)
    assert ages["unpop_pop_0_4"][key] == 20000 and ages["unpop_pop_0_14"][key] == 40000
    assert ages["unpop_pop_15_64"][key] == 80000 and ages["unpop_pop_65plus"][key] == 10000
    assert ages["unpop_pop_80plus"][key] == 4000
    assert ages["unpop_dependency_ratio"][key] == 62.5 and ages["unpop_old_age_dependency_ratio"][key] == 12.5


def test_wb360_reshaping():
    assert wb360.series_id("NY.GDP.MKTP.CD") == "WB_WDI_NY_GDP_MKTP_CD"
    obs = lambda area, year, value, **kw: {"REF_AREA": area, "TIME_PERIOD": year, "OBS_VALUE": value, "FREQ": "A",
                                           "SEX": "_T", "AGE": "_T", "COMP_BREAKDOWN_1": "_Z", "UNIT_MULT": 0} | kw
    rows = [obs("ETH", "2024", "1.5"), obs("ETH", "2023", "2", UNIT_MULT=3), obs("ETH", "2022", None),
            obs("ETH", "2021", "9", SEX="F"), obs("ETH", "1950", "1"), obs("WLD", "2024", "100")]
    assert wb360.observations(rows, 1960, 2026) == {("ETH", 2024): 1.5, ("ETH", 2023): 2000.0, ("WLD", 2024): 100.0}
    assert len({d[1] for d in wb360.INDICATORS}) == len(wb360.INDICATORS)


def test_fao_reshaping():
    iso3 = fao.m49_iso3([{"LocID": "231", "ISO3_code": "ETH"}, {"LocID": "4", "ISO3_code": "AFG"},
                         {"LocID": "903", "ISO3_code": ""}])
    assert iso3 == {"231": "ETH", "004": "AFG"}
    row = lambda item, code, element, unit, value: {"Area Code (M49)": "'231", "Year": "2022", "Item": item,
                                                    "Item Code": str(code), "Element": element, "Unit": unit,
                                                    "Value": str(value)}
    production = fao.production_cells([
        row("Wheat", 15, "Area harvested", "ha", 100), row("Wheat", 15, "Production", "t", 300),
        row("Maize (corn)", 56, "Area harvested", "ha", 300),
        row("Cereals, primary", 1717, "Area harvested", "ha", 400),  # aggregate: not summed
        row("Cereals, primary", 1717, "Yield", "kg/ha", 2500), row("Cereals, primary", 1717, "Production", "t", 1000),
        row("Cattle", 866, "Stocks", "An", 10), row("Sheep", 976, "Stocks", "An", 30),
        row("Chickens", 1057, "Stocks", "1000 An", 2),
        row("Meat of cattle with the bone, fresh or chilled", 867, "Producing Animals/Slaughtered", "An", 4),
        row("Meat of sheep, fresh or chilled", 977, "Producing Animals/Slaughtered", "An", 10),
    ], iso3, 1961, 2026)
    gpv = lambda item, value: {"Area Code (M49)": "'231", "Year": "2022", "Item": item, "Element Code": "57",
                               "Value": str(value)}
    value = fao.value_cells([gpv("Wheat", 60), gpv("Maize (corn)", 120), gpv("Livestock", 8),
                             gpv("Meat of cattle with the bone, fresh or chilled (indigenous)", 2),
                             gpv("Meat of sheep, fresh or chilled (indigenous)", 0.5)], iso3, 1961, 2026)
    refs = fao.references(production, value)
    key = ("ETH", 2022)
    assert refs["fao_crop_area_harvested"][key]["value"] == 400
    per_ha = refs["fao_crop_value_per_ha"][key]
    assert per_ha["value"] == 450.0 and per_ha["categories"]["Wheat"] == {"usd_per_ha": 600.0, "t_per_ha": 3.0}
    assert refs["fao_cereal_yield"][key]["value"] == 2.5 and refs["fao_cereal_production"][key]["value"] == 1000
    heads = refs["fao_livestock_heads"][key]
    assert heads["value"] == 40 and heads["categories"]["Chickens"] == 2000
    per_head = refs["fao_livestock_value_per_head"][key]
    assert per_head["categories"] == {"Cattle": 500.0, "Sheep": 50.0} and per_head["value"] == 162.5
    assert refs["fao_livestock_output_per_head"][key]["value"] == 200.0


def test_codps_matching():
    assert codps.normalise("Benishangul-Gumuz (BG)") == "benishangulgumuz"
    assert codps.file_year("eth_admpop_adm1_2022_v2.csv") == 2022
    files = codps.level_files([{"format": "CSV", "name": "eth_admpop_adm1_2020.csv"},
                               {"format": "CSV", "name": "eth_admpop_adm1_2022_v2.csv"},
                               {"format": "XLSX", "name": "eth_admpop_adm1_2023.xlsx"},
                               {"format": "CSV", "name": "eth_admpop_adm3_2022_v2.csv"}], [1, 2])
    assert list(files) == [1] and files[1]["year"] == 2022
    unit = lambda geo_id, level, name, code: {"geo_id": geo_id, "level": level, "name": name, "label": name.upper(),
                                              "code": code}
    units = [unit("0011800004", 1, "Oromiya", "04"), unit("0011800010", 1, "Harari", "13"),
             unit("0011800016", 1, "Harari", "99"), unit("0011800007", 1, "SNNPR", "07"),
             unit("001180000400001", 2, "Jima", "01"), unit("001180000700001", 2, "Jima", "01")]
    rows = [{"admin1Pcode": "ET04", "admin1Name_en": "Oromia", "T_TL": "100", "M_TL": "60", "F_TL": "40",
             "T_00_04": "10", "T_05_09": "10", "T_10_14": "10", "T_65plus": "5"},
            {"admin1Pcode": "ET13", "admin1Name_en": "Harari", "T_TL": "7", "M_TL": "", "F_TL": "3"},
            {"admin1Pcode": "ET07", "admin1Name_en": "SNNP", "T_TL": "50"},
            {"admin1Pcode": "ET99", "admin1Name_en": "Atlantis", "T_TL": "1"}]
    matched, unmatched = codps.match_units(rows, 1, units, {}, {})
    assert matched == {"ET04": "0011800004", "ET13": "0011800010", "ET07": "0011800007"}  # Harari told apart by code
    assert unmatched == ["Atlantis"]
    values = codps.cells(rows, 1, matched)
    assert values["codps_population"] == {"0011800004": 100.0, "0011800010": 7.0, "0011800007": 50.0}
    assert values["codps_population_male"] == {"0011800004": 60.0}  # Harari's male value is blank
    assert values["codps_population_0_14"] == {"0011800004": 30.0}
    # a zone is looked for under its matched region only; level 3 takes exact names only
    zone = [{"admin2Pcode": "ET0401", "admin1Pcode": "ET04", "admin2Name_en": "Jimma", "T_TL": "9"}]
    assert codps.match_units(zone, 2, units, matched, {})[0] == {"ET0401": "001180000400001"}
    wereda = [{"admin3Pcode": "ET040101", "admin2Pcode": "ET0401", "admin3Name_en": "Jimma"}]
    assert codps.match_units(wereda, 3, [dict(u, level=3) for u in units[4:]], {}, {})[0] == {}
    assert codps.match_units(rows[3:], 1, units, {}, {"atlantis": "SNNPR"})[0] == {"ET99": "0011800007"}


def test_several_regions():
    from dix_dmg import analysis as an
    from dix_dmg.queries import regions_of

    assert regions_of("ETH") == ["ETH"] and regions_of("ETH, KEN,ETH") == ["ETH", "KEN"]
    assert regions_of(["ETH", "KEN"]) == ["ETH", "KEN"] and regions_of(None) == [] and regions_of("") == []
    assert an._regions("ETH,KEN") == ["ETH", "KEN"]
    with pytest.raises(ValueError):
        an._regions("")
    with pytest.raises(ValueError):  # local currencies are not added across countries
        an._regions("ETH,KEN", "lcu", "economic")
    assert an._regions("ETH", "lcu", "economic") == ["ETH"]


def test_analytics_assistant():
    from dix_rpt import assistant

    text, view = assistant.extract_view(
        'Floods hit Afar most.\n\n```dix-view\n{"target": "human", "hips_ids": ["hips210_94492"], "geo_level": 1,'
        ' "date_from": "2015-01-01", "date_to": "2024", "reg_id": "ETH,KEN", "hazard_level": 7, "evil": "x"}\n```')
    assert text == "Floods hit Afar most."
    assert view == {"target": "human", "hips_ids": ["hips210_94492"], "date_from": "2015-01-01",
                    "geo_level": "1", "reg_id": "ETH,KEN"}  # bad date, level and unknown keys dropped
    assert assistant.extract_view("No view here.") == ("No view here.", None)
    assert assistant.extract_view('x ```dix-view\n{not json}\n```')[1] is None
    assert assistant.extract_view('```dix-view\n{"target": "maps"}\n```')[1] is None
    for model, adaptive in (("claude-opus-5-5", True), ("claude-opus-4-6", True), ("claude-sonnet-4-5", False),
                            ("claude-sonnet-4-5-20250929", False), ("claude-sonnet-4-20250514", False), ("gpt-4.1", False)):
        assert assistant._adaptive_thinking(model) is adaptive, model


def test_gdacs_events():
    from dix_dmg import gdacs

    feature = {"geometry": {"type": "Point", "coordinates": [-77.1, 18.2]}, "properties": {
        "eventtype": "TC", "eventid": 1001067, "episodeid": 43, "name": "Tropical Cyclone BERYL-24", "alertlevel": "Red",
        "alertscore": 3, "fromdate": "2024-06-28T00:00:00", "todate": "2024-07-09T00:00:00", "iso3": "JAM", "glide": "",
        "affectedcountries": [{"iso3": "HTI"}, {"iso3": "JAM"}, {"iso3": "USA"}],
        "severitydata": {"severity": 268.5, "severitytext": "max wind 269 km/h ", "severityunit": "km/h"},
        "url": {"report": "https://www.gdacs.org/report.aspx?eventid=1001067", "geometry": "https://g/geom"}}}
    row = gdacs.to_row(feature, {"JAM", "HTI"})
    assert row["event_id"] == "gdacs:TC:1001067" and row["hip_id"] == "hips210_78622"
    assert row["countries"] == ["HTI", "JAM", "USA"] and row["regions"] == ["HTI", "JAM"]
    assert row["date_from"] == "2024-06-28T00:00:00Z" and row["glide"] is None and row["severity_text"] == "max wind 269 km/h"
    assert (row["lon"], row["lat"], row["episode"]) == (-77.1, 18.2, "43")
    assert gdacs.to_row({"properties": {"eventtype": "XX", "eventid": 1}}, set()) is None

    square = [[[0, 0], [1, 0], [1, 1], [0, 0]]]
    parts = lambda *items: {"features": [{"geometry": g, "properties": {"Class": c}} for c, g in items]}
    point = {"type": "Point", "coordinates": [5.123456, 6.5, 0]}
    fp = gdacs.footprint(parts(("Point_Centroid", point), ("Poly_Circle", {"type": "Polygon", "coordinates": square}),
                               ("Poly_Green", {"type": "Polygon", "coordinates": square}),
                               ("Poly_Orange", {"type": "MultiPolygon", "coordinates": [square, square]}),
                               ("Line_Line_0", {"type": "LineString", "coordinates": [[0, 0], [1, 1]]})))
    assert fp["type"] == "MultiPolygon" and len(fp["coordinates"]) == 3  # wind zones, not the circle or the track
    assert len(gdacs.footprint(parts(("Poly_Circle", {"type": "Polygon", "coordinates": square})))["coordinates"]) == 1
    assert gdacs.footprint(parts(("Point_Centroid", point))) == {"type": "Point", "coordinates": [5.1235, 6.5]}
    assert gdacs.footprint(None) is None


def test_ungrd_rows():
    from dix_dmg import ungrd

    header = [ungrd.norm(h) for h in ["", "FECHA", "DEPARTAMENTO", "MUNICIPIO", "EVENTO", "CODIFICACIÓN SEGUN DIVIPOLA",
                                      "FAMILIAS", "PERSONAS", "MUERTOS", "HERIDOS", "DESAPA.", "PERSONAS", "FAMILIAS",
                                      "VIV.DESTRU.", "VIV.AVER.", "HECTAREAS", "OTROS", "OTROS", "COMENTARIOS"]]
    cols = ungrd.columns(header)  # 2023-2024 layout: a RUD block before MUERTOS
    assert (cols["PERSONAS"], cols["RUD PERSONAS"], cols["DIVIPOLA"], cols["OTROS"]) == (11, 7, 5, 16)
    assert ungrd._num("1.234") == 1234 and ungrd._num(" 3,5") == 3.5 and ungrd._num("1 MOTO") is None
    assert ungrd._date("31/11/2018", 0, 2018)[:3] == (2018, 11, 31)
    assert ungrd._date("313/12/2020", 0, 2020)[:3] == (2020, 12, None)
    y, m, d, note = ungrd._date(39500.0, 0, 2018)  # 2008-02-22 in the 2018 report: a typo, the file's year is kept
    assert (y, m, d) == (2018, 2, 22) and note.startswith("Fecha original")
    row = {"line": 9, "year": 2024, "month": 1, "day": 1, "date_note": "", "department": "HUILA", "municipality": "PITALITO",
           "divipola": "41551", "event": "INCENDIO ESTRUCTURAL", "event_text": "INCENDIO ESTRUCTURAL",
           "counts": {**{k: None for k in (*ungrd.HUMAN, *ungrd.ASSETS, *ungrd.HOUSES)},
                      "PERSONAS": 4.0, "FAMILIAS": 1.0, "VIV DESTRU": 1.0, "HECTAREAS": 0.5},
           "rud": {"FAMILIAS": 1.0, "PERSONAS": 3.0}, "other": "1 MOTO", "comments": "CDGRD HUILA"}
    b = ungrd.record_body(row, {"year": 2024, "file": "R.xls"}, {"guuid": "000460001300025", "code": "41551"}, "divipola", "S")
    assert b["groupsrecord"][0]["grp_id"] == "hips210_78665" and b["sources"] == "UNGRD-EMERGENCIAS"
    assert {h["humaneff_id"]: h["value"] for h in b["human"]} == {"victims": 4, "COL=ext_eef004": 1}
    assert {d["asset_id"]: (d["total"], d["destroyed"]) for d in b["damages"]} == {"C4": (None, 1), "C2C": (0.5, None)}
    assert b["eff_other"] == "Otros: 1 MOTO; RUD: familias 1, personas 3"
    assert ungrd.EVENTS.get("CASO FORTUITO", ungrd.OTHER) == ungrd.OTHER
    assert ungrd.EVENTS["ACCIDENTE DE TRANSITO"][1] == "hips210_78685"
    # 2006-2010 layout: DEPTO, no DIVIPOLA / COMENTARIOS
    old = ungrd.columns([ungrd.norm(h) for h in ["FECHA", "DEPTO", "MUNICIPIO", "EVENTO", "MUERTOS", "PERSONAS"]])
    assert old["DEPARTAMENTO"] == 1 and "DIVIPOLA" not in old
    assert ungrd._parse_date(38844.0, 0) == (2006, 5, 7)


def test_ungrd_xlsx_named_xls(tmp_path):
    # 2013-2014 reports are .xlsx files with an .xls name; 1998-2016 say DEPTO and have no COMENTARIOS
    import xlsxwriter
    from dix_dmg import ungrd

    path = tmp_path / "EMERGENCIAS2013.xls"
    wb = xlsxwriter.Workbook(str(path))
    wb.add_worksheet("Grafico1")
    ws = wb.add_worksheet("REPORTE DE EMERGENCIAS")
    ws.write_row(0, 0, ["DESCRIPCION", "", "", "", "AFECTACION"])
    ws.write_row(1, 0, ["FECHA", "DEPTO", "MUNICIPIO", "EVENTO", "MUERTOS", "PERSONAS", "VIV.AVER."])
    ws.write_row(2, 0, [41275, "SANTANDER", "BUCARAMANGA", "INC.FORESTAL", "", 35, "7"])
    ws.write_row(4, 0, [40076, "CORDOBA", "MONTERIA", "INUNDACION"])  # 2009 event paid in 2013, after an empty row
    wb.close()
    rep = ungrd.read_report(path)
    assert rep["year"] == 2013 and rep["earlier_events"] == [5] and len(rep["rows"]) == 1
    row = rep["rows"][0]
    assert (row["year"], row["month"], row["day"], row["department"], row["event"]) == (2013, 1, 1, "SANTANDER", "INC FORESTAL")
    assert row["counts"]["PERSONAS"] == 35 and row["counts"]["VIV AVER"] == 7 and row["comments"] == ""
    assert ungrd.EVENTS[row["event"]][1] == "hips210_78521"


def test_ungrd_near_other_source():
    import datetime

    from dix_dmg import ungrd

    other = ungrd.OtherSources.__new__(ungrd.OtherSources)  # no database: cards set by hand
    flood, landslide, fire = "hips210_94492", "hips210_94093", "hips210_78665"
    other.by_place = {"G": [{"date": datetime.date(2008, 5, 10), "grp_id": landslide, "figures": [12, 400, 80], "deaths": 12}]}
    counts = {k: None for k in (*ungrd.HUMAN, *ungrd.ASSETS, *ungrd.HOUSES)}
    row = {"year": 2008, "month": 5, "day": 20, "counts": dict(counts)}
    assert other.near(row, "G", flood)                     # rain-related HIP, no figures in the row
    assert not other.near(row, "G", fire)                  # another kind of event
    assert not other.near({**row, "day": 30}, "G", flood)  # 20 days away
    assert other.near({**row, "counts": {**counts, "PERSONAS": 400.0}}, "G", landslide)      # same persons
    assert not other.near({**row, "counts": {**counts, "PERSONAS": 2500.0}}, "G", landslide)  # other figures
    assert other.near({**row, "counts": {**counts, "MUERTOS": 11.0}}, "G", "hips210_78666")  # same deaths: any HIP
    assert not other.near({**row, "counts": {**counts, "MUERTOS": 3.0}}, "G", "hips210_78666")


def test_records_xlsx_writer(tmp_path, monkeypatch):
    # cells keep their kind (a text starting with "=" stays text, dates become Excel dates) and a
    # sheet that fills up continues in "<name> (2)"
    monkeypatch.setattr(dmg_export, "EXCEL_MAX_ROWS", 3)
    path = str(tmp_path / "t.xlsx")
    book = dmg_export._Book(path)
    cols = [("Serial", 10, "text"), ("Date", 10, "date"), ("Value", 10, "num"), ("Flag", 6, "bool")]
    rows = [("=SUM(A1)", datetime.date(2020, 12, 31), 2.5, True), ("b", None, None, False), ("c", None, 7, None)]
    assert book.write_table("Records", cols, rows) == 3
    book.write_about([("Region(s)", "COL")], {"Records": 3})
    book.close()
    first = read_xlsx(Path(path))
    assert first[0] == ["Serial", "Date", "Value", "Flag"]
    assert first[1] == ["=SUM(A1)", "44196", "2.5", "1"] and first[2][0] == "b" and len(first) == 3
    import zipfile
    with zipfile.ZipFile(path) as z:
        book_xml = z.read("xl/workbook.xml").decode()
    assert 'name="Records"' in book_xml and 'name="Records (2)"' in book_xml and 'name="About"' in book_xml


def test_worldpop_unit_sums(tmp_path):
    # 4x4 grid of 1-degree cells from (0,4) down to (4,0), one person per cell plus 10 in the top-left;
    # a 2x2 unit, a 4x2 unit with a no-data cell, and a unit smaller than a cell (no centre inside)
    import json as _json

    import numpy as np
    import rasterio
    from rasterio.transform import from_origin
    grid = np.ones((4, 4), dtype="float32")
    grid[0, 0] = 11
    grid[3, 3] = -99999
    path = tmp_path / "pop.tif"
    with rasterio.open(path, "w", driver="GTiff", width=4, height=4, count=1, dtype="float32",
                       crs="EPSG:4326", transform=from_origin(0, 4, 1, 1), nodata=-99999) as dst:
        dst.write(grid, 1)
    box = lambda x0, y0, x1, y1: _json.dumps({"type": "Polygon", "coordinates": [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]})
    units = [{"geo_id": "a", "level": 1, "geojson": box(0, 2, 2, 4), "area": 4, "x": 1, "y": 3},
             {"geo_id": "b", "level": 1, "geojson": box(0, 0, 4, 2), "area": 8, "x": 2, "y": 1},
             {"geo_id": "c", "level": 1, "geojson": box(2.6, 2.6, 2.9, 2.9), "area": 0.09, "x": 2.75, "y": 2.75}]
    sums = worldpop.unit_sums(path, units)
    assert sums["a"] == 14 and sums["b"] == 7  # no-data counts as nobody
    assert sums["c"] == pytest.approx(0.09)  # its share of the cell under it


def test_worldpop_age_items():
    # one person per sex and WorldPop age group in unit "a"; unit "b" lacks one grid, so it gets no age values
    by_grid = {(s, a): {"a": 1.0, "b": 1.0} for s in "mf" for a in worldpop.AGES}
    del by_grid[("f", 90)]["b"]
    out = worldpop.age_items(by_grid, 2020)
    value = lambda ref_id: {r["geo_id"]: r["value"] for r in out[ref_id]}
    assert value("worldpop_population_male") == {"a": 20, "b": 20} and value("worldpop_population_female") == {"a": 20}
    assert value("worldpop_population_0_4") == {"a": 4, "b": 4}  # under 1 and 1-4, both sexes
    assert value("worldpop_population_0_14")["a"] == 8 and value("worldpop_population_15_64")["a"] == 20
    assert value("worldpop_population_65plus") == {"a": 12} and value("worldpop_population_80plus") == {"a": 6}
    assert value("worldpop_women_15_49") == {"a": 7, "b": 7}
    male = next(r for r in out["worldpop_population_male"] if r["geo_id"] == "a")
    assert male["categories"] == {str(a): 1 for a in worldpop.AGES} and male["year_ini"] == 2020


def test_chirps_pentads_and_leaves():
    p = chirps.pentads(2024)
    assert len(p) == 72 and p[0][2] == "2024.01.1" and p[5][:2] == (datetime.date(2024, 1, 26), 6)
    assert p[11][:2] == (datetime.date(2024, 2, 26), 4) and sum(d for _, d, _ in p) == 366  # leap year
    units = [{"geo_id": g} for g in ("00046", "0004600001", "000460000100001", "0004600002")]
    assert [u["geo_id"] for u in chirps.leaves(units)] == ["000460000100001", "0004600002"]  # 00002 has no children


def test_chirps_zone_means(tmp_path):
    # 4x4 grid of 1-degree cells, ocean (-9999) in the bottom-right; a 2x2 unit, a 4x2 unit with an
    # ocean cell (left out of the mean) and a unit smaller than a cell (the cell under it)
    import json as _json

    import numpy as np
    import rasterio
    from rasterio.transform import from_origin
    grid = np.arange(16, dtype="float32").reshape(4, 4)
    grid[3, 3] = -9999
    path = tmp_path / "chirps-v3.0.2010.11.5.tif"
    with rasterio.open(path, "w", driver="GTiff", width=4, height=4, count=1, dtype="float32",
                       crs="EPSG:4326", transform=from_origin(0, 4, 1, 1)) as dst:
        dst.write(grid, 1)
    box = lambda x0, y0, x1, y1: _json.dumps({"type": "Polygon", "coordinates": [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]})
    units = [{"geo_id": "a", "geojson": box(0, 2, 2, 4), "x": 1, "y": 3},
             {"geo_id": "b", "geojson": box(0, 0, 4, 2), "x": 2, "y": 1},
             {"geo_id": "c", "geojson": box(2.6, 2.6, 2.9, 2.9), "x": 2.75, "y": 2.75}]
    means = chirps.Zones(units).means(path)
    assert means["a"] == pytest.approx((0 + 1 + 4 + 5) / 4)
    assert means["b"] == pytest.approx((8 + 9 + 10 + 11 + 12 + 13 + 14) / 7)
    assert means["c"] == 6  # row 1, column 2


def test_mcp_tool_results():
    import asyncio
    import json
    from decimal import Decimal

    from dix_common import mcp_tools
    from dix_common.settings import CommonSettings
    from mcp.server.mcpserver import MCPServer

    # compact JSON: no empty fields, Decimal and whole floats as numbers, dates as ISO, one block
    row = {"id": "a", "none": None, "n": Decimal(12), "f": 2.0, "x": 0.25, "d": datetime.date(2010, 1, 6), "l": []}
    assert mcp_tools.to_text([row]) == '[{"id":"a","n":12,"f":2,"x":0.25,"d":"2010-01-06","l":[]}]'
    assert mcp_tools.to_text([]) == "[]" and mcp_tools.to_text(None) == "null"
    assert mcp_tools.to_text("# Report") == "# Report"
    # too long: the longest list keeps the rows that fit, and says how many there were
    rows = [{"geo_id": f"{i:010d}", "value": i} for i in range(1000)]
    cut = json.loads(mcp_tools.to_text({"ref_id": "r", "units": rows}, 5000))
    assert cut["ref_id"] == "r" and cut["units"] == rows[:len(cut["units"])] and 0 < len(cut["units"]) < 1000
    assert cut["truncated"]["available"] == 1000 and cut["truncated"]["returned"] == len(cut["units"])
    assert len(mcp_tools.to_text({"ref_id": "r", "units": rows}, 5000)) <= 5000
    cut = json.loads(mcp_tools.to_text(rows, 5000))
    assert cut["items"] == rows[:cut["truncated"]["returned"]] and cut["truncated"]["field"] == "items"
    assert mcp_tools.without([{"a": 1, "b": 2}], "b") == [{"a": 1}]

    # registration: read-only annotation, the function's own parameters, text output, short memory
    mcp = MCPServer(name="t")
    tool = mcp_tools.reader(mcp, CommonSettings(mcp_cache_seconds=60, _env_file=None))
    calls = []

    @tool()
    async def units(reg_id: str, level: int = 1) -> list[dict]:
        """Units of a region."""
        calls.append(reg_id)
        return [{"reg_id": reg_id, "level": level, "name": None}]

    @tool(cache=False)
    async def run(method: str) -> dict:
        """Logged run."""
        calls.append(method)
        return {"method": method}

    async def check():
        listed = {t.name: t for t in await mcp.list_tools()}
        assert set(listed) == {"units", "run"}
        assert listed["units"].annotations.read_only_hint is True
        assert set(listed["units"].input_schema["properties"]) == {"reg_id", "level"}
        assert listed["units"].output_schema is None
        assert await units(reg_id="COL") == '[{"reg_id":"COL","level":1}]'
        await units(reg_id="COL")
        await units(reg_id="ETH")
        await run(method="m")
        await run(method="m")
        assert calls == ["COL", "ETH", "m", "m"]
        units.cache_clear()
        await units(reg_id="COL")
        assert calls[-1] == "COL"

    asyncio.run(check())


def test_i18n_translated_names(monkeypatch):
    """Migration 017: ?lang=xx gives translated catalogue names, the stored name as fallback."""
    from dix_common import i18n
    from dix_dmg import queries as dq
    from dix_ref import queries as rq

    assert i18n.normalize_lang("ES") == "es" and i18n.normalize_lang("es-CO") == "es-CO"
    assert i18n.normalize_lang("en") is None and i18n.normalize_lang("en-GB") is None
    assert i18n.normalize_lang("") is None and i18n.normalize_lang("x; drop") is None

    loads = []
    names = i18n.Names("sql")
    monkeypatch.setattr(names, "_load", lambda lang: loads.append(lang) or ({"a": "A-es"} if lang == "es" else {}))
    assert names.get("es-CO") == {"a": "A-es"} and loads == ["es-CO", "es"]  # regional falls back to the language
    assert names.get("es") == {"a": "A-es"} and names.get("es") == {"a": "A-es"} and loads == ["es-CO", "es", "es"]
    assert names.get("en") == {} and names.get(None) == {}

    monkeypatch.setattr(dq.SECTOR_NAMES, "get", lambda lang: {"0101": "Agricultura"})
    monkeypatch.setattr(dq.ASSET_NAMES, "get", lambda lang: {"C2C": "Cultivos"})
    monkeypatch.setattr(dq.HAZARD_NAMES, "get", lambda lang: {})
    rows = {"rows": [{"asset_id": "C2C", "asset": "Crops", "sector_id": "0101", "sector": "Agriculture", "value": 3},
                     {"asset_id": "0101", "asset": "Agriculture"},             # sectors target: a sector in asset_id
                     {"asset_id": "COL=x", "asset": "Vías (#)"},               # a region's own field: kept
                     {"id": "0101", "name": "Agriculture", "codeql": None},    # /sectors
                     {"id": "C2C", "name": "Crops", "measure": "ha", "sector_id": "0101", "sector_name": "Agriculture"}]}
    out = dq.translate_rows(rows, "es")["rows"]
    assert [r.get("asset") or r.get("name") for r in out] == ["Cultivos", "Agricultura", "Vías (#)", "Agricultura", "Cultivos"]
    assert out[0]["sector"] == "Agricultura" and out[4]["sector_name"] == "Agricultura" and out[0]["value"] == 3
    assert dq.translate_rows([{"asset_id": "C2C", "asset": "Crops"}], "en")[0]["asset"] == "Crops"

    monkeypatch.setattr(rq.REF_NAMES, "get", lambda lang: {"wb_gini": "Índice de Gini"} if lang == "es" else {})
    refs = {"country_geo_id": "X", "references": [{"ref_id": "wb_gini", "name": "Gini index"}, {"ref_id": "other", "name": "Other"}]}
    assert [r["name"] for r in rq.translate_refs(refs, "es")["references"]] == ["Índice de Gini", "Other"]


def test_i18n_hazard_names(monkeypatch):
    """Migration 018: hazard names in `lang` - the short name, or the whole path when the stored text is one."""
    from dix_dmg import queries as dq

    idx = {"T": {"id": "T", "name": "Technological", "parent_id": None},
           "C": {"id": "C", "name": "Transportation Accidents", "parent_id": "T"},
           "H": {"id": "H", "name": "Road Traffic Accident", "parent_id": "C"},
           "X": {"id": "X", "name": "Untranslated", "parent_id": "C"}}
    monkeypatch.setattr(dq, "hips_index", lambda: idx)
    monkeypatch.setattr(dq.HAZARD_NAMES, "get", lambda lang: {"T": "Tecnológica", "C": "Accidentes de transporte",
                                                              "H": "Accidente de tránsito"} if lang == "es" else {})
    monkeypatch.setattr(dq.SECTOR_NAMES, "get", lambda lang: {})
    monkeypatch.setattr(dq.ASSET_NAMES, "get", lambda lang: {})
    out = dq.translate_rows({
        "by_hips": [{"hips_id": "H", "hips_name": "Technological/Transportation Accidents/Road Traffic Accident"},
                    {"hips_id": None, "hips_name": "hazard not specified"}],
        "nodes": [{"id": "H", "name": "Road Traffic Accident", "type_id": "T", "type": "Technological",
                   "cluster_id": "C", "cluster": "Transportation Accidents"},
                  {"id": "X", "name": "Untranslated"}],
        "records": [{"hazard_ids": ["H", "X"], "hazards": "Road Traffic Accident; Untranslated"}],
        "table": {"columns": ["HIPS", "Temporality"], "rows": [{"parts": ["Road Traffic Accident", "2020"], "ids": ["H", "2020"]}]},
        "summary": [{"key": "T", "label": "Technological"}, {"key": "2020", "label": "2020"}],
    }, "es")
    assert out["by_hips"][0]["hips_name"] == "Tecnológica/Accidentes de transporte/Accidente de tránsito"
    assert out["by_hips"][1]["hips_name"] == "hazard not specified"
    n = out["nodes"][0]
    assert (n["name"], n["type"], n["cluster"]) == ("Accidente de tránsito", "Tecnológica", "Accidentes de transporte")
    assert out["nodes"][1]["name"] == "Untranslated"
    assert out["records"][0]["hazards"] == "Accidente de tránsito; Untranslated"
    assert out["table"]["rows"][0]["parts"] == ["Accidente de tránsito", "2020"]
    assert [r["label"] for r in out["summary"]] == ["Tecnológica", "2020"]  # a year key is not a hazard


def test_auth_public_mode():
    """AUTH_MODE=public: no credentials = read-only anonymous; credentials are checked as with AUTH_MODE=on."""
    import asyncio

    from dix_common.auth import ANONYMOUS_READ, AuthMiddleware

    assert ANONYMOUS_READ.allows("dmg:read") and ANONYMOUS_READ.allows("rpt:read")
    assert not ANONYMOUS_READ.allows("dmg:write") and not ANONYMOUS_READ.allows("rpt:*")

    seen = []

    async def app(scope, receive, send):
        seen.append(scope["state"]["principal"])

    sent = []

    async def send(msg):
        sent.append(msg)

    secret = "x" * 40
    mw = AuthMiddleware(app, "dmg", "public", secret)
    asyncio.run(mw({"type": "http", "path": "/dmg/v1/regions", "headers": []}, None, send))
    assert seen[-1] is ANONYMOUS_READ
    good = issue_jwt(secret, "editor", ["dmg:write"])
    asyncio.run(mw({"type": "http", "path": "/dmg/v1/regions", "headers": [(b"authorization", f"Bearer {good}".encode())]}, None, send))
    assert seen[-1].subject == "editor" and seen[-1].allows("dmg:write")
    n = len(seen)
    asyncio.run(mw({"type": "http", "path": "/dmg/v1/regions", "headers": [(b"authorization", b"Bearer wrong")]}, None, send))
    assert len(seen) == n and sent[0]["status"] == 401  # a wrong token is refused, not taken as anonymous
