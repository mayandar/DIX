# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Damages service entry points - `dix-dmg` (REST + MCP on
# port 9002) and `dix-dmg-mcp-stdio` (MCP over stdio).

from dix_common import db
from dix_common.app import create_service_app, serve

from dix_dmg.api import router
from dix_dmg.config import INFO, settings
from dix_dmg.mcp_server import mcp
from dix_dmg.ogc import router as ogc_router

app = create_service_app(INFO, settings, [router, ogc_router], mcp)


def run() -> None:
    serve("dix_dmg.main:app", settings.dmg_port, settings)


def run_stdio() -> None:
    db.init_pool(settings.conninfo, 1, 4, "dix-dmg-stdio")
    try:
        mcp.run("stdio")
    finally:
        db.close_pool()
