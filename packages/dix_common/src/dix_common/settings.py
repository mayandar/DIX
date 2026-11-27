# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Settings shared by every dix service (database, auth,
# CORS, default region), read from environment variables or a .env file.
# Each service subclasses CommonSettings to add its own port and peers.

from typing import Literal
from urllib.parse import quote

from pydantic import model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class CommonSettings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    # Installation name: every installation is "<instance>-dix" (default "my-dix"). It names the
    # database (when DB_NAME is empty), the MCP servers (<instance>-dix-damages, ...), the JWT
    # issuer and the skill.
    dix_instance: str = "my"

    # Database: DATABASE_URL wins if set, otherwise the discrete DB_* fields.
    database_url: str | None = None
    db_host: str = "localhost"
    db_port: int = 5432
    db_name: str = ""          # empty = "<instance>-dix"
    db_user: str = "postgres"
    db_pass: str = "postgres"
    db_pool_min: int = 1
    db_pool_max: int = 10

    # Region used when a caller does not pass reg_id.
    default_reg_id: str = "COL"

    # Built-in tokens. AUTH_MODE=off accepts every request (development);
    # AUTH_MODE=on requires a JWT or an API key with the right scope;
    # AUTH_MODE=public lets anyone read and needs a token to write (public site).
    auth_mode: Literal["off", "on", "public"] = "off"
    jwt_secret: str = "change-me-in-.env"
    jwt_issuer: str = ""       # empty = "<instance>-dix"

    # MCP tools: a result longer than MCP_MAX_CHARS is cut (the answer says so), and an identical
    # call is answered from memory for MCP_CACHE_SECONDS (0 = never), so an import shows up that much later.
    mcp_max_chars: int = 40_000
    mcp_cache_seconds: int = 60

    cors_origins: str = "*"
    host: str = "0.0.0.0"
    log_level: str = "info"

    @property
    def install_name(self) -> str:
        return f"{self.dix_instance}-dix"

    @model_validator(mode="after")
    def _instance_defaults(self):
        self.db_name = self.db_name or self.install_name
        self.jwt_issuer = self.jwt_issuer or self.install_name
        return self

    @property
    def conninfo(self) -> str:
        if self.database_url:
            return self.database_url
        return (
            f"postgresql://{quote(self.db_user)}:{quote(self.db_pass)}"
            f"@{self.db_host}:{self.db_port}/{quote(self.db_name)}"
        )

    @property
    def cors_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]
