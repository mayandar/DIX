# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Damages analysis SQL - port of DIX_4 routers/analysis.py.
# Six targets (assets, human, sectors = disruption days, records,
# economic, dsi) aggregated by any mix of hazard (HIPs level), geography
# (admin level) and time bucket, from one generic query builder instead
# of DIX_4's ~50 copy-pasted endpoints. Differences from DIX_4, on purpose:
# - Records are filtered with EXISTS and a dimension is joined only when
#   grouping by it, with DISTINCT (group key, fact row), so a record with
#   several places or hazards is never counted twice in one group.
# - Records without geography or without a hazard of the current HIPs
#   catalogue are kept ("location/hazard not specified"); DIX_4's inner
#   joins dropped them (whole regions had no hips2.1.0 hazard at all).
# - hips_ids and geo_ids include descendants (a province selects its
#   municipalities), so callers need not expand the trees themselves.
# - Human totals skip the Sendai disaggregations (_female, _children...)
#   unless humaneff_ids asks for them explicitly (no double counting).
# - reg_id may name several regions ('ETH,KEN'): their records are analysed
#   together (admin levels match by number; local currency is not summed).

import datetime
import json
from collections.abc import Callable
from dataclasses import dataclass, field

from dix_common.db import fetch_all, fetch_one
from dix_common.sql import EVENT_DATE_EXPR, GUUID_SEGMENT

from dix_dmg.queries import hip_ancestor_at, hip_descendants, hips_index, regions_of

TARGETS = ("assets", "human", "sectors", "records", "economic", "dsi")
# Asset metrics: total, economic, damaged or destroyed alone, or damaged and destroyed summed
# (damaged_destroyed: one unit is either damaged or destroyed, never both).
DAMAGE_METRICS = ("total", "damaged", "destroyed", "damaged_destroyed", "economic")
CURRENCIES = {"usd": "eff_econusd", "lcu": "eff_econlcu"}
HAZARD_LEVEL_LABELS = {1: "Type", 2: "Cluster", 3: "Specific Hazard"}
HUMANEFF_TYPE_LABELS = {
    "deaths": "Deaths", "missing": "Missing", "injured": "Injured",
    "directaffected": "Directly Affected", "indirectaffected": "Indirectly Affected",
    "evacuated": "Evacuated", "relocated": "Relocated", "displaced": "Displaced", "otherhuman": "Other",
}
# Effects left out of headline totals, as dmg.record_impacts (migration 010): Sendai
# disaggregations, and region-defined effects ('<REG>=var': breakdowns, copies or other things).
HEADLINE_EXCLUDE_RE = "_(adults|children|disabled|elder|female|male|poor)$|="

# Time buckets over the record's cleaned event date (`f.event_date`).
# "period" buckets pin one calendar span; "season" buckets fold every year together.
TEMPORAL_BUCKETS = {
    "month": ("Month (date)", "date_trunc('month', {d})::date"),
    "year": ("Year", "EXTRACT(YEAR FROM {d})::int::text"),
    "year_month": ("Year-Month", "to_char({d}, 'YYYY-MM')"),
    "year_month_day": ("Year-Month-Day", "to_char({d}, 'YYYY-MM-DD')"),
    # 72 pentads a year, six a month (days 1-5, 6-10, 11-15, 16-20, 21-25, 26-end), as CHIRPS: 2015-P14
    "year_pentad": ("Year-Pentad (5-day)",
                    ("to_char({d}, 'YYYY') || '-P' || lpad(((EXTRACT(MONTH FROM {d})::int - 1) * 6 + "
                     "LEAST(6, ceil(EXTRACT(DAY FROM {d}) / 5)::int))::text, 2, '0')")),
    "decade": ("Decade (10-year)",
               ("(floor(EXTRACT(YEAR FROM {d}) / 10) * 10)::int::text || '-' || "
               "(floor(EXTRACT(YEAR FROM {d}) / 10) * 10 + 9)::int::text")),
    "quinquennium": ("Quinquennium (5-year)",
                     ("(floor(EXTRACT(YEAR FROM {d}) / 5) * 5)::int::text || '-' || "
                     "(floor(EXTRACT(YEAR FROM {d}) / 5) * 5 + 4)::int::text")),
    "quarterly": ("Quarterly (3-month, seasonal)",
                  ("'Q' || to_char({d}, 'Q') || ' (' || to_char(date_trunc('quarter', {d}), 'Mon') || '-' || "
                  "to_char(date_trunc('quarter', {d}) + INTERVAL '2 month', 'Mon') || ')'")),
    "monthly": ("Monthly (seasonal)", "to_char({d}, 'MM-Mon')"),
    "pentad": ("5-Day (pentad, seasonal)", "lpad(ceil(EXTRACT(DOY FROM {d}) / 5)::int::text, 2, '0')"),
    "day_of_year": ("1-Day (day of year, seasonal)", "lpad(EXTRACT(DOY FROM {d})::int::text, 3, '0')"),
}

# Disaster Severity Index - Zhao et al. (2024), Ecological Indicators 166, 112497,
# Table 1 weights, as in DIX_4. Max-Min normalized across the groups of each result.
DSI_WEIGHTS = {
    "affected_population": 0.18,
    "mortality_missing": 0.28,
    "affected_crop_area": 0.09,
    "crop_failure_area": 0.10,
    "collapsed_houses": 0.13,
    "damaged_houses": 0.09,
    "direct_economic_loss": 0.13,
}


