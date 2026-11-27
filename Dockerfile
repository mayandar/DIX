# Copyright OSSO Foundation 2026. Designed by Mario Yandar
# Description: One image for every dix service; pick the service with
# the SERVICE build argument / env (dix-geo, dix-ref, dix-dmg, dix-rpt, dix-dsm, dix-dash).

FROM python:3.13-slim
COPY --from=ghcr.io/astral-sh/uv:0.5.11 /uv /bin/uv
WORKDIR /app
COPY pyproject.toml uv.lock ./
COPY packages ./packages
COPY services ./services
RUN uv sync --frozen --no-dev
ARG SERVICE=dix-geo
ENV SERVICE=${SERVICE} HOST=0.0.0.0
CMD ["sh", "-c", "uv run --no-sync $SERVICE"]
