# Copyright OSSO Foundation 2026. Designed by Mario Yandar
# Description: Optional PostgreSQL 16 + PostGIS 3.4 + pgvector image for
# docker-compose (the main deployment uses a local PostgreSQL server).

FROM postgis/postgis:16-3.4
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-16-pgvector \
    && rm -rf /var/lib/apt/lists/*
