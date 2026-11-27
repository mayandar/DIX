# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Shared wrapper for the services' MCP tools. A tool keeps
# returning plain Python data; the wrapper sends it as ONE compact JSON text
# block (no indentation, no empty fields, no duplicate structured copy), cuts
# an oversized list to a size a model can read (saying so), marks the tool
# read-only and remembers identical calls for a short time.

import datetime
import functools
import json
import math
import time
from collections import OrderedDict
from collections.abc import Callable
from decimal import Decimal
from typing import Any

from mcp.server.mcpserver import MCPServer
from mcp.types import ToolAnnotations

from dix_common.settings import CommonSettings

# Every DIX tool reads (or computes) and never changes data, inside DIX only.
READ_ONLY = ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)

CACHE_ENTRIES = 256  # per tool, oldest dropped first


def clean(value: Any) -> Any:
    """JSON-ready copy: no None fields in objects, Decimal and whole floats as plain numbers, dates as ISO."""
    if isinstance(value, dict):
        return {str(k): clean(v) for k, v in value.items() if v is not None}
    if isinstance(value, list | tuple | set | frozenset):
        return [clean(v) for v in value]
    if isinstance(value, bool) or value is None or isinstance(value, int | str):
        return value
    if isinstance(value, Decimal):
        if not value.is_finite():
            return None
        return int(value) if value == value.to_integral_value() else float(value)
    if isinstance(value, float):
        if not math.isfinite(value):
            return None
        return int(value) if value.is_integer() and abs(value) < 2**53 else value
    if isinstance(value, datetime.date | datetime.time):
        return value.isoformat()
    return str(value)


def _dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _fit(rows: list, room: int) -> int:
    """How many leading rows serialize within `room` characters."""
    used = n = 0
    for row in rows:
        used += len(_dumps(row)) + 1
        if used > room:
            break
        n += 1
    return n


def to_text(value: Any, max_chars: int = 40_000) -> str:
    """
    The tool result as compact JSON. Over max_chars, the longest list (the result itself or a
    field of it) keeps only the rows that fit and a `truncated` note says how many were left out;
    a result that is a list becomes {"items": [...], "truncated": {...}}.
    """
    if isinstance(value, str):
        return value if len(value) <= max_chars else value[:max_chars] + "\n... (cut: result too long)"
    value = clean(value)
    text = _dumps(value)
    if len(text) <= max_chars:
        return text
    if isinstance(value, list):
        value = {"items": value}
    lists = {k: v for k, v in value.items() if isinstance(v, list)} if isinstance(value, dict) else {}
    if not lists:
        return text[:max_chars] + "\n... (cut: result too long)"
    key = max(lists, key=lambda k: len(_dumps(lists[k])))
    rows = lists[key]
    room = max_chars - (len(text) - len(_dumps(rows))) - 200
    kept = _fit(rows, room)
    note = {"field": key, "returned": kept, "available": len(rows),
            "hint": "result cut to fit: narrow the filters, or page with limit / offset where the tool has them"}
    return _dumps({**value, key: rows[:kept], "truncated": note})


def reader(mcp: MCPServer, settings: CommonSettings) -> Callable[..., Callable]:
    """
    Returns the decorator the service's mcp_server.py registers its tools with:

        tool = reader(mcp, settings)

        @tool()
        async def search_hips(query: str, limit: int = 10) -> list[dict]: ...

    `cache=False` for tools whose call has an effect (a logged run) or must always be fresh;
    `max_chars` overrides MCP_MAX_CHARS for one tool.
    """
    ttl = settings.mcp_cache_seconds

    def tool(*, cache: bool = True, max_chars: int | None = None, **options) -> Callable:
        limit = max_chars or settings.mcp_max_chars

        def register(fn: Callable) -> Callable:
            memory: OrderedDict[str, tuple[float, str]] = OrderedDict()

            @functools.wraps(fn)
            async def wrapper(*args, **kwargs) -> str:
                use_cache = cache and ttl > 0 and not args
                if use_cache:
                    key = json.dumps(kwargs, sort_keys=True, default=str)
                    hit = memory.get(key)
                    if hit and hit[0] > time.monotonic():
                        return hit[1]
                text = to_text(await fn(*args, **kwargs), limit)
                if use_cache:
                    memory[key] = (time.monotonic() + ttl, text)
                    memory.move_to_end(key)
                    while len(memory) > CACHE_ENTRIES:
                        memory.popitem(last=False)
                return text

            wrapper.cache_clear = memory.clear  # type: ignore[attr-defined]
            mcp.tool(annotations=READ_ONLY, structured_output=False, **options)(wrapper)
            return wrapper

        return register

    return tool


def without(rows: list[dict], *fields: str) -> list[dict]:
    """The rows without the fields a list does not need (the one-item tool still gives them)."""
    return [{k: v for k, v in row.items() if k not in fields} for row in rows]