@dataclass
class Filters:
    hips_ids: list[str] | None = None      # with descendants
    geo_ids: list[str] | None = None       # with descendants (guuid prefix)
    date_from: str | None = None           # YYYY-MM-DD, on the cleaned event date
    date_to: str | None = None
    sector_ids: list[str] | None = None    # assets, sectors
    asset_ids: list[str] | None = None     # assets
    humaneff_ids: list[str] | None = None  # human


@dataclass
class _Target:
    """Fact rows of one target: SQL over the filtered records CTE `fr` (columns rec_uuid,
    event_date, fact_id, item_id, item, extra item columns, measures) and their aggregates."""
    facts: Callable[[Filters, str], tuple[str, list]]
    aggregates: Callable[[str, str], list[str]]   # (metric, currency) -> ["SUM(k.x) AS x", ...]
    item_extra: tuple[str, ...] = ()
    id_field: str = "asset_id"                    # DIX_4 response field names
    indicators: tuple[str, ...] = field(default=())


def _any(col: str, values: list[str] | None, clauses: list[str], params: list) -> None:
    if values:
        clauses.append(f"{col} = ANY(%s)")
        params.append(list(values))


def _assets_facts(f: Filters, _currency: str):
    clauses, params = ["(d.total > 0 OR d.damaged > 0 OR d.destroyed > 0)"], []
    _any("s.id", f.sector_ids, clauses, params)
    if f.asset_ids:
        _any("a.id", f.asset_ids, clauses, params)
    else:  # rule A (migration 011): only physical assets make the totals
        clauses.append("a.kind = 'asset'")
    return f"""SELECT fr.rec_uuid, fr.event_date, d.asset_id AS fact_id, a.id AS item_id, a.name AS item,
                      a.measure AS item_measure, s.id AS sector_id, s.name AS sector,
                      d.total, d.damaged, d.destroyed, d.economic,
                      CASE WHEN d.damaged IS NULL AND d.destroyed IS NULL THEN NULL
                           ELSE COALESCE(d.damaged, 0) + COALESCE(d.destroyed, 0) END AS damaged_destroyed
               FROM fr JOIN dmg.damages d ON d.record_id = fr.rec_uuid
               JOIN dmg.assets a ON a.id = d.asset_id
               JOIN dmg.sectors s ON s.id = a.sector_id
               WHERE {' AND '.join(clauses)}""", params


def _assets_aggregates(metric: str, _currency: str):
    sums = [f"SUM(k.{m}) AS {m}" for m in DAMAGE_METRICS]
    return sums + [f"SUM(k.{metric}) AS value", "COUNT(DISTINCT k.rec_uuid) AS records_count"]


# Headline human values per record and standard effect (migration 012, effects review 2026-11-02):
# - H2: deaths, missing and injured totals are at least their breakdown sums (by sex, or by age),
#   so a record with breakdowns and no total still counts;
# - H1: b4 (destroyed dwellings) + b5 (livelihoods) count only for what exceeds "victims", and b3
#   (damaged dwellings) only for what exceeds "indirectly affected": they overlap.
# Values stay per effect, so a breakdown by effect still adds up to the headline total.
# `{src}` yields (rec_uuid, event_date, humaneff_id, value) rows; same formulas as dmg.record_impacts.
BREAKDOWN_TOTALS = ("a2a_tot", "a3a_tot", "b2_tot")


def _n(key: str) -> str:
    return f"COALESCE((v.j->>'{key}')::numeric, 0)"


def _at_least_breakdowns(base: str) -> str:
    return (f"GREATEST({_n(base + '_tot')}, {_n(base + '_male')} + {_n(base + '_female')}, "
            f"{_n(base + '_children')} + {_n(base + '_adults')} + {_n(base + '_elder')})")


HEADLINE_HUMAN_SQL = f"""
WITH p AS (
    SELECT s.rec_uuid, s.event_date, jsonb_object_agg(s.humaneff_id, s.value) AS j
    FROM ({{src}}) s GROUP BY s.rec_uuid, s.event_date
), v AS (
    SELECT p.*, CASE WHEN {_n('b4_tot').replace('v.j', 'p.j')} + {_n('b5_tot').replace('v.j', 'p.j')} > 0
                     THEN GREATEST({_n('b4_tot').replace('v.j', 'p.j')} + {_n('b5_tot').replace('v.j', 'p.j')}
                                   - {_n('victims').replace('v.j', 'p.j')}, 0)
                          / ({_n('b4_tot').replace('v.j', 'p.j')} + {_n('b5_tot').replace('v.j', 'p.j')})
                     ELSE 0 END AS direct_excess
    FROM p
)
SELECT v.rec_uuid, v.event_date, e.id AS humaneff_id,
       CASE e.id
         WHEN 'a2a_tot' THEN {_at_least_breakdowns('a2a')}
         WHEN 'a3a_tot' THEN {_at_least_breakdowns('a3a')}
         WHEN 'b2_tot'  THEN {_at_least_breakdowns('b2')}
         WHEN 'b4_tot'  THEN {_n('b4_tot')} * v.direct_excess
         WHEN 'b5_tot'  THEN {_n('b5_tot')} * v.direct_excess
         WHEN 'b3_tot'  THEN GREATEST({_n('b3_tot')} - {_n('indaffected')}, 0)
         ELSE (v.j->>e.id)::numeric
       END AS value
FROM v JOIN dmg.humaneff e ON e.id !~ '_(adults|children|disabled|elder|female|male|poor)$|='
WHERE v.j ? e.id OR e.id IN ('a2a_tot', 'a3a_tot', 'b2_tot')
"""


