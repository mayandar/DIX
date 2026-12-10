# Copyright OSSO Foundation 2026. Designed by Mario Yandar
# Description: One image for every dix service; pick the service with
# the SERVICE build argument / env (dix-geo, dix-ref, dix-dmg, dix-rpt, dix-dsm, dix-haz, dix-dash run the
# Rust binaries; Python commands such as dix-migrate or dix-etl run with uv).

FROM rust:1-slim AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY api ./api
RUN cargo build --release

FROM python:3.13-slim
COPY --from=ghcr.io/astral-sh/uv:0.5.11 /uv /bin/uv
WORKDIR /app
COPY pyproject.toml uv.lock ./
COPY packages ./packages
COPY services ./services
RUN uv sync --frozen --no-dev
# the binaries read their pages from api/dash/ui and api/ref/ui (working directory /app)
COPY api/dash/ui ./api/dash/ui
COPY api/ref/ui ./api/ref/ui
COPY --from=build /src/target/release/dix-geo /src/target/release/dix-ref /src/target/release/dix-dmg \
     /src/target/release/dix-rpt /src/target/release/dix-dsm /src/target/release/dix-haz /src/target/release/dix-dash /usr/local/bin/
ARG SERVICE=dix-geo
ENV SERVICE=${SERVICE} HOST=0.0.0.0
CMD ["sh", "-c", "if command -v \"$SERVICE\" >/dev/null; then exec \"$SERVICE\"; else exec uv run --no-sync \"$SERVICE\"; fi"]
