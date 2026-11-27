# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: External example program - Claude analyses dix disaster
# records (Damages) together with reference datasets (Reference: ACAPS
# severity, access, country indicators) and the admin hierarchy (Geography),
# using only the services' MCP servers. Uses no DIX code: any MCP client
# with an API key could do the same.

import argparse
import asyncio
import contextlib
import json
import os
import sys
import time
from pathlib import Path

import anthropic
import httpx2
from anthropic.lib.tools.mcp import async_mcp_tool
from mcp import Client
from mcp.client.streamable_http import streamable_http_client

HERE = Path(__file__).parent

SERVERS = {  # name -> (env var, default URL); each DIX service serves MCP at /mcp on its own port
    "geography": ("DIX_GEO_MCP", "http://localhost:9004/mcp"),
    "damages": ("DIX_DMG_MCP", "http://localhost:9002/mcp"),
    "reference": ("DIX_REF_MCP", "http://localhost:9001/mcp"),
}

SYSTEM = """You are a disaster risk analyst working with DIX, a disaster information system.
You reach its data only through the tools you have:
- Geography: regions are ISO3 codes (COL, ECU, NPL...). Every admin unit has a geo_id; a child's
  geo_id is its parent's geo_id plus 5 characters, level 0 is the country. Use search_geography to
  turn place names into geo_ids.
- Damages: disaster records imported from DesInventar, classified with the UNDRR/ISC Hazard
  Information Profiles (HIPs: level 1 type, 2 cluster, 3 specific hazard). summarize_impacts and
  analyze give totals of deaths, injured, missing, affected, houses and economic loss (USD).
  Records whose hazard could not be classified have the 'Societal' type.
- Reference: datasets of values per place and year - UN World Population Prospects 2024 (ids start
  with unpop_: unpop_population, age groups unpop_pop_0_4 / _65plus, life expectancy, infant and
  under-5 mortality, dependency ratios...; per country, projections after 2023), World Bank
  economic indicators (ids start with wb_: wb_gdp_usd, wb_gdp_per_capita_usd, wb_exchange_rate in
  local currency per US$, wb_inflation_cpi, wb_poverty_international, wb_gini...; per country), and ACAPS
  datasets (ids start with acaps_): INFORM Severity Index (acaps_isi, 0-10, category 1-5 in acaps_isi_category, per country), humanitarian
  access constraints (acaps_access, 0-5), access events per admin 1 (acaps_access_events), country
  indicators (acaps_ci_*: CPI, Gini, Rule of Law...) and the ACAPS risk list (acaps_risks).
  get_reference_value climbs to the nearest ancestor that has data, so a country value answers for
  its provinces - say so when that happens.

How to work: look the data up before you state a number; prefer few, well-aimed tool calls (analyze
groups by hazard, place and time in one call). Report figures with their unit, period and the tool
they came from. Keep correlation and causation apart. End with the data limitations that matter for
the answer (coverage years, unclassified hazards, country-level-only indicators). Write in the
language of the question, in Markdown, concise."""

SCENARIOS = {
    "colombia": "In Colombia, which hazard types caused the most deaths and the largest economic losses "
                "from 2010 to 2023? Which departments had the highest human impact, and how do they "
                "compare with the ACAPS humanitarian access events recorded there in 2023 and 2024?",
    "severity": "Take the five countries with the most disaster records in DIX. For each, compare the human "
                "impact of disasters in 2014-2023 with its latest INFORM Severity Index and humanitarian "
                "access score from ACAPS. Which countries combine high disaster losses with severe "
                "humanitarian crises?",
    "ecuador": "Write a short risk brief for Ecuador: the main hazards by number of records and people "
               "affected per decade, the provinces most affected, and the ACAPS country indicators "
               "(Gini, Rule of Law, CPI, Gender Inequality) that describe its vulnerability. Finish with "
               "three caveats about the data.",
}


