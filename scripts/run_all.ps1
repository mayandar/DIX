# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Starts the six dix services and the dashboard on Windows, the Rust
# binaries of target\release (cargo build --release first), each in its own window
# (Geography first, since Reference and Damages require it). Dashboard: http://localhost:9000
# Run from the dix folder:  powershell -ExecutionPolicy Bypass -File scripts\run_all.ps1

$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$services = @(
    @{ name = "dix-geo"; port = 9004 },
    @{ name = "dix-ref"; port = 9001 },
    @{ name = "dix-dmg"; port = 9002 },
    @{ name = "dix-rpt"; port = 9003 },
    @{ name = "dix-dsm"; port = 9005 },
    @{ name = "dix-haz"; port = 9006 },
    @{ name = "dix-dash"; port = 9000 }
)

foreach ($s in $services) {
    $exe = Join-Path $root ("target\release\{0}.exe" -f $s.name)
    if (-not (Test-Path $exe)) { Write-Error "$exe not found: run cargo build --release"; exit 1 }
    Start-Process -FilePath $exe -WorkingDirectory $root -WindowStyle Normal
    Write-Host ("started {0} on http://localhost:{1}  (docs /docs, MCP /mcp, health /health)" -f $s.name, $s.port)
    if ($s.name -eq "dix-geo") { Start-Sleep -Seconds 3 }
}
