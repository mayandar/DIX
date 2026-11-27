# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Dasymetric service settings and identity (port 9005; reads
# the admin geography from schema geo, so it needs no peer service running).

from dix_common.app import ServiceInfo
from dix_common.settings import CommonSettings


class DsmSettings(CommonSettings):
    dsm_port: int = 9005
    # Planetary Computer, for `dix-dsm-lulc` (example land cover GeoTIFF; STAC + anonymous SAS token, no key)
    dsm_stac_url: str = "https://planetarycomputer.microsoft.com/api/stac/v1"
    dsm_sas_url: str = "https://planetarycomputer.microsoft.com/api/sas/v1"
    dsm_lulc_collection: str = "io-lulc-annual-v02"
    # Earthdata Login token for `dix-dsm-opera` (OPERA DIST-ALERT from LP DAAC; urs.earthdata.nasa.gov >
    # Generate Token, valid 60 days). Read from EARTHDATA_TOKEN.
    earthdata_token: str | None = None
    # hexagons returned by one distribute call (the browser draws each one)
    dsm_max_cells: int = 60_000


settings = DsmSettings()

INFO = ServiceInfo(
    key="dsm",
    mcp_service="dasymetric",
    title="Dasymetric",
    prefix="/dsm/v1",
    description="H3 hexagon layers built from land use / land cover: values known per admin unit (damages, "
                "population...) spread over hexagons in proportion to built area, crops or other land cover.",
)