def _human_facts(f: Filters, _currency: str):
    clauses, params = ["hm.value > 0"], []
    if not f.humaneff_ids:  # headline: standard effects, H1/H2 applied (HEADLINE_HUMAN_SQL)
        src = ("SELECT fr.rec_uuid, fr.event_date, hm.humaneff_id, hm.value FROM fr "
               "JOIN dmg.human hm ON hm.record_id = fr.rec_uuid WHERE hm.value > 0 AND hm.humaneff_id NOT LIKE '%%=%%'")
        return f"""SELECT h.rec_uuid, h.event_date, h.humaneff_id AS fact_id, he.id AS item_id,
                          COALESCE(he.name, left(he.description, 40), he.id) AS item,
                          he.type::text AS item_type, h.value
                   FROM ({HEADLINE_HUMAN_SQL.replace('{src}', src)}) h
                   JOIN dmg.humaneff he ON he.id = h.humaneff_id
                   WHERE h.value > 0""", params
    # Chosen effects keep their stored values, except the deaths / missing / injured totals, which are
    # at least their breakdowns (H2) as in the headline; b3/b4/b5 chosen alone are not reduced (H1).
    totals = [i for i in f.humaneff_ids if i in BREAKDOWN_TOTALS]
    others = [i for i in f.humaneff_ids if i not in BREAKDOWN_TOTALS]
    parts = []
    if others:
        _any("he.id", others, clauses, params)
        parts.append(f"""SELECT fr.rec_uuid, fr.event_date, hm.humaneff_id AS fact_id, he.id AS item_id,
                      COALESCE(he.name, left(he.description, 40), he.id) AS item,  -- some effects have no name
                      he.type::text AS item_type, hm.value
               FROM fr JOIN dmg.human hm ON hm.record_id = fr.rec_uuid
               JOIN dmg.humaneff he ON he.id = hm.humaneff_id
               WHERE {' AND '.join(clauses)}""")
    if totals:
        src = ("SELECT fr.rec_uuid, fr.event_date, hm.humaneff_id, hm.value FROM fr "
               "JOIN dmg.human hm ON hm.record_id = fr.rec_uuid WHERE hm.value > 0 AND hm.humaneff_id NOT LIKE '%%=%%'")
        parts.append(f"""SELECT h.rec_uuid, h.event_date, h.humaneff_id AS fact_id, he.id AS item_id,
                          COALESCE(he.name, left(he.description, 40), he.id) AS item,
                          he.type::text AS item_type, h.value
                   FROM ({HEADLINE_HUMAN_SQL.replace('{src}', src)}) h
                   JOIN dmg.humaneff he ON he.id = h.humaneff_id
                   WHERE h.value > 0 AND h.humaneff_id = ANY(%s)""")
        params.append(totals)
    return "\nUNION ALL\n".join(parts), params


def _sectors_facts(f: Filters, _currency: str):
    # Duration is per record; the sectors a record touches come from its damages.
    # DISTINCT so a record with several assets in one sector counts its days once.
    clauses, params = ["fr.duration > 0"], []
    _any("s.id", f.sector_ids, clauses, params)
    return f"""SELECT DISTINCT fr.rec_uuid, fr.event_date, s.id AS fact_id, s.id AS item_id, s.name AS item,
                      fr.duration AS value
               FROM fr JOIN dmg.damages d ON d.record_id = fr.rec_uuid
               JOIN dmg.assets a ON a.id = d.asset_id
               JOIN dmg.sectors s ON s.id = a.sector_id
               WHERE {' AND '.join(clauses)}""", params


def _records_facts(_f: Filters, _currency: str):
    return """SELECT fr.rec_uuid, fr.event_date, fr.rec_uuid AS fact_id,
                     'records' AS item_id, 'Number of Records' AS item
              FROM fr""", []


def _economic_facts(_f: Filters, currency: str):
    col = CURRENCIES[currency]
    return f"""SELECT fr.rec_uuid, fr.event_date, fr.rec_uuid AS fact_id,
                      'economic' AS item_id, 'Total Economic Damage' AS item, fr.{col} AS value
               FROM fr WHERE fr.{col} > 0""", []


def _dsi_facts(_f: Filters, _currency: str):
    # One row per record with its 7 indicators (same codes as DIX_4: sector 0101 crops,
    # 0203 housing; b4_tot affected; a2a_tot + a3a_tot deaths and missing). Six are
    # precomputed in dmg.record_dsi (migration 016; aggregating damages and human live
    # took 15-25 s per panel for a large region), refreshed with refresh_views().
    return """SELECT fr.rec_uuid, fr.event_date, fr.rec_uuid AS fact_id,
                     'dsi' AS item_id, 'Disaster Severity Index' AS item,
                     COALESCE(x.affected_population, 0) AS affected_population,
                     COALESCE(x.mortality_missing, 0) AS mortality_missing,
                     COALESCE(x.affected_crop_area, 0) AS affected_crop_area,
                     COALESCE(x.crop_failure_area, 0) AS crop_failure_area,
                     COALESCE(x.collapsed_houses, 0) AS collapsed_houses,
                     COALESCE(x.damaged_houses, 0) AS damaged_houses,
                     COALESCE(fr.eff_econusd, 0) AS direct_economic_loss
              FROM fr LEFT JOIN dmg.record_dsi x ON x.record_id = fr.rec_uuid""", []


def _value_sum(_metric: str, _currency: str):
    return ["SUM(k.value) AS value"]


