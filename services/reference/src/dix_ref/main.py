# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Reference service entry points - `dix-ref` (REST + MCP on
# port 9001, browser module at /ref/ui) and `dix-ref-mcp-stdio` (MCP over stdio).

from pathlib import Path

from dix_common import db
from dix_common.app import create_service_app, serve

from dix_ref.api import router
from dix_ref.config import INFO, settings
from dix_ref.mcp_server import mcp
from dix_ref.ogc import router as ogc_router

app = create_service_app(INFO, settings, [router, ogc_router], mcp, ui_dir=Path(__file__).parent / "ui")


def run() -> None:
    serve("dix_ref.main:app", settings.ref_port, settings)


def run_stdio() -> None:
    db.init_pool(settings.conninfo, 1, 4, "dix-ref-stdio")
    try:
        mcp.run("stdio")
    finally:
        db.close_pool()
