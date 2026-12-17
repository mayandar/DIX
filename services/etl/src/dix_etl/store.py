# Copyright UNDRR 2026. Delta importation middleware. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: DIX_ETL state SQL (schema etl, written only by DIX_ETL):
# regions and their DTS/DELTA endpoint, DELTA ids of uploaded objects,
# runs with their stats and reports, the transfer log and the translation
# cache; a per-region lock so two runs never work on the same region.
# Region names and languages are read from geo.region.

from contextlib import contextmanager

from dix_common.db import execute, fetch_all, fetch_one, pool, transaction
from psycopg.types.json import Jsonb


class RegionBusy(Exception):
    """Another DIX_ETL run holds the region."""


# ---------------------------------------------------------------- regions

def regions(region_id: str | None = None) -> list[dict]:
    """Enabled DesInventar regions (one, or all), with name and language from geo.region."""
    sql = """SELECT e.region_id, COALESCE(g.name, e.region_id) AS name, g.lang, e.di_country, e.delta_url, e.delta_key
             FROM etl.regions e LEFT JOIN geo.region g ON g.region_id = e.region_id
             WHERE e.enabled AND e.source = 'DI.net'"""
    if region_id:
        return fetch_all(sql + " AND e.region_id = %s", (region_id,))
    return fetch_all(sql + " ORDER BY e.region_id")


def set_region(region_id: str, delta_url: str | None = None, delta_key: str | None = None,
               di_country: str | None = None) -> None:
    """Adds the region to DIX_ETL (it must exist in geo.region) or updates it; None keeps a value."""
    execute(
        """INSERT INTO etl.regions (region_id, delta_url, delta_key, di_country) VALUES (%s, %s, %s, %s)
           ON CONFLICT (region_id) DO UPDATE SET
             delta_url = COALESCE(EXCLUDED.delta_url, etl.regions.delta_url),
             delta_key = COALESCE(EXCLUDED.delta_key, etl.regions.delta_key),
             di_country = COALESCE(EXCLUDED.di_country, etl.regions.di_country),
             enabled = true, updated_at = now()""",
        (region_id, delta_url, delta_key, di_country),
    )


@contextmanager
def region_lock(region_id: str):
    """
    Holds a PostgreSQL advisory lock on the region for the whole run (one
    connection kept aside); raises RegionBusy if another run has it. The lock
    goes away with the process, so a killed run never blocks the region; its
    run row, left 'running', is closed as interrupted here.
    """
    with pool().connection() as conn:
        conn.autocommit = True
        try:
            got = conn.execute("SELECT pg_try_advisory_lock(hashtext('dix_etl'), hashtext(%s)) AS ok",
                               (region_id,)).fetchone()["ok"]
            if not got:
                raise RegionBusy(f"another DIX_ETL run is working on {region_id}")
            try:
                conn.execute("""UPDATE etl.runs SET status = 'failed', error = 'interrupted (process ended)',
                                finished_at = now() WHERE region_id = %s AND status = 'running'""", (region_id,))
                yield
            finally:
                conn.execute("SELECT pg_advisory_unlock(hashtext('dix_etl'), hashtext(%s))", (region_id,))
        finally:
            conn.autocommit = False


# -------------------------------------------------------------- DELTA ids

def delta_ids(region_id: str, kind: str) -> dict[str, str]:
    """
    local id -> DELTA id for one kind: record, division, asset,
    sector_record, damage, disruption, human (a record's human table),
    incomplete (records whose sub-items are not all in DELTA yet).
    """
    return {r["local_id"]: r["delta_id"] for r in fetch_all(
        "SELECT local_id, delta_id FROM etl.delta_ids WHERE region_id = %s AND kind = %s", (region_id, kind))}


def set_delta_id(region_id: str, kind: str, local_id: str, delta_id: str, overwrite: bool = True) -> None:
    execute(
        f"""INSERT INTO etl.delta_ids (region_id, kind, local_id, delta_id) VALUES (%s, %s, %s, %s)
            ON CONFLICT (region_id, kind, local_id) DO {'UPDATE SET delta_id = EXCLUDED.delta_id, updated_at = now()'
                                                      if overwrite else 'NOTHING'}""",
        (region_id, kind, local_id, str(delta_id)),
    )


def record_sent(region_id: str, local_id: str, delta_id: str) -> None:
    """A record is in DELTA: its id, and the mark that its sub-items are still to be sent (one transaction)."""
    with transaction() as cur:
        for kind in ("record", "incomplete"):
            cur.execute("""INSERT INTO etl.delta_ids (region_id, kind, local_id, delta_id) VALUES (%s, %s, %s, %s)
                           ON CONFLICT (region_id, kind, local_id) DO UPDATE SET delta_id = EXCLUDED.delta_id,
                           updated_at = now()""", (region_id, kind, local_id, str(delta_id)))


