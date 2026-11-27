# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Built-in token auth for every dix service (REST and MCP):
# signed JWTs (HS256, shared secret) and API keys stored hashed in
# sys.api_keys, both carrying scopes such as "geo:read" or "dmg:write".
# Also the `dix-token` CLI that issues, lists and revokes credentials.

import argparse
import hashlib
import json
import secrets
import sys
import time
from collections.abc import Iterable
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Optional

import jwt
from fastapi import Depends, HTTPException, Request

# Paths that never need a token on any service.
PUBLIC_PATHS = ("/health", "/docs", "/redoc", "/openapi.json", "/favicon.ico")

API_KEY_PREFIX = "dix_"
_KEY_CACHE_TTL = 60.0
_key_cache: dict[str, tuple[float, Optional["Principal"]]] = {}


@dataclass(frozen=True)
class Principal:
    subject: str
    scopes: frozenset[str] = field(default_factory=frozenset)
    kind: str = "anonymous"  # anonymous | jwt | api_key

    def allows(self, scope: str) -> bool:
        """'*' allows everything; 'geo:*' allows any geo scope; 'geo:write' implies 'geo:read'."""
        if "*" in self.scopes or scope in self.scopes:
            return True
        svc, _, action = scope.partition(":")
        if f"{svc}:*" in self.scopes:
            return True
        return action == "read" and (f"{svc}:write" in self.scopes or "*:read" in self.scopes)


ANONYMOUS_ALL = Principal(subject="anonymous", scopes=frozenset({"*"}), kind="anonymous")
# AUTH_MODE=public: a request without credentials may read any service, never write.
ANONYMOUS_READ = Principal(subject="anonymous", scopes=frozenset({"*:read"}), kind="anonymous")


# ----------------------------------------------------------------- JWT

def issue_jwt(secret: str, subject: str, scopes: Iterable[str], days: int = 30, issuer: str = "my-dix") -> str:
    now = datetime.now(UTC)
    payload = {
        "sub": subject,
        "scope": " ".join(sorted(set(scopes))),
        "iss": issuer,
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(days=days)).timestamp()),
    }
    return jwt.encode(payload, secret, algorithm="HS256")


def verify_jwt(token: str, secret: str, issuer: str = "my-dix") -> Principal:
    payload = jwt.decode(token, secret, algorithms=["HS256"], issuer=issuer)
    return Principal(subject=payload["sub"], scopes=frozenset(payload.get("scope", "").split()), kind="jwt")


# ------------------------------------------------------------- API keys

def _hash(secret: str) -> str:
    return hashlib.sha256(secret.encode()).hexdigest()


def split_api_key(key: str) -> tuple[str, str]:
    """'dix_<key_id>_<secret>' -> (key_id, secret)."""
    if not key.startswith(API_KEY_PREFIX):
        raise ValueError("not a DIX API key")
    key_id, _, secret = key[len(API_KEY_PREFIX):].partition("_")
    if not key_id or not secret:
        raise ValueError("malformed DIX API key")
    return key_id, secret


def verify_api_key(key: str) -> Principal | None:
    from dix_common.db import execute, fetch_one

    now = time.monotonic()
    cached = _key_cache.get(key)
    if cached and now - cached[0] < _KEY_CACHE_TTL:
        return cached[1]
    try:
        key_id, secret = split_api_key(key)
    except ValueError:
        return None
    row = fetch_one(
        """SELECT key_id, name, secret_hash, scopes FROM sys.api_keys
           WHERE key_id = %s AND revoked_at IS NULL
             AND (expires_at IS NULL OR expires_at > now())""",
        (key_id,),
    )
    principal = None
    if row and secrets.compare_digest(row["secret_hash"], _hash(secret)):
        principal = Principal(subject=row["name"], scopes=frozenset(row["scopes"] or []), kind="api_key")
        execute("UPDATE sys.api_keys SET last_used_at = now() WHERE key_id = %s", (key_id,))
    _key_cache[key] = (now, principal)
    return principal


# ----------------------------------------------------------- middleware

