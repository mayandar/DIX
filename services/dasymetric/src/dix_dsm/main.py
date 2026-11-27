# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Dasymetric service entry points - `dix-dsm` (REST + MCP on
# port 9005) and `dix-dsm-mcp-stdio` (MCP over stdio for local AI clients).

from dix_common import db
from dix_common.app import create_service_app, serve

from dix_dsm.api import router
from dix_dsm.config import INFO, settings
from dix_dsm.mcp_server import mcp

app = create_service_app(INFO, settings, [router], mcp)


def run() -> None:
    serve("dix_dsm.main:app", settings.dsm_port, settings)


def run_stdio() -> None:
    db.init_pool(settings.conninfo, 1, 4, "dix-dsm-stdio")
    try:
        mcp.run("stdio")
    finally:
        db.close_pool()
