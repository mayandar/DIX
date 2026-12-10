# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Hazards SQL for the GDACS importer: events (haz.events) and footprints
# (haz.footprints). Same tables and rules as the service (api/haz/src/queries.rs); an event edited
# by hand (updated_by set) is never overwritten by an import.

import json

from dix_common.db import fetch_all, transaction
from psycopg.types.json import Json

SEVERITY = {"green": "yellow", "orange": "orange", "red": "red"}  # GDACS alert level -> severity


def dix_region_ids() -> set[str]:
    return {r["region_id"] for r in fetch_all("SELECT region_id FROM geo.region")}


def upsert_events(rows: list[dict]) -> int:
    """Inserts or refreshes imported events; a new episode resets the footprint so it is fetched again."""
    if not rows:
        return 0
    cols = ["event_id", "source", "source_id", "event_type", "hip_id", "name", "description", "glide", "severity",
            "alert_score", "intensity", "intensity_unit", "intensity_text", "start_year", "start_month", "start_day",
            "end_year", "end_month", "end_day", "iso3", "countries", "regions", "lon", "lat", "episode", "url", "data"]
    with transaction() as cur:
        cur.executemany(
            f"""INSERT INTO haz.events ({', '.join(cols)}) VALUES ({', '.join(['%s'] * len(cols))})
                ON CONFLICT (event_id) DO UPDATE SET
                  {', '.join(f'{c} = EXCLUDED.{c}' for c in cols[1:])}, updated = now(),
                  footprint_status = CASE WHEN haz.events.episode IS DISTINCT FROM EXCLUDED.episode
                                          THEN NULL ELSE haz.events.footprint_status END
                WHERE haz.events.updated_by IS NULL""",
            [[Json(r[c]) if c == "data" else r[c] for c in cols] for r in rows],
        )
    return len(rows)


def events_without_footprint(event_types: list[str] | None = None, severities: list[str] | None = None,
                             limit: int = 100000) -> list[dict]:
    """Imported GDACS events touching a DIX region whose footprint was not fetched yet (newest first)."""
    where, params = ["regions <> '{}'", "footprint_status IS NULL", "source = 'GDACS'", "updated_by IS NULL"], []
    if event_types:
        where.append("event_type = ANY(%s)")
        params.append(event_types)
    if severities:
        where.append("severity = ANY(%s)")
        params.append(severities)
    return fetch_all(
        f"""SELECT event_id, event_type, source_id, episode, data->'url'->>'geometry' AS geometry_url
            FROM haz.events WHERE {' AND '.join(where)} ORDER BY date_from DESC LIMIT %s""",
        params + [limit],
    )


def set_footprint_status(event_ids: list[str], status: str) -> None:
    with transaction() as cur:
        cur.execute("UPDATE haz.events SET footprint_status = %s WHERE event_id = ANY(%s)", (status, event_ids))


def put_footprints(items: list[tuple[str, dict]], source: str = "GDACS") -> int:
    """Stores (event_id, GeoJSON geometry) footprints, one per event, and marks those events done."""
    if not items:
        return 0
    with transaction() as cur:
        cur.executemany(
            """INSERT INTO haz.footprints (event_id, geom, source)
               VALUES (%s, ST_MakeValid(ST_SetSRID(ST_Force2D(ST_GeomFromGeoJSON(%s)), 4326)), %s)
               ON CONFLICT (event_id) DO UPDATE SET geom = EXCLUDED.geom, source = EXCLUDED.source, updated = now()""",
            [(eid, json.dumps(geom), source) for eid, geom in items],
        )
        cur.execute("UPDATE haz.events SET footprint_status = 'done' WHERE event_id = ANY(%s)", ([e for e, _ in items],))
    return len(items)
