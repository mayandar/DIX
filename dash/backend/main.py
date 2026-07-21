from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from app.routers import ogc_api, analytics_api, tree_api

app = FastAPI(
    title="Disaster Damages Dashboard API",
    description="OGC API Features + Analytics endpoints for disaster damage records",
    version="1.1.0"
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(ogc_api.router)
app.include_router(analytics_api.router)
app.include_router(tree_api.router)

# Serve frontend static files
app.mount("/app", StaticFiles(directory="../frontend", html=True), name="frontend")


@app.get("/health")
def health():
    return {"status": "ok"}