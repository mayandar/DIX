# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Damages OGC API - Features collections (/dmg/v1/ogc) -
# port of DIX_4 ogc.py: assets (damages), human, sectors (disruption days)
# and economic, one feature per record x item x place x hazard with the
# geometry of the place. Same collection ids and CQL fields as DIX_4 (ids
# gain the place and hazard so they stay unique);
# records without a place or a current-catalogue hazard are kept (null
# geometry / hips fields) instead of being dropped.

from dix_common.ogc import Collection, ListFilter, make_ogc_router
from dix_common.sql import EVENT_DATE_EXPR

from dix_dmg.config import settings
from dix_dmg.queries import hip_descendants

_PLACE_HAZARD = f"""
    LEFT JOIN (SELECT gr.record_id, hh.id, hh.code, COALESCE(hh.fullname, hh.name) AS fullname
               FROM dmg.groupsrecord gr JOIN dmg.groups hh ON hh.id = gr.grp_id AND hh.cat_id = '{settings.hips_catalogue}'
              ) hh ON hh.record_id = r.rec_uuid
    LEFT JOIN dmg.georecord g ON g.record_id = r.rec_uuid
    LEFT JOIN geo.layer_data gg ON gg.guuid = g.geogra_id"""

# Feature ids end with the place and the hazard, so a record with several of them
# still gives unique ids: <record>:<item>:<geo_id>:<hip_id> (empty when missing).
_PLACE_HAZARD_ID = ["g.geogra_id", "hh.id"]

_COMMON_FIELDS = {
    "hips_id": "hh.id",
    "hips_code": "hh.code",
    "hips_name": "hh.fullname",
    "geo_id": "g.geogra_id",
    "geo_name": "COALESCE(gg.label, gg.fullname)",
    "event_date": EVENT_DATE_EXPR,
    "reg_id": "r.reg_id",
    "status": "r.status::text",
}

_COMMON_SELECT = f"""r.rec_uuid AS record_id, r.reg_id,
    hh.id AS hips_id, hh.code AS hips_code, hh.fullname AS hips_name,
    g.geogra_id AS geo_id, COALESCE(gg.label, gg.fullname) AS geo_name,
    {EVENT_DATE_EXPR} AS event_date"""


def _hips(ids: list[str]) -> list[str]:
    return sorted({d for h in ids for d in hip_descendants(h)})


_COMMON_FILTERS = {
    "hips_ids": ListFilter("hh.id", "HIP ids, descendants included", expand=_hips),
    "geo_ids": ListFilter("g.geogra_id", "geo_ids, descendants included", prefix=True),
}

