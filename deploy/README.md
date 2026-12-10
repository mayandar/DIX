# dix on a server (dix.osso.org.co)

Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later.

No containers: the six services run as their Rust binaries (`target/release`) under systemd, against a local
PostgreSQL 16 + PostGIS, behind nginx with HTTPS (certbot). Only nginx faces the internet;
the services listen on `127.0.0.1` and the dashboard (9000) proxies the five APIs under one
origin. `AUTH_MODE=public`: anyone can browse and read, writing needs a token (`dix-token`).

| Piece | Where |
| --- | --- |
| Code | `/opt/dix` (git clone, owner `dix`) |
| Settings | `/opt/dix/.env` from `deploy/env.production.example` (chmod 600) |
| Services | `dix@dix-geo`, `dix@dix-ref`, `dix@dix-dmg`, `dix@dix-rpt`, `dix@dix-dsm`, `dix@dix-dash` (`deploy/systemd/dix@.service`) |
| Database | `osso-dix` (`DIX_INSTANCE=osso` in `.env`), owned by login role `dix` (not a superuser) |
| Web | `deploy/nginx/dix.osso.org.co.conf` + certbot |

## 1. Server packages (Ubuntu 22.04/24.04)

```bash
sudo apt update
sudo apt install -y postgresql-16 postgresql-16-postgis-3 nginx certbot python3-certbot-nginx git
# (Ubuntu 22.04: add the PGDG apt repository first for PostgreSQL 16)
curl -LsSf https://astral.sh/uv/install.sh | sudo env UV_INSTALL_DIR=/usr/local/bin sh
sudo useradd --system --create-home --home-dir /opt/dix --shell /usr/sbin/nologin dix
# Rust (rustup) for user dix, to build the services: cargo build --release
sudo -u dix sh -c "curl --proto '=https' -sSf https://sh.rustup.rs | sh -s -- -y"
```

Memory: the analysis queries of a large region (COL, 292k records) like `work_mem` 32-64MB and
`shared_buffers` ~25% of RAM; 4 GB RAM is the practical minimum, 8 GB comfortable. Disk: the
database is ~6.3 GB, plus its dump while copying.

## 2. Code

```bash
sudo -u dix git clone https://github.com/mayandar/my-dix.git /opt/dix   # or rsync from a workstation
cd /opt/dix && sudo -u dix /usr/local/bin/uv sync --frozen --no-dev   # ETL, loaders, migrations, dix-token
sudo -u dix /opt/dix/.cargo/bin/cargo build --release                                   # the six services (target/release)
sudo -u dix cp deploy/env.production.example .env && sudo chmod 600 .env   # then fill DB_PASS, JWT_SECRET
```

## 3. Database (copy of the workstation's my-dix)

Workstation:

```bash
pg_dump -Fc -Z 6 -d my-dix -f dix.dump        # ~6.3 GB database
scp dix.dump <user>@<droplet>:/tmp/
```

Server (as postgres):

```sql
CREATE ROLE dix LOGIN PASSWORD '<DB_PASS>';
-- the group roles the migrations grant to (001, 008, 019, 023, 026); `dix` cannot create roles, so a
-- database already in production needs `CREATE ROLE dix_dash NOLOGIN;` before migration 023
CREATE ROLE dix_service NOLOGIN; CREATE ROLE dix_geo NOLOGIN; CREATE ROLE dix_ref NOLOGIN;
CREATE ROLE dix_dmg NOLOGIN; CREATE ROLE dix_rpt NOLOGIN; CREATE ROLE rpt_reader NOLOGIN;
CREATE ROLE dix_etl NOLOGIN; CREATE ROLE dix_dsm NOLOGIN; CREATE ROLE dix_dash NOLOGIN;
CREATE ROLE dix_haz NOLOGIN;
CREATE DATABASE "osso-dix" OWNER dix;   -- DB_NAME in .env
\c osso-dix
CREATE EXTENSION postgis;
```

```bash
sudo -u postgres pg_restore --no-owner --role=dix -d osso-dix -j 4 /tmp/dix.dump
cd /opt/dix && sudo -u dix /usr/local/bin/uv run --no-sync dix-migrate --status   # all applied
```

`--no-owner --role=dix`: every table and materialized view belongs to `dix`, so the services
can migrate and refresh (`REFRESH MATERIALIZED VIEW` needs the owner) without a superuser.
Later migrations: `uv run --no-sync dix-migrate` after a `git pull` (019, the Dasymetric schema, needs
`CREATE ROLE dix_dsm NOLOGIN;` run as postgres first on a server set up before it; likewise 026, the
Hazards schemas, needs `CREATE ROLE dix_haz NOLOGIN;`, and takes about a minute: it moves the GDACS
events out of `dmg` and deletes the old `<REG>_haz` footprint layers).

## 4. Services

```bash
sudo cp /opt/dix/deploy/systemd/dix@.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now dix@dix-geo
sudo systemctl enable --now dix@dix-ref dix@dix-dmg dix@dix-rpt dix@dix-dsm dix@dix-haz dix@dix-dash
curl -s localhost:9000/health
journalctl -u dix@dix-dmg -f
```

## 5. Web and HTTPS

DNS: an `A` record `dix.osso.org.co` -> the droplet's IPv4 (and `AAAA` for IPv6 if used).

```bash
sudo mkdir -p /var/cache/nginx/dix && sudo chown www-data /var/cache/nginx/dix   # analysis answers cache
sudo cp /opt/dix/deploy/nginx/dix.osso.org.co.conf /etc/nginx/sites-available/
sudo ln -s /etc/nginx/sites-available/dix.osso.org.co.conf /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d dix.osso.org.co
sudo ufw allow 'Nginx Full'   # if ufw is on; 9000-9006 stay closed (loopback only)
```

## 6. Users, roles and tokens

People register in the dashboard (Settings > Login > Create an account); the first address in
`DIX_ADMIN_EMAILS` to register starts as an enabled administrator, and every other account waits
disabled until an administrator enables it in Settings > Users. Roles:

- **administrator**: everything (users, API keys, imports, references, hazardous events, functions),
  and changes or deletes any report.
- **analyst**: reads every service (references, functions, hazardous events included) and creates
  reports; changes only the reports it created (their owner), and cannot delete reports.

Published reports are read by anyone, without signing in. Tokens for scripts and MCP clients:

```bash
cd /opt/dix && sudo -u dix /usr/local/bin/uv run --no-sync dix-token issue-jwt --sub <name> --scopes "*" --days 90
```

Paste it in the dashboard (Settings > Login). Reading needs nothing.

## Updating

dix.osso.org.co has no git checkout (the workstation repository has no remote): the committed code
is sent from the workstation with `git archive HEAD | ssh root@dix.osso.org.co 'tar -x -C /opt/dix &&
chown -R dix:dix /opt/dix'`, then the build, migrate and restart below. With a clone, `git pull` instead:

```bash
cd /opt/dix && sudo -u dix git pull && sudo -u dix /usr/local/bin/uv sync --frozen --no-dev
sudo -u dix /opt/dix/.cargo/bin/cargo build --release
sudo -u dix /usr/local/bin/uv run --no-sync dix-migrate
sudo systemctl restart 'dix@*'
```

Migration 030 gives reports an owner (who created them). Reports made before it have none, so only
administrators can change them; to hand them to a user:
`UPDATE rpt.reports SET owner = '<user e-mail>' WHERE owner IS NULL;` (as `dix`).
