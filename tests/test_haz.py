# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Unit tests of the Hazards loaders (dix_haz): a GDACS list feature becomes a
# haz.events row (HIP, period, severity from the alert level, countries and DIX regions); the
# footprints are tested in test_unit.py. No network, no database; the service runs in Rust (api/haz).

from dix_haz import gdacs


def feature(**p):
    base = {"eventtype": "EQ", "eventid": 1575283, "name": "Earthquake in Greece", "alertlevel": "Orange",
            "fromdate": "2026-11-02T14:59:04", "todate": "2026-11-03T01:00:00", "iso3": "GRC",
            "affectedcountries": [{"iso3": "GRC"}, {"iso3": "TUR"}],
            "severitydata": {"severity": 5.3, "severityunit": "M", "severitytext": "Magnitude 5.3M "}}
    return {"properties": {**base, **p}, "geometry": {"type": "Point", "coordinates": [21.5, 38.2]}}


def test_gdacs_row():
    r = gdacs.to_row(feature(), {"TUR"})
    assert r["event_id"] == "gdacs:EQ:1575283" and r["hip_id"] == gdacs.TYPES["EQ"][0]
    assert (r["start_year"], r["start_month"], r["start_day"]) == (2026, 11, 2)
    assert (r["end_year"], r["end_month"], r["end_day"]) == (2026, 11, 3)
    assert r["severity"] == "orange" and r["intensity"] == 5.3 and r["intensity_text"] == "Magnitude 5.3M"
    assert r["countries"] == ["GRC", "TUR"] and r["regions"] == ["TUR"]
    assert (r["lon"], r["lat"]) == (21.5, 38.2)


def test_gdacs_row_edge_cases():
    assert gdacs.to_row(feature(alertlevel="GREEN"), set())["severity"] == "yellow"
    # an end before the start, or none, is the start
    r = gdacs.to_row(feature(todate="2026-10-01T00:00:00"), set())
    assert (r["end_year"], r["end_month"], r["end_day"]) == (2026, 11, 2)
    assert gdacs.to_row(feature(todate=None), set())["end_day"] == 2
    assert gdacs.to_row(feature(fromdate=None), set()) is None
    assert gdacs.to_row(feature(eventtype="XX"), set()) is None

