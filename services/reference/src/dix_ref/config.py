# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Reference service settings and identity (port 9001;
# Geography is a required peer).


from dix_common.app import ServiceInfo
from dix_common.settings import CommonSettings


class RefSettings(CommonSettings):
    ref_port: int = 9001
    ref_geo_url: str = "http://127.0.0.1:9004"
    # ACAPS API account for `dix-ref-acaps` (https://api.acaps.org)
    acaps_url: str = "https://api.acaps.org/api/v1"
    acaps_user: str | None = None
    acaps_password: str | None = None
    # UN World Population Prospects CSV files for `dix-ref-unpop` (https://population.un.org/wpp)
    # World Bank Data360 API for `dix-ref-wb360` (https://data360.worldbank.org, no key)
    wb360_url: str = "https://data360api.worldbank.org/data360"
    # FAOSTAT bulk files for `dix-ref-fao` (https://www.fao.org/faostat)
    fao_url: str = "https://bulks-faostat.fao.org/production"
    unpop_url: str = "https://population.un.org/wpp/assets/Excel%20Files/1_Indicator%20(Standard)/CSV_FILES"
    # Humanitarian Data Exchange for `dix-ref-codps` (OCHA COD-PS population, https://data.humdata.org)
    hdx_url: str = "https://data.humdata.org"
    # WorldPop REST catalogue for `dix-ref-worldpop` (gridded population, https://hub.worldpop.org, no key)
    worldpop_url: str = "https://hub.worldpop.org/rest/data"
    # CHIRPS v3 pentads for `dix-ref-chirps` (UCSB Climate Hazards Center, no key)
    chirps_url: str = "https://data.chc.ucsb.edu/products/CHIRPS/v3.0/pentads"
    # Land use / land cover raster for the dasymetric estimate (dasymetric.py, Esri Sentinel-2 10 m annual
    # LULC, io-lulc-annual-v02 classes): REF_LULC_PATH = a local GeoTIFF / VRT / folder, with {year} when
    # there is one per year; empty = Microsoft Planetary Computer (STAC + anonymous SAS token, no key)
    ref_lulc_path: str | None = None
    ref_lulc_stac_url: str = "https://planetarycomputer.microsoft.com/api/stac/v1"
    ref_lulc_sas_url: str = "https://planetarycomputer.microsoft.com/api/sas/v1"
    ref_lulc_collection: str = "io-lulc-annual-v02"
    # pixels of land cover read per admin unit (10 m, coarser for big units): 16 M = a 40 x 40 km unit at 10 m
    ref_lulc_max_pixels: int = 16_000_000


settings = RefSettings()

INFO = ServiceInfo(
    key="ref",
    mcp_service="references",
    title="Reference",
    prefix="/ref/v1",
    description="Reference datasets and their values per geography and year; requires Geography.",
    required_peers={"geography": settings.ref_geo_url},
)