_TARGETS: dict[str, _Target] = {
    "assets": _Target(_assets_facts, _assets_aggregates, ("item_measure", "sector_id", "sector")),
    "human": _Target(_human_facts, lambda m, c: ["SUM(k.value) AS value", "COUNT(DISTINCT k.rec_uuid) AS records_count"],
                     ("item_type",), id_field="humaneff_id"),
    "sectors": _Target(_sectors_facts, _value_sum),
    "records": _Target(_records_facts, lambda m, c: ["COUNT(DISTINCT k.rec_uuid) AS value"]),
    "economic": _Target(_economic_facts, _value_sum),
    "dsi": _Target(_dsi_facts, lambda m, c: [f"SUM(k.{i}) AS {i}" for i in DSI_WEIGHTS], indicators=tuple(DSI_WEIGHTS)),
}


# ------------------------------------------------------------- query core

def _regions(reg_id, currency: str = "usd", target: str = "") -> list[str]:
    regs = regions_of(reg_id)
    if not regs:
        raise ValueError("reg_id is required")
    if target == "economic" and currency == "lcu" and len(regs) > 1:
        raise ValueError("local currencies cannot be added across regions: use currency=usd with several regions")
    return regs


def _records_cte(reg_id: str, f: Filters, with_dates: bool = True) -> tuple[str, list]:
    where, params = ["r.reg_id = ANY(%s)", "r.status = 'published'"], [_regions(reg_id)]
    if with_dates and f.date_from:
        where.append(f"{EVENT_DATE_EXPR} >= %s::date")
        params.append(f.date_from)
    if with_dates and f.date_to:
        where.append(f"{EVENT_DATE_EXPR} <= %s::date")
        params.append(f.date_to)
    hips = _hips_filter(f)
    if hips is not None:
        where.append("EXISTS (SELECT 1 FROM dmg.groupsrecord gr WHERE gr.record_id = r.rec_uuid AND gr.grp_id = ANY(%s))")
        params.append(hips)
    if f.geo_ids:
        where.append("EXISTS (SELECT 1 FROM dmg.georecord g WHERE g.record_id = r.rec_uuid AND g.geogra_id LIKE ANY(%s))")
        params.append(_geo_patterns(f))
    return f"""fr AS MATERIALIZED (
                 SELECT r.rec_uuid, r.duration, r.eff_econusd, r.eff_econlcu, {EVENT_DATE_EXPR} AS event_date
                 FROM dmg.records r WHERE {' AND '.join(where)})""", params


def _hips_filter(f: Filters) -> list[str] | None:
    if not f.hips_ids:
        return None
    return sorted({d for h in f.hips_ids for d in hip_descendants(h)})


def _geo_patterns(f: Filters) -> list[str]:
    return [g.replace("%", "").replace("_", "") + "%" for g in f.geo_ids or []]


def _check(target: str, metric: str, currency: str, temporal_bucket: str | None) -> _Target:
    if target not in _TARGETS:
        raise ValueError(f"target must be one of {', '.join(TARGETS)}")
    if metric not in DAMAGE_METRICS:
        raise ValueError(f"metric must be one of {', '.join(DAMAGE_METRICS)}")
    if currency not in CURRENCIES:
        raise ValueError("currency must be usd or lcu")
    if temporal_bucket and temporal_bucket not in TEMPORAL_BUCKETS:
        raise ValueError(f"temporal_bucket must be one of {', '.join(TEMPORAL_BUCKETS)}")
    return _TARGETS[target]


def aggregate(
    target: str,
    reg_id: str,
    f: Filters,
    by: tuple[str, ...] = (),
    *,
    hazard_level: int | None = None,
    geo_level: int | None = None,
    temporal_bucket: str = "month",
    breakdown: bool = True,
    metric: str = "total",
    currency: str = "usd",
) -> list[dict]:
    """
    Grouped totals of one target. `by` is any of "hazard", "geography", "time";
    `breakdown` adds the target's item (asset, human effect, sector...) to the group.
    Rows carry hips_id/hips_code/hips_name, geo_id/geo_name/geo_lay_id and/or bucket,
    then the item fields and the aggregates (always `value`; DSI rows are scored).
    """
    t = _check(target, metric, currency, temporal_bucket)
    _regions(reg_id, currency, target)
    cte, params = _records_cte(reg_id, f)
    facts_sql, facts_params = t.facts(f, currency)
    params += facts_params

    keys, joins = [], []
    if "hazard" in by:
        cat_ids = _hips_filter(f) or list(hips_index())
        joins.append("LEFT JOIN dmg.groupsrecord h ON h.record_id = f.rec_uuid AND h.grp_id = ANY(%s)")
        params.append(cat_ids)
        if hazard_level:
            mapping = {h: hip_ancestor_at(h, hazard_level) for h in cat_ids}
            # The hazard's ancestor is looked up in one JSON object, not joined: the planner
            # underestimates the fact rows and rescanned a joined mapping once per row (3.8 of 4.6 s).
            joins.append("LEFT JOIN LATERAL (SELECT %s::jsonb ->> h.grp_id AS anc) m ON true")
            params.append(json.dumps(mapping))
            keys.append(("hips_key", "m.anc"))
        else:
            keys.append(("hips_key", "h.grp_id"))
    if "geography" in by:
        geo_join = "LEFT JOIN dmg.georecord g ON g.record_id = f.rec_uuid"
        if f.geo_ids:
            geo_join += " AND g.geogra_id LIKE ANY(%s)"
            params.append(_geo_patterns(f))
        joins.append(geo_join)
        geo_key = "g.geogra_id" if geo_level is None else f"left(g.geogra_id, {(int(geo_level) + 1) * GUUID_SEGMENT})"
        keys.append(("geo_key", geo_key))
    if "time" in by:
        keys.append(("bucket", TEMPORAL_BUCKETS[temporal_bucket][1].format(d="f.event_date")))

    item_cols = (["item_id", "item", *t.item_extra] if breakdown else [])
    group_cols = [k for k, _ in keys] + item_cols
    selects = [f"k.{c}" for c in group_cols] + t.aggregates(metric, currency)
    if joins:  # a join can repeat a fact row; DISTINCT keeps one per group key
        source = f"""(SELECT DISTINCT {', '.join(f'{expr} AS {k}' for k, expr in keys)}, f.*
                      FROM facts f {' '.join(joins)}) k"""
    elif keys:
        source = f"(SELECT {', '.join(f'{expr} AS {k}' for k, expr in keys)}, f.* FROM facts f) k"
    else:
        source = "facts k"
    sql = f"""WITH {cte}, facts AS ({facts_sql})
              SELECT {', '.join(selects)} FROM {source}
              {('GROUP BY ' + ', '.join(f'k.{c}' for c in group_cols)) if group_cols else ''}"""
    rows = fetch_all(sql, params)
    if not group_cols and rows and all(v is None for v in rows[0].values()):
        rows[0] = {k: (0 if k in ("value", "records_count") else v) for k, v in rows[0].items()}
    _label(rows, t, by)
    if t.indicators:
        _dsi_score(rows)
    return rows


