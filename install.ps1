# Claude Monitor — installer (native Windows side).
#
# Wires the emitter hooks + statusline into %USERPROFILE%\.claude\settings.json
# so Claude Code sessions running directly on Windows show up in the widget
# alongside the WSL ones. Requires Node.js for Windows on PATH.
#
# The emitter is mirrored to %LOCALAPPDATA%\ClaudeMonitor\emitter first — the
# repo usually lives on the WSL share, and hooks must keep working when WSL is
# down. Safe to re-run (same dedup + backup logic as install.sh).
#
#   powershell -ExecutionPolicy Bypass -File \\wsl.localhost\<distro>\<path-to-repo>\install.ps1

$ErrorActionPreference = "Stop"

$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $node) {
    throw "node.exe not found on PATH. Install Node.js for Windows (e.g. winget install OpenJS.NodeJS.LTS), then re-run."
}

$src = Join-Path $PSScriptRoot "emitter"
$emitter = Join-Path $env:LOCALAPPDATA "ClaudeMonitor\emitter"
New-Item -ItemType Directory -Force -Path $emitter | Out-Null
Copy-Item (Join-Path $src "*.js") $emitter -Force

$claudeDir = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $env:USERPROFILE ".claude" }
$settings = Join-Path $claudeDir "settings.json"
New-Item -ItemType Directory -Force -Path $claudeDir | Out-Null

Write-Host "Claude Monitor installer (native Windows)"
Write-Host "  emitter  : $emitter"
Write-Host "  node     : $node"
Write-Host "  settings : $settings"
Write-Host ""

if (Test-Path $settings) {
    $backup = "$settings.bak.$(Get-Date -Format yyyyMMddHHmmss)"
    Copy-Item $settings $backup
    Write-Host "backed up existing settings -> $backup"
}

$env:NODE_BIN = $node
$env:EMITTER_DIR = $emitter
$env:SETTINGS = $settings
& $node (Join-Path $emitter "install.js")
if ($LASTEXITCODE -ne 0) { throw "install.js failed (exit $LASTEXITCODE)" }

Write-Host ""
Write-Host "Done. Restart Claude Code (or start a new session) to load the hooks."
