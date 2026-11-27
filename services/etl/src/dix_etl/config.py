# Copyright UNDRR 2026. Delta importation middleware. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: DIX_ETL settings. DIX_ETL works on the DIX database directly
# through the usual DB settings (DB_* / DATABASE_URL, role dix_etl): it
# writes schemas geo and dmg and keeps its own state in schema etl, so no
# DIX service has to be running. It reads the DesInventar API (ETL_DI_URL).

from pathlib import Path

from dix_common.settings import CommonSettings


class EtlSettings(CommonSettings):
    # HIPs catalogue the hazards are matched in (the same variable Damages reads)
    hips_catalogue: str = "hips2.1.0"

    # DesInventar (DI.net) API the datacards, effects, hazards and geography lists come from
    etl_di_url: str = "http://localhost:8081/"
    etl_di_token: str | None = None

    # Upload reports and DTS geography files; DesInventar shapefiles as <maps_dir>/<REG>.zip
    etl_reports_dir: Path = Path("reports/etl")
    etl_maps_dir: Path = Path("/tmp/DIX/maps")

    # Records written in parallel (each in its own transaction)
    etl_workers: int = 8

    # Translation of country-defined names (effects, hazards) to English: LibreTranslate only
    libretranslate_url: str = "http://localhost:5000"
    libretranslate_api_key: str | None = None


settings = EtlSettings()
