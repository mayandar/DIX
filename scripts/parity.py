# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Parity check between two running copies of a dix service (e.g. the Python reference
# and the Rust service): sends every case of a cases file to both and compares status codes and
# JSON answers (numbers compare by value, so 5 and 5.0 match; MCP texts are compared as JSON).
#   uv run python scripts/parity.py http://127.0.0.1:19004 http://127.0.0.1:29004 tests/parity/geo.json
# A case: {"rest": "GET /geo/v1/regions?all=true"} | {"rest": "POST /path", "body": {...}}
#       | {"tool": "search_geography", "args": {...}} | {"rpc": "tools/list"}
#       | {"resource": "geo://00046"}; "ignore": ["field", ...] drops fields anywhere before comparing.

import json
import sys
from pathlib import Path

import httpx

MCP_HEADERS = {"content-type": "application/json", "accept": "application/json, text/event-stream",
               "mcp-protocol-version": "2025-06-18"}


def norm(v, ignore: set[str]):
    if isinstance(v, dict):
        return {k: norm(x, ignore) for k, x in v.items() if k not in ignore}
    if isinstance(v, list):
        return [norm(x, ignore) for x in v]
    if isinstance(v, bool) or v is None or isinstance(v, str):
        return v
    if isinstance(v, int | float):
        f = float(v)
        return round(f, 9) if abs(f) < 1e15 else f
    return v


def same_host(v, a: str, b: str):
    """B's answers with B's base URL written as A's (links in OGC answers name the server)."""
    if isinstance(v, str):
        return v.replace(b, a)
    if isinstance(v, dict):
        return {k: same_host(x, a, b) for k, x in v.items()}
    if isinstance(v, list):
        return [same_host(x, a, b) for x in v]
    return v


def as_json(text: str):
    try:
        return json.loads(text)
    except (ValueError, TypeError):
        return text


def ask(client: httpx.Client, base: str, case: dict):
    if "rest" in case:
        method, path = case["rest"].split(" ", 1)
        r = client.request(method, base + path, json=case.get("body"), headers=case.get("headers"))
        return r.status_code, as_json(r.text)
    if "tool" in case:
        msg = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
               "params": {"name": case["tool"], "arguments": case.get("args", {})}}
    elif "resource" in case:
        msg = {"jsonrpc": "2.0", "id": 1, "method": "resources/read", "params": {"uri": case["resource"]}}
    else:
        msg = {"jsonrpc": "2.0", "id": 1, "method": case["rpc"], "params": case.get("params", {})}
    r = client.post(base + "/mcp", json=msg, headers=MCP_HEADERS)
    body = r.json()
    res = body.get("result", body.get("error"))
    if "tool" in case:
        return r.status_code, {"isError": res.get("isError"), "content": [as_json(c.get("text")) for c in res["content"]]}
    if "resource" in case:
        return r.status_code, [as_json(c.get("text")) for c in res.get("contents", [])]
    return r.status_code, res


def first_diff(a, b, path="$"):
    if type(a) is not type(b):
        return f"{path}: {json.dumps(a, ensure_ascii=False)[:200]} != {json.dumps(b, ensure_ascii=False)[:200]}"
    if isinstance(a, dict):
        if list(a) != list(b):
            ka, kb = set(a), set(b)
            if ka != kb:
                return f"{path}: keys {sorted(ka - kb)} only in A, {sorted(kb - ka)} only in B"
        for k in a:
            d = first_diff(a[k], b[k], f"{path}.{k}")
            if d:
                return d
        return None
    if isinstance(a, list):
        if len(a) != len(b):
            return f"{path}: {len(a)} items != {len(b)} items"
        for i, (x, y) in enumerate(zip(a, b, strict=True)):
            d = first_diff(x, y, f"{path}[{i}]")
            if d:
                return d
        return None
    return None if a == b else f"{path}: {json.dumps(a, ensure_ascii=False)[:200]} != {json.dumps(b, ensure_ascii=False)[:200]}"


def main(a: str, b: str, cases_file: str) -> int:
    cases = json.loads(Path(cases_file).read_text(encoding="utf-8"))
    failed = 0
    with httpx.Client(timeout=300) as client:
        for case in cases:
            label = case.get("rest") or case.get("tool") or case.get("resource") or case.get("rpc")
            ignore = set(case.get("ignore", []))
            sa, ra = ask(client, a.rstrip("/"), case)
            sb, rb = ask(client, b.rstrip("/"), case)
            rb = same_host(rb, a.rstrip("/"), b.rstrip("/"))
            diff = f"status {sa} != {sb}" if sa != sb else first_diff(norm(ra, ignore), norm(rb, ignore))
            if diff:
                failed += 1
                print(f"DIFF {label} {json.dumps(case.get('args', ''))[:120]}\n     {diff}")
            else:
                print(f"ok   {label}")
    print(f"\n{len(cases) - failed}/{len(cases)} cases match")
    return 1 if failed else 0


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit("usage: parity.py BASE_A BASE_B CASES.json")
    sys.exit(main(*sys.argv[1:]))
