# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Dashboard entry point - `dix-dash` (port 9000). Serves the
# browser app and forwards /geo, /ref, /dmg, /rpt and /dsm requests to the
# services (Dasymetric optional: its hexagon layers in the thematic map), so the page, its API calls and the embedded Reference module
# (/ref/ui) share one origin: no CORS, one token in the browser. Holds no
# data and checks no token itself; each service enforces its own scopes.

from contextlib import asynccontextmanager
from pathlib import Path

import httpx
import uvicorn
from dix_common.settings import CommonSettings
from fastapi import FastAPI, Request, Response
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles


class DashSettings(CommonSettings):
    dash_port: int = 9000
    dash_geo_url: str | None = "http://127.0.0.1:9004"
    dash_ref_url: str | None = "http://127.0.0.1:9001"
    dash_dmg_url: str | None = "http://127.0.0.1:9002"
    dash_rpt_url: str | None = "http://127.0.0.1:9003"
    dash_dsm_url: str | None = "http://127.0.0.1:9005"
    # the project title shown next to the logo of the page
    dix_title: str = "DIX"


settings = DashSettings()
UI_DIR = Path(__file__).parent / "ui"
# request headers passed on to a service, and response headers passed back
FORWARD_REQUEST = ("authorization", "x-api-key", "content-type", "accept", "accept-language")
FORWARD_RESPONSE = ("content-type", "content-disposition", "cache-control", "location", "www-authenticate")


def peers() -> dict[str, str | None]:
    return {"geo": settings.dash_geo_url, "ref": settings.dash_ref_url,
            "dmg": settings.dash_dmg_url, "rpt": settings.dash_rpt_url, "dsm": settings.dash_dsm_url}


# key -> client; tests replace these with TestClients of the service apps
clients: dict[str, httpx.AsyncClient] = {}


@asynccontextmanager
async def lifespan(app: FastAPI):
    for key, url in peers().items():
        if url and key not in clients:
            clients[key] = httpx.AsyncClient(base_url=url.rstrip("/"), timeout=httpx.Timeout(180.0, connect=5.0))
    yield
    for c in clients.values():
        await c.aclose()
    clients.clear()


app = FastAPI(title="dix Dashboard", version="0.1.0", lifespan=lifespan,
              docs_url=None, redoc_url=None, openapi_url=None)
# big JSON answers (dasymetric hexagons: ~10 MB at H3 6 over Colombia) travel compressed to the browser
app.add_middleware(GZipMiddleware, minimum_size=2048, compresslevel=5)


@app.get("/health")
async def health():
    out = {}
    for key, client in clients.items():
        try:
            r = await client.get("/health", timeout=3.0)
            out[key] = r.json().get("status", f"http {r.status_code}") if r.status_code == 200 else f"http {r.status_code}"
        except httpx.HTTPError as e:
            out[key] = f"unreachable ({type(e).__name__})"
    return {"service": "dash", "status": "ok" if all(v == "ok" for v in out.values()) else "degraded", "peers": out}


@app.get("/instance")
async def instance():
    """The project title (DIX_TITLE, next to the logo of the page) and the installation's name
    ("<DIX_INSTANCE>-dix", e.g. my-dix, in its settings menu)."""
    return {"name": settings.install_name, "title": settings.dix_title}


async def _forward(key: str, path: str, request: Request) -> Response:
    client = clients.get(key)
    if client is None:
        return JSONResponse({"detail": f"{key} service is not configured (DASH_{key.upper()}_URL)"}, 503)
    headers = {k: v for k, v in request.headers.items() if k.lower() in FORWARD_REQUEST}
    # the address the browser used: links the services write (OGC paging) point back here
    headers["x-forwarded-host"] = request.headers.get("x-forwarded-host") or request.url.netloc
    headers["x-forwarded-proto"] = request.headers.get("x-forwarded-proto") or request.url.scheme
    try:
        r = await client.request(request.method, f"/{key}/{path}", params=request.query_params,
                                 content=await request.body(), headers=headers)
    except httpx.HTTPError as e:
        return JSONResponse({"detail": f"{key} service unreachable: {type(e).__name__}"}, 502)
    return Response(r.content, r.status_code, {k: v for k, v in r.headers.items() if k.lower() in FORWARD_RESPONSE})


def _route(key: str):
    async def proxy(path: str, request: Request) -> Response:
        return await _forward(key, path, request)
    proxy.__name__ = f"proxy_{key}"
    return proxy


for _key in ("geo", "ref", "dmg", "rpt", "dsm"):
    app.add_api_route(f"/{_key}/{{path:path}}", _route(_key),
                      methods=["GET", "POST", "PUT", "PATCH", "DELETE"], include_in_schema=False)



class UIFiles(StaticFiles):
    """The browser app's files, revalidated on every load (ETag: 304 when unchanged), so
    a changed script or page reaches the browser without a hard refresh."""

    def file_response(self, *args, **kwargs) -> Response:
        response = super().file_response(*args, **kwargs)
        response.headers["Cache-Control"] = "no-cache"
        return response


# last: everything else is the browser app
app.mount("/", UIFiles(directory=UI_DIR, html=True), name="ui")


def run() -> None:
    uvicorn.run("dix_dash.main:app", host=settings.host, port=settings.dash_port, log_level=settings.log_level)
