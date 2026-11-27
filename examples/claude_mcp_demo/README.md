# dix + Claude through MCP - example program

An external program (its own environment, no DIX code) in which Claude answers disaster-analysis
questions using only the dix MCP servers:

| MCP server | URL | Tools Claude gets |
|---|---|---|
| Geography | http://localhost:9004/mcp | regions, admin units, search by name, point lookup |
| Damages | http://localhost:9002/mcp | HIPs hazards, records, `summarize_impacts`, `analyze` (human, economic, assets, sectors, DSI) |
| Reference | http://localhost:9001/mcp | reference datasets, best-fit values, aggregation, top values (incl. ACAPS) |

Claude (default `claude-opus-5-5`, adaptive thinking, effort `high`) plans the queries, calls the
tools through the Anthropic SDK's tool runner, and writes the analysis with its figures, sources
and data caveats. A refused request is retried server-side on Anthropic's recommended fallback
model (`fallbacks: "default"`).

## Setup

```
cd examples/claude_mcp_demo
copy .env.example .env      # then fill in the two keys
uv sync
```

- `DIX_API_KEY`: a dix API key with read scopes. Needed when the services run with
  `AUTH_MODE=on`; sent as `X-API-Key` to every MCP server. Create one from the dix root:
  `uv run dix-token issue-key --name claude-mcp-demo --scopes geo:read,dmg:read,ref:read`
  (revoke with `uv run dix-token revoke <key_id>`).
- `ANTHROPIC_API_KEY`: a Claude API key (https://platform.claude.com, Settings > API keys).
- Optional: `DIX_GEO_MCP`, `DIX_DMG_MCP`, `DIX_REF_MCP` (server URLs), `CLAUDE_MODEL`.

The three services must be running (`uv run dix-geo`, `dix-dmg`, `dix-ref` in the dix root).

## Use

```
uv run dix-claude-demo --check                 # services + MCP + DIX key, no Claude call
uv run dix-claude-demo --list-tools            # the 20 tools Claude can use
uv run dix-claude-demo colombia                # built-in scenario (colombia, severity, ecuador)
uv run dix-claude-demo severity --out severity.md --show-thinking
uv run dix-claude-demo "¿Qué municipios de Antioquia tuvieron más viviendas destruidas por inundaciones desde 2015?"
```

The tool calls are printed as they happen (stderr) and the answer goes to stdout; `--out` saves
the answer with the list of MCP calls that produced it.

Scenarios:

- **colombia** - deaths and economic losses by hazard type 2010-2023, the departments with most
  human impact, compared with ACAPS humanitarian access events 2023-2024 (Damages + Reference at
  admin 1).
- **severity** - the five countries with most records: disaster impact 2014-2023 against their
  INFORM Severity Index and access score (cross-country Damages + ACAPS).
- **ecuador** - a risk brief: main hazards per decade, most affected provinces, and ACAPS
  vulnerability indicators (Gini, Rule of Law, CPI, Gender Inequality).

Each run calls the Claude API and costs tokens: a scenario takes about 5-15 tool calls; the
program prints the token totals at the end.

## Damage and loss assessment (`dix-dala`)

A deterministic companion (no Claude call): a DALA of a region using only the MCP tools. Physical
effects come from Damages (`analyze` on assets: crops in hectares, livestock, houses, schools,
health centres, infrastructure); they are valued with Reference datasets (`fao_crop_value_per_ha`,
`fao_livestock_value_per_head`, `fao_livestock_output_per_head`) and set against
`wb_gdp_usd` and `fao_agri_production_value`.

```
uv run dix-dala ETH --out ethiopia_dala.md
uv run dix-dala ETH --from 2015 --to 2025 --hazard-level 1 --unit-cost C4=1200
```

The report gives damage (assets) and loss (flows) by sector, hazard and year, % of GDP and of
agricultural production, three scenarios for partial crop losses, and the assumptions. Needs the
references from `dix-ref-fao` and `dix-ref-wb360`.
