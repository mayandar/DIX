# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Service app factory. Every dix service is one FastAPI
# process that serves its REST API under its prefix (/geo/v1, /ref/v1,
# /dmg/v1, /rpt/v1), its MCP server at /mcp (Streamable HTTP, same port),
# /health, OpenAPI docs and, optionally, a static browser UI at /<key>/ui -
# all behind the built-in token middleware (the UI files themselves are public).

import logging
from collections.abc import Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path

import httpx
import uvicorn
from fastapi import APIRouter, FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import RedirectResponse
from fastapi.staticfiles import StaticFiles
from mcp.server.mcpserver import MCPServer
from mcp.server.transport_security import TransportSecuritySettings

from dix_common import db
from dix_common.auth import AuthMiddleware
from dix_common.settings import CommonSettings

log = logging.getLogger("dix")


@dataclass
class ServiceInfo:
    key: str            # scope prefix and schema: geo | ref | dmg | rpt
    title: str          # Geography | Reference | Damages | Reports
    prefix: str         # /geo/v1 ...
    version: str = "0.1.0"
    description: str = ""
    # name -> base URL of a peer service this one cannot work without (health = degraded if down)
    required_peers: dict[str, str | None] = field(default_factory=dict)
    # name -> base URL of a peer service used only when configured
    optional_peers: dict[str, str | None] = field(default_factory=dict)
    # the MCP server's name as AI clients list it is "<instance>-dix-<mcp_service>"
    # (my-dix-damages, ...); default mcp_service = key
    mcp_service: str = ""


def make_mcp(info: ServiceInfo, instructions: str) -> MCPServer:
    return MCPServer(
        name=f"{CommonSettings().install_name}-{info.mcp_service or info.key}",
        title=f"dix {info.title}",
        description=info.description,
        instructions=instructions,
        version=info.version,
    )


async def _peer_status(url: str | None) -> str:
    if not url:
        return "not configured"
    try:
        async with httpx.AsyncClient(timeout=2.0) as client:
            r = await client.get(url.rstrip("/") + "/health")
            return "ok" if r.status_code == 200 else f"http {r.status_code}"
    except Exception as e:  # noqa: BLE001 - any failure means unreachable
        return f"unreachable ({type(e).__name__})"


def create_service_app(
    info: ServiceInfo,
    settings: CommonSettings,
    routers: list[APIRouter],
    mcp: MCPServer,
    on_startup: Callable[[], None] | None = None,
    ui_dir: Path | None = None,
) -> FastAPI:
    # Streamable HTTP app for MCP; its routes are added to FastAPI at exactly /mcp.
    # DNS-rebinding protection is left to deployment (proxy / firewall), since the
    # services listen on 0.0.0.0 and are reached by host name or LAN address.
    # Stateless with plain JSON answers: the tools keep nothing between calls, so there is no
    # session to create, hold open (SSE) or lose when a service restarts.
    mcp_app = mcp.streamable_http_app(
        streamable_http_path="/mcp",
        json_response=True,
        stateless_http=True,
        transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
        host=settings.host,
    )

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        if settings.auth_mode in ("on", "public") and (len(settings.jwt_secret) < 32 or settings.jwt_secret.startswith("change-me")):
            log.warning(f"AUTH_MODE={settings.auth_mode} with a weak JWT_SECRET - set a random secret of 32+ characters in .env")
        if settings.auth_mode == "off":
            log.warning("AUTH_MODE=off - every request is accepted (development only)")
        db.init_pool(settings.conninfo, settings.db_pool_min, settings.db_pool_max, f"dix-{info.key}")
        if on_startup:
            on_startup()
        async with mcp.session_manager.run():
            log.info("%s service ready: REST %s, MCP /mcp", info.title, info.prefix)
            yield
        db.close_pool()

    app = FastAPI(
        title=f"dix {info.title}",
        version=info.version,
        description=info.description,
        lifespan=lifespan,
        docs_url="/docs",
        openapi_url="/openapi.json",
    )

    @app.get("/health", tags=["system"])
    async def health():
        db_ok = await db.run_sync(db.ping)
        required = {name: await _peer_status(url) for name, url in info.required_peers.items()}
        optional = {name: await _peer_status(url) for name, url in info.optional_peers.items()}
        status = "ok" if db_ok and all(v == "ok" for v in required.values()) else "degraded"
        return {
            "service": info.key,
            "title": info.title,
            "version": info.version,
            "status": status,
            "database": "ok" if db_ok else "unreachable",
            "required_peers": required,
            "optional_peers": optional,
            "auth_mode": settings.auth_mode,
            "rest": info.prefix,
            "mcp": "/mcp",
        }

    for router in routers:
        app.include_router(router, prefix=info.prefix)

    for route in mcp_app.routes:
        app.router.routes.append(route)

    # Optional browser UI at /<key>/ui (static files; data comes from the REST API).
    ui_path = f"/{info.key}/ui"
    if ui_dir:
        app.add_api_route(ui_path, lambda: RedirectResponse(ui_path + "/"), include_in_schema=False)
        app.mount(ui_path, StaticFiles(directory=ui_dir, html=True), name=f"{info.key}-ui")

    app.add_middleware(
        AuthMiddleware,
        service_key=info.key,
        mode=settings.auth_mode,
        jwt_secret=settings.jwt_secret,
        jwt_issuer=settings.jwt_issuer,
        public_prefixes=(ui_path,) if ui_dir else (),
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_list,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["mcp-session-id"],
    )
    return app


def serve(app_path: str, port: int, settings: CommonSettings) -> None:
    uvicorn.run(app_path, host=settings.host, port=port, log_level=settings.log_level)