def _label(rows: list[dict], t: _Target, by: tuple[str, ...]) -> None:
    """Replaces the raw group keys with DIX_4's field names and display labels."""
    if "hazard" in by:
        idx = hips_index()
        for r in rows:
            h = idx.get(r.pop("hips_key"))
            r["hips_id"] = h["id"] if h else None
            r["hips_code"] = h["code"] if h else None
            r["hips_name"] = (h["fullname"] or h["name"]) if h else "hazard not specified"
    if "geography" in by:
        ids = list({r["geo_key"] for r in rows if r["geo_key"]})
        names = {g["guuid"]: g for g in fetch_all(
            "SELECT guuid, COALESCE(label, fullname, name) AS name, lay_id FROM geo.layer_data WHERE guuid = ANY(%s)",
            (ids,))} if ids else {}
        for r in rows:
            key = r.pop("geo_key")
            g = names.get(key)
            r["geo_id"] = key
            r["geo_name"] = g["name"] if g else ("location not specified" if key is None else key)
            r["geo_lay_id"] = g["lay_id"] if g else None
    for r in rows:
        if "item_id" in r:
            r[t.id_field] = r.pop("item_id")
            r["asset"] = r.pop("item")
            if "item_measure" in r:
                r["asset_measure"] = r.pop("item_measure")
            if "item_type" in r:
                r["type"] = r.pop("item_type")


def _dsi_score(rows: list[dict]) -> None:
    """Max-Min normalizes each indicator across the rows and weight-sums them into `value`."""
    bounds = {}
    for ind in DSI_WEIGHTS:
        values = [float(r.get(ind) or 0) for r in rows]
        bounds[ind] = (min(values), max(values)) if values else (0.0, 0.0)
    for r in rows:
        total = 0.0
        for ind, w in DSI_WEIGHTS.items():
            raw = r[ind] = float(r.get(ind) or 0)
            lo, hi = bounds[ind]
            total += w * (0.0 if hi == lo else (raw - lo) / (hi - lo))
        r["value"] = total


# ------------------------------------------------------- timeseries gaps

_STEP_UNIT = {"month": "month", "year": "year", "year_month": "month", "year_month_day": "day"}
_BUCKET_LABEL = {
    "month": lambda d: d,
    "year": lambda d: str(d.year),
    "year_month": lambda d: d.strftime("%Y-%m"),
    "year_month_day": lambda d: d.strftime("%Y-%m-%d"),
}


def _step(d: datetime.date, unit: str) -> datetime.date:
    if unit == "day":
        return d + datetime.timedelta(days=1)
    if unit == "year":
        return d.replace(year=d.year + 1)
    return d.replace(year=d.year + 1, month=1) if d.month == 12 else d.replace(month=d.month + 1)


def _start(d: datetime.date, unit: str) -> datetime.date:
    return d if unit == "day" else d.replace(month=1, day=1) if unit == "year" else d.replace(day=1)


def fill_gaps(rows: list[dict], bucket: str, date_from: str | None, date_to: str | None, id_field: str) -> list[dict]:
    """
    Adds the missing period buckets between date_from and date_to (both required) for every
    item that has data, with None values - a quiet month shows as a gap, not as missing axis.
    Seasonal buckets (decade, monthly, pentad...) are left as they are.
    """
    if not rows or not date_from or not date_to or bucket not in _STEP_UNIT:
        return rows
    try:
        start, end = datetime.date.fromisoformat(date_from), datetime.date.fromisoformat(date_to)
    except ValueError:
        return rows
    if start > end:
        return rows
    unit, label_of = _STEP_UNIT[bucket], _BUCKET_LABEL[bucket]
    item_fields = {"bucket", id_field, "asset", "asset_measure", "sector_id", "sector", "type"}
    value_fields = [k for k in rows[0] if k not in item_fields]
    items, existing = {}, {}
    for r in rows:
        items.setdefault(r.get(id_field), {k: r[k] for k in item_fields - {"bucket"} if k in r})
        existing[(r["bucket"], r.get(id_field))] = r
    out, d, stop = [], _start(start, unit), _start(end, unit)
    while d <= stop:
        label = label_of(d)
        for item_id, item in items.items():
            out.append(existing.get((label, item_id)) or {"bucket": label, **item, **{v: None for v in value_fields}})
        d = _step(d, unit)
    return out


