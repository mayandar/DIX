# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Damages service settings and identity (port 9002;
# Geography is a required peer; only the latest HIPs catalogue is used).


from dix_common.app import ServiceInfo
from dix_common.settings import CommonSettings


class DmgSettings(CommonSettings):
    dmg_port: int = 9002
    dmg_geo_url: str = "http://127.0.0.1:9004"
    # Only the latest HIPs version is loaded (team decision Q12).
    hips_catalogue: str = "hips2.1.0"


settings = DmgSettings()

INFO = ServiceInfo(
    key="dmg",
    mcp_service="damages",
    title="Damages",
    prefix="/dmg/v1",
    description="Disaster records, damages, human effects, disruptions and the HIPs catalogue; requires Geography.",
    required_peers={"geography": settings.dmg_geo_url},
)
