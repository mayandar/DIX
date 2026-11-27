# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Reference OGC API - Features (/ref/v1/ogc) - the DIX_4
# `reference` collection: each reference dataset's values per admin unit
# and year range, with the unit's geometry. datetime is a year or a year
# interval matched by overlap with [year_ini, year_end].

from dix_common.ogc import Collection, ListFilter, make_ogc_router

from dix_ref.config import settings

COLLECTIONS = [
    Collection(
        id="reference",
        title="Reference Data",
        description="External reference datasets (population, GDP, vulnerability indices, ...) by administrative unit and year",
        from_sql="""FROM ref.ref_items i JOIN ref.reference rf ON rf.ref_id = i.ref_id
                    JOIN geo.layer_data gg ON gg.guuid = i.geogra_id
                    JOIN geo.layers l ON l.lay_id = gg.lay_id""",
        where_sql="i.value IS NOT NULL",
        select_sql="""i.refit_id, i.ref_id, rf.name AS ref_name, rf.reftype, rf.metric,
                      i.geogra_id AS geo_id, COALESCE(gg.label, gg.fullname) AS geo_name, gg.lay_id AS geo_lay_id,
                      i.year_ini, i.year_end, i.value""",
        id_columns=["i.ref_id", "i.refit_id"],
        region_sql="l.reg_id = %s",
        fields={"ref_id": "i.ref_id", "ref_name": "rf.name", "reftype": "rf.reftype", "metric": "rf.metric",
                "geo_id": "i.geogra_id", "geo_name": "COALESCE(gg.label, gg.fullname)",
                "year_ini": "i.year_ini", "year_end": "i.year_end", "value": "i.value", "reg_id": "l.reg_id"},
        filters={"ref_ids": ListFilter("i.ref_id", "reference dataset ids"),
                 "geo_ids": ListFilter("i.geogra_id", "geo_ids, descendants included", prefix=True)},
        order_by="i.year_ini, feature_id",
        year_range=("i.year_ini", "i.year_end"),
    ),
]

router = make_ogc_router(
    COLLECTIONS,
    title="dix Reference - OGC API Features",
    description="Reference dataset values by administrative unit and year range.",
    default_reg_id=lambda: settings.default_reg_id,
)
