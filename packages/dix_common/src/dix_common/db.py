# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: PostgreSQL access for dix services - one psycopg 3
# connection pool per process, dict rows, and small fetch/execute helpers.
# SQL stays hand-written (no ORM), as in DIX_4; every table name is
# schema-qualified (geo., ref., dmg., rpt., sys.).

from collections.abc import Iterable
from contextlib import contextmanager
from functools import partial
from typing import Any

import anyio
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

_pool: ConnectionPool | None = None


def init_pool(conninfo: str, min_size: int = 1, max_size: int = 10, app_name: str = "dix") -> ConnectionPool:
    global _pool
    if _pool is None:
        _pool = ConnectionPool(
            conninfo,
            min_size=min_size,
            max_size=max_size,
            kwargs={"row_factory": dict_row, "application_name": app_name},
            open=True,
        )
    return _pool


def close_pool() -> None:
    global _pool
    if _pool is not None:
        _pool.close()
        _pool = None


def pool() -> ConnectionPool:
    if _pool is None:
        raise RuntimeError("Database pool is not initialised - call init_pool() first")
    return _pool


@contextmanager
def transaction():
    """Yields a dict-row cursor inside one transaction (commit on success, rollback on error)."""
    with pool().connection() as conn, conn.transaction(), conn.cursor() as cur:
        yield cur


def fetch_all(sql: str, params: Iterable[Any] | None = None) -> list[dict]:
    with pool().connection() as conn, conn.cursor() as cur:
        cur.execute(sql, params)
        return list(cur.fetchall())


def fetch_one(sql: str, params: Iterable[Any] | None = None) -> dict | None:
    with pool().connection() as conn, conn.cursor() as cur:
        cur.execute(sql, params)
        return cur.fetchone()


def execute(sql: str, params: Iterable[Any] | None = None) -> int:
    with pool().connection() as conn, conn.cursor() as cur:
        cur.execute(sql, params)
        return cur.rowcount


def ping() -> bool:
    try:
        return fetch_one("SELECT 1 AS ok")["ok"] == 1
    except Exception:  # noqa: BLE001 - any failure means the database is not usable
        return False


async def run_sync(fn, *args, **kwargs):
    """Run a blocking DB function from async code (MCP tools) in a worker thread."""
    return await anyio.to_thread.run_sync(partial(fn, *args, **kwargs))
