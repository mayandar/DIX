# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Geography service entry points - `dix-geo` (REST + MCP on
# port 9004) and `dix-geo-mcp-stdio` (MCP over stdio for local AI clients).

from dix_common import db
from dix_common.app import create_service_app, serve

from dix_geo.api import router
from dix_geo.config import INFO, settings
from dix_geo.mcp_server import mcp
from dix_geo.ogc import router as ogc_router

app = create_service_app(INFO, settings, [router, ogc_router], mcp)


def run() -> None:
    serve("dix_geo.main:app", settings.geo_port, settings)


def run_stdio() -> None:
    db.init_pool(settings.conninfo, 1, 4, "dix-geo-stdio")
    try:
        mcp.run("stdio")
    finally:
        db.close_pool()