# ------------------------------------------------------- response shapes

def _rank(rows: list[dict], top: int | None) -> list[dict]:
    rows.sort(key=lambda r: (r["value"] is None, -(r["value"] or 0)))
    return rows[:top]


def by_geography(target: str, reg_id: str, f: Filters, geo_level: int | None = None, top: int | None = None,
                 metric: str = "total", currency: str = "usd") -> list[dict]:
    """One row per (geography, item); all geographies by name (map) or the `top` N by value (chart)."""
    rows = aggregate(target, reg_id, f, ("geography",), geo_level=geo_level, metric=metric, currency=currency)
    if top:
        return _rank(rows, top)
    return sorted(rows, key=lambda r: (r["geo_id"] is None, r["geo_name"] or "", str(r.get("asset") or "")))


def by_hips(target: str, reg_id: str, f: Filters, hazard_level: int | None = None,
            metric: str = "total", currency: str = "usd") -> list[dict]:
    """One row per (hazard, item); hazard_level 1=Type, 2=Cluster, 3=Specific Hazard, else as recorded."""
    rows = aggregate(target, reg_id, f, ("hazard",), hazard_level=hazard_level, metric=metric, currency=currency)
    return sorted(rows, key=lambda r: (r["hips_id"] is None, r["hips_name"] or "", str(r.get("asset") or "")))


def timeseries(target: str, reg_id: str, f: Filters, temporal_bucket: str = "month",
               metric: str = "total", currency: str = "usd") -> list[dict]:
    """One row per (bucket, item); period buckets are gap-filled between date_from and date_to."""
    rows = aggregate(target, reg_id, f, ("time",), temporal_bucket=temporal_bucket, metric=metric, currency=currency)
    rows.sort(key=lambda r: (str(r["bucket"]), str(r.get("asset") or "")))
    return fill_gaps(rows, temporal_bucket, f.date_from, f.date_to, _TARGETS[target].id_field)


def table(target: str, reg_id: str, f: Filters, hazard_level: int | None = None, geo_level: int | None = None,
          temporal_bucket: str | None = None, limit: int = 20, offset: int = 0, order: str = "parts",
          metric: str = "total", currency: str = "usd") -> dict:
    """
    Flat paginated table, one row per combination of the active dimensions (hazard_level,
    geo_level, temporal_bucket - any mix; none = leaf geography), ordered by labels or value.
    """
    by, columns = [], []
    if hazard_level:
        by.append("hazard")
        columns.append("HIPS")
    if geo_level is not None or not (hazard_level or temporal_bucket):
        by.append("geography")
        columns.append("Geographic levels")
    if temporal_bucket:
        by.append("time")
        columns.append("Temporality")
    rows = aggregate(target, reg_id, f, tuple(by), hazard_level=hazard_level, geo_level=geo_level,
                     temporal_bucket=temporal_bucket or "month", breakdown=False, metric=metric, currency=currency)
    label_fields = {"hazard": "hips_name", "geography": "geo_name", "time": "bucket"}
    keyed = [{"parts": [r[label_fields[d]] for d in by], "value": r["value"],
              "ids": [r.get("hips_id") if d == "hazard" else r.get("geo_id") if d == "geography" else r["bucket"]
                      for d in by]} for r in rows]
    if order == "value" or target == "dsi":
        keyed.sort(key=lambda r: (r["value"] is None, -(r["value"] or 0)))
    else:
        keyed.sort(key=lambda r: [str(p) if p is not None else "~" for p in r["parts"]])
    return {"total_count": len(keyed), "columns": columns, "rows": keyed[offset:offset + limit]}


def geography_distribution(target: str, reg_id: str, f: Filters, geo_level: int | None = None,
                           metric: str = "total", currency: str = "usd") -> list[dict]:
    """
    Top 10 geographies by value plus one 'Other' bar summing the rest (rn 1..11). With a geo_level, only
    the units of that level are ranked: what is recorded at a coarser level (or with no place) cannot be
    split among them and comes last, in one 'Not disaggregated' bar (`not_disaggregated: True`).
    """
    rows = aggregate(target, reg_id, f, ("geography",), geo_level=geo_level, breakdown=False,
                     metric=metric, currency=currency)
    ranked = _rank(rows, None)
    coarser = []
    if geo_level is not None:
        width = (int(geo_level) + 1) * GUUID_SEGMENT
        coarser = [r for r in ranked if not (r["geo_id"] and len(r["geo_id"]) == width)]
        ranked = [r for r in ranked if r["geo_id"] and len(r["geo_id"]) == width]
    out = [{"label": r["geo_name"], "geo_id": r["geo_id"], "value": r["value"], "rn": i + 1}
           for i, r in enumerate(ranked[:10])]
    if len(ranked) > 10:
        out.append({"label": "Other", "geo_id": None, "value": sum(r["value"] or 0 for r in ranked[10:]), "rn": 11})
    if coarser:
        out.append({"label": "Not disaggregated", "geo_id": None, "value": sum(r["value"] or 0 for r in coarser),
                    "rn": len(out) + 1, "not_disaggregated": True})
    return out


def total(target: str, reg_id: str, f: Filters, metric: str = "total", currency: str = "usd") -> dict:
    """One number for the whole filtered set (what a Reports scenario reads per geography)."""
    if target == "dsi":
        raise ValueError("dsi is relative to a set of groups; use by-geography, by-hips or timeseries")
    row = aggregate(target, reg_id, f, (), breakdown=False, metric=metric, currency=currency)[0]
    return {"target": target, "reg_id": reg_id, **row}


