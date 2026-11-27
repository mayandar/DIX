# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Creates the empty my-dix database (structure only, no data)
# on the local PostgreSQL server from db\dix_schema.sql, using the DB_*
# credentials in .env, applies migrations newer than that snapshot, then
# points .env at it (DB_NAME=my-dix).
# Run from the dix folder:
#   powershell -ExecutionPolicy Bypass -File scripts\create_dix_db.ps1
#   (options: -DbName my-dix  -PgBin "C:\Program Files\PostgreSQL\16\bin"  -KeepEnv)

param(
    [string]$DbName = "my-dix",
    [string]$PgBin = "",
    [switch]$KeepEnv
)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

# --- credentials from .env
if (-not (Test-Path ".env")) { throw ".env not found - copy .env.example to .env and set DB_* first" }
$envVars = @{}
Get-Content ".env" | Where-Object { $_ -match "^\s*[A-Z_]+=" } | ForEach-Object {
    $k, $v = $_ -split "=", 2
    $envVars[$k.Trim()] = $v.Trim()
}
$dbHost = if ($envVars["DB_HOST"]) { $envVars["DB_HOST"] } else { "localhost" }
$dbPort = if ($envVars["DB_PORT"]) { $envVars["DB_PORT"] } else { "5432" }
$dbUser = if ($envVars["DB_USER"]) { $envVars["DB_USER"] } else { "postgres" }
$env:PGPASSWORD = $envVars["DB_PASS"]

# --- PostgreSQL client tools
if (-not $PgBin) {
    $found = Get-Command psql -ErrorAction SilentlyContinue
    if ($found) { $PgBin = Split-Path $found.Source }
    else {
        $PgBin = Get-ChildItem "C:\Program Files\PostgreSQL\*\bin" -Directory -ErrorAction SilentlyContinue |
            Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
    }
}
if (-not $PgBin -or -not (Test-Path (Join-Path $PgBin "psql.exe"))) { throw "psql.exe not found - pass -PgBin <PostgreSQL bin folder>" }
$psql = Join-Path $PgBin "psql.exe"
$createdb = Join-Path $PgBin "createdb.exe"
$conn = @("-h", $dbHost, "-p", $dbPort, "-U", $dbUser)

# --- refuse to touch an existing database
$exists = & $psql @conn -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '$DbName'"
if ($exists -eq "1") { throw "Database '$DbName' already exists - nothing changed. Drop it yourself or pass -DbName <other>." }

Write-Host "Creating database $DbName on ${dbHost}:${dbPort} ..."
& $createdb @conn $DbName
if ($LASTEXITCODE -ne 0) { throw "createdb failed" }

Write-Host "Loading structure from db\dix_schema.sql ..."
& $psql @conn -d $DbName -q -v ON_ERROR_STOP=1 -f "db\dix_schema.sql"
if ($LASTEXITCODE -ne 0) { throw "Loading the schema failed - $DbName was created but is incomplete" }

# --- migrations newer than the schema snapshot (013 onwards)
Write-Host "Applying newer migrations ..."
$env:DB_NAME = $DbName
& uv run dix-migrate
if ($LASTEXITCODE -ne 0) { throw "dix-migrate failed on $DbName" }

$summary = & $psql @conn -d $DbName -tAc "SELECT string_agg(table_schema || ':' || n, ', ') FROM (SELECT table_schema, count(*) n FROM information_schema.tables WHERE table_schema IN ('geo','ref','dmg','rpt','sys') GROUP BY 1 ORDER BY 1) t"
Write-Host "Tables per schema: $summary"

if (-not $KeepEnv) {
    (Get-Content ".env") -replace "^DB_NAME=.*", "DB_NAME=$DbName" | Set-Content ".env" -Encoding UTF8
    Write-Host ".env now points at $DbName (use -KeepEnv to leave it unchanged)"
}
Write-Host "Done. Check with: uv run dix-migrate --status"
