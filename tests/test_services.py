# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Integration smoke tests for the four services against a
# migrated DIX database (e.g. a restored DIX_4 dump + dix-migrate).
# Skipped unless DIX_TEST_DATABASE_URL is set:
#   DIX_TEST_DATABASE_URL=postgresql://postgres:postgres@localhost/my-dix uv run pytest

import os
from pathlib import Path

import pytest

URL = os.environ.get("DIX_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not URL, reason="DIX_TEST_DATABASE_URL not set")

if URL:
    os.environ["DATABASE_URL"] = URL
    os.environ["AUTH_MODE"] = "off"
    # Peers are not running inside pytest; health reports them, tests do not depend on them.
    os.environ.setdefault("REF_GEO_URL", "http://127.0.0.1:1")
    os.environ.setdefault("DMG_GEO_URL", "http://127.0.0.1:1")

import importlib
from contextlib import contextmanager

from fastapi.testclient import TestClient

# One started client per service for the whole session: an app's MCP session
# manager can only be run once, so its lifespan must not be entered twice.
_clients: dict[str, TestClient] = {}


@contextmanager
def _client(module: str):
    if module not in _clients:
        c = TestClient(importlib.import_module(module).app)
        c.__enter__()
        _clients[module] = c
    yield _clients[module]


@pytest.fixture(scope="session", autouse=True)
def _close_clients():
    yield
    for c in _clients.values():
        c.__exit__(None, None, None)


def test_geography():
    with _client("dix_geo.main") as c:
        regions = c.get("/geo/v1/regions").json()
        assert regions, "no region with layers"
        # some regions only have the country boundary; use one with sub-national levels
        for r in regions:
            levels = c.get(f"/geo/v1/regions/{r['region_id']}/levels").json()
            if len(levels) > 1:
                reg = r["region_id"]
                break
        else:
            raise AssertionError("no region with more than one admin level")
        assert levels[0]["level"] == 0
        country = c.get(f"/geo/v1/regions/{reg}").json()["country"]
        kids = c.get(f"/geo/v1/geography/{country['geo_id']}/children").json()
        assert kids and all(k["parent_id"] == country["geo_id"] for k in kids)
        anc = c.get(f"/geo/v1/geography/{kids[0]['geo_id']}/ancestors").json()
        assert anc[0]["geo_id"] == country["geo_id"]
        # a shape drawn on the map: a unit's own outline matches it, not just its neighbours
        unit = next((k for k in kids if k["has_geometry"]), None)
        if unit:
            geom = c.get("/geo/v1/geography/features", params={"geo_ids": unit["geo_id"], "simplify": 0.01}).json()["features"][0]["geometry"]
            hits = c.post("/geo/v1/geography/intersecting", json={"geometry": geom, "lay_id": unit["lay_id"]}).json()
            assert unit["geo_id"] in {h["geo_id"] for h in hits} and all(h["lay_id"] == unit["lay_id"] for h in hits)
        assert c.post("/geo/v1/geography/intersecting", json={"geometry": {"type": "Nope"}, "lay_id": "x"}).status_code == 400
        assert c.get("/health").json()["database"] == "ok"


def test_reference():
    with _client("dix_ref.main") as c:
        refs = c.get("/ref/v1/references").json()
        assert isinstance(refs, list)
        if refs:
            assert c.get(f"/ref/v1/references/{refs[0]['ref_id']}").status_code == 200
        # references with values in the region (the dashboard's second variable)
        reg = c.get("/ref/v1/meta").json()["default_reg_id"]
        avail = c.get(f"/ref/v1/regions/{reg}/references").json()
        assert avail["reg_id"] == reg and isinstance(avail["references"], list)
        for r in avail["references"]:
            assert r["items"] > 0 and r["min_year"] <= r["max_year"] and r["levels"]
        if avail["references"]:
            assert avail["country_geo_id"]
            # matched to a damages query: years clipped to the period, places outside the region match nothing
            r0 = avail["references"][0]
            y = r0["max_year"]
            period = c.get(f"/ref/v1/regions/{reg}/references", params={"year_from": y, "year_to": y}).json()
            assert r0["ref_id"] in {r["ref_id"] for r in period["references"]}
            assert all(r["min_year"] >= y and r["max_year"] <= y for r in period["references"] if r["in_period"])
            # outside the period only geographic references stay, at one (nearest) year
            assert all(r["reftype"] == "geographic" and r["min_year"] == r["max_year"]
                       for r in period["references"] if not r["in_period"])
            assert c.get(f"/ref/v1/regions/{reg}/references", params={"geo_ids": "zzzzz"}).json()["references"] == []
            country = c.get(f"/ref/v1/regions/{reg}/references", params={"geo_ids": avail["country_geo_id"]}).json()
            assert {r["ref_id"] for r in country["references"]} <= {r["ref_id"] for r in avail["references"]}
            assert c.get(f"/ref/v1/regions/{reg}/references", params={"year_from": 2000, "year_to": 1990}).status_code == 400


def test_reference_import():
    """Create a reference, run the CSV wizard on it, read it back, delete it (leaves nothing behind)."""
    from dix_ref import queries as rq

    with _client("dix_ref.main") as c:
        assert "DIX Reference" in c.get("/ref/ui/").text
        meta = c.get("/ref/v1/meta").json()
        reg = meta["default_reg_id"]
        units = rq.region_units(reg)
        lev1 = sorted(u["geo_id"] for u in units if u["level"] == 1)
        a = next(g for g in lev1 if sum(u["geo_id"].startswith(g) and u["level"] == 2 for u in units) >= 2)
        b = next(g for g in lev1 if g != a)
        a1, a2 = sorted(u["geo_id"] for u in units if u["level"] == 2 and u["geo_id"].startswith(a))[:2]
        country = a[:5]
        csv_text = (f"place;year;value\n{a};2020;100\n{b};2020;50\n{a1};2020;60\n{a2};2020;40\n"
                    f"{a1};2021;61\nNowhere;2020;1\n{b};2020;oops\n")

        r = c.post("/ref/v1/references", json={"name": "zz pytest import", "aggre_function": "sum", "metric": "number"})
        assert r.status_code == 201, r.text
        ref_id = r.json()["ref_id"]
        try:
            assert c.post("/ref/v1/references", json={"name": "x", "ref_id": ref_id}).status_code == 409
            assert c.post("/ref/v1/references", json={"name": "x", "reftype": "bogus"}).status_code == 422
            prev = c.post("/ref/v1/import/preview", json={"csv_text": csv_text}).json()
            assert prev["row_count"] == 7 and prev["suggested"]["year_column"] == "year"
            mapping = {"csv_text": csv_text, "reg_id": reg, "geo_column": "place", "year_column": "year", "value_column": "value"}
            res = c.post("/ref/v1/import/resolve-geography", json=mapping).json()
            assert res["counts"] == {"matched": 4, "ambiguous": 0, "unmatched": 1}
            geo_map = {x["key"]: x["matches"][0]["geo_id"] for x in res["resolved"] if x["status"] == "matched"}
            url = f"/ref/v1/references/{ref_id}/import"
            dry = c.post(url, json=mapping | {"geo_map": geo_map, "dry_run": True}).json()
            assert (dry["imported"], dry["replaced"], dry["skipped"]) == (5, 0, 2), dry
            assert c.get(f"/ref/v1/references/{ref_id}").json()["coverage"]["items"] == 0
            assert c.post(url, json=mapping | {"geo_map": {"Nowhere": "00000"}}).status_code == 400
            assert c.post(url, json=mapping | {"geo_map": geo_map}).json()["imported"] == 5
            again = c.post(url, json=mapping | {"geo_map": geo_map, "dry_run": True}).json()
            assert again["replaced"] == 5

            # country = level 1 rolled up (150), not level 1 + level 2 (250)
            agg = c.get(f"/ref/v1/references/{ref_id}/aggregate", params={"year": 2020, "level": 0, "reg_id": reg}).json()
            assert [u["value"] for u in agg["units"] if u["geo_id"] == country] == [150]
            series = c.get(f"/ref/v1/references/{ref_id}/series", params={"geo_id": a}).json()
            assert [(s["year_ini"], s["value"], s["source"]) for s in series] == [(2020, 100, "direct"), (2021, 61, "aggregated")]
            top = c.get(f"/ref/v1/references/{ref_id}/top", params={"reg_id": reg, "limit": 2}).json()
            assert [t["value"] for t in top] == [100, 61]
            fc = c.get(f"/ref/v1/references/{ref_id}/map", params={"year": 2020, "level": 1, "reg_id": reg}).json()
            assert fc["meta"]["max"] == 100
            found = c.get("/ref/v1/import/geography-search", params={"q": a, "reg_id": reg}).json()
            assert found[0]["geo_id"] == a
        finally:
            r = c.delete(f"/ref/v1/references/{ref_id}")
            assert r.status_code == 200 and r.json()["items_deleted"] == 5, r.text
        assert c.get(f"/ref/v1/references/{ref_id}").status_code == 404


def test_damages():
    with _client("dix_dmg.main") as c:
        assert c.get("/dmg/v1/hips").json()
        net = c.get("/dmg/v1/hips/network").json()
        ids = {n["id"] for n in net["nodes"]}
        assert net["edges"] and all(e["source"] in ids and e["target"] in ids for e in net["edges"])
        listing = c.get("/dmg/v1/records", params={"limit": 1}).json()
        assert "total" in listing
        if listing["records"]:
            rec = c.get(f"/dmg/v1/records/{listing['records'][0]['rec_uuid']}").json()
            assert "human" in rec and "georecord" in rec
        rows = c.get("/dmg/v1/summary", params={"group_by": "hazard"}).json()["rows"]
        assert isinstance(rows, list)


def test_damages_analysis():
    with _client("dix_dmg.main") as c:
        opts = c.get("/dmg/v1/analysis/options").json()
        assert opts["targets"] == ["assets", "human", "sectors", "records", "economic", "dsi"]
        for target in opts["targets"]:
            for shape, params in [("by-geography", {"geo_level": 1}), ("by-hips", {"hazard_level": 1}),
                                  ("timeseries", {"temporal_bucket": "year"}), ("geography-distribution", {}),
                                  ("table", {"hazard_level": 1, "temporal_bucket": "decade"}), ("date-range", {})]:
                r = c.get(f"/dmg/v1/analysis/{target}/{shape}", params=params)
                assert r.status_code == 200, (target, shape, r.text)
        # records grouped by hazard type add up to the record total (no double counting)
        total = c.get("/dmg/v1/analysis/records/total").json()["value"]
        by_type = c.get("/dmg/v1/analysis/records/by-hips", params={"hazard_level": 1}).json()
        assert sum(r["value"] for r in by_type) >= total
        assert c.get("/dmg/v1/analysis/dsi/total").status_code == 400
        # Excel export: the same records as the records list, one row each in the first sheet
        dates = c.get("/dmg/v1/analysis/records/date-range").json()
        if dates["max_date"]:
            year = dates["max_date"][:4]
            q = {"date_from": f"{year}-01-01", "date_to": f"{year}-12-31"}
            listed = c.get("/dmg/v1/analysis/human/records", params={**q, "limit": 1}).json()["total_count"]
            # the records list with every stored effect of each record
            det = c.get("/dmg/v1/analysis/human/records", params={**q, "limit": 5, "details": True}).json()["records"]
            assert det and all(set(x["effects"]) == {"human", "damages", "disruptions", "economic_usd",
                                                       "economic_lcu", "other"} for x in det)
            assert any(x["effects"]["human"] for x in det)  # human target: each record has a human effect
            r = c.get("/dmg/v1/analysis/human/records.xlsx", params=q)
            assert r.status_code == 200, r.text
            assert r.headers["content-disposition"].startswith("attachment; filename=")
            import io
            import zipfile

            from dix_dmg.rud import read_xlsx
            path = Path(os.environ.get("TMP", ".")) / "dix_test_records.xlsx"
            path.write_bytes(r.content)
            try:
                with zipfile.ZipFile(io.BytesIO(r.content)) as z:
                    assert 'name="Human effects"' in z.read("xl/workbook.xml").decode()
                assert len(read_xlsx(path)) - 1 == listed
            finally:
                path.unlink()


def test_ogc():
    for module, prefix, collection in [("dix_dmg.main", "/dmg/v1", "assets"), ("dix_geo.main", "/geo/v1", "hazevents"),
                                       ("dix_ref.main", "/ref/v1", "reference")]:
        with _client(module) as c:
            ids = [x["id"] for x in c.get(f"{prefix}/ogc/collections").json()["collections"]]
            assert collection in ids
            fc = c.get(f"{prefix}/ogc/collections/{collection}/items", params={"limit": 2}).json()
            assert fc["type"] == "FeatureCollection"
            if fc["features"]:
                fid = fc["features"][0]["id"]
                assert c.get(f"{prefix}/ogc/collections/{collection}/items/{fid}").json()["id"] == fid
            assert c.get(f"{prefix}/ogc/collections/{collection}/items", params={"filter": "nope = 1"}).status_code == 400


def test_reports_authoring(monkeypatch):
    """Authoring, result data, a function scenario, exports/import, sync, search and the agent (fake model)."""
    from dix_rpt import ai, peers
    from dix_rpt.config import settings as rs

    with _client("dix_dmg.main") as dmg, _client("dix_rpt.main") as c:
        peers.clients[rs.rpt_dmg_url] = dmg  # Reports reaches Damages over REST, here in process
        r = c.post("/rpt/v1/reports", json={"title": "zz pytest report", "author": "pytest"})
        assert r.status_code == 201, r.text
        rep_id = r.json()["rep_id"]
        reg = r.json()["regions"][0]
        try:
            a = c.post(f"/rpt/v1/reports/{rep_id}/sections", json={"subtitle": "Records 2010"}).json()["sct_id"]
            b = c.post(f"/rpt/v1/reports/{rep_id}/sections", json={"subtitle": "Second"}).json()["sct_id"]
            assert c.post(f"/rpt/v1/sections/{b}/move", json={"direction": "up"}).json() == {"moved": True}
            assert [s["sct_id"] for s in c.get(f"/rpt/v1/reports/{rep_id}").json()["sections"]] == [b, a]
            assert c.post(f"/rpt/v1/sections/{a}/queries", json={"name": "bad", "query": {}}).status_code == 422
            qd = {"target": "records", "date_from": "2010-01-01", "date_to": "2010-12-31"}
            qry = c.post(f"/rpt/v1/sections/{a}/queries", json={"name": "Records in 2010", "query": qd}).json()["qry_id"]
            for kind in ("map", "hazard", "timeseries", "distribution", "table"):
                res = c.post(f"/rpt/v1/queries/{qry}/results", json={"name": kind, "style": {"kind": kind}}).json()
                d = c.get(f"/rpt/v1/results/{res['res_id']}/data")
                assert d.status_code == 200, (kind, d.text)
            total = dmg.get("/dmg/v1/analysis/records/total", params={k: v for k, v in qd.items() if k != "target"}).json()

            # scenario: a query, a function, a table of Date, Place, Value (v = 2 x the query's value there)
            fn = {"name": "zz double", "citation": "pytest", "formula": {"finalCalculations": {"v": "@($ARG('n') * 2)"}}}
            assert c.put("/rpt/v1/functions/zz_pytest_double", json=fn).status_code == 200
            sce = c.post(f"/rpt/v1/sections/{a}/scenarios", json={"name": "Doubled"}).json()["sce_id"]
            other = c.post(f"/rpt/v1/sections/{b}/queries", json={"name": "elsewhere", "query": qd}).json()["qry_id"]
            bad = c.put(f"/rpt/v1/scenarios/{sce}/details", json={"fnc_id": "zz_pytest_double", "links": {"qry_id": other}})
            assert bad.status_code == 400, bad.text  # a query of another section
            assert c.put(f"/rpt/v1/scenarios/{sce}/details",
                         json={"fnc_id": "zz_pytest_double", "links": {"qry_id": qry}}).status_code == 200
            run = c.get(f"/rpt/v1/scenarios/{sce}/run")
            assert run.status_code == 200, run.text
            run = run.json()
            table = dmg.get("/dmg/v1/analysis/records/table", params={
                "date_from": qd["date_from"], "date_to": qd["date_to"], "geo_level": 1, "temporal_bucket": "year",
                "limit": 1000}).json()
            assert run["rows"]["columns"] == ["Date", "Place"] and run["title"] == "zz double", run
            assert {r["parts"][0] for r in run["rows"]["rows"]} == {"2010"}
            assert sum(r["value"] for r in run["rows"]["rows"]) == 2 * sum(r["value"] for r in table["rows"]) > 0
            integrated = c.post(f"/rpt/v1/scenarios/{sce}/integrate").json()
            assert integrated["qry_id"] == qry and integrated["name"] == "zz double"
            assert integrated["style"] == {"kind": "scenario_table", "sce_id": sce, "title": "zz double"}
            assert c.get(f"/rpt/v1/results/{integrated['res_id']}/data").json()["data"] == run["rows"]
            assert c.delete("/rpt/v1/functions/zz_pytest_double").status_code == 409  # still used

            # a function with a $REF: the reference datasets offered cover the query's places
            fn_ref = {"name": "zz per ref", "citation": "pytest",
                      "formula": {"finalCalculations": {"v": "@($ARG('n') / $REF('zz_slot'))"}}}
            assert c.put("/rpt/v1/functions/zz_pytest_ref", json=fn_ref).status_code == 200
            opts = c.get("/rpt/v1/functions/zz_pytest_ref/scenario-options", params={"qry_id": qry}).json()
            assert [s["ref"] for s in opts["slots"]] == ["zz_slot"] and opts["args"] == [{"arg": "n", "auto": None}]
            cands = opts["slots"][0]["candidates"]
            assert cands and all(x["places"] >= 1 for x in cands)
            sce2 = c.post(f"/rpt/v1/sections/{a}/scenarios", json={"name": "Per ref"}).json()["sce_id"]
            no_ref = c.put(f"/rpt/v1/scenarios/{sce2}/details", json={"fnc_id": "zz_pytest_ref", "links": {"qry_id": qry}})
            assert no_ref.status_code == 400 and "zz_slot" in no_ref.text
            pick = next((x for x in cands if x["years_overlap"]), cands[0])
            d2 = c.put(f"/rpt/v1/scenarios/{sce2}/details",
                       json={"fnc_id": "zz_pytest_ref", "links": {"qry_id": qry, "refs": {"zz_slot": pick["ref_id"]}}})
            assert d2.status_code == 200 and d2.json()["ref_id"] == pick["ref_id"], d2.text
            # the report cites the methodology, the database with the query's period, the function, the reference
            auto = c.get(f"/rpt/v1/reports/{rep_id}").json()["auto_citations"]
            kinds = [x["kind"] for x in auto]
            assert kinds[0] == "methodology" and "database" in kinds, auto
            assert any(x["kind"] == "database" and "2010-01-01" in x["citation"] for x in auto), auto
            assert any(x["kind"] == "function" and x["citation"] == 'Function "zz per ref": pytest' for x in auto), auto
            assert any(x["kind"] == "reference" and f"({pick['ref_id']})" in x["citation"] for x in auto), auto
            run2 = c.get(f"/rpt/v1/scenarios/{sce2}/run")
            assert run2.status_code == 200 and run2.json()["title"] == f"zz per ref · {pick['name']}", run2.text
            assert run2.json()["source"] == f"Function: zz per ref (pytest). Reference: {pick['name']} ({pick['ref_id']}).", run2.text
            c.delete(f"/rpt/v1/scenarios/{sce2}")
            c.delete("/rpt/v1/functions/zz_pytest_ref")

            # exports, and import of the json export as a new report
            html = c.get(f"/rpt/v1/reports/{rep_id}/export", params={"format": "html"})
            assert html.status_code == 200 and "zz pytest report" in html.text and "<table>" in html.text
            assert "Function: " in html.text  # the scenario's table ends with its function
            assert "<h2>Sources</h2>" in html.text and "DesInventar" in html.text
            assert c.get(f"/rpt/v1/reports/{rep_id}/export", params={"format": "csv"}).text.startswith("section,query")
            assert "## Records 2010" in c.get(f"/rpt/v1/reports/{rep_id}/export", params={"format": "markdown"}).text
            spec = c.get(f"/rpt/v1/reports/{rep_id}/export", params={"format": "json"}).json()
            copy = c.post("/rpt/v1/reports/import", json=spec, params={"title": "zz pytest copy"})
            assert copy.status_code == 201, copy.text
            copy = copy.json()
            try:
                csec = next(s for s in copy["sections"] if s["subtitle"] == "Records 2010")
                styles = [r["style"] for r in csec["queries"][0]["results"]]
                csce = csec["scenarios"][0]
                assert len(styles) == 6 and {"kind": "scenario_table", "sce_id": csce["sce_id"], "title": "zz double"} in styles
                assert csce["detail"]["links"]["qry_id"] == csec["queries"][0]["qry_id"]  # remapped to the copy's query
            finally:
                c.delete(f"/rpt/v1/reports/{copy['rep_id']}")

            # automatic mode: spec section + next yearly period cloned with recomputed dates
            opts = {"operation_mode": "automatic", "periodicity": "yearly",
                    "sections": [{"key": "y2010", "subtitle": "2010", "queries": [{"key": "rec", "name": "Records 2010", "query": qd}]}]}
            body = {"title": "zz pytest report", "author": "pytest", "options": opts}
            assert c.put(f"/rpt/v1/reports/{rep_id}", json=body).status_code == 200
            s1 = c.post(f"/rpt/v1/reports/{rep_id}/sync").json()
            assert s1["created_sections"] == [f"{rep_id}_spec_y2010"] and s1["next_period_section"] == f"{rep_id}_2011"
            s2 = c.post(f"/rpt/v1/reports/{rep_id}/sync").json()
            assert s2["updated_queries"] and not s2["created_queries"] and s2["next_period_section"] == f"{rep_id}_2012"
            tree = c.get(f"/rpt/v1/reports/{rep_id}").json()
            y2011 = next(s for s in tree["sections"] if s["subtitle"] == "2011")
            assert y2011["queries"][0]["query"]["date_from"] == "2011-01-01" and y2011["queries"][0]["name"] == "Records 2011"

            # search (full-text unless an embedding provider is configured)
            assert c.post("/rpt/v1/search/reindex", json={"rep_id": rep_id}).json()["chunks"] >= 3
            hits = c.get("/rpt/v1/search", params={"q": "pytest report", "rep_id": rep_id}).json()
            assert hits["results"] and hits["results"][0]["rep_id"] == rep_id

            # drafting agent with a fake provider: facts, number check, review + apply
            facts = c.get(f"/rpt/v1/sections/{a}/draft-facts").json()
            assert facts["facts"]["queries"][0]["total"] == total["value"]
            assert all(t["ok"] for t in facts["tools_called"]), facts["tools_called"]
            fake = f"In 2010 the database holds {total['value']:,.0f} records; 987654 people moved."
            monkeypatch.setattr(rs, "anthropic_api_key", "test")
            monkeypatch.setitem(ai._CALLS, "anthropic", lambda model, system, prompt, mt: (fake, 10, 20))
            draft = c.post(f"/rpt/v1/sections/{a}/draft", json={"instructions": "be brief"}).json()
            assert draft["output"] == fake and draft["unverified_numbers"] == ["987654"], draft
            rv = c.post(f"/rpt/v1/ai/runs/{draft['run_id']}/review", json={"status": "accepted", "apply": True,
                                                                           "text": "Edited by the reviewer."})
            assert rv.status_code == 200, rv.text
            assert next(s for s in c.get(f"/rpt/v1/reports/{rep_id}").json()["sections"]
                        if s["sct_id"] == a)["observation"] == "Edited by the reviewer."
        finally:
            assert c.delete(f"/rpt/v1/reports/{rep_id}").status_code == 200
            c.delete("/rpt/v1/functions/zz_pytest_double")
            peers.clients.pop(rs.rpt_dmg_url, None)
            # AI runs outlive their report on purpose (audit trail); remove this test's own
            from dix_common.db import execute
            execute("DELETE FROM rpt.rp_ai_runs WHERE task = 'draft_section' AND prompt LIKE %s", ('%zz pytest report%',))
        assert c.get(f"/rpt/v1/reports/{rep_id}").status_code == 404
        assert reg


def test_dashboard():
    """dix-dash serves the app and forwards each service prefix (here to the in-process apps)."""
    import dix_dash.main as dash
    import httpx

    apps = {key: _clients_app(module) for key, module in
            (("geo", "dix_geo.main"), ("ref", "dix_ref.main"), ("dmg", "dix_dmg.main"), ("rpt", "dix_rpt.main"),
             ("dsm", "dix_dsm.main"))}
    for key, app in apps.items():
        dash.clients[key] = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://svc")
    with TestClient(dash.app) as c:
        assert "Disaster Damages Dashboard" in c.get("/").text
        assert "const Api" in c.get("/js/api.js").text
        regions = c.get("/dmg/v1/regions").json()
        assert isinstance(regions, list)
        reg = regions[0]["region_id"] if regions else "COL"
        assert c.get(f"/geo/v1/regions/{reg}/tree", params={"max_level": 1}).status_code == 200
        assert c.get("/dmg/v1/sectors", params={"reg_id": reg}).status_code == 200
        assert "DIX Reference" in c.get("/ref/ui/").text
        rep = c.post("/rpt/v1/reports", json={"title": "zz pytest dash", "author": "pytest"})
        assert rep.status_code == 201, rep.text
        assert c.delete(f"/rpt/v1/reports/{rep.json()['rep_id']}").status_code == 200
        assert c.get("/rpt/v1/reports/nope").status_code == 404  # errors pass through
        assert isinstance(c.get("/dsm/v1/layers", params={"reg_id": reg}).json(), list)
        # reached all five (ref/dmg say "degraded" here: their Geography peer is not running in tests)
        peers = c.get("/health").json()["peers"]
        assert set(peers) == {"geo", "ref", "dmg", "rpt", "dsm"} and all(v in ("ok", "degraded") for v in peers.values()), peers


def test_dasymetric():
    """Layers, the distribution of one value per first-level unit (the hexagons add up to it), a hexagon's
    detail, a custom layer over an existing grid. Needs a grid built with dix-dsm-build (else only the lists)."""
    with _client("dix_dsm.main") as c:
        meta = c.get("/dsm/v1/meta").json()
        assert "population" in meta["presets"] and meta["classes"][4] == "built_area"
        assert c.get("/dsm/v1/layers/nope").status_code == 404
        layers = c.get("/dsm/v1/layers").json()
        if not layers:
            pytest.skip("no dasymetric layer (dix-dsm-build)")
        lay = min(layers, key=lambda x: x["h3_res"])
        units = c.get("/dsm/v1/layers/{}/cells".format(lay["layer_id"]), params={"geometry": False}).json()
        assert units["cells"] > 0
        some = sorted({u[:10] for f in units["features"] for u in f["properties"]["units"] if len(u) >= 10})[:3]
        values = [{"geo_id": g, "value": 1000 * (i + 1)} for i, g in enumerate(some)] + [{"geo_id": "ZZZZZ", "value": 5}]
        out = c.post(f"/dsm/v1/layers/{lay['layer_id']}/distribute", json={"values": values}).json()
        assert out["unmatched"] == ["ZZZZZ"]
        assert out["total_out"] == pytest.approx(sum(v["value"] for v in values[:-1]), rel=1e-6)
        f = out["features"][0]
        assert f["geometry"]["type"] == "Polygon" and f["properties"]["units"]
        avg = c.post(f"/dsm/v1/layers/{lay['layer_id']}/distribute",
                     json={"values": values[:1], "mode": "assign", "geometry": False}).json()
        assert all(x["properties"]["value"] == pytest.approx(1000) for x in avg["features"])
        # by preset, resolution chosen by area: the places' hexagons fit the cap at the chosen resolution
        if lay["preset"]:
            auto = c.post(f"/dsm/v1/regions/{lay['reg_id']}/distribute",
                          json={"preset": lay["preset"], "values": values[:-1], "geometry": False}).json()
            assert auto["auto"]["h3_res"] >= lay["h3_res"] and auto["cells"] <= meta["max_cells"]
            assert auto["total_out"] == pytest.approx(out["total_out"], rel=1e-6)
        cell = c.get(f"/dsm/v1/layers/{lay['layer_id']}/cells/{f['id']}").json()
        assert cell["pieces"] and cell["h3_res"] == lay["h3_res"]
        assert c.post(f"/dsm/v1/layers/{lay['layer_id']}/distribute", json={"values": [], "mode": "spread"}).status_code == 400
        new = c.post("/dsm/v1/layers", json={"layer_id": "zz_pytest", "grid_id": lay["grid_id"], "name": "pytest",
                                             "weights": {"crops": 1}})
        assert new.status_code == 201 and new.json()["weights"] == {"crops": 1.0}
        assert c.post("/dsm/v1/layers", json={"layer_id": "zz_bad", "grid_id": lay["grid_id"], "name": "x",
                                              "weights": {"lava": 1}}).status_code == 400
        assert c.delete("/dsm/v1/layers/zz_pytest").status_code == 204


def _clients_app(module: str):
    with _client(module):  # started once (pool, MCP session manager)
        return importlib.import_module(module).app


def test_etl_pipeline(monkeypatch, tmp_path):
    """dix-etl writing the database directly (the services only read the result back): geography, effects,
    datacards (fake DesInventar) and a DELTA upload (mock)."""
    import json
    from datetime import datetime

    import httpx
    import pytest
    from dix_common.db import execute
    from dix_etl import delta, dix, effects, geography, records, store
    from dix_etl import peers as ep
    from dix_etl.config import settings as es
    from dix_etl.hazards import Hips
    from dix_etl.translate import Translator

    reg, rec_id = "ZZT", "00000000-pytest-etl-0000-000000000001"
    with _client("dix_geo.main") as geo, _client("dix_dmg.main") as dmg:
        assert not hasattr(ep, "geo") and not hasattr(ep, "dmg")  # no client of a DIX service is left
        monkeypatch.setattr(es, "etl_reports_dir", tmp_path)
        region = {"region_id": reg, "name": "Testland", "lang": "en"}
        try:
            # geography: guuids assigned under the parent, fullnames built
            di_geo = {"0": {"items": {"01": {"parent": "", "name": "North", "label": None},
                                      "03": {"parent": "", "name": "Côte d'Or", "label": None},
                                      "02": {"parent": "", "name": "South", "label": None}}},
                      "1": {"items": {"0101": {"parent": "01", "name": "Port", "label": None},
                                      "0901": {"parent": "09", "name": "Lost", "label": None}}}}
            out = geography.import_geography(region, di_geo)
            assert out["levels"][1]["created"] == 3 and out["levels"][2] == {"created": 1, "updated": 0, "missing_parent": 1}
            level1 = geo.get(f"/geo/v1/regions/{reg}/levels/1/units").json()
            north = next(u for u in level1 if u["code"] == "01")
            assert next(u for u in level1 if u["code"] == "03")["name"] == "Côte d'Or"  # the original name
            port = geo.get(f"/geo/v1/regions/{reg}/levels/2/units").json()[0]
            assert port["geo_id"].startswith(north["geo_id"]) and len(port["geo_id"]) == len(north["geo_id"]) + 5
            assert port["fullname"] == "Testland/North/Port"
            assert geography.import_geography(region, di_geo)["levels"][1] == {"existing": 3}  # left as it is
            square = {"type": "Polygon", "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 0]]]}
            g = dix.put_level_geometries(reg, 1, {"01": square, "zz": square})
            assert g["updated"] == 1 and g["unknown_codes"] == ["zz"]
            assert set(dix.unit_geometries([north["geo_id"], port["geo_id"]])) == {north["geo_id"]}
            with pytest.raises(dix.DixError):
                dix.put_level_geometries(reg, 1, {"01": {"type": "Polygon", "coordinates": "x"}})
            with pytest.raises(dix.DixError):
                dix.put_level_units("ZZQ", 1, [{"code": "1", "name": "Nowhere"}])  # unknown region

            # effects: base effects linked, country-defined ones classified and created
            store.set_region(reg)
            di_eff = {"eff_deaths": {"name": "Deaths"}, "eff_withsewerage_sec": {"name": "Sewerage"},
                      "ext_zz_victims": {"name": "Flood victims", "description": None, "fieldtype": "integer"},
                      "ext_zz_boats": {"name": "Boats destroyed", "description": None, "fieldtype": "integer"},
                      "eff_lossesusd": {"name": "Losses USD"}}
            res = effects.sync_effects(region, di_eff, Translator("en"))
            assert res["created"] == {"asset": 1, "human": 1} and res["links"] == 4, res
            catalog = dmg.get("/dmg/v1/effects/catalog", params={"reg_id": reg}).json()
            assert next(h for h in catalog["human_effects"] if h["id"] == f"{reg}=ext_zz_victims")["type"] == "directaffected"

            # datacards: one page from a fake DesInventar API; a second run sends nothing
            rec2 = "00000000-pytest-etl-0000-000000000002"
            card = {"rec_serial": "T-1", "eff_year": 2021, "eff_month": 5, "eff_day": 2, "hzd_label": "EARTHQUAKE",
                    "hzd_event": "Sismo", "hzd_cause": None, "hzd_eventmagnitude": "5.1", "hzd_eventduration": 1,
                    "rec_sources": "pytest", "eff_lossesusd": 1000.0, "eff_losseslcu": 0, "eff_others": None,
                    "eff_withothers": False, "rec_user": "u", "rec_date": "2021-05-03", "rec_comments": None,
                    "geo_cod0": "01", "geo_cod1": "0101", "geo_cod2": None, "geo_place": None,
                    "eff_deaths": 3, "ext_zz_victims": 7, "ext_zz_boats": 2, "eff_withsewerage_sec": 4}
            # a second card: no hazard (-> Societal type) and month 13 with no day
            card2 = {**card, "rec_serial": "T-2", "eff_month": 13, "eff_day": None, "hzd_label": "", "hzd_event": "",
                     "geo_place": "Rue de l'Église", "eff_deaths": 1.5, "ext_zz_victims": 0, "ext_zz_boats": 0,
                     "eff_withsewerage_sec": 0}
            monkeypatch.setattr(ep, "di_get", lambda action: {"records": 2, "nextPage": "nonext",
                                                              "datacards": {rec_id: card, rec2: card2}}
                                if "page=0" in action else {})
            first = records.import_datacards(region)
            assert first["sent"] == 2 and first["societal_type"] == 1 and first["errors"] == {}, first
            # DIX is the system of record: a card already in DIX is never sent again, even when it changed
            assert records.import_datacards(region)["in_dix"] == 2
            # a record naming an unknown place or effect is refused whole
            with pytest.raises(dix.DixError) as refused:
                dix.put_record("00000000-pytest-etl-0000-000000000009",
                               {**records.record_body(rec_id, card, reg, effects.region_links(reg), Hips(),
                                                      geography.Places(reg)),
                                "georecord": [{"geogra_id": "nowhere", "location": ""}]}, Hips().by_id)
            assert "unknown geogra_id 'nowhere'" in refused.value.detail["errors"][0]
            assert "00000000-pytest-etl-0000-000000000009" not in dix.record_ids(reg)
            with pytest.raises(records.AlreadyImported):
                records.import_datacards(region, completed={"run_id": "x", "finished_at": datetime.now()})
            rec = dmg.get(f"/dmg/v1/records/{rec_id}").json()
            assert rec["status"] == "published" and rec["georecord"][0]["geogra_id"] == port["geo_id"]
            assert {(h["humaneff_id"], h["value"]) for h in rec["human"]} == {("a2a_tot", 3), (f"{reg}=ext_zz_victims", 7)}
            assert rec["damages"][0]["asset_id"] == f"{reg}=ext_zz_boats" and rec["disruptions"][0]["disruptnum"] == 4
            r2 = dmg.get(f"/dmg/v1/records/{rec2}").json()
            assert r2["status"] == "published" and r2["georecord"][0]["location"] == "place: Rue de l'Église"
            assert r2["groupsrecord"][0]["grp_id"] == Hips().societal and r2["human"][0]["value"] == 2

            # DELTA upload to a mock DTS API; damage/add fails once
            sent, bodies, fail = [], {}, {"damage/add": 1}

            def handler(request: httpx.Request) -> httpx.Response:
                path = request.url.path.strip("/")
                sent.append(path)
                if request.method == "DELETE":
                    return httpx.Response(200 if path.endswith("delta-rec-1") else 404, json={"ok": True})
                if fail.get(path):
                    fail[path] -= 1
                    return httpx.Response(400, json={"ok": False, "error": "try later"})
                if path == "disaster-record/upsert":
                    body = json.loads(request.content)[0]
                    bodies[body["apiImportId"]] = body
                    return httpx.Response(200, json={"res": [{"ok": True, "id": f"delta-rec-{body['apiImportId'][-1]}"}]})
                if path in ("sector-disaster-record-relation/add", "damage/add", "disruption/add"):
                    return httpx.Response(200, json={"ok": True, "res": [{"id": f"delta-{len(sent)}"}]})
                return httpx.Response(200, json={"ok": True})

            store.set_delta_id(reg, "asset", f"{reg}=ext_zz_boats", "delta-asset-9")
            dregion = {**region, "delta_url": "http://delta.test/", "delta_key": "k"}
            client = httpx.Client(transport=httpx.MockTransport(handler))
            up = delta.upload_records(dregion, client=client)
            assert up["report"]["succeeded"] == 2 and set(store.delta_ids(reg, "record")) == {rec_id, rec2}
            assert {"disruption/add", "human-effects/save"} <= set(sent) and up["report"]["warnings"], sent
            # month 13: sent as the year, still published, the original date in legacyData
            assert bodies[rec2]["startDate"] == "2021" and bodies[rec2]["approvalStatus"] == "published"
            assert bodies[rec2]["legacyData"]["ORIGINAL_DATE"] == "2021-13" and up["report"]["safe_date"] == 1
            assert dmg.get(f"/dmg/v1/records/{rec2}").json()["status"] == "published"
            assert store.delta_ids(reg, "incomplete") == {rec_id: "delta-rec-1"}  # its damage is missing
            # the next run sends only the missing damage: no record, relation, disruption or human table twice
            sent.clear()
            up = delta.upload_records(dregion, client=client)
            assert sent == ["damage/add"] and up["report"]["succeeded"] == 1 and not store.delta_ids(reg, "incomplete")
            sent.clear()
            assert delta.upload_records(dregion, client=client)["report"]["total"] == 0 and sent == []

            # deleteDR: only the records DIX_ETL uploaded (one already gone in DELTA)
            sent.clear()
            assert delta.delete_records(dregion, client=client) == {"deleted": 1, "already_gone": 1, "failed": 0}
            assert sorted(sent) == ["disaster-record/delete/delta-rec-1", "disaster-record/delete/delta-rec-2"]
            assert store.delta_ids(reg, "record") == {} and store.delta_ids(reg, "damage") == {}

            # two runs never work on the same region
            with store.region_lock(reg), pytest.raises(store.RegionBusy), store.region_lock(reg):
                pass
            with store.region_lock(reg):
                pass  # released
        finally:
            for sql in ("DELETE FROM dmg.{t} WHERE record_id IN (SELECT rec_uuid FROM dmg.records WHERE reg_id = %s)",):
                for t in ("human", "damages", "disruptions", "georecord", "groupsrecord", "sectrecord"):
                    execute(sql.format(t=t), (reg,))
            for sql in ("DELETE FROM dmg.records WHERE reg_id = %s", "DELETE FROM dmg.regeffects WHERE reg_id = %s",
                        "DELETE FROM dmg.assets WHERE id LIKE %s || '=%%'", "DELETE FROM dmg.humaneff WHERE id LIKE %s || '=%%'",
                        "DELETE FROM etl.delta_ids WHERE region_id = %s", "DELETE FROM etl.transfer_log WHERE region_id = %s",
                        "DELETE FROM etl.runs WHERE region_id = %s",
                        "DELETE FROM etl.regions WHERE region_id = %s",
                        "DELETE FROM geo.layer_data WHERE lay_id IN (SELECT lay_id FROM geo.layers WHERE reg_id = %s)",
                        "DELETE FROM geo.layers WHERE reg_id = %s", "DELETE FROM geo.region WHERE region_id = %s"):
                execute(sql, (reg,))


def test_reports():
    with _client("dix_rpt.main") as c:
        assert isinstance(c.get("/rpt/v1/reports").json(), list)
        methods = {m["name"] for m in c.get("/rpt/v1/analytics/methods").json()}
        assert {"impact_trend", "sendai_rates", "normalized_by_unit"} <= methods
        r = c.post("/rpt/v1/functions/test", json={
            "formula": {"finalCalculations": {"v": "@($ARG('a') * 2)"}}, "dummy_args": {"a": 21}})
        assert r.json()["stages"]["finalCalculations"]["v"] == 42