def by_sector(reg_id: str, f: Filters, metric: str = "total") -> list[dict]:
    """Assets target grouped by sector and asset (never mixing assets in one sum)."""
    rows = aggregate("assets", reg_id, f, (), metric=metric)
    return sorted(rows, key=lambda r: (r["sector"] or "", r["asset"] or ""))


def by_humaneffect(reg_id: str, f: Filters) -> list[dict]:
    """Human target grouped by effect; `sector` carries the effect type label as in DIX_4."""
    rows = aggregate("human", reg_id, f, ())
    for r in rows:
        r["sector"] = HUMANEFF_TYPE_LABELS.get(r["type"], "Other")
    return sorted(rows, key=lambda r: (r["type"] or "", r["asset"] or ""))


def record_effects(rec_uuids: list[str]) -> dict[str, dict]:
    """
    Everything stored as an effect of the given records: human effects (all of them, Sendai breakdowns
    and region-defined ones included), damages per asset (total / damaged / destroyed / economic value,
    with sector and unit), disruptions per sector, the reported economic loss and other losses.
    """
    out = {u: {"human": [], "damages": [], "disruptions": [], "economic_usd": None, "economic_lcu": None,
               "other": None} for u in rec_uuids}
    if not rec_uuids:
        return out
    for r in fetch_all(
            """SELECT h.record_id, h.humaneff_id AS id, COALESCE(he.name, he.description, h.humaneff_id) AS name,
                      h.value::float8 AS value
               FROM dmg.human h LEFT JOIN dmg.humaneff he ON he.id = h.humaneff_id
               WHERE h.record_id = ANY(%s) AND h.value IS NOT NULL ORDER BY h.record_id, h.humaneff_id""",
            (rec_uuids,)):
        out[r.pop("record_id")]["human"].append(r)
    for r in fetch_all(
            """SELECT d.record_id, d.asset_id AS id, COALESCE(a.name, d.asset_id) AS name, s.name AS sector,
                      a.measure AS unit, d.total::float8 AS total, d.damaged::float8 AS damaged,
                      d.destroyed::float8 AS destroyed, d.economic::float8 AS economic
               FROM dmg.damages d LEFT JOIN dmg.assets a ON a.id = d.asset_id
               LEFT JOIN dmg.sectors s ON s.id = a.sector_id
               WHERE d.record_id = ANY(%s) ORDER BY d.record_id, a.sector_id, d.asset_id""",
            (rec_uuids,)):
        out[r.pop("record_id")]["damages"].append(r)
    for r in fetch_all(
            """SELECT x.record_id, x.sector_id AS id, COALESCE(s.name, x.sector_id) AS name, x.disruptnum::float8 AS value
               FROM dmg.disruptions x LEFT JOIN dmg.sectors s ON s.id = x.sector_id
               WHERE x.record_id = ANY(%s) ORDER BY x.record_id, x.sector_id""",
            (rec_uuids,)):
        out[r.pop("record_id")]["disruptions"].append(r)
    for r in fetch_all(
            """SELECT rec_uuid, eff_econusd::float8 AS usd, eff_econlcu::float8 AS lcu, eff_other
               FROM dmg.records WHERE rec_uuid = ANY(%s)""", (rec_uuids,)):
        e = out[r["rec_uuid"]]
        e["economic_usd"], e["economic_lcu"], e["other"] = r["usd"], r["lcu"], r["eff_other"] or None
    return out


def records(target: str, reg_id: str, f: Filters, limit: int = 50, offset: int = 0,
            metric: str = "total", currency: str = "usd", details: bool = False) -> dict:
    """
    The records behind a target's figures for the filters (those its facts come from: with the chosen
    assets, effects, sectors or an economic value), newest first, with the target's value per record
    and the record's headline impacts. The value is only given where it is one quantity: sectors,
    economic, and assets / human with a single asset / effect chosen (hectares are not added to houses);
    never for dsi (relative to a set) or records.
    """
    t = _check(target, metric, currency, None)
    _regions(reg_id, currency, target)
    cte, params = _records_cte(reg_id, f)
    facts_sql, facts_params = t.facts(f, currency)
    one = {"assets": len(f.asset_ids or []) == 1, "human": len(f.humaneff_ids or []) == 1,
           "sectors": True, "economic": True}.get(target, False)
    value = (f"SUM(k.{metric})" if target == "assets" else "SUM(k.value)") if one else "NULL"
    rows = fetch_all(
        f"""WITH {cte}, facts AS ({facts_sql}),
                 per AS (SELECT k.rec_uuid, {value}::float8 AS value FROM facts k GROUP BY k.rec_uuid)
            SELECT r.rec_uuid, r.serial, fr.event_date, r.sources, per.value,
                   (SELECT string_agg(g.name, '; ' ORDER BY g.name) FROM dmg.groupsrecord gr
                      JOIN dmg.groups g ON g.id = gr.grp_id WHERE gr.record_id = r.rec_uuid) AS hazards,
                   (SELECT array_agg(g.id ORDER BY g.name) FROM dmg.groupsrecord gr
                      JOIN dmg.groups g ON g.id = gr.grp_id WHERE gr.record_id = r.rec_uuid) AS hazard_ids,  -- translated names (lang)
                   (SELECT string_agg(COALESCE(ld.fullname, ld.name), '; ') FROM dmg.georecord gg
                      JOIN geo.layer_data ld ON ld.guuid = gg.geogra_id WHERE gg.record_id = r.rec_uuid) AS places,
                   i.deaths::float8 AS deaths, i.missing::float8 AS missing, i.injured::float8 AS injured,
                   (i.directaffected + i.indirectaffected)::float8 AS affected, i.displaced::float8 AS displaced,
                   (SELECT count(*) FROM per) AS total_count
            FROM per JOIN fr ON fr.rec_uuid = per.rec_uuid
            JOIN dmg.records r ON r.rec_uuid = per.rec_uuid
            LEFT JOIN dmg.record_impacts i ON i.record_id = per.rec_uuid
            ORDER BY fr.event_date DESC NULLS LAST, r.serial
            LIMIT %s OFFSET %s""",
        params + facts_params + [limit, offset])
    total_count = rows[0].pop("total_count") if rows else (
        0 if offset == 0 else records(target, reg_id, f, 1, 0, metric, currency)["total_count"])
    for r in rows[1:]:
        r.pop("total_count", None)
    for r in rows:
        r["event_date"] = r["event_date"].isoformat() if r["event_date"] else None
    if details:  # every stored effect of the listed records (the dashboard's records list)
        effects = record_effects([r["rec_uuid"] for r in rows])
        for r in rows:
            r["effects"] = effects[r["rec_uuid"]]
    return {"target": target, "total_count": total_count, "limit": limit, "offset": offset, "records": rows}