def forget_delta_id(region_id: str, kind: str, local_id: str) -> None:
    execute("DELETE FROM etl.delta_ids WHERE region_id = %s AND kind = %s AND local_id = %s",
            (region_id, kind, local_id))


def forget_delta_record(region_id: str, delta_id: str) -> int:
    """After a record is deleted in DELTA: drop its id and those of its sub-items."""
    with transaction() as cur:
        cur.execute("SELECT local_id FROM etl.delta_ids WHERE region_id = %s AND kind = 'record' AND delta_id = %s",
                    (region_id, delta_id))
        rows = cur.fetchall()
        for r in rows:
            cur.execute("""DELETE FROM etl.delta_ids WHERE region_id = %s
                           AND kind IN ('sector_record', 'damage', 'disruption', 'human') AND local_id LIKE %s""",
                        (region_id, r["local_id"] + "|%"))
            cur.execute("DELETE FROM etl.delta_ids WHERE region_id = %s AND kind = 'incomplete' AND local_id = %s",
                        (region_id, r["local_id"]))
        cur.execute("DELETE FROM etl.delta_ids WHERE region_id = %s AND kind = 'record' AND delta_id = %s",
                    (region_id, delta_id))
        return cur.rowcount


# ------------------------------------------------------------------- runs

def start_run(region_id: str, command: str) -> str:
    return str(fetch_one("INSERT INTO etl.runs (region_id, command) VALUES (%s, %s) RETURNING run_id",
                         (region_id, command))["run_id"])


def finish_run(run_id: str, status: str, stats: dict, report: str | None = None, error: str | None = None) -> None:
    execute(
        """UPDATE etl.runs SET status = %s, stats = %s, report = %s, error = %s, finished_at = now()
           WHERE run_id = %s""",
        (status, Jsonb(stats), report, error, run_id),
    )


def completed_import(region_id: str, source: str | None = None) -> dict | None:
    """The region's finished DesInventar datacards import (done, all pages, no card failed), if any: of its
    own database, or of one of its extra sources (etl.sources)."""
    return fetch_one(
        """SELECT run_id, finished_at FROM etl.runs WHERE region_id = %s AND command = 'datacards'
           AND status = 'done' AND COALESCE((stats->>'failed')::int, 0) = 0
           AND COALESCE((stats->>'partial')::int, 0) = 0
           AND stats->>'source' IS NOT DISTINCT FROM %s
           ORDER BY finished_at DESC LIMIT 1""", (region_id, source))


# ---------------------------------------------------------------- extra sources

def sources(region_id: str, di_country: str | None = None) -> list[dict]:
    """The region's extra DesInventar databases (etl.sources), or one of them."""
    sql = "SELECT region_id, di_country, base_level, code_map FROM etl.sources WHERE region_id = %s"
    if di_country:
        return fetch_all(sql + " AND di_country = %s", (region_id, di_country.lower()))
    return fetch_all(sql + " ORDER BY di_country", (region_id,))


def set_source(region_id: str, di_country: str, base_level: int | None, code_map: dict | None) -> None:
    """Adds or updates an extra DesInventar database of the region; None keeps a value, a map is merged."""
    execute(
        """INSERT INTO etl.sources (region_id, di_country, base_level, code_map)
           VALUES (%s, %s, COALESCE(%s, 1), COALESCE(%s, '{}'::jsonb))
           ON CONFLICT (region_id, di_country) DO UPDATE SET
             base_level = COALESCE(%s, etl.sources.base_level),
             code_map = etl.sources.code_map || COALESCE(%s, '{}'::jsonb), updated_at = now()""",
        (region_id, di_country.lower(), base_level, Jsonb(code_map) if code_map else None,
         base_level, Jsonb(code_map) if code_map else None),
    )


def log_transfer(run_id: str | None, region_id: str, record_id: str, log: str) -> None:
    execute("INSERT INTO etl.transfer_log (run_id, region_id, record_id, log) VALUES (%s, %s, %s, %s)",
            (run_id, region_id, record_id, log))


# ----------------------------------------------------------- translations

def cached_translation(text: str, src: str, dest: str) -> str | None:
    row = fetch_one("SELECT translated FROM etl.translations WHERE src_text = %s AND src_lang = %s AND dest_lang = %s",
                    (text, src, dest))
    return row["translated"] if row else None


def cache_translation(text: str, src: str, dest: str, translated: str, service: str) -> None:
    execute(
        """INSERT INTO etl.translations (src_text, src_lang, dest_lang, translated, service) VALUES (%s, %s, %s, %s, %s)
           ON CONFLICT (src_text, src_lang, dest_lang) DO NOTHING""",
        (text, src, dest, translated, service),
    )