def load_env(path: Path) -> None:
    """KEY=value lines from the demo's .env into os.environ (real environment variables win)."""
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            if value.strip() and not os.environ.get(key.strip()):
                os.environ[key.strip()] = value.strip()


@contextlib.asynccontextmanager
async def connect(stack: contextlib.AsyncExitStack):
    """One MCP session per DIX service, authenticated with the DIX API key (X-API-Key)."""
    headers = {"X-API-Key": os.environ["DIX_API_KEY"]} if os.environ.get("DIX_API_KEY") else {}
    sessions = {}
    for name, (env, default) in SERVERS.items():
        url = os.environ.get(env, default)
        http = await stack.enter_async_context(
            httpx2.AsyncClient(headers=headers, timeout=httpx2.Timeout(30, read=300)))
        try:
            client = await stack.enter_async_context(Client(streamable_http_client(url, http_client=http)))
        except Exception as e:  # noqa: BLE001 - say which service is down, then stop
            raise SystemExit(f"Cannot open the {name} MCP server at {url}: {e}\n"
                             f"Start the service (uv run dix-{name[:3]}) or set {env}.") from None
        sessions[name] = client
    yield sessions


async def mcp_tools(sessions: dict) -> dict[str, tuple[str, object, object]]:
    """tool name -> (service, MCP tool, session); tool names must be unique across services."""
    tools = {}
    for service, client in sessions.items():
        for tool in (await client.list_tools()).tools:
            if tool.name in tools:
                raise SystemExit(f"Tool '{tool.name}' is offered by {tools[tool.name][0]} and {service}")
            tools[tool.name] = (service, tool, client.session)
    return tools


async def check(sessions: dict) -> None:
    """Calls a few tools directly - checks services, MCP and the key without the Claude API."""
    calls = [
        ("geography", "list_regions", {}),
        ("damages", "summarize_impacts", {"group_by": "hazard", "reg_id": "COL", "year_from": 2010}),
        ("reference", "describe_reference", {"ref_id": "acaps_isi", "reg_id": "COL"}),
        ("reference", "get_reference_value", {"ref_id": "acaps_isi", "geo_id": "00046", "year": 2026}),
    ]
    for service, name, args in calls:
        result = await sessions[service].call_tool(name, args)
        text = "".join(getattr(c, "text", "") for c in result.content)
        status = "ERROR" if result.is_error else "ok"
        print(f"[{status}] {service}.{name}({json.dumps(args)}) -> {len(text):,} chars: {text[:160]}...")


def describe_call(block) -> str:
    args = json.dumps(block.input, ensure_ascii=False)
    return f"{block.name}({args[:200] + '...' if len(args) > 200 else args})"


async def ask(question: str, sessions: dict, args) -> str:
    tools = await mcp_tools(sessions)
    client = anthropic.AsyncAnthropic()
    print(f"Claude ({args.model}, effort {args.effort}) with {len(tools)} DIX tools: "
          + ", ".join(sorted(tools)), file=sys.stderr)
    runner = client.beta.messages.tool_runner(
        model=args.model,
        max_tokens=16000,
        max_iterations=args.max_turns,
        system=SYSTEM,
        thinking={"type": "adaptive", "display": "summarized"},
        output_config={"effort": args.effort},
        # a declined request is retried server-side on the model Anthropic recommends
        betas=["server-side-fallback-2026-07-01"],
        fallbacks="default",
        tools=[async_mcp_tool(tool, session) for _, tool, session in tools.values()],
        messages=[{"role": "user", "content": question}],
    )
    trace, final, used_in, used_out, started = [], None, 0, 0, time.monotonic()
    async for message in runner:
        used_in += message.usage.input_tokens + (message.usage.cache_read_input_tokens or 0)
        used_out += message.usage.output_tokens
        for block in message.content:
            if block.type == "thinking" and args.show_thinking and block.thinking:
                print(f"  (thinking) {block.thinking.strip()[:300]}", file=sys.stderr)
            elif block.type == "tool_use":
                service = tools.get(block.name, ("?",))[0]
                trace.append(f"{service}.{describe_call(block)}")
                print(f"  -> {trace[-1]}", file=sys.stderr)
        final = message
    if final is None:
        raise SystemExit("No answer from Claude")
    if final.stop_reason == "refusal":
        raise SystemExit(f"Claude declined: {getattr(final.stop_details, 'explanation', None)}")
    answer = "\n".join(b.text for b in final.content if b.type == "text").strip()
    if final.stop_reason == "tool_use":
        answer += f"\n\n_(stopped after {args.max_turns} turns; raise --max-turns for a complete answer)_"
    print(f"{len(trace)} tool calls, {used_in:,} input + {used_out:,} output tokens, "
          f"{time.monotonic() - started:.0f} s, answered by {final.model}", file=sys.stderr)
    if args.out:
        Path(args.out).write_text(
            f"# {question}\n\n{answer}\n\n---\n\n## How the answer was built\n\n"
            f"Model: {final.model}, {len(trace)} DIX tool calls through MCP:\n\n"
            + "\n".join(f"1. `{t}`" for t in trace) + "\n", encoding="utf-8")
        print(f"Saved to {args.out}", file=sys.stderr)
    return answer