def matching_records_sql(target: str, reg_id: str, f: Filters, metric: str = "total",
                         currency: str = "usd") -> tuple[str, list]:
    """
    SQL (and params) of the records `records()` lists for the query - those the target's facts come
    from - as (rec_uuid, n) rows, n = 1, 2... in the list's order (newest first). Used by the export.
    """
    t = _check(target, metric, currency, None)
    _regions(reg_id, currency, target)
    cte, params = _records_cte(reg_id, f)
    facts_sql, facts_params = t.facts(f, currency)
    return (f"""WITH {cte}, facts AS ({facts_sql})
                SELECT m.rec_uuid, row_number() OVER (ORDER BY fr.event_date DESC NULLS LAST, r.serial, m.rec_uuid) AS n
                FROM (SELECT DISTINCT k.rec_uuid FROM facts k) m
                JOIN fr ON fr.rec_uuid = m.rec_uuid
                JOIN dmg.records r ON r.rec_uuid = m.rec_uuid""", params + facts_params)


def date_range(target: str, reg_id: str, f: Filters, currency: str = "usd") -> dict:
    """First and last event date with data for the filters (ignoring the date filter itself)."""
    t = _check(target, "total", currency, None)
    _regions(reg_id, currency, target)
    cte, params = _records_cte(reg_id, f, with_dates=False)
    facts_sql, facts_params = t.facts(f, currency)
    row = fetch_one(f"WITH {cte}, facts AS ({facts_sql}) SELECT min(event_date) AS min_date, max(event_date) AS max_date FROM facts",
                    params + facts_params)
    return {k: (row[k].isoformat() if row and row[k] else None) for k in ("min_date", "max_date")}


def options(reg_id: str) -> dict:
    """
    What the analysis endpoints accept: targets, metrics, and the levels/buckets for the
    region. With several regions, admin levels are matched by number: each level's
    lay_id is the number itself and its label joins the regions' names for it.
    """
    regs = _regions(reg_id)
    levels = sorted({h["level"] for h in hips_index().values() if h["level"]})
    geo = fetch_all(
        """SELECT reg_id, lay_id, label FROM geo.layers WHERE reg_id = ANY(%s) AND laytype_id = 'admin'
           ORDER BY array_position(%s::varchar[], reg_id)""", (regs, regs))
    by_level: dict[int, dict] = {}
    for g in geo:
        lv = admin_level_of(g["lay_id"])
        if lv is None:
            continue
        lvl = by_level.setdefault(lv, {"lay_id": g["lay_id"] if len(regs) == 1 else str(lv), "labels": []})
        label = g["label"] or g["lay_id"]
        if label not in lvl["labels"]:
            lvl["labels"].append(label)
    more = lambda labels: f" (+{len(labels) - 4})" if len(labels) > 4 else ""
    geo_levels = [{"level": lv, "lay_id": x["lay_id"],
                   "label": x["labels"][0] if len(regs) == 1 else f"Level {lv}: " + " / ".join(x["labels"][:4]) + more(x["labels"])}
                  for lv, x in sorted(by_level.items())]
    return {
        "reg_id": reg_id,
        "targets": list(TARGETS),
        "metrics": {"assets": list(DAMAGE_METRICS), "economic": list(CURRENCIES)},
        "hazard_levels": [{"level": lv, "label": HAZARD_LEVEL_LABELS.get(lv, f"Level {lv}")} for lv in levels],
        "geo_levels": geo_levels,
        "temporal_buckets": [{"id": k, "label": v[0]} for k, v in TEMPORAL_BUCKETS.items()],
    }


def admin_level_of(lay_id: str) -> int | None:
    """'<REG>_country' -> 0, '<REG>_levN' -> N (the DIX layer naming convention)."""
    suffix = lay_id.rsplit("_", 1)[-1]
    if suffix == "country":
        return 0
    return int(suffix[3:]) if suffix.startswith("lev") and suffix[3:].isdigit() else None


def parse_geo_level(value: str | None) -> int | None:
    """Admin level as a number (0 = country) or a DIX_4 lay_id such as 'COL_lev1'."""
    if value is None or value == "":
        return None
    if value.isdigit():
        return int(value)
    level = admin_level_of(value)
    if level is None:
        raise ValueError(f"geo_level must be an admin level number or '<REG>_country' / '<REG>_levN', got {value!r}")
    return level