COLLECTIONS = [
    Collection(
        id="sectors",
        title="Sectors (Disruption Duration)",
        description="Disruption duration (days) by sector, hazard (HIPs) and geography",
        from_sql=f"""FROM (SELECT DISTINCT r.rec_uuid, r.reg_id, r.status, r.year, r.month, r.day, r.duration,
                                  s.id AS sector_id, s.name AS sector_name
                           FROM dmg.records r JOIN dmg.damages d ON d.record_id = r.rec_uuid
                           JOIN dmg.assets a ON a.id = d.asset_id JOIN dmg.sectors s ON s.id = a.sector_id) r
                     {_PLACE_HAZARD}""",
        where_sql="r.status = 'published' AND r.duration > 0",
        select_sql=f"r.sector_id, r.sector_name AS sector, {_COMMON_SELECT}, r.duration",
        id_columns=["r.rec_uuid", "r.sector_id", *_PLACE_HAZARD_ID],
        region_sql="r.reg_id = %s",
        fields={"sector_id": "r.sector_id", "sector": "r.sector_name", "duration": "r.duration", **_COMMON_FIELDS},
        filters={"sector_ids": ListFilter("r.sector_id", "sector ids"), **_COMMON_FILTERS},
        order_by="event_date, feature_id",
        date_expr=EVENT_DATE_EXPR,
    ),
    Collection(
        id="assets",
        title="Assets (Damages)",
        description="Damages by asset, sector, hazard (HIPs) and geography",
        from_sql=f"""FROM dmg.damages d JOIN dmg.records r ON r.rec_uuid = d.record_id
                     JOIN dmg.assets a ON a.id = d.asset_id JOIN dmg.sectors s ON s.id = a.sector_id
                     {_PLACE_HAZARD}""",
        where_sql="r.status = 'published' AND (d.total > 0 OR d.damaged > 0 OR d.destroyed > 0)",
        select_sql=f"""s.id AS sector_id, s.name AS sector, a.id AS asset_id, a.name AS asset, a.measure,
                       {_COMMON_SELECT}, r.duration, d.total, d.damaged, d.destroyed, d.economic""",
        id_columns=["d.record_id", "d.asset_id", *_PLACE_HAZARD_ID],
        region_sql="r.reg_id = %s",
        fields={"sector_id": "s.id", "sector": "s.name", "asset_id": "a.id", "asset": "a.name",
                "total": "d.total", "damaged": "d.damaged", "destroyed": "d.destroyed", "economic": "d.economic",
                **_COMMON_FIELDS},
        filters={"sector_ids": ListFilter("s.id", "sector ids"), "asset_ids": ListFilter("a.id", "asset ids"),
                 **_COMMON_FILTERS},
        order_by="event_date, feature_id",
        date_expr=EVENT_DATE_EXPR,
    ),
    Collection(
        id="human",
        title="Human Effects",
        description="Human impact (deaths, injured, displaced, ...) by hazard (HIPs) and geography",
        from_sql=f"""FROM dmg.human hm JOIN dmg.records r ON r.rec_uuid = hm.record_id
                     JOIN dmg.humaneff he ON he.id = hm.humaneff_id
                     {_PLACE_HAZARD}""",
        where_sql="r.status = 'published' AND hm.value > 0",
        select_sql=f"""he.id AS humaneff_id, he.name AS humaneff_name, he.type::text AS humaneff_type,
                       {_COMMON_SELECT}, r.duration, hm.value, hm.withaffect""",
        id_columns=["hm.record_id", "hm.humaneff_id", *_PLACE_HAZARD_ID],
        region_sql="r.reg_id = %s",
        fields={"humaneff_id": "he.id", "humaneff_name": "he.name", "humaneff_type": "he.type::text",
                "value": "hm.value", **_COMMON_FIELDS},
        filters={"humaneff_ids": ListFilter("he.id", "human effect ids"), **_COMMON_FILTERS},
        order_by="event_date, feature_id",
        date_expr=EVENT_DATE_EXPR,
    ),
    Collection(
        id="economic",
        title="Total Economic Damage",
        description="Total economic damage (USD/LCU) by hazard (HIPs) and geography",
        from_sql=f"FROM dmg.records r {_PLACE_HAZARD}",
        where_sql="r.status = 'published' AND (r.eff_econusd > 0 OR r.eff_econlcu > 0)",
        select_sql=f"{_COMMON_SELECT}, r.eff_econusd, r.eff_econlcu",
        id_columns=["r.rec_uuid", *_PLACE_HAZARD_ID],
        region_sql="r.reg_id = %s",
        fields={"eff_econusd": "r.eff_econusd", "eff_econlcu": "r.eff_econlcu", **_COMMON_FIELDS},
        filters=dict(_COMMON_FILTERS),
        order_by="event_date, feature_id",
        date_expr=EVENT_DATE_EXPR,
    ),
]

router = make_ogc_router(
    COLLECTIONS,
    title="dix Damages - OGC API Features",
    description="Sectors (disruption days), assets (damages), human effects and economic damage by hazard (HIPs), "
                "geography and time. Hazard event footprints are in Geography (/geo/v1/ogc), reference data in "
                "Reference (/ref/v1/ogc).",
    default_reg_id=lambda: settings.default_reg_id,
)
