# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Records the public contract of a running dix service - its MCP tool catalogue
# (names, descriptions, input schemas, annotations), resource templates and OpenAPI document - into
# the Rust service crate (api/<svc>/mcp.json, api/<svc>/openapi.json). The Rust services serve
# these files as they are, so AI clients and the dashboard see the same API. Tools marked
# `cache=False` or with their own `max_chars` in the Python mcp_server.py are listed in
# mcp.json's noCache / maxChars.
#   uv run python scripts/capture_api_contract.py http://127.0.0.1:19004 api/geo services/geography

import json
import re
import sys
from pathlib import Path

import httpx

HEADERS = {"content-type": "application/json", "accept": "application/json, text/event-stream",
           "mcp-protocol-version": "2025-06-18"}


def rpc(base: str, method: str) -> dict:
    r = httpx.post(f"{base}/mcp", headers=HEADERS, json={"jsonrpc": "2.0", "id": 1, "method": method}, timeout=30)
    r.raise_for_status()
    return r.json()["result"]


def tool_options(py_dir: Path) -> tuple[list[str], dict[str, int]]:
    """Tools registered with @tool(cache=False ...) or @tool(max_chars=N ...) in mcp_server.py."""
    src = "\n".join(p.read_text(encoding="utf-8") for p in py_dir.rglob("mcp_server.py"))
    no_cache, max_chars = [], {}
    for m in re.finditer(r"@tool\(([^)]*)\)\s*\n\s*async def (\w+)", src):
        opts, name = m.group(1), m.group(2)
        if re.search(r"cache\s*=\s*False", opts):
            no_cache.append(name)
        mc = re.search(r"max_chars\s*=\s*([\d_]+)", opts)
        if mc:
            max_chars[name] = int(mc.group(1).replace("_", ""))
    return no_cache, max_chars


def main(base: str, crate: str, py_dir: str) -> None:
    base = base.rstrip("/")
    out = Path(crate)
    no_cache, max_chars = tool_options(Path(py_dir))
    catalogue = {
        "tools": rpc(base, "tools/list")["tools"],
        "resourceTemplates": rpc(base, "resources/templates/list")["resourceTemplates"],
        "noCache": no_cache,
        "maxChars": max_chars,
    }
    (out / "mcp.json").write_text(json.dumps(catalogue, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    openapi = httpx.get(f"{base}/openapi.json", timeout=30).json()
    (out / "openapi.json").write_text(json.dumps(openapi, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"{len(catalogue['tools'])} tools, {len(catalogue['resourceTemplates'])} resource templates, "
          f"{len(openapi.get('paths', {}))} paths -> {out}")


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit("usage: capture_api_contract.py BASE_URL CRATE_DIR PYTHON_SERVICE_DIR")
    main(*sys.argv[1:])