async def run(args) -> None:
    async with contextlib.AsyncExitStack() as stack, connect(stack) as sessions:
        if args.list_tools:
            for name, (service, tool, _) in sorted((await mcp_tools(sessions)).items()):
                first = next((l.strip() for l in (tool.description or "").splitlines() if l.strip()), "")
                print(f"{service:10} {name:24} {first[:90]}")
            return
        if args.check:
            await check(sessions)
            return
        question = SCENARIOS.get(args.question, args.question) if args.question else SCENARIOS["colombia"]
        print(f"\nQuestion: {question}\n", file=sys.stderr)
        print(await ask(question, sessions, args))


def first_error(error: BaseException) -> BaseException:
    while isinstance(error, BaseExceptionGroup) and error.exceptions:
        error = error.exceptions[0]
    return error


def main(argv=None) -> None:
    load_env(HERE / ".env")
    p = argparse.ArgumentParser(
        prog="dix-claude-demo",
        description="Ask Claude about disasters and related datasets in dix, through its MCP servers.",
        epilog="Scenarios: " + "; ".join(f"{k}: {v[:70]}..." for k, v in SCENARIOS.items()))
    p.add_argument("question", nargs="?", help=f"a question, or a scenario name ({', '.join(SCENARIOS)})")
    p.add_argument("--model", default=os.environ.get("CLAUDE_MODEL", "claude-opus-5-5"))
    p.add_argument("--effort", default="high", choices=["low", "medium", "high", "xhigh", "max"])
    p.add_argument("--max-turns", type=int, default=25, help="most model turns (each may call several tools)")
    p.add_argument("--out", help="also save the answer and the tool trace as Markdown")
    p.add_argument("--show-thinking", action="store_true", help="print Claude's reasoning summaries")
    p.add_argument("--list-tools", action="store_true", help="list the DIX MCP tools and stop")
    p.add_argument("--check", action="store_true", help="call a few tools directly (no Claude API) and stop")
    args = p.parse_args(argv)
    if not (args.list_tools or args.check) and not os.environ.get("ANTHROPIC_API_KEY"):
        p.error("set ANTHROPIC_API_KEY (in .env or the environment) - or use --check / --list-tools")
    try:
        try:
            asyncio.run(run(args))
        except BaseExceptionGroup as group:  # the MCP sessions' task groups wrap what went wrong
            raise first_error(group) from None
    except anthropic.AuthenticationError:
        raise SystemExit("The Claude API rejected ANTHROPIC_API_KEY") from None
    except anthropic.RateLimitError:
        raise SystemExit("Claude API rate limit reached; try again in a minute") from None
    except anthropic.APIConnectionError:
        raise SystemExit("Cannot reach the Claude API (network)") from None


if __name__ == "__main__":
    main()
