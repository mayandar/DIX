# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Geography service settings and identity (port 9004, no
# required peers - Geography depends on no other service).

from dix_common.app import ServiceInfo
from dix_common.settings import CommonSettings


class GeoSettings(CommonSettings):
    geo_port: int = 9004


settings = GeoSettings()

INFO = ServiceInfo(
    key="geo",
    mcp_service="geography",
    title="Geography",
    prefix="/geo/v1",
    description="Regions, layers and the admin hierarchy (guuid prefix tree) for every dix service.",
)
