from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from app.config import settings
from app.routers import ogc, trees, analytics, charts

app = FastAPI(
    title="Disaster Damages API",
    description="OGC API - Features compliant + analytics endpoints for damages by hazard (HIPs), sector, geography and time.",
    version="1.0.0",
)

origins = [o.strip() for o in settings.cors_origins.split(",")] if settings.cors_origins != "*" else ["*"]

app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(ogc.router)
app.include_router(trees.router)
app.include_router(analytics.router)
app.include_router(charts.router)


@app.get("/")
def root():
    return {
        "name": "Disaster Damages API",
        "ogc_api": "/ogc/collections",
        "docs": "/docs",
    }


@app.get("/api/health")
def health():
    return {"status": "ok"}