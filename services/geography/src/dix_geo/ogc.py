# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Geography OGC API - Features (/geo/v1/ogc) - the DIX_4
# `hazevents` collection: hazard event footprints (Copernicus/GDACS
# earthquake, cyclone and flood polygons) of the region's hazevents
# layers. Not linked to disaster records, so no HIPs/geo/date filters.

from dix_common.ogc import Collection, make_ogc_router

from dix_geo.config import settings

COLLECTIONS = [
    Collection(
        id="hazevents",
        title="Hazardous Events",
        description="Hazard event footprints (earthquakes, cyclones, floods, ...) sourced from Copernicus/GDACS",
        from_sql="FROM geo.layer_data gg JOIN geo.layers l ON l.lay_id = gg.lay_id",
        where_sql="l.laytype_id = 'hazevents'",
        select_sql="""gg.guuid, gg.lay_id, gg.code, gg.name, gg.label AS alert_level, gg.fullname,
                      gg.extid, gg.iso_code""",
        id_columns=["gg.guuid"],
        region_sql="l.reg_id = %s",
        fields={"guuid": "gg.guuid", "code": "gg.code", "name": "gg.name", "label": "gg.label",
                "fullname": "gg.fullname", "extid": "gg.extid", "iso_code": "gg.iso_code"},
        order_by="gg.guuid",
    ),
]

router = make_ogc_router(
    COLLECTIONS,
    title="dix Geography - OGC API Features",
    description="Hazard event footprints by region. Disaster impacts are in Damages (/dmg/v1/ogc).",
    default_reg_id=lambda: settings.default_reg_id,
)
