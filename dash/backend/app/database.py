import psycopg2
import psycopg2.extras
from contextlib import contextmanager
from app.config import settings


def get_connection():
    return psycopg2.connect(
        host=settings.pg_host,
        port=settings.pg_port,
        dbname=settings.pg_db,
        user=settings.pg_user,
        password=settings.pg_password,
    )


@contextmanager
def get_cursor(dict_cursor: bool = True):
    """
    Yields a psycopg2 cursor (RealDictCursor by default) and
    guarantees connection/cursor cleanup.
    """
    conn = get_connection()
    try:
        cursor_factory = psycopg2.extras.RealDictCursor if dict_cursor else None
        cur = conn.cursor(cursor_factory=cursor_factory)
        try:
            yield cur
            conn.commit()
        finally:
            cur.close()
    finally:
        conn.close()


def fetch_all(query: str, params: tuple = None):
    with get_cursor() as cur:
        cur.execute(query, params or ())
        return [dict(r) for r in cur.fetchall()]


def fetch_one(query: str, params: tuple = None):
    with get_cursor() as cur:
        cur.execute(query, params or ())
        row = cur.fetchone()
        return dict(row) if row else None