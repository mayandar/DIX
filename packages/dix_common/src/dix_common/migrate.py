# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: `dix-migrate` - applies the numbered SQL files in
# dix_common/migrations to the DIX database, once each, in order, each in
# its own transaction, and records them in sys.schema_migrations.
# Run it as a database owner/superuser (it creates schemas, roles and
# extensions).

import argparse
import hashlib
import sys
from importlib import resources

import psycopg

from dix_common.settings import CommonSettings

BOOTSTRAP = """
CREATE SCHEMA IF NOT EXISTS sys;
CREATE TABLE IF NOT EXISTS sys.schema_migrations (
    version     varchar PRIMARY KEY,
    checksum    varchar NOT NULL,
    applied_at  timestamptz NOT NULL DEFAULT now()
);
"""


def migration_files() -> list[tuple[str, str]]:
    folder = resources.files("dix_common") / "migrations"
    files = sorted(p for p in folder.iterdir() if p.name.endswith(".sql"))
    return [(p.name.removesuffix(".sql"), p.read_text(encoding="utf-8")) for p in files]


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="dix-migrate", description="Apply dix schema migrations")
    p.add_argument("--status", action="store_true", help="Show applied and pending migrations only")
    p.add_argument("--database-url", help="Override DATABASE_URL / DB_* settings")
    args = p.parse_args(argv)

    conninfo = args.database_url or CommonSettings().conninfo
    with psycopg.connect(conninfo, autocommit=False) as conn:
        conn.add_notice_handler(lambda d: print(f"  NOTICE: {d.message_primary}"))
        with conn.transaction():
            conn.execute(BOOTSTRAP)
        applied = {r[0]: r[1] for r in conn.execute("SELECT version, checksum FROM sys.schema_migrations")}

        pending = []
        for version, sql in migration_files():
            checksum = hashlib.sha256(sql.encode()).hexdigest()[:16]
            if version in applied:
                flag = "" if applied[version] == checksum else "  (file changed since it was applied!)"
                print(f"applied  {version}{flag}")
            else:
                print(f"pending  {version}")
                pending.append((version, sql, checksum))

        if args.status or not pending:
            print("nothing to apply" if not pending else f"{len(pending)} pending")
            return

        for version, sql, checksum in pending:
            print(f"applying {version} ...")
            try:
                with conn.transaction():
                    conn.execute(sql)
                    conn.execute(
                        "INSERT INTO sys.schema_migrations (version, checksum) VALUES (%s, %s)",
                        (version, checksum),
                    )
            except psycopg.Error as e:
                print(f"FAILED   {version}: {e}", file=sys.stderr)
                sys.exit(1)
            print(f"done     {version}")


if __name__ == "__main__":
    main()