class AuthMiddleware:
    """
    Pure ASGI middleware, so it covers REST routes and the mounted MCP
    endpoint alike. With AUTH_MODE=off every request gets ANONYMOUS_ALL.
    With AUTH_MODE=on a request needs `Authorization: Bearer <jwt or key>`
    or `X-API-Key: <key>` carrying `<service>:read` (writes are checked
    per route with require_scope()). AUTH_MODE=public is "on" for requests
    that bring credentials, and read-only (ANONYMOUS_READ) for those that
    do not: anyone can browse, only a token can write.
    """

    def __init__(
        self,
        app,
        service_key: str,
        mode: str,
        jwt_secret: str,
        jwt_issuer: str = "my-dix",
        public_prefixes: tuple[str, ...] = (),
    ):
        self.app = app
        # static UI pages hold no data; their API calls still carry a token
        self.public_prefixes = public_prefixes
        self.service_key = service_key
        self.mode = mode
        self.jwt_secret = jwt_secret
        self.jwt_issuer = jwt_issuer

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        scope.setdefault("state", {})
        path = scope.get("path", "")
        if (self.mode == "off" or path in PUBLIC_PATHS or scope.get("method") == "OPTIONS"
                or any(path == p or path.startswith(p + "/") for p in self.public_prefixes)):
            scope["state"]["principal"] = ANONYMOUS_ALL
            return await self.app(scope, receive, send)

        if self.mode == "public" and not _has_credentials(scope):
            scope["state"]["principal"] = ANONYMOUS_READ
            return await self.app(scope, receive, send)

        principal = await self._authenticate(scope)
        if principal is None:
            return await _deny(send, 401, "Missing or invalid token")
        if not principal.allows(f"{self.service_key}:read"):
            return await _deny(send, 403, f"Token lacks scope '{self.service_key}:read'")
        scope["state"]["principal"] = principal
        return await self.app(scope, receive, send)

    async def _authenticate(self, scope) -> Principal | None:
        from dix_common.db import run_sync

        headers = {k.decode().lower(): v.decode() for k, v in scope.get("headers", [])}
        token = headers.get("x-api-key")
        auth = headers.get("authorization", "")
        if not token and auth.lower().startswith("bearer "):
            token = auth[7:].strip()
        if not token:
            return None
        if token.startswith(API_KEY_PREFIX):
            return await run_sync(verify_api_key, token)
        try:
            return verify_jwt(token, self.jwt_secret, self.jwt_issuer)
        except jwt.PyJWTError:
            return None


async def _deny(send, status: int, detail: str):
    body = json.dumps({"detail": detail}).encode()
    await send({
        "type": "http.response.start",
        "status": status,
        "headers": [(b"content-type", b"application/json"), (b"www-authenticate", b"Bearer")],
    })
    await send({"type": "http.response.body", "body": body})


def current_principal(request: Request) -> Principal:
    return getattr(request.state, "principal", ANONYMOUS_ALL)


def _has_credentials(scope) -> bool:
    """An Authorization or X-API-Key header (a wrong one is refused, not taken as anonymous)."""
    return any(k.lower() in (b"authorization", b"x-api-key") for k, _ in scope.get("headers", []))


def require_scope(scope: str):
    """FastAPI dependency: `dependencies=[Depends(require_scope("geo:write"))]`."""

    def _check(principal: Principal = Depends(current_principal)) -> Principal:
        if not principal.allows(scope):
            raise HTTPException(403, f"Token lacks scope '{scope}'")
        return principal

    return _check


# ------------------------------------------------------------------ CLI

def cli(argv: list[str] | None = None) -> None:
    """dix-token issue-key | issue-jwt | list | revoke"""
    from dix_common.db import close_pool, fetch_all, fetch_one, init_pool
    from dix_common.settings import CommonSettings

    p = argparse.ArgumentParser(prog="dix-token", description="Issue and manage dix built-in tokens")
    sub = p.add_subparsers(dest="cmd", required=True)
    k = sub.add_parser("issue-key", help="Create an API key (stored hashed in sys.api_keys)")
    k.add_argument("--name", required=True)
    k.add_argument("--scopes", required=True, help="Comma-separated, e.g. geo:read,dmg:read or *")
    k.add_argument("--days", type=int, default=None, help="Expiry in days (default: never)")
    j = sub.add_parser("issue-jwt", help="Create a signed JWT (not stored)")
    j.add_argument("--sub", required=True)
    j.add_argument("--scopes", required=True)
    j.add_argument("--days", type=int, default=30)
    sub.add_parser("list", help="List API keys")
    r = sub.add_parser("revoke", help="Revoke an API key")
    r.add_argument("key_id")
    args = p.parse_args(argv)

    settings = CommonSettings()
    scopes = sorted({s.strip() for s in getattr(args, "scopes", "").split(",") if s.strip()})

    if args.cmd == "issue-jwt":
        print(issue_jwt(settings.jwt_secret, args.sub, scopes, args.days, settings.jwt_issuer))
        return

    init_pool(settings.conninfo, 1, 2, "dix-token")
    try:
        if args.cmd == "issue-key":
            key_id = secrets.token_hex(4)
            secret = secrets.token_urlsafe(32).replace("_", "-")
            expires = datetime.now(UTC) + timedelta(days=args.days) if args.days else None
            fetch_one(
                """INSERT INTO sys.api_keys (key_id, name, secret_hash, scopes, expires_at)
                   VALUES (%s, %s, %s, %s, %s) RETURNING key_id""",
                (key_id, args.name, _hash(secret), scopes, expires),
            )
            print(f"{API_KEY_PREFIX}{key_id}_{secret}")
            print(f"# key_id={key_id} scopes={','.join(scopes)} - store it now, it is not shown again", file=sys.stderr)
        elif args.cmd == "list":
            for row in fetch_all(
                "SELECT key_id, name, scopes, created_at, expires_at, revoked_at, last_used_at "
                "FROM sys.api_keys ORDER BY created_at"
            ):
                print(row)
        elif args.cmd == "revoke":
            row = fetch_one(
                "UPDATE sys.api_keys SET revoked_at = now() WHERE key_id = %s RETURNING key_id", (args.key_id,)
            )
            print("revoked" if row else "not found")
    finally:
        close_pool()


if __name__ == "__main__":
    cli()
