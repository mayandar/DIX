# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Hazards settings for the Python loaders (the service, port 9006, runs in Rust).

from dix_common.settings import CommonSettings


class HazSettings(CommonSettings):
    haz_port: int = 9006
    # GDACS API (dix-haz-gdacs): events and footprints, https://www.gdacs.org
    gdacs_url: str = "https://www.gdacs.org/gdacsapi/api"


settings = HazSettings()
