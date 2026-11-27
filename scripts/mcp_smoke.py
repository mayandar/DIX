# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Smoke test for a dix service's MCP endpoint - lists its
# tools and optionally calls one.
#   uv run python scripts/mcp_smoke.py http://localhost:9004/mcp
#   uv run python scripts/mcp_smoke.py http://localhost:9004/mcp search_geography '{"query": "Antioquia"}'
#   (set DIX_TOKEN to send a built-in token when AUTH_MODE=on)

import asyncio
import json
import os
import sys

from mcp import Client


async def main(url: str, tool: str | None, args: dict) -> None:
    token = os.environ.get("DIX_TOKEN")
    server = url
    if token:
        import httpx2  # the MCP SDK's HTTP client
        from mcp.client.streamable_http import streamable_http_client

        server = streamable_http_client(url, http_client=httpx2.AsyncClient(headers={"Authorization": f"Bearer {token}"}))
    async with Client(server) as client:
        tools = await client.list_tools()
        print("tools:", ", ".join(t.name for t in tools.tools))
        if tool:
            result = await client.call_tool(tool, args)
            for block in result.content:
                print(getattr(block, "text", block)[:2000])


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(__doc__ or "usage: mcp_smoke.py URL [TOOL] [JSON_ARGS]")
    asyncio.run(main(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else None,
                     json.loads(sys.argv[3]) if len(sys.argv) > 3 else {}))
